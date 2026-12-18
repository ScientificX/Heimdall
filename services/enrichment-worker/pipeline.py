"""Compatibility facade re-exporting the split `worker` package.

New code should import from `worker.*` directly. Kept so existing tools/tests
that import `pipeline` continue to work unchanged.
"""
from __future__ import annotations

from worker.color import (
    _classify_color_family,
    _classify_undertone_and_value,
    _rgb_to_hex,
    _srgb_to_linear,
    extract_oklch_swatches,
    oklab_border_matte,
    oklab_to_rgb_tuple,
    rgb_array_to_oklab,
)
from worker.config import (
    CELL_HEIGHT,
    CELL_WIDTH,
    MAX_BATCH_ITEMS,
    MAX_ZIP_BYTES,
    MAX_ZIP_ENTRY_BYTES,
    MAX_ZIP_ENTRIES,
    MAX_ZIP_UNCOMPRESSED_BYTES,
    STUDIO_HEIGHT,
    STUDIO_PAD,
    STUDIO_WIDTH,
    SUPPORTED_EXTENSIONS,
    _read_global_enrichment_config,
)
from worker.imaging import (
    _encode_jpeg,
    _encode_webp,
    _extract_exif_timestamp,
    _to_opaque_rgb,
    apply_cw_rotation,
    build_contact_sheets,
    extract_zip_images,
    normalize_image_bytes,
)
from worker.onnx_manager import OnnxSessionManager
from worker.segment import (
    _frame_studio_cutout,
    _harden_onnx_alpha,
    segment_and_extract_oklch,
)
from worker.triptych import (
    _compute_panel_qa,
    _crop_visible_alpha_bbox,
    _find_divider_band_3tier,
    _frame_portrait_panel,
    _load_scaled_font,
    compose_triptych_recipe,
    slice_triptych_bytes,
)
