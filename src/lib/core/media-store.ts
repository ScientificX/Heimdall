import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

/**
 * @module lib/core/media-store
 * OWNS: Private `MediaStore` abstraction (`LocalDiskMediaStore`, `R2MediaStore` + RAM/disk LRU) and path/magic validators.
 * COLLABORATORS: `./config`, consumed by `/api/media/[...slug]`, lookbook, enrichment, and upload handlers
 * INVARIANTS & TRAPS: `normalizeMediaRelPath()` allows only `garments/{cards,cutouts,staging}/`, `lookbooks/`, `reference/` (`.webp/.jpg/.jpeg/.png`).
 * DEBUG TRIAGE: 403/400 on media read or R2 cache miss -> `normalizeMediaRelPath()` / `detectImageMagic()`.
 */
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import {
  getMediaCacheRootDir,
  getR2Credentials,
  getUserDataDir,
  loadGlobalConfig,
  validateUserSlug,
} from "./config";
import type { MediaStoreDriver } from "../../types";

export class MediaPathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MediaPathError";
  }
}

export interface MediaObjectResult {
  buffer: Buffer;
  contentType: string;
  etag: string;
  cacheTier: "ram" | "disk" | "r2";
}

export interface MediaObjectStat {
  etag: string | null;
}

export interface MediaStore {
  readonly driver: MediaStoreDriver;
  getObject(userSlug: string, relPath: string): Promise<MediaObjectResult | null>;
  statObject(userSlug: string, relPath: string): Promise<MediaObjectStat | null>;
  putObject(
    userSlug: string,
    relPath: string,
    body: Buffer,
    contentType?: string
  ): Promise<void>;
  deleteObject(userSlug: string, relPath: string): Promise<void>;
  exists(userSlug: string, relPath: string): Promise<boolean>;
  listPrefix(userSlug: string, prefix: string): Promise<string[]>;
  resolveLocalCachePath(userSlug: string, relPath: string): Promise<string | null>;
  getCacheStats(): { entries: number; bytes: number; maxBytes: number };
}

interface RamCacheEntry {
  buffer: Buffer;
  contentType: string;
  etag: string;
  size: number;
}

const RAM_CACHE_GLOBAL = "__heimdallMediaRamLru";
const STORE_SINGLETON_GLOBAL = "__heimdallMediaStoreSingleton";

export const ALLOWED_MEDIA_PREFIXES = [
  "garments/cards/",
  "garments/cutouts/",
  "garments/staging/",
  "lookbooks/",
  "reference/",
] as const;

export const ALLOWED_MEDIA_EXTENSIONS = new Set([".webp", ".jpg", ".jpeg", ".png"]);

function sanitizeRelPathSegments(relPath: string): string {
  const raw = String(relPath || "").trim();
  if (!raw || raw.includes("\0") || raw.includes("\\") || raw.startsWith("/")) {
    throw new MediaPathError("Invalid media path");
  }
  const parts = raw.split("/").filter((p) => p.length > 0);
  if (parts.length === 0) {
    throw new MediaPathError("Empty media path");
  }
  for (const part of parts) {
    if (part === "." || part === ".." || part.includes("..")) {
      throw new MediaPathError("Path traversal is forbidden");
    }
  }
  return parts.join("/");
}

export function normalizeMediaRelPath(relPath: string): string {
  const norm = sanitizeRelPathSegments(relPath);
  if (!ALLOWED_MEDIA_PREFIXES.some((p) => norm.startsWith(p) && norm.length > p.length)) {
    throw new MediaPathError("Media path prefix is forbidden");
  }
  const ext = path.extname(norm).toLowerCase();
  if (!ALLOWED_MEDIA_EXTENSIONS.has(ext)) {
    throw new MediaPathError("Media file type is forbidden");
  }
  return norm;
}

function normalizePrefixPath(prefix: string): string {
  const raw = String(prefix || "").trim().replace(/^\/+|\/+$/g, "");
  if (!raw) {
    throw new MediaPathError("Media list prefix is required");
  }
  const norm = sanitizeRelPathSegments(raw);
  const allowed = ALLOWED_MEDIA_PREFIXES.some(
    (p) => norm === p.slice(0, -1) || norm.startsWith(p)
  );
  if (!allowed) {
    throw new MediaPathError("Media list prefix is forbidden");
  }
  return norm;
}

export function inferContentType(relPath: string): string {
  const ext = path.extname(relPath).toLowerCase();
  if (ext === ".webp") return "image/webp";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  return "application/octet-stream";
}

export const MAX_IMAGE_UPLOAD_BYTES = 15 * 1024 * 1024;

export function detectImageMagic(buf: Buffer): { ext: "jpg" | "png" | "webp"; mime: string } | null {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: "jpg", mime: "image/jpeg" };
  }
  if (
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: "png", mime: "image/png" };
  }
  if (
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { ext: "webp", mime: "image/webp" };
  }
  return null;
}

export function parseImageDimensions(buf: Buffer): { width: number; height: number } | null {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;

  // PNG: 8-byte signature + IHDR chunk (4 len + 4 "IHDR" + 4 width + 4 height)
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a &&
    buf.subarray(12, 16).toString("ascii") === "IHDR"
  ) {
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // WebP: RIFF <size> WEBP <chunk>
  if (
    buf.length >= 20 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X" && buf.length >= 30) {
      const width = 1 + buf.readUIntLE(24, 3);
      const height = 1 + buf.readUIntLE(27, 3);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === "VP8 " && buf.length >= 30) {
      const frameTag = buf[20];
      if ((frameTag & 1) === 0 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
        const width = buf.readUInt16LE(26) & 0x3fff;
        const height = buf.readUInt16LE(28) & 0x3fff;
        return width > 0 && height > 0 ? { width, height } : null;
      }
      return null;
    }
    if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    return null;
  }

  // JPEG: SOI (0xFF 0xD8) followed by marker segments up to SOF0/SOF1/SOF2
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2;
    while (offset + 1 < buf.length) {
      while (offset < buf.length && buf[offset] !== 0xff) {
        offset += 1;
      }
      while (offset < buf.length && buf[offset] === 0xff) {
        offset += 1;
      }
      if (offset >= buf.length) break;
      const marker = buf[offset];
      offset += 1;

      // Standalone markers (SOI, EOI, TEM, RST0..RST7)
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        continue;
      }
      // SOS marks start of entropy-coded scan data; frame header always precedes SOS
      if (marker === 0xda) break;

      if (offset + 2 > buf.length) break;
      const segLen = buf.readUInt16BE(offset);
      if (segLen < 2 || offset + segLen > buf.length) break;

      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        if (segLen < 7) return null;
        const height = buf.readUInt16BE(offset + 3);
        const width = buf.readUInt16BE(offset + 5);
        return width > 0 && height > 0 ? { width, height } : null;
      }
      offset += segLen;
    }
    return null;
  }

  return null;
}

function computeWeakEtag(userSlug: string, size: number, mtimeMs: number): string {
  return `W/"${userSlug}-${size.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`;
}

export class ByteCappedLruCache {
  private readonly map = new Map<string, RamCacheEntry>();
  private totalBytes = 0;
  private maxBytes: number;

  constructor(maxBytes = 128 * 1024 * 1024) {
    this.maxBytes = Math.max(1024 * 1024, maxBytes);
  }

  setMaxBytes(nextMaxBytes: number): void {
    this.maxBytes = Math.max(1024 * 1024, nextMaxBytes);
    this.evictToFit(0);
  }

  private evictToFit(incomingSize: number): void {
    while (this.totalBytes + incomingSize > this.maxBytes && this.map.size > 0) {
      const oldestKey = this.map.keys().next().value;
      if (!oldestKey) break;
      const old = this.map.get(oldestKey);
      this.map.delete(oldestKey);
      if (old) this.totalBytes -= old.size;
    }
  }

  get(key: string): RamCacheEntry | null {
    const item = this.map.get(key);
    if (!item) return null;
    // Refresh recency
    this.map.delete(key);
    this.map.set(key, item);
    return item;
  }

  set(key: string, entry: Omit<RamCacheEntry, "size">): void {
    const size = entry.buffer.byteLength;
    const prev = this.map.get(key);
    if (prev) {
      this.map.delete(key);
      this.totalBytes -= prev.size;
    }
    if (size > this.maxBytes) {
      return;
    }
    this.evictToFit(size);
    this.map.set(key, { ...entry, size });
    this.totalBytes += size;
  }

  delete(key: string): void {
    const prev = this.map.get(key);
    if (prev) {
      this.map.delete(key);
      this.totalBytes -= prev.size;
    }
  }

  clear(): void {
    this.map.clear();
    this.totalBytes = 0;
  }

  getStats(): { entries: number; bytes: number; maxBytes: number } {
    return {
      entries: this.map.size,
      bytes: this.totalBytes,
      maxBytes: this.maxBytes,
    };
  }
}

function getSharedRamCache(maxMb: number): ByteCappedLruCache {
  const g = globalThis as unknown as Record<string, ByteCappedLruCache | undefined>;
  const maxBytes = Math.max(16, maxMb) * 1024 * 1024;
  if (!g[RAM_CACHE_GLOBAL]) {
    g[RAM_CACHE_GLOBAL] = new ByteCappedLruCache(maxBytes);
  } else {
    g[RAM_CACHE_GLOBAL]!.setMaxBytes(maxBytes);
  }
  return g[RAM_CACHE_GLOBAL]!;
}

function resolveScopedPath(baseDir: string, normalizedRelPath: string): string {
  const root = path.resolve(baseDir);
  const full = path.resolve(root, ...normalizedRelPath.split("/"));
  if (!full.startsWith(root + path.sep)) {
    throw new MediaPathError("Forbidden media path traversal");
  }
  return full;
}

async function atomicWriteFile(filePath: string, data: Buffer): Promise<void> {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${crypto.randomBytes(4).toString("hex")}`;
  try {
    await fsp.writeFile(tmp, data);
    await fsp.rename(tmp, filePath);
  } catch (err) {
    await fsp.unlink(tmp).catch(() => {});
    throw err;
  }
}

function isS3NotFound(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };
  return (
    e.name === "NoSuchKey" ||
    e.name === "NotFound" ||
    e.Code === "NoSuchKey" ||
    e.$metadata?.httpStatusCode === 404
  );
}

export class LocalDiskMediaStore implements MediaStore {
  readonly driver: MediaStoreDriver = "local";
  private readonly cache: ByteCappedLruCache;

  constructor(cache: ByteCappedLruCache) {
    this.cache = cache;
  }

  private resolveTarget(userSlug: string, relPath: string): {
    safeSlug: string;
    normRel: string;
    fullPath: string;
    cacheKey: string;
  } {
    const safeSlug = validateUserSlug(userSlug);
    const normRel = normalizeMediaRelPath(relPath);
    const userRoot = getUserDataDir(safeSlug);
    const fullPath = resolveScopedPath(userRoot, normRel);
    return {
      safeSlug,
      normRel,
      fullPath,
      cacheKey: `${userRoot}::${normRel}`,
    };
  }

  async getObject(userSlug: string, relPath: string): Promise<MediaObjectResult | null> {
    const { safeSlug, fullPath, cacheKey, normRel } = this.resolveTarget(userSlug, relPath);
    let stat;
    try {
      stat = await fsp.stat(fullPath);
      if (!stat.isFile()) return null;
    } catch {
      this.cache.delete(cacheKey);
      return null;
    }

    const etag = computeWeakEtag(safeSlug, stat.size, stat.mtimeMs);
    const ramHit = this.cache.get(cacheKey);
    if (ramHit && ramHit.etag === etag) {
      return {
        buffer: ramHit.buffer,
        contentType: ramHit.contentType,
        etag: ramHit.etag,
        cacheTier: "ram",
      };
    }

    const buffer = await fsp.readFile(fullPath);
    const contentType = inferContentType(normRel);
    this.cache.set(cacheKey, { buffer, contentType, etag });
    return { buffer, contentType, etag, cacheTier: "disk" };
  }

  async putObject(
    userSlug: string,
    relPath: string,
    body: Buffer,
    contentType?: string
  ): Promise<void> {
    const { safeSlug, fullPath, cacheKey, normRel } = this.resolveTarget(userSlug, relPath);
    await atomicWriteFile(fullPath, body);
    const stat = await fsp.stat(fullPath);
    const etag = computeWeakEtag(safeSlug, stat.size, stat.mtimeMs);
    this.cache.set(cacheKey, {
      buffer: body,
      contentType: contentType || inferContentType(normRel),
      etag,
    });
  }

  async deleteObject(userSlug: string, relPath: string): Promise<void> {
    const { fullPath, cacheKey } = this.resolveTarget(userSlug, relPath);
    this.cache.delete(cacheKey);
    try {
      await fsp.unlink(fullPath);
    } catch {
      // ignore missing file
    }
  }

  async statObject(userSlug: string, relPath: string): Promise<MediaObjectStat | null> {
    const { safeSlug, fullPath } = this.resolveTarget(userSlug, relPath);
    try {
      const st = await fsp.stat(fullPath);
      return st.isFile() ? { etag: computeWeakEtag(safeSlug, st.size, st.mtimeMs) } : null;
    } catch {
      return null;
    }
  }

  async exists(userSlug: string, relPath: string): Promise<boolean> {
    return (await this.statObject(userSlug, relPath)) !== null;
  }

  async listPrefix(userSlug: string, prefix: string): Promise<string[]> {
    const safeSlug = validateUserSlug(userSlug);
    const userRoot = getUserDataDir(safeSlug);
    const normPrefix = normalizePrefixPath(prefix);
    const startDir = resolveScopedPath(userRoot, normPrefix);
    if (!fs.existsSync(startDir)) return [];

    const out: string[] = [];
    const walk = async (dir: string) => {
      const entries = await fsp.readdir(dir, { withFileTypes: true });
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          await walk(full);
        } else if (e.isFile()) {
          out.push(path.relative(userRoot, full).replace(/\\/g, "/"));
        }
      }
    };
    await walk(startDir);
    return out.sort();
  }

  async resolveLocalCachePath(userSlug: string, relPath: string): Promise<string | null> {
    const { fullPath } = this.resolveTarget(userSlug, relPath);
    try {
      const st = await fsp.stat(fullPath);
      return st.isFile() ? fullPath : null;
    } catch {
      return null;
    }
  }

  getCacheStats() {
    return this.cache.getStats();
  }
}

export class R2MediaStore implements MediaStore {
  readonly driver: MediaStoreDriver = "r2";
  private readonly s3: S3Client;
  private readonly bucket: string;
  private readonly keyPrefix: string;
  private readonly cache: ByteCappedLruCache;

  constructor(opts: {
    endpoint: string;
    region: string;
    bucket: string;
    prefix?: string;
    accessKeyId: string;
    secretAccessKey: string;
    cache: ByteCappedLruCache;
  }) {
    const rawPrefix = String(opts.prefix || "live").trim();
    if (!/^[a-z0-9_-]+$/.test(rawPrefix)) {
      throw new MediaPathError(`Invalid R2 key prefix: "${rawPrefix}"`);
    }
    this.bucket = opts.bucket;
    this.keyPrefix = rawPrefix;
    this.cache = opts.cache;
    this.s3 = new S3Client({
      region: opts.region || "auto",
      endpoint: opts.endpoint,
      credentials: {
        accessKeyId: opts.accessKeyId,
        secretAccessKey: opts.secretAccessKey,
      },
    });
  }

  private resolveTarget(userSlug: string, relPath: string): {
    safeSlug: string;
    normRel: string;
    r2Key: string;
    diskCachePath: string;
    userMirrorPath: string;
    cacheKey: string;
  } {
    const safeSlug = validateUserSlug(userSlug);
    const normRel = normalizeMediaRelPath(relPath);
    const cacheSubdir = this.keyPrefix === "live" ? safeSlug : `${this.keyPrefix}__${safeSlug}`;
    const cacheRoot = path.join(getMediaCacheRootDir(), cacheSubdir);
    const diskCachePath = resolveScopedPath(cacheRoot, normRel);
    const userDir = getUserDataDir(safeSlug);
    const userMirrorPath = resolveScopedPath(userDir, normRel);
    return {
      safeSlug,
      normRel,
      r2Key: `${this.keyPrefix}/users/${safeSlug}/media/${normRel}`,
      diskCachePath,
      userMirrorPath,
      cacheKey: `${this.bucket}:${this.keyPrefix}:${safeSlug}:${normRel}`,
    };
  }

  async getObject(userSlug: string, relPath: string): Promise<MediaObjectResult | null> {
    const { safeSlug, r2Key, diskCachePath, userMirrorPath, cacheKey, normRel } = this.resolveTarget(
      userSlug,
      relPath
    );

    const ramHit = this.cache.get(cacheKey);
    if (ramHit) {
      return {
        buffer: ramHit.buffer,
        contentType: ramHit.contentType,
        etag: ramHit.etag,
        cacheTier: "ram",
      };
    }

    // Tier-2 disk cache
    try {
      const st = await fsp.stat(diskCachePath);
      if (st.isFile()) {
        const buffer = await fsp.readFile(diskCachePath);
        const contentType = inferContentType(normRel);
        const etag = computeWeakEtag(safeSlug, st.size, st.mtimeMs);
        this.cache.set(cacheKey, { buffer, contentType, etag });
        return { buffer, contentType, etag, cacheTier: "disk" };
      }
    } catch {
      // miss in disk cache
    }

    // Tier-3 private Cloudflare R2
    try {
      const res = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: r2Key }));
      if (res.Body) {
        const bytes = await res.Body.transformToByteArray();
        const buffer = Buffer.from(bytes);
        const contentType = res.ContentType || inferContentType(normRel);
        await atomicWriteFile(diskCachePath, buffer);
        const st = await fsp.stat(diskCachePath);
        const etag = computeWeakEtag(safeSlug, st.size, st.mtimeMs);
        this.cache.set(cacheKey, { buffer, contentType, etag });
        return { buffer, contentType, etag, cacheTier: "r2" };
      }
    } catch (err) {
      if (!isS3NotFound(err)) {
        // Check local tenant directory fallback before surfacing error
        try {
          const st = await fsp.stat(userMirrorPath);
          if (st.isFile()) {
            const buffer = await fsp.readFile(userMirrorPath);
            const contentType = inferContentType(normRel);
            const etag = computeWeakEtag(safeSlug, st.size, st.mtimeMs);
            this.cache.set(cacheKey, { buffer, contentType, etag });
            return { buffer, contentType, etag, cacheTier: "disk" };
          }
        } catch {
          // fall through
        }
        throw err;
      }
    }

    // Safety fallback for local tenant drops not yet mirrored
    try {
      const st = await fsp.stat(userMirrorPath);
      if (st.isFile()) {
        const buffer = await fsp.readFile(userMirrorPath);
        const contentType = inferContentType(normRel);
        const etag = computeWeakEtag(safeSlug, st.size, st.mtimeMs);
        await atomicWriteFile(diskCachePath, buffer);
        this.cache.set(cacheKey, { buffer, contentType, etag });
        return { buffer, contentType, etag, cacheTier: "disk" };
      }
    } catch {
      // not found anywhere
    }

    return null;
  }

  async putObject(
    userSlug: string,
    relPath: string,
    body: Buffer,
    contentType?: string
  ): Promise<void> {
    const { safeSlug, r2Key, diskCachePath, userMirrorPath, cacheKey, normRel } = this.resolveTarget(
      userSlug,
      relPath
    );
    const resolvedType = contentType || inferContentType(normRel);

    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: r2Key,
        Body: body,
        ContentType: resolvedType,
        CacheControl: "private, max-age=604800",
      })
    );

    await atomicWriteFile(diskCachePath, body);
    await fsp.unlink(userMirrorPath).catch(() => {});
    const st = await fsp.stat(diskCachePath);
    const etag = computeWeakEtag(safeSlug, st.size, st.mtimeMs);
    this.cache.set(cacheKey, { buffer: body, contentType: resolvedType, etag });
  }

  async deleteObject(userSlug: string, relPath: string): Promise<void> {
    const { r2Key, diskCachePath, userMirrorPath, cacheKey } = this.resolveTarget(userSlug, relPath);
    this.cache.delete(cacheKey);
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: r2Key }));
    for (const p of [diskCachePath, userMirrorPath]) {
      try {
        await fsp.unlink(p);
      } catch {
        // ignore missing local cache/mirror file
      }
    }
  }

  async statObject(userSlug: string, relPath: string): Promise<MediaObjectStat | null> {
    const { safeSlug, r2Key, diskCachePath, userMirrorPath, cacheKey } = this.resolveTarget(
      userSlug,
      relPath
    );
    const ramHit = this.cache.get(cacheKey);
    if (ramHit) {
      return { etag: ramHit.etag };
    }
    try {
      const st = await fsp.stat(diskCachePath);
      if (st.isFile()) {
        return { etag: computeWeakEtag(safeSlug, st.size, st.mtimeMs) };
      }
    } catch {
      // continue
    }
    try {
      const head = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: r2Key }));
      const rawEtag =
        typeof head?.ETag === "string"
          ? head.ETag
              .trim()
              .replace(/^W\//i, "")
              .replace(/^"+|"+$/g, "")
              .replace(/[^a-zA-Z0-9._-]/g, "")
          : "";
      if (rawEtag) {
        return { etag: `W/"${safeSlug}-${rawEtag}"` };
      }
      if (typeof head?.ContentLength === "number" && head?.LastModified instanceof Date) {
        return {
          etag: computeWeakEtag(safeSlug, head.ContentLength, head.LastModified.getTime()),
        };
      }
      return { etag: null };
    } catch {
      try {
        const st = await fsp.stat(userMirrorPath);
        return st.isFile() ? { etag: computeWeakEtag(safeSlug, st.size, st.mtimeMs) } : null;
      } catch {
        return null;
      }
    }
  }

  async exists(userSlug: string, relPath: string): Promise<boolean> {
    return (await this.statObject(userSlug, relPath)) !== null;
  }

  async listPrefix(userSlug: string, prefix: string): Promise<string[]> {
    const safeSlug = validateUserSlug(userSlug);
    const normPrefix = normalizePrefixPath(prefix);
    const basePrefix = `${this.keyPrefix}/users/${safeSlug}/media/`;
    const fullPrefix = normPrefix ? `${basePrefix}${normPrefix}` : basePrefix;
    const keys: string[] = [];
    let token: string | undefined;

    do {
      const res = await this.s3.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: fullPrefix,
          ContinuationToken: token,
        })
      );
      for (const obj of res.Contents || []) {
        if (obj.Key && obj.Key.startsWith(basePrefix)) {
          keys.push(obj.Key.slice(basePrefix.length));
        }
      }
      token = res.IsTruncated ? res.NextContinuationToken : undefined;
    } while (token);

    return keys.sort();
  }

  async resolveLocalCachePath(userSlug: string, relPath: string): Promise<string | null> {
    const { diskCachePath, userMirrorPath } = this.resolveTarget(userSlug, relPath);
    try {
      if ((await fsp.stat(diskCachePath)).isFile()) {
        return diskCachePath;
      }
    } catch {
      // hydrate from R2 or local mirror
    }
    const obj = await this.getObject(userSlug, relPath);
    if (!obj) return null;
    try {
      if ((await fsp.stat(diskCachePath)).isFile()) return diskCachePath;
    } catch {
      // fall through
    }
    try {
      if ((await fsp.stat(userMirrorPath)).isFile()) return userMirrorPath;
    } catch {
      // fall through
    }
    return null;
  }

  getCacheStats() {
    return this.cache.getStats();
  }
}

export function resetMediaStoreForTests(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  delete g[STORE_SINGLETON_GLOBAL];
  const cache = g[RAM_CACHE_GLOBAL] as ByteCappedLruCache | undefined;
  cache?.clear();
}

export function getMediaStore(): MediaStore {
  const globalCfg = loadGlobalConfig();
  const ramCache = getSharedRamCache(globalCfg.mediaStore.ramCacheMaxMb || 128);
  const driver: MediaStoreDriver = globalCfg.mediaStore.driver;

  const g = globalThis as unknown as Record<
    string,
    { key: string; store: MediaStore } | undefined
  >;

  if (driver === "local") {
    const cacheKey = `local:${globalCfg.mediaStore.ramCacheMaxMb}`;
    const existing = g[STORE_SINGLETON_GLOBAL];
    if (existing && existing.key === cacheKey) return existing.store;
    const store = new LocalDiskMediaStore(ramCache);
    g[STORE_SINGLETON_GLOBAL] = { key: cacheKey, store };
    return store;
  }

  const creds = getR2Credentials();
  if (!creds) {
    throw new Error(
      "R2MediaStore is active, but R2 credentials (r2AccessKeyId, r2SecretAccessKey, r2Endpoint) are missing in ./data/system/secrets.local.json"
    );
  }
  const r2Prefix = globalCfg.mediaStore.r2Prefix || "live";
  const secretSig = crypto
    .createHash("sha256")
    .update(creds.secretAccessKey)
    .digest("hex")
    .slice(0, 12);
  const cacheKey = `r2:${creds.bucket}:${r2Prefix}:${creds.region}:${creds.endpoint}:${creds.accessKeyId}:${secretSig}:${globalCfg.mediaStore.ramCacheMaxMb}`;
  const existing = g[STORE_SINGLETON_GLOBAL];
  if (existing && existing.key === cacheKey) return existing.store;
  const store = new R2MediaStore({
    ...creds,
    prefix: r2Prefix,
    cache: ramCache,
  });
  g[STORE_SINGLETON_GLOBAL] = { key: cacheKey, store };
  return store;
}
