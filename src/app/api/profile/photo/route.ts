import { NextRequest, NextResponse } from "next/server";
import { requireAuthUser } from "@/lib/core/auth";
import { loadConfig, saveConfig } from "@/lib/core/config";
import { createTraceId, logError, logInfo, sanitizeTraceId } from "@/lib/observability/logger";
import { detectImageMagic, getMediaStore, MAX_IMAGE_UPLOAD_BYTES } from "@/lib/core/media-store";
import { buildTenantMediaUrl } from "@/shared/media-url";
import { runWithTenant } from "@/lib/core/tenant-context";

const REF_EXTENSIONS = ["jpg", "png", "webp"] as const;

export async function POST(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    const started = Date.now();
    const traceId = sanitizeTraceId(req.headers.get("x-heimdall-trace-id")) || createTraceId();
    try {
      const form = await req.formData();
      const file = form.get("file") as File | null;
      if (!file) {
        return NextResponse.json({ ok: false, error: "Photo file is required" }, { status: 400 });
      }
      if (file.size > MAX_IMAGE_UPLOAD_BYTES) {
        return NextResponse.json(
          { ok: false, error: "Image exceeds 15 MB upload limit" },
          { status: 413 }
        );
      }

      const buf = Buffer.from(await file.arrayBuffer());
      if (buf.length > MAX_IMAGE_UPLOAD_BYTES) {
        return NextResponse.json(
          { ok: false, error: "Image exceeds 15 MB upload limit" },
          { status: 413 }
        );
      }
      const detected = detectImageMagic(buf);
      if (!detected) {
        return NextResponse.json(
          { ok: false, error: "Unsupported image format (must be valid JPEG, PNG, or WebP)" },
          { status: 400 }
        );
      }

      const relPath = `reference/profile_ref.${detected.ext}`;
      const store = getMediaStore();
      await store.putObject(auth.user.slug, relPath, buf, detected.mime);

      // Remove any previous reference photo under another extension so stale refs never linger
      for (const ext of REF_EXTENSIONS) {
        if (ext === detected.ext) continue;
        try {
          await store.deleteObject(auth.user.slug, `reference/profile_ref.${ext}`);
        } catch {
          // best-effort cleanup
        }
      }

      const currentCfg = loadConfig();
      saveConfig({
        userProfile: {
          ...currentCfg.userProfile,
          referencePhotoPath: relPath,
        },
      });

      const stat = await store.statObject(auth.user.slug, relPath);
      const profileRefUrl = buildTenantMediaUrl(relPath, auth.user.slug, stat?.etag);
      logInfo({
        traceId,
        category: "wardrobe.mutations",
        event: "profile.reference_photo_updated",
        ok: true,
        durationMs: Date.now() - started,
        meta: { relPath, bytes: buf.length, mime: detected.mime },
      });

      return NextResponse.json({
        ok: true,
        profileRefUrl,
        relPath,
        etag: stat?.etag ?? null,
        bytes: buf.length,
        contentType: detected.mime,
      });
    } catch (err) {
      logError({
        traceId,
        category: "wardrobe.mutations",
        event: "profile.reference_photo_failed",
        ok: false,
        durationMs: Date.now() - started,
        error: err instanceof Error ? err.message : "Likeness photo upload failed",
      });
      return NextResponse.json(
        { ok: false, error: err instanceof Error ? err.message : "Upload failed" },
        { status: 500 }
      );
    }
  });
}

export async function DELETE(req: NextRequest) {
  const auth = requireAuthUser(req);
  if (auth.response) return auth.response;

  return runWithTenant(auth.user, async () => {
    const traceId = sanitizeTraceId(req.headers.get("x-heimdall-trace-id")) || createTraceId();
    const store = getMediaStore();
    for (const ext of REF_EXTENSIONS) {
      try {
        await store.deleteObject(auth.user.slug, `reference/profile_ref.${ext}`);
      } catch {
        // best-effort cleanup
      }
    }
    const currentCfg = loadConfig();
    saveConfig({
      userProfile: {
        ...currentCfg.userProfile,
        referencePhotoPath: "",
      },
    });
    logInfo({
      traceId,
      category: "wardrobe.mutations",
      event: "profile.reference_photo_deleted",
      ok: true,
    });
    return NextResponse.json({ ok: true });
  });
}
