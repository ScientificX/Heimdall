import { NextRequest, NextResponse } from "next/server";
import { requireAuthUser } from "@/lib/core/auth";
import { logWarn } from "@/lib/observability/logger";
import { getMediaStore, MediaPathError, normalizeMediaRelPath } from "@/lib/core/media-store";
import { runWithTenant } from "@/lib/core/tenant-context";

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ slug: string[] }> }
) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    const requestedTenant = req.nextUrl.searchParams.get("u")?.trim().toLowerCase();
    if (requestedTenant && requestedTenant !== auth.user.slug) {
      return new NextResponse("Not found", {
        status: 404,
        headers: {
          "Cache-Control": "no-store",
          Vary: "Cookie",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    const { slug } = await context.params;
    if (!slug || !slug.length) {
      return new NextResponse("Not found", { status: 404 });
    }

    let relPath: string;
    try {
      relPath = normalizeMediaRelPath(slug.join("/"));
    } catch (err) {
      logWarn({
        category: "http.api",
        event: "media.forbidden",
        ok: false,
        error: err instanceof Error ? err.message : "Forbidden path",
        meta: { slug: slug.join("/") },
      });
      return new NextResponse(
        err instanceof MediaPathError ? "Forbidden" : "Not found",
        { status: 403 }
      );
    }

    let obj;
    try {
      const store = getMediaStore();
      obj = await store.getObject(auth.user.slug, relPath);
    } catch (err) {
      logWarn({
        category: "http.api",
        event: "media.store_error",
        ok: false,
        error: err instanceof Error ? err.message : "Media read failed",
        meta: { relPath },
      });
      return new NextResponse("Media storage error", { status: 502 });
    }

    if (!obj) {
      logWarn({
        category: "http.api",
        event: "media.not_found",
        ok: false,
        meta: { relPath },
      });
      return new NextResponse("Not found", { status: 404 });
    }

    const cacheControl = relPath.startsWith("reference/")
      ? "private, no-cache"
      : "private, max-age=604800, stale-while-revalidate=2592000";

    const ifNoneMatch = req.headers.get("if-none-match");
    if (ifNoneMatch && ifNoneMatch === obj.etag) {
      return new NextResponse(null, {
        status: 304,
        headers: {
          ETag: obj.etag,
          "Cache-Control": cacheControl,
          Vary: "Cookie",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "sandbox",
        },
      });
    }

    return new NextResponse(new Uint8Array(obj.buffer), {
      status: 200,
      headers: {
        "Content-Type": obj.contentType,
        ETag: obj.etag,
        "Cache-Control": cacheControl,
        Vary: "Cookie",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "sandbox",
      },
    });
  });
}
