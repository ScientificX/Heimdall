"""Image normalization, ZIP extraction, contact-sheet composition and encoding helpers."""
from __future__ import annotations

import base64
from datetime import datetime, timezone
import io
from pathlib import PurePosixPath
from typing import Any, Optional
import zipfile
import zlib

from PIL import Image, ImageDraw, ImageFont, ImageOps

from .config import (
    CELL_HEIGHT,
    CELL_WIDTH,
    MAX_BATCH_ITEMS,
    MAX_ZIP_BYTES,
    MAX_ZIP_ENTRY_BYTES,
    MAX_ZIP_ENTRIES,
    MAX_ZIP_UNCOMPRESSED_BYTES,
    SUPPORTED_EXTENSIONS,
    _read_global_enrichment_config,
)


def _extract_exif_timestamp(img: Image.Image) -> tuple[Optional[float], Optional[str]]:
    try:
        exif = img.getexif()
        if not exif:
            return None, None
        exif_ifd = exif.get_ifd(0x8769) or {}
        raw = (
            exif_ifd.get(36867)
            or exif_ifd.get(36868)
            or exif.get(36867)
            or exif.get(36868)
            or exif.get(306)
        )
        if not raw:
            return None, None
        text = str(raw).strip()
        for fmt in ("%Y:%m:%d %H:%M:%S", "%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S"):
            try:
                dt = datetime.strptime(text[:19], fmt).replace(tzinfo=timezone.utc)
                return dt.timestamp(), dt.isoformat()
            except ValueError:
                continue
    except Exception:
        pass
    return None, None


def _encode_webp(img: Image.Image, quality: int = 88) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="WEBP", quality=quality, method=4)
    return buf.getvalue()


def _encode_jpeg(img: Image.Image, quality: int = 85) -> bytes:
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=quality, optimize=True)
    return buf.getvalue()


def apply_cw_rotation(img: Image.Image, rotation_cw: int) -> Image.Image:
    rot = rotation_cw % 360
    if rot == 90:
        return img.transpose(Image.Transpose.ROTATE_270)
    if rot == 180:
        return img.transpose(Image.Transpose.ROTATE_180)
    if rot == 270:
        return img.transpose(Image.Transpose.ROTATE_90)
    return img


def _to_opaque_rgb(
    img: Image.Image, bg_rgb: tuple[int, int, int] = (242, 244, 240)
) -> Image.Image:
    if img.mode in ("RGBA", "LA", "PA") or (
        img.mode == "P" and "transparency" in img.info
    ):
        rgba = img.convert("RGBA")
        bg = Image.new("RGB", rgba.size, bg_rgb)
        bg.paste(rgba, mask=rgba.getchannel("A"))
        return bg
    return img.convert("RGB")


def normalize_image_bytes(
    raw_bytes: bytes,
    filename: str = "upload.jpg",
    max_edge: int = 1080,
) -> dict[str, Any]:
    """Apply EXIF transposition, convert to RGB, thumbnail <= max_edge, and encode WebP."""
    with Image.open(io.BytesIO(raw_bytes)) as opened:
        captured_ts, captured_iso = _extract_exif_timestamp(opened)
        rgb = _to_opaque_rgb(ImageOps.exif_transpose(opened))
    rgb.thumbnail((max_edge, max_edge), Image.Resampling.LANCZOS)
    webp_bytes = _encode_webp(rgb, quality=86)
    return {
        "filename": filename,
        "width": rgb.width,
        "height": rgb.height,
        "webpBytes": webp_bytes,
        "capturedTs": captured_ts,
        "capturedAtIso": captured_iso,
    }


def extract_zip_images(zip_bytes: bytes, max_items: int = MAX_BATCH_ITEMS) -> list[tuple[str, bytes]]:
    """Safely extract valid image files from an uploaded ZIP archive with strict ZIP-bomb bounds."""
    cfg_max_mb = _read_global_enrichment_config().get("maxZipMb")
    effective_max_zip = (
        int(cfg_max_mb) * 1024 * 1024
        if isinstance(cfg_max_mb, (int, float)) and 10 <= cfg_max_mb <= 200
        else MAX_ZIP_BYTES
    )
    if len(zip_bytes) > effective_max_zip:
        raise ValueError(f"ZIP archive exceeds {effective_max_zip // (1024 * 1024)} MB limit")

    extracted: list[tuple[str, bytes]] = []
    total_uncompressed = 0

    try:
        zf = zipfile.ZipFile(io.BytesIO(zip_bytes))
    except zipfile.BadZipFile as exc:
        raise ValueError("Uploaded file is not a valid ZIP archive") from exc

    with zf:
        infos = zf.infolist()
        if len(infos) > MAX_ZIP_ENTRIES:
            raise ValueError(f"ZIP archive exceeds maximum of {MAX_ZIP_ENTRIES} entries")
        for info in infos:
            if info.is_dir():
                continue
            # Skip Unix symlink entries
            if ((info.external_attr >> 16) & 0o170000) == 0o120000:
                continue
            raw_name = info.filename.replace("\\", "/")
            if raw_name.startswith("/") or ":" in raw_name.split("/")[0]:
                raise ValueError(f"Unsafe path in ZIP archive: {info.filename}")
            posix = PurePosixPath(raw_name)
            if ".." in posix.parts:
                raise ValueError(f"Path traversal in ZIP archive: {info.filename}")
            if any(part == "__MACOSX" or part.startswith(".") for part in posix.parts):
                continue
            ext = posix.suffix.lower()
            if ext not in SUPPORTED_EXTENSIONS:
                continue

            if len(extracted) >= max_items:
                raise ValueError(f"Batch exceeds maximum of {max_items} images")
            if info.file_size > MAX_ZIP_ENTRY_BYTES:
                raise ValueError(
                    f"Image '{posix.name}' exceeds {MAX_ZIP_ENTRY_BYTES // (1024 * 1024)} MB entry limit"
                )

            try:
                with zf.open(info, "r") as handle:
                    chunk = handle.read(MAX_ZIP_ENTRY_BYTES + 1)
            except (zipfile.BadZipFile, zlib.error, EOFError, RuntimeError, NotImplementedError) as exc:
                raise ValueError(f"Unable to decompress ZIP entry '{posix.name}'") from exc
            if len(chunk) > MAX_ZIP_ENTRY_BYTES:
                raise ValueError(f"Image '{posix.name}' exceeds decompressed 15 MB limit")

            total_uncompressed += len(chunk)
            if total_uncompressed > MAX_ZIP_UNCOMPRESSED_BYTES:
                raise ValueError("ZIP archive exceeds 300 MB uncompressed safety limit")

            extracted.append((posix.name, chunk))

    if not extracted:
        raise ValueError("No valid JPEG, PNG, or WebP images found in ZIP archive")
    return extracted


def build_contact_sheets(
    raw_items: list[tuple[str, bytes]],
    max_items: int = MAX_BATCH_ITEMS,
    max_edge: int = 1080,
    preserve_order: bool = False,
) -> dict[str, Any]:
    """Normalize input photos, sort chronologically by EXIF (unless preserve_order), and build 3x3 sheets."""
    if not raw_items:
        raise ValueError("No images provided")
    if len(raw_items) > max_items:
        raise ValueError(f"Batch exceeds maximum of {max_items} images")

    normalized: list[dict[str, Any]] = []
    for idx, (fname, data) in enumerate(raw_items):
        if len(data) > MAX_ZIP_ENTRY_BYTES:
            raise ValueError(f"Image '{fname}' exceeds 15 MB limit")
        norm = normalize_image_bytes(data, filename=fname, max_edge=max_edge)
        norm["uploadOrder"] = idx
        normalized.append(norm)

    if not preserve_order:
        normalized.sort(
            key=lambda x: (
                x["capturedTs"] is None,
                x["capturedTs"] if x["capturedTs"] is not None else 0.0,
                x["filename"].lower(),
                x["uploadOrder"],
            )
        )

    items_out: list[dict[str, Any]] = []
    prev_ts: Optional[float] = None
    for idx, item in enumerate(normalized):
        cur_ts = item["capturedTs"]
        delta_sec: Optional[float] = None
        if cur_ts is not None and prev_ts is not None and cur_ts >= prev_ts:
            delta_sec = round(cur_ts - prev_ts, 1)
        prev_ts = cur_ts if cur_ts is not None else prev_ts

        sheet_index = idx // 9
        pos_in_sheet = idx % 9
        cell_label = f"#{pos_in_sheet + 1:02d}"
        item_id = f"item_{idx + 1:03d}"

        items_out.append(
            {
                "itemId": item_id,
                "originalFilename": PurePosixPath(str(item["filename"]).replace("\\", "/")).name or "upload.jpg",
                "sheetIndex": sheet_index,
                "cellLabel": cell_label,
                "capturedAtIso": item["capturedAtIso"],
                "deltaFromPrevSec": delta_sec,
                "width": item["width"],
                "height": item["height"],
                "cardWebpBase64": base64.b64encode(item["webpBytes"]).decode("ascii"),
                "_webpBytes": item["webpBytes"],
            }
        )

    sheets_out: list[dict[str, Any]] = []
    font = ImageFont.load_default()
    num_sheets = (len(items_out) + 8) // 9
    for sheet_idx in range(num_sheets):
        chunk = items_out[sheet_idx * 9 : (sheet_idx + 1) * 9]
        sheet_img = Image.new("RGB", (CELL_WIDTH * 3, CELL_HEIGHT * 3), (24, 26, 31))
        draw = ImageDraw.Draw(sheet_img)

        for local_i, cell_item in enumerate(chunk):
            col = local_i % 3
            row = local_i // 3
            x0 = col * CELL_WIDTH
            y0 = row * CELL_HEIGHT

            with Image.open(io.BytesIO(cell_item["_webpBytes"])) as c_img:
                card_rgb = c_img.convert("RGB")
                card_rgb.thumbnail((CELL_WIDTH - 24, CELL_HEIGHT - 64), Image.Resampling.LANCZOS)
                px = x0 + (CELL_WIDTH - card_rgb.width) // 2
                py = y0 + 12 + (CELL_HEIGHT - 64 - card_rgb.height) // 2
                sheet_img.paste(card_rgb, (px, py))

            # High-contrast footer bar + label for crisp VLM identification
            draw.rectangle(
                [x0 + 6, y0 + CELL_HEIGHT - 44, x0 + CELL_WIDTH - 6, y0 + CELL_HEIGHT - 6],
                fill=(9, 10, 13),
                outline=(72, 76, 86),
            )
            delta_tag = (
                f" [BURST +{cell_item['deltaFromPrevSec']}s]"
                if cell_item["deltaFromPrevSec"] is not None and cell_item["deltaFromPrevSec"] <= 15.0
                else ""
            )
            label_text = f"{cell_item['cellLabel']}  {cell_item['originalFilename'][:28]}{delta_tag}"
            draw.text((x0 + 14, y0 + CELL_HEIGHT - 31), label_text, fill=(200, 255, 0), font=font)

        sheet_bytes = _encode_jpeg(sheet_img, quality=85)
        sheets_out.append(
            {
                "sheetIndex": sheet_idx,
                "width": sheet_img.width,
                "height": sheet_img.height,
                "cellLabels": [c["cellLabel"] for c in chunk],
                "itemIds": [c["itemId"] for c in chunk],
                "jpegBase64": base64.b64encode(sheet_bytes).decode("ascii"),
            }
        )

    for c in items_out:
        c.pop("_webpBytes", None)

    return {
        "totalItems": len(items_out),
        "items": items_out,
        "sheets": sheets_out,
    }
