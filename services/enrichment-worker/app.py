"""FastAPI entrypoint for the Heimdall CPU-only enrichment worker sidecar."""

from __future__ import annotations

import base64
from typing import Any, Literal, Optional

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse

from pipeline import (
    MAX_BATCH_ITEMS,
    MAX_ZIP_ENTRY_BYTES,
    OnnxSessionManager,
    build_contact_sheets,
    compose_triptych_recipe,
    extract_zip_images,
    segment_and_extract_oklch,
    slice_triptych_bytes,
)

app = FastAPI(title="Heimdall Enrichment Worker", version="1.0.0")
onnx_manager = OnnxSessionManager()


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
) -> JSONResponse:
    if max_items < 1 or max_items > MAX_BATCH_ITEMS:
        raise HTTPException(status_code=400, detail=f"max_items must be 1..{MAX_BATCH_ITEMS}")
    if max_edge < 320 or max_edge > 2048:
        raise HTTPException(status_code=400, detail="max_edge must be 320..2048")

    try:
        raw_items: list[tuple[str, bytes]] = []
        if zip_file is not None:
            zbytes = await zip_file.read()
            raw_items = extract_zip_images(zbytes, max_items=max_items)
        elif files:
            for up in files:
                data = await up.read()
                if len(data) > MAX_ZIP_ENTRY_BYTES:
                    raise ValueError(f"File '{up.filename}' exceeds 15 MB limit")
                raw_items.append((up.filename or "upload.jpg", data))
        else:
            raise HTTPException(status_code=400, detail="Provide zip_file or files[]")

        res = build_contact_sheets(raw_items, max_items=max_items, max_edge=max_edge)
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
        if "application/json" in content_type:
            body = await request.json()
            b64 = str(body.get("imageBase64") or "").strip()
            if not b64:
                raise HTTPException(status_code=400, detail="imageBase64 is required")
            image_bytes = base64.b64decode(b64)
            rotation_cw = int(body.get("rotationCw") or 0)
            raw_method = str(body.get("method") or "auto")
            method = raw_method if raw_method in ("auto", "onnx", "oklab") else "auto"
            max_edge = int(body.get("maxEdge") or 1080)
        else:
            form = await request.form()
            file_obj = form.get("file")
            if file_obj is None or not hasattr(file_obj, "read"):
                raise HTTPException(status_code=400, detail="file upload is required")
            image_bytes = await file_obj.read()  # type: ignore[union-attr]
            rotation_cw = int(str(form.get("rotationCw") or "0"))
            raw_method = str(form.get("method") or "auto")
            method = raw_method if raw_method in ("auto", "onnx", "oklab") else "auto"
            max_edge = int(str(form.get("maxEdge") or "1080"))

        if not image_bytes or len(image_bytes) > MAX_ZIP_ENTRY_BYTES:
            raise HTTPException(status_code=400, detail="Image missing or exceeds 15 MB limit")

        res = segment_and_extract_oklch(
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
        if "application/json" in content_type:
            body = await request.json()
            b64 = str(body.get("imageBase64") or "").strip()
            if not b64:
                raise HTTPException(status_code=400, detail="imageBase64 is required")
            image_bytes = base64.b64decode(b64)
            target_w = int(body.get("targetWidth") or 720)
            target_h = int(body.get("targetHeight") or 1280)
        else:
            form = await request.form()
            file_obj = form.get("file")
            if file_obj is None or not hasattr(file_obj, "read"):
                raise HTTPException(status_code=400, detail="file upload is required")
            image_bytes = await file_obj.read()  # type: ignore[union-attr]
            target_w = int(str(form.get("targetWidth") or "720"))
            target_h = int(str(form.get("targetHeight") or "1280"))

        if not image_bytes:
            raise HTTPException(status_code=400, detail="Image payload is empty")

        res = slice_triptych_bytes(image_bytes, target_width=target_w, target_height=target_h)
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
        if not isinstance(panels, list):
            raise HTTPException(status_code=400, detail="panels array of length 3 is required")
        canvas_w = int(body.get("canvasWidth") or 1920)
        canvas_h = int(body.get("canvasHeight") or 1080)
        res = compose_triptych_recipe(panels, canvas_width=canvas_w, canvas_height=canvas_h)
        return JSONResponse({"ok": True, **res})
    except HTTPException:
        raise
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc
    except Exception as exc:
        raise HTTPException(status_code=400, detail=f"Recipe composition failed: {exc}") from exc
