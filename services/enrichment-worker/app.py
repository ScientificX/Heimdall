"""FastAPI entrypoint for the Heimdall CPU-only enrichment worker sidecar."""

from __future__ import annotations

import asyncio
import base64
from typing import Any, Literal, Optional

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse

from worker.config import MAX_BATCH_ITEMS, MAX_ZIP_ENTRY_BYTES, MAX_ZIP_UNCOMPRESSED_BYTES
from worker.imaging import build_contact_sheets, extract_zip_images
from worker.onnx_manager import OnnxSessionManager
from worker.segment import segment_and_extract_oklch
from worker.triptych import compose_triptych_recipe, slice_triptych_bytes

app = FastAPI(title="Heimdall Enrichment Worker", version="1.0.0")
onnx_manager = OnnxSessionManager()
_compute_semaphore_loop: Optional[asyncio.AbstractEventLoop] = None
_compute_semaphore: Optional[asyncio.Semaphore] = None


def _get_compute_semaphore() -> asyncio.Semaphore:
    global _compute_semaphore_loop, _compute_semaphore
    loop = asyncio.get_running_loop()
    if _compute_semaphore is None or _compute_semaphore_loop is not loop:
        _compute_semaphore = asyncio.Semaphore(1)
        _compute_semaphore_loop = loop
    return _compute_semaphore


@app.get("/health")
def health() -> dict[str, Any]:
    return {"ok": True, **onnx_manager.status()}


@app.post("/admin/unload-model")
def unload_model() -> dict[str, Any]:
    unloaded = onnx_manager.unload()
    return {"ok": True, "unloaded": unloaded, **onnx_manager.status()}


@app.post("/normalize-batch")
async def normalize_batch(
    zip_file: Optional[UploadFile] = File(default=None),
    files: Optional[list[UploadFile]] = File(default=None),
    max_items: int = Form(default=MAX_BATCH_ITEMS),
    max_edge: int = Form(default=1080),
    preserve_order: bool = Form(default=False),
    preserveOrder: Optional[bool] = Form(default=None),
) -> JSONResponse:
    if max_items < 1 or max_items > MAX_BATCH_ITEMS:
        raise HTTPException(status_code=400, detail=f"max_items must be 1..{MAX_BATCH_ITEMS}")
    if max_edge < 320 or max_edge > 2048:
        raise HTTPException(status_code=400, detail="max_edge must be 320..2048")

    try:
        raw_items: list[tuple[str, bytes]] = []
        zip_box: list[bytes] = []
        if zip_file is not None:
            zip_box.append(await zip_file.read(200 * 1024 * 1024 + 1))
        elif files:
            if len(files) > max_items:
                raise ValueError(f"Batch exceeds maximum of {max_items} images")
            total_bytes = 0
            for up in files:
                data = await up.read(MAX_ZIP_ENTRY_BYTES + 1)
                if len(data) > MAX_ZIP_ENTRY_BYTES:
                    raise ValueError(f"File '{up.filename}' exceeds 15 MB limit")
                total_bytes += len(data)
                if total_bytes > MAX_ZIP_UNCOMPRESSED_BYTES:
                    raise ValueError("Batch exceeds 300 MB total upload limit")
                raw_items.append((up.filename or "upload.jpg", data))
        else:
            raise HTTPException(status_code=400, detail="Provide zip_file or files[]")

        effective_preserve = preserve_order if preserveOrder is None else preserveOrder

        def _run_normalize() -> dict[str, Any]:
            if zip_box:
                zbytes = zip_box.pop()
                items_in = extract_zip_images(zbytes, max_items=max_items)
                del zbytes
            else:
                items_in = raw_items
            return build_contact_sheets(
                items_in,
                max_items=max_items,
                max_edge=max_edge,
                preserve_order=effective_preserve,
            )

        async with _get_compute_semaphore():
            res = await asyncio.to_thread(_run_normalize)
        return JSONResponse({"ok": True, **res})
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/segment-and-oklch")
async def segment_and_oklch_endpoint(request: Request) -> JSONResponse:
    content_type = request.headers.get("content-type", "")
    rotation_cw = 0
    method: Literal["auto", "onnx", "oklab"] = "auto"
    max_edge = 1080
    image_bytes: Optional[bytes] = None

    try:
        if "application/json" in content_type.lower():
            body = await request.json()
            if not isinstance(body, dict):
                raise HTTPException(status_code=400, detail="JSON object body is required")
            b64 = str(body.get("imageBase64") or "").strip()
            if not b64:
                raise HTTPException(status_code=400, detail="imageBase64 is required")
            if len(b64) > (MAX_ZIP_ENTRY_BYTES * 4) // 3 + 4:
                raise HTTPException(status_code=400, detail="Image missing or exceeds 15 MB limit")
            image_bytes = base64.b64decode(b64)
            raw_rot = body.get("rotationCw")
            rotation_cw = int(raw_rot) if raw_rot is not None else 0
            raw_method = str(body.get("method") or "auto")
            method = raw_method if raw_method in ("auto", "onnx", "oklab") else "auto"
            raw_max_edge = body.get("maxEdge")
            max_edge = int(raw_max_edge) if raw_max_edge is not None else 1080
        else:
            form = await request.form()
            try:
                file_obj = form.get("file")
                if file_obj is None or not hasattr(file_obj, "read"):
                    raise HTTPException(status_code=400, detail="file upload is required")
                image_bytes = await file_obj.read(MAX_ZIP_ENTRY_BYTES + 1)  # type: ignore[union-attr]
                raw_rot = form.get("rotationCw")
                rotation_cw = int(str(raw_rot)) if raw_rot not in (None, "") else 0
                raw_method = str(form.get("method") or "auto")
                method = raw_method if raw_method in ("auto", "onnx", "oklab") else "auto"
                raw_max_edge = form.get("maxEdge")
                max_edge = int(str(raw_max_edge)) if raw_max_edge not in (None, "") else 1080
            finally:
                await form.close()

        if max_edge < 320 or max_edge > 2048:
            raise HTTPException(status_code=400, detail="maxEdge must be 320..2048")
        if not image_bytes or len(image_bytes) > MAX_ZIP_ENTRY_BYTES:
            raise HTTPException(status_code=400, detail="Image missing or exceeds 15 MB limit")

        async with _get_compute_semaphore():
            res = await asyncio.to_thread(
                segment_and_extract_oklch,
                image_bytes=image_bytes,
                onnx_manager=onnx_manager,
                rotation_cw=rotation_cw,
                method=method,
                max_edge=max_edge,
            )
        return JSONResponse({"ok": True, **res})
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Segmentation failed: {exc}") from exc


@app.post("/slice-triptych")
async def slice_triptych_endpoint(request: Request) -> JSONResponse:
    content_type = request.headers.get("content-type", "")
    target_w = 720
    target_h = 1280
    image_bytes: Optional[bytes] = None

    try:
        if "application/json" in content_type.lower():
            body = await request.json()
            if not isinstance(body, dict):
                raise HTTPException(status_code=400, detail="JSON object body is required")
            b64 = str(body.get("imageBase64") or "").strip()
            if not b64:
                raise HTTPException(status_code=400, detail="imageBase64 is required")
            if len(b64) > (MAX_ZIP_ENTRY_BYTES * 4) // 3 + 4:
                raise HTTPException(status_code=400, detail="Image missing or exceeds 15 MB limit")
            image_bytes = base64.b64decode(b64)
            raw_w = body.get("targetWidth")
            raw_h = body.get("targetHeight")
            target_w = int(raw_w) if raw_w is not None else 720
            target_h = int(raw_h) if raw_h is not None else 1280
        else:
            form = await request.form()
            try:
                file_obj = form.get("file")
                if file_obj is None or not hasattr(file_obj, "read"):
                    raise HTTPException(status_code=400, detail="file upload is required")
                image_bytes = await file_obj.read(MAX_ZIP_ENTRY_BYTES + 1)  # type: ignore[union-attr]
                raw_w = form.get("targetWidth")
                raw_h = form.get("targetHeight")
                target_w = int(str(raw_w)) if raw_w not in (None, "") else 720
                target_h = int(str(raw_h)) if raw_h not in (None, "") else 1280
            finally:
                await form.close()

        if target_w < 120 or target_w > 2160 or target_h < 120 or target_h > 3840:
            raise HTTPException(
                status_code=400,
                detail="targetWidth (120..2160) and targetHeight (120..3840) out of range",
            )
        if not image_bytes or len(image_bytes) > MAX_ZIP_ENTRY_BYTES:
            raise HTTPException(status_code=400, detail="Image missing or exceeds 15 MB limit")

        async with _get_compute_semaphore():
            res = await asyncio.to_thread(
                slice_triptych_bytes,
                image_bytes,
                target_width=target_w,
                target_height=target_h,
            )
        return JSONResponse({"ok": True, **res})
    except HTTPException:
        raise
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc


@app.post("/compose-triptych-recipe")
async def compose_triptych_recipe_endpoint(request: Request) -> JSONResponse:
    try:
        body = await request.json()
        panels = body.get("panels")
        if not isinstance(panels, list) or len(panels) not in (1, 3):
            raise HTTPException(status_code=400, detail="panels array of length 1 or 3 is required")
        canvas_w = int(body.get("canvasWidth") or 1920)
        canvas_h = int(body.get("canvasHeight") or 1080)
        async with _get_compute_semaphore():
            res = await asyncio.to_thread(
                compose_triptych_recipe,
                panels,
                canvas_width=canvas_w,
                canvas_height=canvas_h,
            )
        return JSONResponse({"ok": True, **res})
    except HTTPException:
        raise
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Recipe composition failed: {exc}") from exc
