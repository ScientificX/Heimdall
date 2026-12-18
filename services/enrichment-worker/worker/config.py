"""Worker configuration constants and mounted global-config reader."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from PIL import Image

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
    if len(here.parents) > 3:
        candidates.append(here.parents[3] / "data" / "system" / "global_config.json")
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
