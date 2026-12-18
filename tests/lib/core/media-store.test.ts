import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  DEFAULT_GLOBAL_CONFIG,
  saveGlobalConfig,
  saveSystemSecretField,
} from "@/lib/core/config";
import {
  ByteCappedLruCache,
  detectImageMagic,
  getMediaStore,
  inferContentType,
  LocalDiskMediaStore,
  MediaPathError,
  normalizeMediaRelPath,
  parseImageDimensions,
  R2MediaStore,
  resetMediaStoreForTests,
} from "@/lib/core/media-store";
import { appendMediaVersion, buildTenantMediaUrl, etagToMediaVersion, toMediaVersion } from "@/shared/media-url";
import { createTestWorkspace, type TestWorkspace } from "@/../tests/helpers/env";
import { makeMinimalJpeg, makeMinimalPng, makeMinimalWebp } from "@/../tests/helpers/fixtures";

describe("media-store", () => {
  let ws: TestWorkspace;

  beforeEach(() => {
    ws = createTestWorkspace();
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("enforces normalizeMediaRelPath allowlist, inferContentType, and detectImageMagic", () => {
    assert.equal(normalizeMediaRelPath("garments/cards/a.WEBP"), "garments/cards/a.WEBP");
    assert.equal(normalizeMediaRelPath("garments/cutouts/x.png"), "garments/cutouts/x.png");
    assert.equal(normalizeMediaRelPath("garments/staging/job1/item.JPG"), "garments/staging/job1/item.JPG");
    assert.equal(normalizeMediaRelPath("lookbooks/bake_1234.jpeg"), "lookbooks/bake_1234.jpeg");
    assert.equal(normalizeMediaRelPath("reference/profile_ref.jpg"), "reference/profile_ref.jpg");

    for (const bad of [
      "",
      "/garments/cards/a.png",
      "garments/cards/",
      "reference/.jpg",
      "garments/cards/a.svg",
      "garments/cards/../a.png",
      "garments/cards/foo..bar.png",
      "garments\\cards\\a.png",
      "garments/cards/a\0.png",
      "secrets.local.json",
      "wardrobe.db",
    ]) {
      assert.throws(() => normalizeMediaRelPath(bad), MediaPathError, `Expected reject for ${bad}`);
    }

    assert.equal(inferContentType("x.webp"), "image/webp");
    assert.equal(inferContentType("x.PNG"), "image/png");
    assert.equal(inferContentType("x.jpg"), "image/jpeg");
    assert.equal(inferContentType("x.jpeg"), "image/jpeg");
    assert.equal(inferContentType("x.bin"), "application/octet-stream");

    assert.deepEqual(detectImageMagic(makeMinimalJpeg()), { ext: "jpg", mime: "image/jpeg" });
    assert.deepEqual(detectImageMagic(makeMinimalPng()), { ext: "png", mime: "image/png" });
    assert.deepEqual(detectImageMagic(makeMinimalWebp()), { ext: "webp", mime: "image/webp" });
    assert.equal(detectImageMagic(Buffer.from("PNG")), null);
    assert.equal(detectImageMagic(Buffer.from("GIF89a00000000")), null);
    assert.equal(detectImageMagic(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'/>")), null);
  });

  it("evicts LRU entries in ByteCappedLruCache and records oversized/empty-key quirks", () => {
    const cache = new ByteCappedLruCache(1024); // floored to 1 MiB
    assert.equal(cache.getStats().maxBytes, 1024 * 1024);

    const buf600k = Buffer.alloc(600 * 1024, 1);
    const buf600k2 = Buffer.alloc(600 * 1024, 2);
    cache.set("k1", { buffer: buf600k, contentType: "image/png", etag: "e1" });
    cache.set("k2", { buffer: buf600k2, contentType: "image/png", etag: "e2" });
    assert.equal(cache.get("k1"), null);
    assert.notEqual(cache.get("k2"), null);

    // Refresh recency and test setMaxBytes + delete + clear
    cache.set("k3", { buffer: Buffer.alloc(300 * 1024, 3), contentType: "image/png", etag: "e3" });
    assert.notEqual(cache.get("k2"), null); // k2 refreshed -> k3 is oldest
    cache.set("k4", { buffer: Buffer.alloc(300 * 1024, 4), contentType: "image/png", etag: "e4" });
    assert.equal(cache.get("k3"), null);
    assert.notEqual(cache.get("k2"), null);

    // Fixed: ByteCappedLruCache.set evicts the stale entry before returning early on oversized buffer
    cache.set("k2", { buffer: Buffer.alloc(2 * 1024 * 1024, 9), contentType: "image/png", etag: "e2-big" });
    assert.equal(cache.get("k2"), null);

    // TODO(bug): evictToFit uses `if (!oldestKey) break;`, so an empty-string key halts eviction.
    cache.clear();
    cache.set("", { buffer: Buffer.alloc(600 * 1024, 1), contentType: "image/png", etag: "empty" });
    cache.set("other", { buffer: Buffer.alloc(600 * 1024, 2), contentType: "image/png", etag: "other" });
    assert.equal(cache.getStats().entries, 2);
    assert.ok(cache.getStats().bytes > cache.getStats().maxBytes);

    cache.delete("other");
    cache.clear();
    assert.equal(cache.getStats().entries, 0);
    assert.equal(cache.getStats().bytes, 0);
  });

  it("supports LocalDiskMediaStore CRUD, RAM/disk tiers, ETag invalidation, and tenant isolation", async () => {
    const store = new LocalDiskMediaStore(new ByteCappedLruCache(16 * 1024 * 1024));
    const png = makeMinimalPng();
    await store.putObject("alice", "garments/cards/shirt.png", png, "image/png");

    const ramHit = await store.getObject("alice", "garments/cards/shirt.png");
    assert.equal(ramHit?.cacheTier, "ram");
    assert.equal(ramHit?.buffer.equals(png), true);

    // Cross-tenant isolation
    assert.equal(await store.getObject("bob", "garments/cards/shirt.png"), null);
    assert.equal(await store.exists("alice", "garments/cards/shirt.png"), true);
    assert.equal(await store.exists("bob", "garments/cards/shirt.png"), false);

    // Disk change refreshes ETag & yields disk tier
    const localPath = await store.resolveLocalCachePath("alice", "garments/cards/shirt.png");
    assert.ok(localPath);
    const updatedPng = Buffer.concat([png, Buffer.from([1, 2, 3, 4])]);
    fs.writeFileSync(localPath!, updatedPng);
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(localPath!, later, later);
    const diskHit = await store.getObject("alice", "garments/cards/shirt.png");
    assert.equal(diskHit?.cacheTier, "disk");
    assert.equal(diskHit?.buffer.length, updatedPng.length);

    // TODO(bug): LocalDiskMediaStore.listPrefix returns .tmp.* files and non-image files.
    fs.writeFileSync(path.join(ws.dataDir, "users", "alice", "garments", "cards", "x.png.tmp.1234"), "tmp");
    const listed = await store.listPrefix("alice", "garments/cards");
    assert.deepEqual(listed, ["garments/cards/shirt.png", "garments/cards/x.png.tmp.1234"]);

    await store.deleteObject("alice", "garments/cards/shirt.png");
    assert.equal(await store.exists("alice", "garments/cards/shirt.png"), false);
  });

  it("supports R2MediaStore with mocked S3Client, fallbacks, pagination, and singleton cache invalidation", async () => {
    const cache = new ByteCappedLruCache(16 * 1024 * 1024);
    assert.throws(
      () =>
        new R2MediaStore({
          endpoint: "https://r2.example.com",
          region: "auto",
          bucket: "heimdall",
          prefix: "bad/prefix",
          accessKeyId: "ak",
          secretAccessKey: "sk",
          cache,
        }),
      MediaPathError
    );

    const store = new R2MediaStore({
      endpoint: "https://r2.example.com",
      region: "auto",
      bucket: "heimdall",
      prefix: "uat",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      cache,
    });

    const remoteObjects = new Map<string, { body: Buffer; contentType: string }>();
    const s3Mock = (store as unknown as { s3: { send: (cmd: unknown) => Promise<unknown> } }).s3;
    s3Mock.send = async (cmd: unknown) => {
      const c = cmd as { constructor: { name: string }; input: Record<string, unknown> };
      const name = c.constructor.name;
      if (name === "PutObjectCommand") {
        remoteObjects.set(String(c.input.Key), {
          body: Buffer.from(c.input.Body as Buffer),
          contentType: String(c.input.ContentType || "application/octet-stream"),
        });
        return {};
      }
      if (name === "GetObjectCommand") {
        const hit = remoteObjects.get(String(c.input.Key));
        if (!hit) {
          const err = new Error("NoSuchKey") as Error & { name: string };
          err.name = "NoSuchKey";
          throw err;
        }
        return {
          ContentType: hit.contentType,
          Body: { transformToByteArray: async () => new Uint8Array(hit.body) },
        };
      }
      if (name === "HeadObjectCommand") {
        if (!remoteObjects.has(String(c.input.Key))) {
          const err = new Error("NotFound") as Error & { name: string };
          err.name = "NotFound";
          throw err;
        }
        return {};
      }
      if (name === "DeleteObjectCommand") {
        remoteObjects.delete(String(c.input.Key));
        return {};
      }
      if (name === "ListObjectsV2Command") {
        const pfx = String(c.input.Prefix || "");
        const all = [...remoteObjects.keys()].filter((k) => k.startsWith(pfx)).sort();
        const cont = c.input.ContinuationToken as string | undefined;
        if (!cont && all.length > 1) {
          return { Contents: [{ Key: all[0] }], IsTruncated: true, NextContinuationToken: "p2" };
        }
        return {
          Contents: (cont ? all.slice(1) : all).map((k) => ({ Key: k })),
          IsTruncated: false,
        };
      }
      throw new Error(`Unexpected command ${name}`);
    };

    const webp = makeMinimalWebp();
    await store.putObject("alice", "lookbooks/a.webp", webp, "image/webp");
    assert.equal(remoteObjects.has("uat/users/alice/media/lookbooks/a.webp"), true);

    // Clear RAM cache -> hits disk cache
    cache.clear();
    assert.equal((await store.getObject("alice", "lookbooks/a.webp"))?.cacheTier, "disk");

    // Delete disk cache + clear RAM -> hits R2 and repopulates disk
    const diskPath = await store.resolveLocalCachePath("alice", "lookbooks/a.webp");
    assert.ok(diskPath);
    fs.unlinkSync(diskPath!);
    cache.clear();
    assert.equal((await store.getObject("alice", "lookbooks/a.webp"))?.cacheTier, "r2");

    // TODO(bug): resolveLocalCachePath returns null when RAM hits after disk cache file was deleted.
    fs.unlinkSync(diskPath!);
    assert.equal(await store.resolveLocalCachePath("alice", "lookbooks/a.webp"), null);

    // Paginated listPrefix + TODO(bug): missing trailing slash lets prefix 'lookbooks/a' match 'lookbooks/ab.webp'.
    await store.putObject("alice", "lookbooks/ab.webp", webp, "image/webp");
    assert.deepEqual(await store.listPrefix("alice", "lookbooks/a"), [
      "lookbooks/a.webp",
      "lookbooks/ab.webp",
    ]);

    // Local mirror fallback when R2 returns non-404 error or 404
    const mirrorFile = path.join(ws.dataDir, "users", "alice", "reference", "profile_ref.png");
    fs.mkdirSync(path.dirname(mirrorFile), { recursive: true });
    fs.writeFileSync(mirrorFile, makeMinimalPng());
    assert.equal((await store.getObject("alice", "reference/profile_ref.png"))?.cacheTier, "disk");
    assert.equal(await store.exists("alice", "lookbooks/a.webp"), true);

    await store.deleteObject("alice", "lookbooks/a.webp");
    assert.equal(remoteObjects.has("uat/users/alice/media/lookbooks/a.webp"), false);

    // putObject overwrite on R2MediaStore unlinks stale userMirrorPath and updates both RAM + disk cache
    const mirrorLookbook = path.join(ws.dataDir, "users", "alice", "lookbooks", "regen.webp");
    fs.mkdirSync(path.dirname(mirrorLookbook), { recursive: true });
    fs.writeFileSync(mirrorLookbook, Buffer.from("STALE_MIRROR"));
    const freshWebp = Buffer.concat([webp, Buffer.from("FRESH")]);
    await store.putObject("alice", "lookbooks/regen.webp", freshWebp, "image/webp");
    assert.equal(fs.existsSync(mirrorLookbook), false);
    const ramOverwritten = await store.getObject("alice", "lookbooks/regen.webp");
    assert.equal(ramOverwritten?.cacheTier, "ram");
    assert.equal(ramOverwritten?.buffer.equals(freshWebp), true);
    cache.clear();
    const diskOverwritten = await store.getObject("alice", "lookbooks/regen.webp");
    assert.equal(diskOverwritten?.cacheTier, "disk");
    assert.equal(diskOverwritten?.buffer.equals(freshWebp), true);

    await store.deleteObject("alice", "lookbooks/regen.webp");
    assert.equal(await store.getObject("alice", "lookbooks/regen.webp"), null);

    // getMediaStore singleton checks
    assert.equal(getMediaStore().driver, "local");
    saveGlobalConfig({ mediaStore: { ...DEFAULT_GLOBAL_CONFIG.mediaStore, driver: "r2" } });
    assert.throws(() => getMediaStore(), /R2 credentials/);
    saveSystemSecretField("r2AccessKeyId", "ak1");
    saveSystemSecretField("r2SecretAccessKey", "sk1");
    saveSystemSecretField("r2Endpoint", "https://r2.example.com");
    const r2A = getMediaStore();
    assert.equal(r2A.driver, "r2");
    saveSystemSecretField("r2SecretAccessKey", "sk2");
    const r2B = getMediaStore();
    assert.notEqual(r2A, r2B);
    resetMediaStoreForTests();
  });

  it("parses PNG, JPEG, and WebP dimensions and builds client-safe ?v= cache-busting URLs", () => {
    // PNG IHDR (2752 x 1536)
    const pngHdr = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHdr, 0);
    pngHdr.writeUInt32BE(13, 8);
    pngHdr.write("IHDR", 12, "ascii");
    pngHdr.writeUInt32BE(2752, 16);
    pngHdr.writeUInt32BE(1536, 20);
    assert.deepEqual(parseImageDimensions(pngHdr), { width: 2752, height: 1536 });

    // JPEG with APP0 segment before SOF2 (progressive 1080 x 1350)
    const jpegBuf = Buffer.from([
      0xff, 0xd8,
      0xff, 0xe0, 0x00, 0x06, 0x4a, 0x46, 0x49, 0x46,
      0xff, 0xc2, 0x00, 0x0b, 0x08, 0x05, 0x46, 0x04, 0x38, 0x03, 0x01, 0x11, 0x00,
      0xff, 0xd9,
    ]);
    assert.deepEqual(parseImageDimensions(jpegBuf), { width: 1080, height: 1350 });

    // WebP VP8 (lossy 720 x 1280)
    const vp8 = Buffer.alloc(30);
    vp8.write("RIFF", 0, "ascii");
    vp8.write("WEBPVP8 ", 8, "ascii");
    vp8[20] = 0x00;
    vp8[23] = 0x9d;
    vp8[24] = 0x01;
    vp8[25] = 0x2a;
    vp8.writeUInt16LE(720, 26);
    vp8.writeUInt16LE(1280, 28);
    assert.deepEqual(parseImageDimensions(vp8), { width: 720, height: 1280 });

    // WebP VP8L (lossless 640 x 480)
    const vp8l = Buffer.alloc(25);
    vp8l.write("RIFF", 0, "ascii");
    vp8l.write("WEBPVP8L", 8, "ascii");
    vp8l[20] = 0x2f;
    vp8l.writeUInt32LE(((640 - 1) & 0x3fff) | (((480 - 1) & 0x3fff) << 14), 21);
    assert.deepEqual(parseImageDimensions(vp8l), { width: 640, height: 480 });

    // WebP VP8X (extended 2048 x 1152)
    const vp8x = Buffer.alloc(30);
    vp8x.write("RIFF", 0, "ascii");
    vp8x.write("WEBPVP8X", 8, "ascii");
    vp8x.writeUIntLE(2048 - 1, 24, 3);
    vp8x.writeUIntLE(1152 - 1, 27, 3);
    assert.deepEqual(parseImageDimensions(vp8x), { width: 2048, height: 1152 });

    // Corrupt / truncated headers return null
    assert.equal(parseImageDimensions(Buffer.alloc(4)), null);
    assert.equal(parseImageDimensions(Buffer.from("NOT_AN_IMAGE_123456")), null);
    assert.equal(parseImageDimensions(makeMinimalJpeg()), null);
    const zeroPng = Buffer.from(pngHdr);
    zeroPng.writeUInt32BE(0, 16);
    assert.equal(parseImageDimensions(zeroPng), null);

    // media-url helpers
    assert.equal(toMediaVersion(null), null);
    assert.equal(toMediaVersion("not-a-date"), null);
    const ver = toMediaVersion("2026-12-17T12:00:00.000Z");
    assert.equal(ver, String(Date.parse("2026-12-17T12:00:00.000Z")));
    assert.equal(appendMediaVersion(null, ver), null);
    assert.equal(appendMediaVersion("/api/media/lookbooks/a.webp", null), "/api/media/lookbooks/a.webp");
    assert.equal(
      appendMediaVersion("/api/media/lookbooks/a.webp", ver),
      `/api/media/lookbooks/a.webp?v=${ver}`
    );
    assert.equal(
      appendMediaVersion("/api/media/lookbooks/a.webp?foo=1", ver),
      `/api/media/lookbooks/a.webp?foo=1&v=${ver}`
    );
    assert.equal(
      appendMediaVersion("/api/media/lookbooks/a.webp?v=999", ver),
      "/api/media/lookbooks/a.webp?v=999"
    );

    assert.equal(etagToMediaVersion(null), null);
    assert.equal(etagToMediaVersion('W/""'), null);
    assert.equal(etagToMediaVersion('W/"alice-1a-2b"'), "alice-1a-2b");
    assert.equal(etagToMediaVersion('w/"StrongEtag99"'), "StrongEtag99");
    assert.equal(etagToMediaVersion('"quoted-etag"'), "quoted-etag");
    assert.equal(
      buildTenantMediaUrl("/reference/profile_ref.png", "Alice", 'W/"alice-1a-2b"'),
      "/api/media/reference/profile_ref.png?u=alice&v=alice-1a-2b"
    );
    assert.equal(
      buildTenantMediaUrl("reference/profile_ref.jpg", "boss", null),
      "/api/media/reference/profile_ref.jpg?u=boss"
    );
  });

  it("scopes ETags by tenant slug and supports statObject across LocalDiskMediaStore and R2MediaStore", async () => {
    const png = makeMinimalPng();
    const localStoreA = new LocalDiskMediaStore(new ByteCappedLruCache(16 * 1024 * 1024));
    await localStoreA.putObject("alice", "reference/profile_ref.png", png, "image/png");
    await localStoreA.putObject("bob", "reference/profile_ref.png", png, "image/png");

    const alicePath = await localStoreA.resolveLocalCachePath("alice", "reference/profile_ref.png");
    const bobPath = await localStoreA.resolveLocalCachePath("bob", "reference/profile_ref.png");
    assert.ok(alicePath && bobPath);
    const sharedDate = new Date(Date.now() - 10_000);
    fs.utimesSync(alicePath!, sharedDate, sharedDate);
    fs.utimesSync(bobPath!, sharedDate, sharedDate);

    // Fresh cache reads both files from disk with identical size + mtimeMs
    const localStoreB = new LocalDiskMediaStore(new ByteCappedLruCache(16 * 1024 * 1024));
    const aliceStat = await localStoreB.statObject("alice", "reference/profile_ref.png");
    const bobStat = await localStoreB.statObject("bob", "reference/profile_ref.png");
    const aliceObj = await localStoreB.getObject("alice", "reference/profile_ref.png");
    const bobObj = await localStoreB.getObject("bob", "reference/profile_ref.png");
    assert.ok(aliceStat?.etag && bobStat?.etag);
    assert.equal(aliceStat!.etag, aliceObj!.etag);
    assert.equal(bobStat!.etag, bobObj!.etag);
    assert.ok(aliceStat!.etag.startsWith('W/"alice-'));
    assert.ok(bobStat!.etag.startsWith('W/"bob-'));
    assert.notEqual(aliceStat!.etag, bobStat!.etag);
    assert.equal(await localStoreB.statObject("alice", "reference/missing.png"), null);

    // R2MediaStore.statObject across RAM, disk cache, HeadObjectCommand variants, and local mirror fallback
    const r2Cache = new ByteCappedLruCache(16 * 1024 * 1024);
    const r2Store = new R2MediaStore({
      endpoint: "https://r2.example.com",
      region: "auto",
      bucket: "heimdall",
      prefix: "uat",
      accessKeyId: "ak",
      secretAccessKey: "sk",
      cache: r2Cache,
    });
    const headResponses = new Map<string, Record<string, unknown>>();
    const s3Mock = (r2Store as unknown as { s3: { send: (cmd: unknown) => Promise<unknown> } }).s3;
    s3Mock.send = async (cmd: unknown) => {
      const c = cmd as { constructor: { name: string }; input: Record<string, unknown> };
      const name = c.constructor.name;
      if (name === "PutObjectCommand") return {};
      if (name === "HeadObjectCommand") {
        const key = String(c.input.Key);
        if (!headResponses.has(key)) {
          const err = new Error("NotFound") as Error & { name: string };
          err.name = "NotFound";
          throw err;
        }
        return headResponses.get(key)!;
      }
      throw new Error(`Unexpected command ${name}`);
    };

    await r2Store.putObject("alice", "reference/profile_ref.png", png, "image/png");
    const ramStat = await r2Store.statObject("alice", "reference/profile_ref.png");
    assert.ok(ramStat?.etag?.startsWith('W/"alice-'));

    // RAM evicted -> falls back to disk cache
    r2Cache.clear();
    const diskStat = await r2Store.statObject("alice", "reference/profile_ref.png");
    assert.ok(diskStat?.etag?.startsWith('W/"alice-'));

    // Disk cache removed -> falls back to HeadObjectCommand
    const diskCacheFile = await r2Store.resolveLocalCachePath("alice", "reference/profile_ref.png");
    assert.ok(diskCacheFile);
    fs.unlinkSync(diskCacheFile!);
    r2Cache.clear();

    const r2Key = "uat/users/alice/media/reference/profile_ref.png";
    headResponses.set(r2Key, { ETag: '"abc123etag"' });
    assert.deepEqual(await r2Store.statObject("alice", "reference/profile_ref.png"), {
      etag: 'W/"alice-abc123etag"',
    });

    const lastModified = new Date("2026-12-17T12:00:00.000Z");
    headResponses.set(r2Key, { ContentLength: png.length, LastModified: lastModified });
    const metaStat = await r2Store.statObject("alice", "reference/profile_ref.png");
    assert.equal(
      metaStat?.etag,
      `W/"alice-${png.length.toString(16)}-${Math.floor(lastModified.getTime()).toString(16)}"`
    );

    headResponses.set(r2Key, {});
    assert.deepEqual(await r2Store.statObject("alice", "reference/profile_ref.png"), { etag: null });
    assert.equal(await r2Store.exists("alice", "reference/profile_ref.png"), true);

    // Not in R2 -> falls back to local mirror or returns null when absent everywhere
    headResponses.delete(r2Key);
    assert.equal(await r2Store.statObject("alice", "reference/profile_ref.png"), null);

    const mirrorPath = path.join(ws.dataDir, "users", "alice", "reference", "profile_ref.png");
    fs.mkdirSync(path.dirname(mirrorPath), { recursive: true });
    fs.writeFileSync(mirrorPath, png);
    const mirrorStat = await r2Store.statObject("alice", "reference/profile_ref.png");
    assert.ok(mirrorStat?.etag?.startsWith('W/"alice-'));
    assert.equal(await r2Store.statObject("alice", "reference/missing.png"), null);
  });
});
