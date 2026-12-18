"""
Heimdall CPU-only garment photo enrichment, studio cutout, OKLCH K-Means & triptych pipeline.
"""

from __future__ import annotations

import base64
from dataclasses import dataclass
from datetime import datetime, timezone
import gc
import io
import json
import math
import os
from pathlib import Path, PurePosixPath
import threading
import time
from typing import Any, Literal, Optional
import zipfile
import zlib

import numpy as np
from PIL import Image, ImageDraw, ImageFilter, ImageFont, ImageOps
from scipy import ndimage
from sklearn.cluster import KMeans

Image.MAX_IMAGE_PIXELS = 45_000_000

MAX_ZIP_BYTES = 95 * 1024 * 1024
MAX_ZIP_ENTRY_BYTES = 15 * 1024 * 1024
MAX_ZIP_UNCOMPRESSED_BYTES = 300 * 1024 * 1024
MAX_ZIP_ENTRIES = 500
MAX_BATCH_ITEMS = 60

SUPPORTED_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff"}

STUDIO_WIDTH = 800
STUDIO_HEIGHT = 960
STUDIO_PAD = 32  # yields max inner bounds 736x896
CELL_WIDTH = 540
CELL_HEIGHT = 680


def _read_global_enrichment_config() -> dict[str, Any]:
    """Read shared enrichment config from mounted /app/config/global_config.json (or local repo data)."""
    candidates: list[Path] = [Path("/app/config/global_config.json")]
    here = Path(__file__).resolve()
    if len(here.parents) > 2:
        candidates.append(here.parents[2] / "data" / "system" / "global_config.json")
    for p in candidates:
        try:
            if p.is_file():
                raw = json.loads(p.read_text(encoding="utf-8"))
                enr = raw.get("enrichment")
                if isinstance(enr, dict):
                    return enr
        except Exception:
            continue
    return {}


class OnnxSessionManager:
    """Thread-safe lazy ONNX session loader with automatic idle eviction for CPU hosts."""

    def __init__(self, model_name: Optional[str] = None, idle_unload_sec: Optional[float] = None):
        cfg = _read_global_enrichment_config()
        cfg_model = str(cfg.get("onnxModel") or "").strip()
        cfg_unload = cfg.get("onnxIdleUnloadSec")
        self.model_name = (
            model_name
            or os.getenv("REMBG_MODEL")
            or cfg_model
            or "isnet-general-use"
        )
        if idle_unload_sec is not None:
            self.idle_unload_sec = float(idle_unload_sec)
        elif os.getenv("ONNX_IDLE_UNLOAD_SEC"):
            try:
                self.idle_unload_sec = float(os.getenv("ONNX_IDLE_UNLOAD_SEC", "180"))
            except ValueError:
                self.idle_unload_sec = 180.0
        elif isinstance(cfg_unload, (int, float)) and not isinstance(cfg_unload, bool) and cfg_unload > 0:
            self.idle_unload_sec = float(cfg_unload)
        else:
            self.idle_unload_sec = 180.0
        self._lock = threading.Lock()
        self._session: Any = None
        self._last_used_mono: Optional[float] = None
        self._stop_event = threading.Event()
        self._reaper_thread: Optional[threading.Thread] = None

    @staticmethod
    def is_disabled() -> bool:
        return os.getenv("DISABLE_ONNX", "").strip().lower() in ("1", "true", "yes")

    def _ensure_reaper_started(self) -> None:
        if self._reaper_thread is not None and self._reaper_thread.is_alive():
            return
        if self.idle_unload_sec <= 0:
            return
        interval = min(15.0, max(0.05, self.idle_unload_sec / 3.0))

        def _reap_loop() -> None:
            while not self._stop_event.wait(interval):
                self.reap_if_idle()

        t = threading.Thread(target=_reap_loop, daemon=True, name="heimdall-onnx-reaper")
        t.start()
        self._reaper_thread = t

    def reap_if_idle(self) -> bool:
        if self.idle_unload_sec <= 0:
            return False
        with self._lock:
            if self._session is None or self._last_used_mono is None:
                return False
            elapsed = time.monotonic() - self._last_used_mono
            if elapsed >= self.idle_unload_sec:
                self._session = None
                self._last_used_mono = None
                gc.collect()
                return True
            return False

    def get_session(self) -> Any:
        if self.is_disabled():
            return None
        with self._lock:
            if self._session is None:
                try:
                    from rembg import new_session  # type: ignore

                    self._session = new_session(
                        self.model_name,
                        providers=["CPUExecutionProvider"],
                    )
                except Exception:
                    return None
            self._last_used_mono = time.monotonic()
            self._ensure_reaper_started()
            return self._session

    def unload(self) -> bool:
        with self._lock:
            was_loaded = self._session is not None
            self._session = None
            self._last_used_mono = None
        if was_loaded:
            gc.collect()
        return was_loaded

    def status(self) -> dict[str, Any]:
        with self._lock:
            loaded = self._session is not None
            ago = (
                round(time.monotonic() - self._last_used_mono, 2)
                if loaded and self._last_used_mono is not None
                else None
            )
            return {
                "onnxEnabled": not self.is_disabled(),
                "onnxLoaded": loaded,
                "modelName": self.model_name,
                "idleUnloadSec": self.idle_unload_sec,
                "lastUsedAgoSec": ago,
            }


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


def _srgb_to_linear(arr: np.ndarray) -> np.ndarray:
    v = np.clip(arr, 0.0, 255.0) / 255.0
    return np.where(v <= 0.04045, v / 12.92, np.power((v + 0.055) / 1.055, 2.4))


def rgb_array_to_oklab(rgb: np.ndarray) -> np.ndarray:
    """Convert (..., 3) uint8/float RGB values to perceptual OKLab (L, a, b)."""
    lin = _srgb_to_linear(rgb.astype(np.float64))
    r, g, b = lin[..., 0], lin[..., 1], lin[..., 2]
    l_ = np.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
    m_ = np.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
    s_ = np.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)

    L = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_
    a = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_
    b_lab = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_
    return np.stack([L, a, b_lab], axis=-1)


def oklab_to_rgb_tuple(L: float, a: float, b_lab: float) -> tuple[int, int, int]:
    l_ = L + 0.3963377774 * a + 0.2158037573 * b_lab
    m_ = L - 0.1055613458 * a - 0.0638541728 * b_lab
    s_ = L - 0.0894841775 * a - 1.2914855480 * b_lab

    l = l_ * l_ * l_
    m = m_ * m_ * m_
    s = s_ * s_ * s_

    lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s
    lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s
    lb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s

    def _lin_to_srgb(c: float) -> int:
        c = max(0.0, min(1.0, c))
        v = 12.92 * c if c <= 0.0031308 else 1.055 * (c ** (1.0 / 2.4)) - 0.055
        return int(max(0, min(255, round(v * 255.0))))

    return (_lin_to_srgb(lr), _lin_to_srgb(lg), _lin_to_srgb(lb))


def _rgb_to_hex(rgb: tuple[int, int, int]) -> str:
    return f"#{rgb[0]:02x}{rgb[1]:02x}{rgb[2]:02x}"


def _classify_color_family(L: float, C: float, H: float) -> tuple[str, str]:
    """Match Heimdall's TypeScript classifyMenswearColorFamily heuristics."""
    if C < 0.026:
        if L >= 0.82:
            return "white", "crisp white"
        if L >= 0.66:
            return "cream_stone", "light stone grey"
        if L >= 0.43:
            return "grey", "mid grey"
        if L >= 0.26:
            return "charcoal", "dark charcoal"
        return "black", "jet black"

    if 48 <= H <= 108 and C < 0.065 and L >= 0.62:
        return "cream_stone", "warm stone beige"

    if 210 <= H <= 285:
        if L < 0.36:
            return "navy", "deep navy"
        if L >= 0.66:
            return "light_blue", "light sky blue"
        return "mid_blue", "mid ocean blue"

    if 110 <= H < 210:
        if H < 142 or (C < 0.065 and L < 0.56):
            return "olive", "muted olive"
        return "green", "deep forest green" if L < 0.42 else "teal green"

    if H >= 315 or H < 24:
        if L >= 0.65:
            return "pink", "soft blush pink"
        return "burgundy_plum", "deep burgundy plum"

    if 24 <= H < 48:
        if C >= 0.08 and L >= 0.38:
            return "rust_terracotta", "warm rust terracotta"
        return "brown", "dark espresso brown" if L < 0.36 else "warm chestnut brown"

    if L >= 0.52:
        return "tan_camel", "warm camel tan"
    return "brown", "dark chocolate brown"


def _classify_undertone_and_value(L: float, C: float, H: float) -> tuple[str, str]:
    if C < 0.024:
        undertone = "neutral"
    elif 20 <= H <= 145 or H >= 330:
        undertone = "warm"
    else:
        undertone = "cool"
    value = "light" if L >= 0.68 else ("dark" if L <= 0.36 else "mid")
    return undertone, value


def oklab_border_matte(rgb_img: Image.Image) -> Image.Image:
    """
    Pure-Python CPU fallback background removal:
    Fits a 2-cluster OKLab K-Means background model on the perimeter ring,
    thresholds per-pixel OKLab distance, cleans holes via morphology, and keeps centered garment components.
    """
    arr = np.asarray(rgb_img.convert("RGB"), dtype=np.uint8)
    h, w, _ = arr.shape
    lab = rgb_array_to_oklab(arr)

    border = max(6, int(min(h, w) * 0.06))
    border_mask = np.zeros((h, w), dtype=bool)
    border_mask[:border, :] = True
    border_mask[-border:, :] = True
    border_mask[:, :border] = True
    border_mask[:, -border:] = True

    border_pixels = lab[border_mask]
    rng = np.random.default_rng(42)
    if len(border_pixels) > 3500:
        idx = rng.choice(len(border_pixels), size=3500, replace=False)
        border_sample = border_pixels[idx]
    else:
        border_sample = border_pixels

    n_bg = 2 if len(np.unique(border_sample.round(3), axis=0)) >= 2 else 1
    km = KMeans(n_clusters=n_bg, n_init=5, random_state=42)
    km.fit(border_sample)
    centers = km.cluster_centers_  # (n_bg, 3)

    flat_lab = lab.reshape(-1, 3)
    dists = np.linalg.norm(flat_lab[:, None, :] - centers[None, :, :], axis=-1).min(axis=1)
    dist_map = dists.reshape(h, w)

    border_dists = dist_map[border_mask]
    border_p95 = float(np.percentile(border_dists, 95))
    thresh = max(0.068, min(0.165, border_p95 * 1.38))

    # Full-bleed close-ups (where the garment itself matches border tones) should stay unsegmented
    center_dists = dist_map[int(h * 0.3) : int(h * 0.7), int(w * 0.3) : int(w * 0.7)]
    if center_dists.size > 0 and float(np.median(center_dists)) < 0.08 and float((center_dists > thresh).mean()) < 0.50:
        return rgb_img.convert("RGBA")

    fg_mask = dist_map > thresh
    fg_mask = ndimage.binary_closing(fg_mask, iterations=2)
    fg_mask = ndimage.binary_fill_holes(fg_mask)

    labeled, num_features = ndimage.label(fg_mask)
    if num_features > 0:
        counts = np.bincount(labeled.ravel())[1:]
        cy0, cy1 = int(h * 0.2), int(h * 0.8)
        cx0, cx1 = int(w * 0.2), int(w * 0.8)
        center_labels = set(np.unique(labeled[cy0:cy1, cx0:cx1]).tolist()) - {0}
        max_area = int(counts.max()) if len(counts) else 0
        keep_labels = {
            lbl
            for lbl in range(1, num_features + 1)
            if (lbl in center_labels and counts[lbl - 1] >= max_area * 0.12)
            or counts[lbl - 1] >= max_area * 0.6
        }
        if keep_labels:
            fg_mask = np.isin(labeled, list(keep_labels))

    alpha_img = Image.fromarray(fg_mask.astype(np.uint8) * 255).filter(
        ImageFilter.GaussianBlur(radius=0.8)
    )
    rgba = rgb_img.convert("RGBA")
    rgba.putalpha(alpha_img)
    return rgba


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


def extract_oklch_swatches(img: Image.Image, segmented: bool) -> dict[str, Any]:
    """
    Extract 3-cluster OKLab K-Means swatches using 4-iter foreground erosion (when segmented)
    or central 50% crop (when unsegmented fallback). Deterministically subsamples up to 6,000 pixels.
    """
    rgba = img.convert("RGBA")
    arr = np.asarray(rgba, dtype=np.uint8)
    h, w, _ = arr.shape

    if segmented:
        fg = arr[..., 3] > 128
        eroded = ndimage.binary_erosion(fg, iterations=4)
        if int(eroded.sum()) < 150:
            eroded = ndimage.binary_erosion(fg, iterations=1)
        if int(eroded.sum()) < 80:
            eroded = fg
        fg_pixels = arr[eroded][:, :3]
    else:
        y0, y1 = int(h * 0.25), max(int(h * 0.25) + 1, int(h * 0.75))
        x0, x1 = int(w * 0.25), max(int(w * 0.25) + 1, int(w * 0.75))
        fg_pixels = arr[y0:y1, x0:x1, :3].reshape(-1, 3)

    if len(fg_pixels) == 0:
        fg_pixels = arr[..., :3].reshape(-1, 3)

    rng = np.random.default_rng(42)
    if len(fg_pixels) > 6000:
        idx = rng.choice(len(fg_pixels), size=6000, replace=False)
        sample_rgb = fg_pixels[idx]
    else:
        sample_rgb = fg_pixels

    sample_lab = rgb_array_to_oklab(sample_rgb)
    unique_count = len(np.unique(sample_rgb, axis=0))
    k = max(1, min(3, unique_count, len(sample_lab)))
    km = KMeans(n_clusters=k, n_init=5, random_state=42)
    labels = km.fit_predict(sample_lab)

    counts = np.bincount(labels, minlength=k)
    order = np.argsort(-counts)
    total = float(counts.sum()) or 1.0

    swatches: list[dict[str, Any]] = []
    for c_idx in order:
        weight = round(float(counts[c_idx]) / total, 3)
        if weight <= 0:
            continue
        L, a, b_lab = [float(v) for v in km.cluster_centers_[c_idx]]
        C = math.sqrt(a * a + b_lab * b_lab)
        H = (math.degrees(math.atan2(b_lab, a))) % 360.0
        rgb_tuple = oklab_to_rgb_tuple(L, a, b_lab)
        undertone, value = _classify_undertone_and_value(L, C, H)
        swatches.append(
            {
                "hex": _rgb_to_hex(rgb_tuple),
                "L": round(L, 3),
                "C": round(C, 3),
                "H": round(H, 1),
                "weight": weight,
                "undertone": undertone,
                "value": value,
            }
        )

    dom = swatches[0]
    color_family, primary_color = _classify_color_family(dom["L"], dom["C"], dom["H"])
    return {
        "dominantHex": dom["hex"],
        "oklch": {"L": dom["L"], "C": dom["C"], "H": dom["H"]},
        "undertone": dom["undertone"],
        "value": dom["value"],
        "swatches": swatches,
        "suggestedColorFamily": color_family,
        "suggestedPrimaryColor": primary_color,
    }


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
