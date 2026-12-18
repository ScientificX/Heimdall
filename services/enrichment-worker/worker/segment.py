"""Garment segmentation (ONNX rembg with OKLab fallback) and studio cutout framing."""
from __future__ import annotations

import base64
import io
from typing import Any, Literal

import numpy as np
from PIL import Image, ImageOps
from scipy import ndimage

from .color import extract_oklch_swatches, oklab_border_matte
from .config import STUDIO_HEIGHT, STUDIO_PAD, STUDIO_WIDTH
from .imaging import _encode_webp, _to_opaque_rgb, apply_cw_rotation
from .onnx_manager import OnnxSessionManager


def _harden_onnx_alpha(rgba: Image.Image) -> tuple[Image.Image, bool]:
    """
    Validate and solidify soft ONNX alpha mattes:
    - Rejects ghostly low-confidence predictions on full-bleed close-ups
    - Closes small interior holes on low-contrast garments while keeping crisp feathered edges
    """
    raw_alpha = np.asarray(rgba.split()[3], dtype=np.uint8)
    h, w = raw_alpha.shape
    active = raw_alpha > 32
    active_ratio = float(active.mean())
    if active_ratio <= 0.03 or active_ratio >= 0.96:
        return rgba, False

    mean_active_alpha = float(raw_alpha[active].mean())
    solid_ratio = float((raw_alpha >= 160).mean())
    if mean_active_alpha < 85.0 and solid_ratio < 0.06:
        return rgba, False

    support = raw_alpha >= 48
    filled = ndimage.binary_fill_holes(ndimage.binary_closing(support, iterations=3))
    labeled, num_features = ndimage.label(filled)
    if num_features > 0:
        counts = np.bincount(labeled.ravel())[1:]
        cy0, cy1 = int(h * 0.2), int(h * 0.8)
        cx0, cx1 = int(w * 0.2), int(w * 0.8)
        center_labels = set(np.unique(labeled[cy0:cy1, cx0:cx1]).tolist()) - {0}
        max_area = int(counts.max()) if len(counts) else 0
        keep_labels = {
            lbl
            for lbl in range(1, num_features + 1)
            if (lbl in center_labels and counts[lbl - 1] >= max_area * 0.1)
            or counts[lbl - 1] >= max_area * 0.5
        }
        if keep_labels:
            filled = np.isin(labeled, list(keep_labels))

    interior = ndimage.binary_erosion(filled, iterations=2)
    hardened = np.zeros_like(raw_alpha)
    hardened[interior] = 255
    edge_band = filled & ~interior
    hardened[edge_band] = np.clip(
        np.round(raw_alpha[edge_band].astype(np.float32) * 1.15),
        0,
        255,
    ).astype(np.uint8)

    fg_ratio = float((hardened > 32).mean())
    hard_solid_ratio = float((hardened >= 200).mean())
    if fg_ratio <= 0.03 or fg_ratio >= 0.96 or hard_solid_ratio < 0.03:
        return rgba, False

    out = rgba.copy()
    out.putalpha(Image.fromarray(hardened))
    return out, True


def _frame_studio_cutout(rgba: Image.Image) -> tuple[Image.Image, float]:
    """Crop tight alpha bounding box (+12px pad) and center inside an 800x960 transparent canvas."""
    alpha_arr = np.asarray(rgba.split()[3], dtype=np.uint8)
    fg_ratio = float((alpha_arr > 32).mean())

    if fg_ratio <= 0.03 or fg_ratio >= 0.96:
        return rgba, fg_ratio

    ys, xs = np.where(alpha_arr > 32)
    if len(xs) == 0 or len(ys) == 0:
        return rgba, 0.0

    pad = 12
    x0 = max(0, int(xs.min()) - pad)
    y0 = max(0, int(ys.min()) - pad)
    x1 = min(rgba.width, int(xs.max()) + pad + 1)
    y1 = min(rgba.height, int(ys.max()) + pad + 1)
    cropped = rgba.crop((x0, y0, x1, y1))

    max_inner_w = STUDIO_WIDTH - STUDIO_PAD * 2
    max_inner_h = STUDIO_HEIGHT - STUDIO_PAD * 2
    scale = min(max_inner_w / max(1, cropped.width), max_inner_h / max(1, cropped.height))
    new_w = max(1, int(round(cropped.width * scale)))
    new_h = max(1, int(round(cropped.height * scale)))
    resized = cropped.resize((new_w, new_h), Image.Resampling.LANCZOS)

    canvas = Image.new("RGBA", (STUDIO_WIDTH, STUDIO_HEIGHT), (0, 0, 0, 0))
    ox = (STUDIO_WIDTH - new_w) // 2
    oy = (STUDIO_HEIGHT - new_h) // 2
    canvas.alpha_composite(resized, (ox, oy))
    return canvas, fg_ratio


def segment_and_extract_oklch(
    image_bytes: bytes,
    onnx_manager: OnnxSessionManager,
    rotation_cw: int = 0,
    method: Literal["auto", "onnx", "oklab"] = "auto",
    max_edge: int = 1080,
) -> dict[str, Any]:
    """
    Rotate (if needed), normalize card WebP, generate transparent 800x960 studio cutout
    via ONNX rembg or OKLab border matte, and extract 4-iter eroded 3-cluster OKLCH swatches.
    """
    if max_edge < 320 or max_edge > 2048:
        raise ValueError("maxEdge must be 320..2048")

    with Image.open(io.BytesIO(image_bytes)) as opened:
        rgb = _to_opaque_rgb(ImageOps.exif_transpose(opened))

    if rotation_cw % 360 != 0:
        rgb = apply_cw_rotation(rgb, rotation_cw)
    rgb.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
    card_bytes = _encode_webp(rgb, quality=86)

    segmented = False
    used_method = "none"
    fg_ratio = 0.0
    cutout_img: Image.Image = rgb

    if method in ("auto", "onnx"):
        session = onnx_manager.get_session()
        if session is not None:
            try:
                from rembg import remove  # type: ignore

                rembg_out = remove(rgb, session=session)
                rgba_onnx = rembg_out.convert("RGBA")
                rgba_onnx, hardened_ok = _harden_onnx_alpha(rgba_onnx)
                if hardened_ok:
                    framed_onnx, ratio_onnx = _frame_studio_cutout(rgba_onnx)
                    if 0.03 < ratio_onnx < 0.96:
                        cutout_img = framed_onnx
                        fg_ratio = ratio_onnx
                        segmented = True
                        used_method = "onnx"
            except Exception:
                pass

    if not segmented and method in ("auto", "oklab"):
        rgba_oklab = oklab_border_matte(rgb)
        framed_oklab, ratio_oklab = _frame_studio_cutout(rgba_oklab)
        if 0.03 < ratio_oklab < 0.96:
            cutout_img = framed_oklab
            fg_ratio = ratio_oklab
            segmented = True
            used_method = "oklab"

    if not segmented:
        # Unsegmented safe fallback preserves usable card visual as cutout
        fg_ratio = 1.0
        cutout_img = rgb

    cutout_bytes = _encode_webp(cutout_img, quality=88)
    swatch_info = extract_oklch_swatches(cutout_img, segmented=segmented)

    return {
        "segmented": segmented,
        "segmentationMethod": used_method,
        "fgRatio": round(fg_ratio, 4),
        "cardWidth": rgb.width,
        "cardHeight": rgb.height,
        "cutoutWidth": cutout_img.width,
        "cutoutHeight": cutout_img.height,
        "cardWebpBase64": base64.b64encode(card_bytes).decode("ascii"),
        "cutoutWebpBase64": base64.b64encode(cutout_bytes).decode("ascii"),
        **swatch_info,
    }
