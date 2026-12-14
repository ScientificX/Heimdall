import fs from "node:fs/promises";
import path from "node:path";
import { NextRequest, NextResponse } from "next/server";
import { getDataDir } from "@/lib/config";
import { logWarn } from "@/lib/logger";

interface CachedMedia {
  buf: Buffer;
  etag: string;
  mime: string;
  mtimeMs: number;
}

const MEDIA_CACHE = new Map<string, CachedMedia>();
const MAX_CACHED_FILES = 360;

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ slug: string[] }> }
) {
  const { slug } = await context.params;
  if (!slug || !slug.length) {
    return new NextResponse("Not found", { status: 404 });
  }

  const dataRoot = path.resolve(getDataDir());
  const requestedPath = path.resolve(dataRoot, ...slug);

  // Prevent directory traversal outside ./data
  if (!requestedPath.startsWith(dataRoot + path.sep)) {
    logWarn({
      category: "http.api",
      event: "media.forbidden",
      ok: false,
      meta: { slug: slug.join("/") },
    });
    return new NextResponse("Forbidden", { status: 403 });
  }

  let stat;
  try {
    stat = await fs.stat(requestedPath);
    if (!stat.isFile()) {
      logWarn({
        category: "http.api",
        event: "media.not_found",
        ok: false,
        meta: { slug: slug.join("/") },
      });
      return new NextResponse("Not found", { status: 404 });
    }
  } catch {
    logWarn({
      category: "http.api",
      event: "media.not_found",
      ok: false,
      meta: { slug: slug.join("/") },
    });
    return new NextResponse("Not found", { status: 404 });
  }

  const etag = `W/"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const ifNoneMatch = req.headers.get("if-none-match");
  if (ifNoneMatch && ifNoneMatch === etag) {
    return new NextResponse(null, {
      status: 304,
      headers: {
        ETag: etag,
        "Cache-Control": "public, max-age=604800, stale-while-revalidate=2592000",
      },
    });
  }

  let cached = MEDIA_CACHE.get(requestedPath);
  if (!cached || cached.mtimeMs !== stat.mtimeMs) {
    const ext = path.extname(requestedPath).toLowerCase();
    const mime =
      ext === ".webp"
        ? "image/webp"
        : ext === ".png"
          ? "image/png"
          : ext === ".jpg" || ext === ".jpeg"
            ? "image/jpeg"
            : "application/octet-stream";

    const buf = await fs.readFile(requestedPath);
    if (MEDIA_CACHE.size >= MAX_CACHED_FILES) {
      const oldestKey = MEDIA_CACHE.keys().next().value;
      if (oldestKey) MEDIA_CACHE.delete(oldestKey);
    }
    cached = { buf, etag, mime, mtimeMs: stat.mtimeMs };
    MEDIA_CACHE.set(requestedPath, cached);
  }

  return new NextResponse(new Uint8Array(cached.buf), {
    status: 200,
    headers: {
      "Content-Type": cached.mime,
      ETag: cached.etag,
      "Cache-Control": "public, max-age=604800, stale-while-revalidate=2592000",
    },
  });
}
