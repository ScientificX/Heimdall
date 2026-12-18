"""Triptych recipe composition, 3-tier divider detection and panel slicing."""
from __future__ import annotations

import base64
import io
from typing import Any

import numpy as np
from PIL import Image, ImageDraw, ImageFont, ImageOps

from .config import MAX_ZIP_ENTRY_BYTES
from .imaging import _encode_webp, _to_opaque_rgb


def _crop_visible_alpha_bbox(rgba: Image.Image, pad: int = 8) -> Image.Image:
    alpha = np.asarray(rgba.split()[3], dtype=np.uint8)
    ys, xs = np.where(alpha > 16)
    if len(xs) < 16 or len(ys) < 16:
        return rgba
    x0 = max(0, int(xs.min()) - pad)
    y0 = max(0, int(ys.min()) - pad)
    x1 = min(rgba.width, int(xs.max()) + 1 + pad)
    y1 = min(rgba.height, int(ys.max()) + 1 + pad)
    return rgba.crop((x0, y0, x1, y1))


def _load_scaled_font(size: int) -> Any:
    try:
        return ImageFont.load_default(size=size)
    except TypeError:
        return ImageFont.load_default()


def compose_triptych_recipe(
    panels: list[dict[str, Any]],
    canvas_width: int = 1920,
    canvas_height: int = 1080,
) -> dict[str, Any]:
    """
    Compose an annotated Visual Recipe Sheet:
      - 3 panels (default 1920x1080): PANEL 1 | PANEL 2 | PANEL 3 separated by crisp 12px #FFFFFF
        vertical divider bars at W/3 and 2W/3.
      - 1 panel (e.g. 1080x1280): standalone per-panel garment reference board with no dividers.
    Items (>= 3) are arranged in a 2-column grid for high per-garment detail.
    """
    if len(panels) not in (1, 3):
        raise ValueError("compose_triptych_recipe requires 1 or 3 panels")
    if canvas_width < 360 or canvas_width > 3840 or canvas_height < 240 or canvas_height > 2160:
        raise ValueError("Invalid recipe canvas dimensions")

    bg_rgb = (244, 243, 239)
    header_rgb = (24, 26, 32)
    is_three = len(panels) == 3

    if is_three:
        divider_half = max(3, int(round(canvas_width * 0.003125)))  # 6px half -> 12px bar at 1920w
        d1_center = canvas_width // 3
        d2_center = (2 * canvas_width) // 3
        d1_lo, d1_hi = d1_center - divider_half, d1_center + divider_half
        d2_lo, d2_hi = d2_center - divider_half, d2_center + divider_half
        col_spans = [
            (0, d1_lo),
            (d1_hi, d2_lo),
            (d2_hi, canvas_width),
        ]
        divider_bands: list[list[int]] = [[d1_lo, d1_hi], [d2_lo, d2_hi]]
    else:
        d1_lo = d1_hi = d2_lo = d2_hi = 0
        col_spans = [(0, canvas_width)]
        divider_bands = []

    canvas = Image.new("RGB", (canvas_width, canvas_height), bg_rgb)
    draw = ImageDraw.Draw(canvas)

    header_h = max(32, int(round(canvas_height * 0.042)))
    header_size = max(14, int(round(header_h * 0.48)))
    caption_size = max(12, int(round(canvas_height * 0.015)))
    header_font = _load_scaled_font(header_size)
    caption_font = _load_scaled_font(caption_size)
    pad_x = max(14, int(round(canvas_width * 0.014)))
    pad_y = max(10, int(round(canvas_height * 0.012)))

    for idx, panel in enumerate(panels):
        if not isinstance(panel, dict):
            raise ValueError(f"Panel {idx + 1} must be an object")
        col_x0, col_x1 = col_spans[idx]
        col_w = max(40, col_x1 - col_x0)

        # Column header banner
        draw.rectangle([col_x0, 0, col_x1 - 1, header_h], fill=header_rgb)
        raw_label = str(panel.get("label") or f"PANEL {idx + 1}").strip()[:36]
        subtitle = str(panel.get("subtitle") or "").strip()[:42]
        banner_text = f"{raw_label}  |  {subtitle}" if subtitle else raw_label
        draw.text(
            (col_x0 + 14, max(4, (header_h - header_size) // 2 - 1)),
            banner_text,
            fill=(250, 250, 248),
            font=header_font,
        )

        raw_items = panel.get("items") or []
        if not isinstance(raw_items, list) or len(raw_items) == 0:
            raise ValueError(f"Panel {idx + 1} must include at least 1 garment image")
        if len(raw_items) > 6:
            raw_items = raw_items[:6]

        decoded_tiles: list[tuple[Image.Image, str]] = []
        max_b64_len = (MAX_ZIP_ENTRY_BYTES * 4) // 3 + 4
        for item in raw_items:
            if not isinstance(item, dict):
                continue
            b64 = str(item.get("imageBase64") or "").strip()
            if not b64:
                continue
            if len(b64) > max_b64_len:
                raise ValueError(f"Panel {idx + 1} garment image exceeds 15 MB limit")
            raw_bytes = base64.b64decode(b64)
            if len(raw_bytes) > MAX_ZIP_ENTRY_BYTES:
                raise ValueError(f"Panel {idx + 1} garment image exceeds 15 MB limit")
            with Image.open(io.BytesIO(raw_bytes)) as im:
                transposed = ImageOps.exif_transpose(im)
                if transposed.mode in ("RGBA", "LA", "PA") or (
                    transposed.mode == "P" and "transparency" in transposed.info
                ):
                    rgba = _crop_visible_alpha_bbox(transposed.convert("RGBA"), pad=8)
                    tile = Image.new("RGB", rgba.size, bg_rgb)
                    tile.paste(rgba, mask=rgba.getchannel("A"))
                else:
                    tile = transposed.convert("RGB")
            tile.thumbnail((col_w, canvas_height), Image.Resampling.LANCZOS)
            role_label = str(item.get("role") or "").strip().upper()[:16]
            item_name = str(item.get("name") or "").strip()[:32]
            caption = f"{role_label}: {item_name}" if (role_label and item_name) else (item_name or role_label)
            decoded_tiles.append((tile, caption))

        if not decoded_tiles:
            raise ValueError(f"Panel {idx + 1} contained no decodable garment images")

        n_tiles = len(decoded_tiles)
        avail_top = header_h + pad_y
        avail_h = max(80, canvas_height - avail_top - pad_y)
        inner_w = max(36, col_w - 2 * pad_x)
        cols = 2 if n_tiles >= 3 else 1
        rows = (n_tiles + cols - 1) // cols
        gap_x = max(8, int(round(inner_w * 0.025))) if cols > 1 else 0
        gap_y = max(8, int(round(avail_h * 0.015)))
        cell_w = max(32, (inner_w - gap_x * (cols - 1)) // cols)
        cell_h = max(36, (avail_h - gap_y * (rows - 1)) // rows)
        max_cap_chars = max(16, cell_w // max(6, int(round(caption_size * 0.56))))

        for t_idx, (tile_img, caption) in enumerate(decoded_tiles):
            row_i = t_idx // cols
            col_i = t_idx % cols
            cell_x0 = col_x0 + pad_x + col_i * (cell_w + gap_x)
            slot_top = avail_top + row_i * (cell_h + gap_y)
            caption_h = max(16, int(round(caption_size * 1.35))) if caption else 0
            img_box_h = max(24, cell_h - caption_h)

            tile_img.thumbnail((cell_w, img_box_h), Image.Resampling.LANCZOS)
            paste_x = cell_x0 + (cell_w - tile_img.width) // 2
            paste_y = slot_top + (img_box_h - tile_img.height) // 2
            canvas.paste(tile_img, (paste_x, paste_y))

            if caption:
                draw.text(
                    (cell_x0 + 2, slot_top + img_box_h + 2),
                    caption[:max_cap_chars],
                    fill=(76, 78, 86),
                    font=caption_font,
                )

    if is_three:
        # Subtle 1px inner border lines + solid #FFFFFF vertical divider bars
        if d1_lo - 1 > 0:
            draw.line([(d1_lo - 1, 0), (d1_lo - 1, canvas_height)], fill=(216, 214, 208), width=1)
        if d1_hi < canvas_width:
            draw.line([(d1_hi, 0), (d1_hi, canvas_height)], fill=(216, 214, 208), width=1)
        if d2_lo - 1 > 0:
            draw.line([(d2_lo - 1, 0), (d2_lo - 1, canvas_height)], fill=(216, 214, 208), width=1)
        if d2_hi < canvas_width:
            draw.line([(d2_hi, 0), (d2_hi, canvas_height)], fill=(216, 214, 208), width=1)

        draw.rectangle([d1_lo, 0, d1_hi - 1, canvas_height], fill=(255, 255, 255))
        draw.rectangle([d2_lo, 0, d2_hi - 1, canvas_height], fill=(255, 255, 255))

    webp_bytes = _encode_webp(canvas, quality=88)
    return {
        "width": canvas.width,
        "height": canvas.height,
        "panelCount": len(panels),
        "dividerBands": divider_bands,
        "webpBase64": base64.b64encode(webp_bytes).decode("ascii"),
    }


def _find_divider_band_3tier(
    lum_rows: np.ndarray,
    center_x: int,
    radius: int,
    lum_threshold: float = 225.0,
) -> tuple[int, int, bool, str, float]:
    """
    3-tier vertical divider localization near W/3 or 2W/3:
      Tier 1 ('bright_band'): high luminance (mean > 225) AND low vertical std-dev (< 28),
                              preventing white garments over dark bottoms from spoofing a seam.
      Tier 2 ('uniform_edge_band'): uniform dark/neutral divider bar (std < 12.5, low vertical gradient)
                                    flanked by sharp horizontal Sobel step edges.
      Tier 3 ('min_energy_seam'): minimum vertical gradient + variance seam for borderless collages.
    """
    _, w = lum_rows.shape
    lo = max(3, center_x - radius)
    hi = min(w - 3, center_x + radius)
    max_band_w = max(8, min(48, int(round(w * 0.032))))

    col_lum = lum_rows.mean(axis=0)
    col_std = lum_rows.std(axis=0)
    gx_core = np.abs(np.diff(lum_rows, axis=1)).mean(axis=0)
    gx = np.pad(gx_core, (0, 1), mode="edge")
    gy = np.abs(np.diff(lum_rows, axis=0)).mean(axis=0)

    # --- Tier 1: High-luminance, vertically uniform divider band ---
    win_bright_mask = (col_lum[lo:hi] > lum_threshold) & (col_std[lo:hi] < 28.0)
    bright_idx = np.where(win_bright_mask)[0]
    if len(bright_idx) > 0:
        splits = np.where(np.diff(bright_idx) > 2)[0]
        groups = [g for g in np.split(bright_idx, splits + 1) if len(g) > 0]
        narrow_groups = [g for g in groups if len(g) <= max_band_w]
        if narrow_groups:
            best_g = max(
                narrow_groups,
                key=lambda g: (
                    float(col_lum[lo + g].mean())
                    - 0.6 * float(col_std[lo + g].mean())
                    - 14.0 * abs((lo + float(g.mean())) - center_x) / max(1, radius)
                ),
            )
            start = lo + int(best_g[0])
            end = lo + int(best_g[-1]) + 1
            return start, end, True, "bright_band", 0.96

        # Wide bright studio backdrop meeting a pure-white divider: check for an ultra-bright core first
        core_mask = (col_lum[lo:hi] > 247.0) & (col_std[lo:hi] < 10.0)
        core_idx = np.where(core_mask)[0]
        if len(core_idx) > 0:
            c_splits = np.where(np.diff(core_idx) > 2)[0]
            c_groups = [g for g in np.split(core_idx, c_splits + 1) if 0 < len(g) <= max_band_w]
            if c_groups:
                best_cg = min(c_groups, key=lambda g: abs((lo + float(g.mean())) - center_x))
                return lo + int(best_cg[0]), lo + int(best_cg[-1]) + 1, True, "bright_band", 0.92

        # Pure white borderless gutter across panels: cut cleanly near center_x inside the bright run
        abs_bright = lo + bright_idx
        best_x = int(min(abs_bright, key=lambda x: col_std[x] + gy[x] + 12.0 * abs(x - center_x) / max(1, radius)))
        return max(1, best_x - 1), min(w - 1, best_x + 2), True, "bright_band", 0.88

    # --- Tier 2: Uniform dark / neutral divider bar flanked by horizontal gradient edges ---
    uniform_mask = (col_std[lo:hi] < 12.5) & (gy[lo:hi] < 6.5)
    uni_idx = np.where(uniform_mask)[0]
    if len(uni_idx) > 0:
        # Split wherever columns aren't adjacent OR a horizontal step edge separates wall from divider bar!
        step_breaks = []
        for k in range(len(uni_idx) - 1):
            c_left = lo + int(uni_idx[k])
            c_right = lo + int(uni_idx[k + 1])
            if (c_right - c_left > 2) or float(gx[c_left:c_right].max()) >= 14.0:
                step_breaks.append(k)
        u_groups = (
            [g for g in np.split(uni_idx, np.asarray(step_breaks, dtype=int) + 1) if 1 <= len(g) <= max_band_w]
            if step_breaks
            else ([uni_idx] if 1 <= len(uni_idx) <= max_band_w else [])
        )
        edged_groups: list[tuple[float, np.ndarray]] = []
        for g in u_groups:
            s_x = lo + int(g[0])
            e_x = lo + int(g[-1]) + 1
            left_edge = float(gx[max(0, s_x - 2) : min(w, s_x + 1)].max())
            right_edge = float(gx[max(0, e_x - 2) : min(w, e_x + 2)].max())
            # A real divider bar has step edges on BOTH sides
            if left_edge >= 16.0 and right_edge >= 16.0:
                edge_strength = min(left_edge, right_edge) * 0.65 + max(left_edge, right_edge) * 0.35
                dist_pen = 10.0 * abs((0.5 * (s_x + e_x)) - center_x) / max(1, radius)
                edged_groups.append((edge_strength - dist_pen, g))
        if edged_groups:
            _, best_ug = max(edged_groups, key=lambda item: item[0])
            return lo + int(best_ug[0]), lo + int(best_ug[-1]) + 1, False, "uniform_edge_band", 0.86

    # --- Tier 3: Minimum vertical edge-energy seam ---
    xs = np.arange(lo, hi)
    dist_norm = np.abs(xs - center_x) / float(max(1, radius))
    energy = gy[lo:hi] + 0.55 * col_std[lo:hi] + 18.0 * dist_norm
    rel_min = int(np.argmin(energy))
    seam_x = lo + rel_min
    min_e = float(energy[rel_min])
    conf = round(max(0.35, min(0.78, 0.78 - min_e / 120.0)), 3)
    return max(1, seam_x - 1), min(w - 1, seam_x + 2), False, "min_energy_seam", conf


def _frame_portrait_panel(
    crop: Image.Image,
    target_width: int,
    target_height: int,
) -> tuple[Image.Image, str]:
    """
    Frame a sliced panel into target_width x target_height (9:16) while ALWAYS preserving 100% of
    the vertical head-to-shoe span [0, H]:
      - If wider than 9:16: center horizontal trim on the foreground Sobel/contrast centroid.
      - If narrower than 9:16: pad lateral edges with row-wise border median continuation.
    """
    cw, ch = crop.size
    if cw < 4 or ch < 4:
        return crop.resize((target_width, target_height), Image.Resampling.LANCZOS), "exact_fit"

    target_aspect = target_width / float(target_height)
    crop_aspect = cw / float(ch)

    if crop_aspect >= target_aspect:
        keep_w = max(1, min(cw, int(round(ch * target_aspect))))
        if cw - keep_w <= 2:
            return crop.resize((target_width, target_height), Image.Resampling.LANCZOS), "exact_fit"

        arr = np.asarray(crop, dtype=np.float32)
        y0 = int(ch * 0.06)
        y1 = max(y0 + 2, int(ch * 0.94))
        band = arr[y0:y1, :, :]
        lum = 0.299 * band[:, :, 0] + 0.587 * band[:, :, 1] + 0.114 * band[:, :, 2]
        edge_bg = float(np.median(np.concatenate([lum[:, : max(2, cw // 16)], lum[:, -max(2, cw // 16) :]], axis=1)))
        gx = np.pad(np.abs(np.diff(lum, axis=1)).mean(axis=0), (0, 1), mode="edge")
        gy = np.abs(np.diff(lum, axis=0)).mean(axis=0)
        contrast = np.abs(lum.mean(axis=0) - edge_bg)
        saliency = gx + gy + 0.35 * contrast
        sal_sum = float(saliency.sum())
        if sal_sum > 1e-3:
            cx = float((saliency * np.arange(cw, dtype=np.float32)).sum() / sal_sum)
        else:
            cx = cw * 0.5

        x_left = int(round(cx - keep_w * 0.5))
        x_left = max(0, min(cw - keep_w, x_left))
        trimmed = crop.crop((x_left, 0, x_left + keep_w, ch))
        return (
            trimmed.resize((target_width, target_height), Image.Resampling.LANCZOS),
            "saliency_horizontal_trim",
        )

    # Narrower than 9:16 -> preserve 100% of vertical head-to-shoe span via row-wise lateral continuation
    pad_w = max(cw, int(round(ch * target_aspect)))
    pad_l = (pad_w - cw) // 2
    pad_r = pad_w - cw - pad_l
    arr_u8 = np.asarray(crop, dtype=np.uint8)
    strip_w = max(1, min(6, cw // 12))
    left_col = np.median(arr_u8[:, :strip_w, :], axis=1).astype(np.uint8)[:, None, :]
    right_col = np.median(arr_u8[:, cw - strip_w :, :], axis=1).astype(np.uint8)[:, None, :]
    parts = []
    if pad_l > 0:
        parts.append(np.repeat(left_col, pad_l, axis=1))
    parts.append(arr_u8)
    if pad_r > 0:
        parts.append(np.repeat(right_col, pad_r, axis=1))
    padded_arr = np.concatenate(parts, axis=1)
    padded_img = Image.fromarray(padded_arr)
    return (
        padded_img.resize((target_width, target_height), Image.Resampling.LANCZOS),
        "vertical_preserve_edge_pad",
    )


def _compute_panel_qa(crop: Image.Image, full_width: int) -> dict[str, Any]:
    cw, ch = crop.size
    width_ratio = cw / float(max(1, full_width))
    gray = np.asarray(crop.convert("L"), dtype=np.float32)
    luma_std = float(gray.std())
    hist, _ = np.histogram(gray, bins=64, range=(0.0, 256.0))
    probs = hist[hist > 0].astype(np.float64) / float(gray.size)
    entropy = float(-(probs * np.log2(probs)).sum()) if len(probs) > 0 else 0.0
    geometry_valid = bool(0.18 <= width_ratio <= 0.52 and ch >= 120 and cw >= 40)
    has_visual_detail = bool(entropy >= 0.45 and luma_std >= 5.0)
    return {
        "panelWidthRatio": round(width_ratio, 4),
        "entropyBits": round(entropy, 3),
        "lumaStd": round(luma_std, 2),
        "geometryValid": geometry_valid,
        "hasVisualDetail": has_visual_detail,
        "qaPassed": bool(geometry_valid and has_visual_detail),
    }


def slice_triptych_bytes(
    image_bytes: bytes,
    target_width: int = 720,
    target_height: int = 1280,
) -> dict[str, Any]:
    """
    Slice a 3-panel 16:9 lookbook triptych using the 3-tier vertical seam detector near W/3 and 2W/3,
    frame each panel into 9:16 while preserving 100% vertical head-to-shoe pixels, and emit QA metrics.
    """
    if target_width < 120 or target_width > 2160 or target_height < 120 or target_height > 3840:
        raise ValueError("targetWidth (120..2160) and targetHeight (120..3840) out of range")

    with Image.open(io.BytesIO(image_bytes)) as opened:
        rgb = _to_opaque_rgb(ImageOps.exif_transpose(opened))
    w, h = rgb.size
    if w < 120 or h < 120:
        raise ValueError("Triptych image dimensions are too small")

    sample_ys = np.linspace(int(h * 0.06), max(1, int(h * 0.94) - 1), 64, dtype=int)
    rows = np.asarray(rgb, dtype=np.uint8)[sample_ys, :, :].astype(np.float32)
    lum_rows = 0.299 * rows[:, :, 0] + 0.587 * rows[:, :, 1] + 0.114 * rows[:, :, 2]

    radius = max(12, int(w * 0.09))
    d1_start, d1_end, hit1, tier1, conf1 = _find_divider_band_3tier(lum_rows, w // 3, radius)
    d2_start, d2_end, hit2, tier2, conf2 = _find_divider_band_3tier(lum_rows, (2 * w) // 3, radius)

    boxes = [
        ("left", 0, 0, max(10, d1_start), h),
        ("center", d1_end, 0, max(d1_end + 10, d2_start), h),
        ("right", d2_end, 0, w, h),
    ]

    panels: list[dict[str, Any]] = []
    for pos, x0, y0, x1, y1 in boxes:
        crop = rgb.crop((x0, y0, x1, y1))
        qa = _compute_panel_qa(crop, w)
        portrait, framing_mode = _frame_portrait_panel(crop, target_width, target_height)
        webp_bytes = _encode_webp(portrait, quality=88)
        panels.append(
            {
                "position": pos,
                "width": portrait.width,
                "height": portrait.height,
                "sourceBox": [x0, y0, x1, y1],
                "framingMode": framing_mode,
                **qa,
                "webpBase64": base64.b64encode(webp_bytes).decode("ascii"),
            }
        )

    return {
        "dividers": [
            {
                "start": d1_start,
                "end": d1_end,
                "lumThresholdHit": hit1,
                "tier": tier1,
                "confidence": conf1,
            },
            {
                "start": d2_start,
                "end": d2_end,
                "lumThresholdHit": hit2,
                "tier": tier2,
                "confidence": conf2,
            },
        ],
        "detectedByLumThreshold": bool(hit1 and hit2),
        "seamConfidence": round(0.5 * (conf1 + conf2), 3),
        "allPanelsGeometryValid": all(bool(p["geometryValid"]) for p in panels),
        "allPanelsQaPassed": all(bool(p["qaPassed"]) for p in panels),
        "panels": panels,
    }
