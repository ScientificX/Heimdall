import base64
import io
import time
import zipfile

from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
import numpy as np
import pytest

from app import app
from worker.color import oklab_border_matte
from worker.onnx_manager import OnnxSessionManager
from worker.segment import _harden_onnx_alpha


def _make_garment_jpeg(color=(28, 42, 68), bg=(238, 238, 236), size=(600, 800)) -> bytes:
    img = Image.new("RGB", size, bg)
    draw = ImageDraw.Draw(img)
    # Shirt-like silhouette in the middle
    draw.rectangle([160, 140, 440, 680], fill=color)
    draw.rectangle([90, 140, 170, 420], fill=color)
    draw.rectangle([430, 140, 510, 420], fill=color)
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=92)
    return buf.getvalue()


def _make_triptych_png(size=(1920, 1080)) -> bytes:
    img = Image.new("RGB", size, (36, 40, 50))
    draw = ImageDraw.Draw(img)
    # Distinct panels
    draw.rectangle([0, 0, 634, 1080], fill=(35, 50, 75))
    draw.rectangle([646, 0, 1274, 1080], fill=(60, 45, 40))
    draw.rectangle([1286, 0, 1920, 1080], fill=(40, 65, 55))
    # Bright vertical white dividers at W/3 and 2W/3 (lum > 228)
    draw.rectangle([634, 0, 646, 1080], fill=(252, 252, 252))
    draw.rectangle([1274, 0, 1286, 1080], fill=(252, 252, 252))
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    return buf.getvalue()


def test_health_ok(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DISABLE_ONNX", "1")
    client = TestClient(app)
    res = client.get("/health")
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["onnxEnabled"] is False


def test_normalize_batch_zip_and_guard(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DISABLE_ONNX", "1")
    client = TestClient(app)

    # Build valid 3-item ZIP
    zbuf = io.BytesIO()
    with zipfile.ZipFile(zbuf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("shirt_1.jpg", _make_garment_jpeg((29, 40, 58)))
        zf.writestr("shirt_2.jpg", _make_garment_jpeg((140, 142, 146)))
        zf.writestr("__MACOSX/._shirt_1.jpg", b"junk")
        zf.writestr("trousers_1.jpg", _make_garment_jpeg((60, 43, 36)))

    res = client.post(
        "/normalize-batch",
        files={"zip_file": ("wardrobe.zip", zbuf.getvalue(), "application/zip")},
    )
    assert res.status_code == 200
    data = res.json()
    assert data["totalItems"] == 3
    assert len(data["sheets"]) == 1
    assert data["sheets"][0]["width"] == 1620
    assert data["sheets"][0]["height"] == 2040
    assert data["sheets"][0]["cellLabels"] == ["#01", "#02", "#03"]

    # Reject traversal ZIP
    bad_buf = io.BytesIO()
    with zipfile.ZipFile(bad_buf, "w") as zf:
        zf.writestr("../escape.jpg", _make_garment_jpeg())
    bad_res = client.post(
        "/normalize-batch",
        files={"zip_file": ("bad.zip", bad_buf.getvalue(), "application/zip")},
    )
    assert bad_res.status_code == 400


def test_segment_and_oklch_800x960_and_rotation(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DISABLE_ONNX", "1")
    client = TestClient(app)

    navy_jpg = _make_garment_jpeg(color=(26, 39, 64), bg=(240, 240, 238))
    res = client.post(
        "/segment-and-oklch",
        files={"file": ("navy.jpg", navy_jpg, "image/jpeg")},
        data={"method": "oklab", "rotationCw": "0"},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["segmented"] is True
    assert body["segmentationMethod"] == "oklab"
    assert 0.03 < body["fgRatio"] < 0.96
    assert body["cutoutWidth"] == 800
    assert body["cutoutHeight"] == 960
    assert body["suggestedColorFamily"] == "navy"
    assert len(body["swatches"]) >= 1

    cutout_raw = base64.b64decode(body["cutoutWebpBase64"])
    with Image.open(io.BytesIO(cutout_raw)) as cutout_img:
        assert cutout_img.size == (800, 960)
        assert cutout_img.mode == "RGBA"
        # Corners must be transparent
        assert cutout_img.getpixel((0, 0))[3] == 0

    # Verify 90 CW rotation flips card dimensions
    rect_img = Image.new("RGB", (500, 300), (240, 240, 238))
    ImageDraw.Draw(rect_img).rectangle([120, 60, 380, 240], fill=(30, 45, 70))
    rbuf = io.BytesIO()
    rect_img.save(rbuf, format="JPEG")
    rot_res = client.post(
        "/segment-and-oklch",
        json={
            "imageBase64": base64.b64encode(rbuf.getvalue()).decode("ascii"),
            "rotationCw": 90,
            "method": "oklab",
        },
    )
    assert rot_res.status_code == 200
    rot_body = rot_res.json()
    assert rot_body["cardWidth"] == 300
    assert rot_body["cardHeight"] == 500


def test_slice_triptych(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DISABLE_ONNX", "1")
    client = TestClient(app)

    triptych_png = _make_triptych_png()
    res = client.post(
        "/slice-triptych",
        files={"file": ("triptych.png", triptych_png, "image/png")},
    )
    assert res.status_code == 200
    body = res.json()
    assert body["detectedByLumThreshold"] is True
    assert len(body["panels"]) == 3

    # Verify solid/blank panel is flagged qaPassed=False
    blank_res = client.post(
        "/slice-triptych",
        files={"file": ("solid_panels.png", _make_triptych_png(), "image/png")},
    )
    assert blank_res.status_code == 200
    blank_body = blank_res.json()
    assert blank_body["allPanelsGeometryValid"] is True
    assert blank_body["allPanelsQaPassed"] is False
    for p in body["panels"]:
        assert p["width"] == 720
        assert p["height"] == 1280
        raw = base64.b64decode(p["webpBase64"])
        with Image.open(io.BytesIO(raw)) as im:
            assert im.size == (720, 1280)


def test_onnx_idle_unload_timer() -> None:
    mgr = OnnxSessionManager(model_name="isnet-general-use", idle_unload_sec=0.15)
    mgr._session = object()
    mgr._last_used_mono = time.monotonic() - 0.5
    assert mgr.reap_if_idle() is True
    assert mgr.status()["onnxLoaded"] is False


def test_harden_onnx_alpha_rejects_ghosts_and_fills_interiors() -> None:
    # 1. Ghostly faint mask -> rejected cleanly
    ghost = Image.new("RGBA", (200, 240), (240, 240, 240, 0))
    ghost_alpha = np.zeros((240, 200), dtype=np.uint8)
    ghost_alpha[40:200, 40:160] = 60
    ghost.putalpha(Image.fromarray(ghost_alpha))
    _, ok_ghost = _harden_onnx_alpha(ghost)
    assert ok_ghost is False

    # 2. Strong garment outline with hollow center -> solidified cleanly
    hollow = Image.new("RGBA", (200, 240), (30, 45, 70, 0))
    ring_alpha = np.zeros((240, 200), dtype=np.uint8)
    ring_alpha[40:200, 40:160] = 220
    ring_alpha[70:170, 70:130] = 20  # hollow low-alpha interior
    hollow.putalpha(Image.fromarray(ring_alpha))
    solidified, ok_solid = _harden_onnx_alpha(hollow)
    assert ok_solid is True
    out_alpha = np.asarray(solidified.split()[3], dtype=np.uint8)
    assert out_alpha[120, 100] == 255


def test_oklab_full_bleed_guard_preserves_closeup() -> None:
    # Full-bleed off-white close-up with tiny fold shadows should remain unshredded (alpha=255)
    im = Image.new("RGB", (240, 280), (242, 242, 240))
    draw = ImageDraw.Draw(im)
    draw.line([(40, 60), (200, 220)], fill=(230, 230, 228), width=4)
    out = oklab_border_matte(im)
    alpha = np.asarray(out.split()[3], dtype=np.uint8)
    assert int((alpha == 255).all()) == 1


def test_compose_triptych_recipe_3col_sheet(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DISABLE_ONNX", "1")
    client = TestClient(app)

    # Create RGBA transparent cutout + RGB card items across 3 panels (including 1-piece dress panel)
    rgba_cutout = Image.new("RGBA", (800, 960), (0, 0, 0, 0))
    ImageDraw.Draw(rgba_cutout).rectangle([200, 120, 600, 860], fill=(32, 48, 82, 255))
    cbuf = io.BytesIO()
    rgba_cutout.save(cbuf, format="WEBP")
    cutout_b64 = base64.b64encode(cbuf.getvalue()).decode("ascii")

    shoe_b64 = base64.b64encode(_make_garment_jpeg(color=(24, 24, 28), size=(400, 320))).decode("ascii")
    skirt_b64 = base64.b64encode(_make_garment_jpeg(color=(120, 42, 58), size=(500, 620))).decode("ascii")

    res = client.post(
        "/compose-triptych-recipe",
        json={
            "canvasWidth": 1920,
            "canvasHeight": 1080,
            "panels": [
                {
                    "label": "PANEL 1",
                    "subtitle": "SHARP TAILORING",
                    "items": [
                        {"role": "one_piece", "name": "Navy Wool Midi Dress", "imageBase64": cutout_b64},
                        {"role": "footwear", "name": "Black Leather Boots", "imageBase64": shoe_b64},
                    ],
                },
                {
                    "label": "PANEL 2",
                    "subtitle": "SMART OFFICE",
                    "items": [
                        {"role": "top", "name": "Navy Blazer", "imageBase64": cutout_b64},
                        {"role": "bottom", "name": "Burgundy Midi Skirt", "imageBase64": skirt_b64},
                        {"role": "footwear", "name": "Black Pumps", "imageBase64": shoe_b64},
                    ],
                },
                {
                    "label": "PANEL 3",
                    "subtitle": "EVENING DRINKS",
                    "items": [
                        {"role": "one_piece", "name": "Satin Slip Dress", "imageBase64": skirt_b64},
                        {"role": "footwear", "name": "Slingback Heels", "imageBase64": shoe_b64},
                    ],
                },
            ],
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["width"] == 1920
    assert body["height"] == 1080
    assert body["panelCount"] == 3

    raw = base64.b64decode(body["webpBase64"])
    with Image.open(io.BytesIO(raw)) as sheet:
        assert sheet.size == (1920, 1080)
        # Solid #FFFFFF dividers must appear at x=640 and x=1280
        r1, g1, b1 = sheet.getpixel((640, 540))
        r2, g2, b2 = sheet.getpixel((1280, 540))
        assert r1 > 245 and g1 > 245 and b1 > 245
        assert r2 > 245 and g2 > 245 and b2 > 245


def test_compose_triptych_recipe_1col_2x2_board(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DISABLE_ONNX", "1")
    client = TestClient(app)

    item_colors = [
        (45, 70, 120),
        (150, 45, 60),
        (35, 110, 75),
        (190, 140, 40),
    ]
    items = []
    for i, col in enumerate(item_colors):
        b64 = base64.b64encode(_make_garment_jpeg(color=col, size=(420, 520))).decode("ascii")
        items.append({"role": f"SLOT{i + 1}", "name": f"Garment {i + 1}", "imageBase64": b64})

    res = client.post(
        "/compose-triptych-recipe",
        json={
            "canvasWidth": 1080,
            "canvasHeight": 1280,
            "panels": [
                {
                    "label": "PANEL 1",
                    "subtitle": "OFFICE SMART",
                    "items": items,
                }
            ],
        },
    )
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["width"] == 1080
    assert body["height"] == 1280
    assert body["panelCount"] == 1
    assert body["dividerBands"] == []

    raw = base64.b64decode(body["webpBase64"])
    with Image.open(io.BytesIO(raw)) as board:
        assert board.size == (1080, 1280)
        arr = np.asarray(board, dtype=np.uint8)
        bg = np.array([244, 243, 239], dtype=np.int16)
        # Verify all 4 2x2 quadrants contain painted garment pixels distinct from background
        for y0, y1 in [(80, 660), (660, 1250)]:
            for x0, x1 in [(20, 540), (540, 1060)]:
                quad = arr[y0:y1, x0:x1, :].astype(np.int16)
                diff = np.abs(quad - bg).max(axis=-1)
                assert int((diff > 25).sum()) > 10000


def test_slice_triptych_3tier_seams_and_head_to_shoe_preservation(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DISABLE_ONNX", "1")
    client = TestClient(app)

    # 1. White-shirt spoof near W/3 - 40 over dark trousers + real #FFFFFF divider shifted to x=668
    img = Image.new("RGB", (1920, 1080), (54, 58, 66))
    draw = ImageDraw.Draw(img)
    # Textured subject strokes so visual-detail QA passes
    for y in range(100, 980, 28):
        draw.rectangle([120, y, 420, y + 12], fill=(95, 110, 132))
        draw.rectangle([780, y, 1120, y + 12], fill=(125, 92, 78))
        draw.rectangle([1420, y, 1780, y + 12], fill=(78, 118, 96))

    # Bright white shirt top (y=120..520) over dark navy trousers (y=521..980) right at x=595..625
    draw.rectangle([590, 120, 628, 520], fill=(250, 250, 250))
    draw.rectangle([590, 521, 628, 980], fill=(18, 22, 34))
    # Actual full-height white divider shifted to x=666..676 and dark Tier-2 divider at x=1290..1300
    draw.rectangle([666, 0, 676, 1080], fill=(254, 254, 254))
    draw.rectangle([1290, 0, 1300, 1080], fill=(12, 12, 14))

    # Narrow panel 2 (676..1290 = 614px -> aspect 0.568, let's also test narrow right panel 1300..1760 if 1760w)
    # Place crown marker at very top (y=0..16) and shoe marker at very bottom (y=1064..1080) of narrow right panel
    narrow_img = img.crop((0, 0, 1780, 1080))  # right panel width = 1780 - 1301 = 479px (aspect 0.443 < 0.5625!)
    ndraw = ImageDraw.Draw(narrow_img)
    ndraw.rectangle([1480, 0, 1600, 18], fill=(250, 40, 180))      # top-of-head crown marker
    ndraw.rectangle([1480, 1062, 1600, 1079], fill=(30, 235, 240)) # bottom-of-shoe sole marker

    buf = io.BytesIO()
    narrow_img.save(buf, format="PNG")

    res = client.post(
        "/slice-triptych",
        files={"file": ("spoof_and_narrow.png", buf.getvalue(), "image/png")},
    )
    assert res.status_code == 200
    body = res.json()
    d1, d2 = body["dividers"]
    # Divider 1 must lock onto real divider ~666..677 (NOT the white shirt at 590..628!)
    assert 660 <= d1["start"] <= 672
    assert d1["tier"] == "bright_band"
    # Divider 2 must detect the dark uniform bar ~1290..1301 via Tier 2
    assert 1285 <= d2["start"] <= 1296
    assert d2["tier"] == "uniform_edge_band"
    assert body["allPanelsGeometryValid"] is True
    assert body["allPanelsQaPassed"] is True

    right_panel = body["panels"][2]
    assert right_panel["framingMode"] == "vertical_preserve_edge_pad"
    r_bytes = base64.b64decode(right_panel["webpBase64"])
    with Image.open(io.BytesIO(r_bytes)) as rim:
        assert rim.size == (720, 1280)
        rarr = np.asarray(rim, dtype=np.uint8)
        # Crown marker at top rows and shoe marker at bottom rows must BOTH survive uncropped!
        top_band = rarr[:20, :, :]
        bot_band = rarr[-20:, :, :]
        assert int(((top_band[:, :, 0] > 190) & (top_band[:, :, 2] > 120)).sum()) > 50
        assert int(((bot_band[:, :, 1] > 180) & (bot_band[:, :, 2] > 180)).sum()) > 50


def test_slice_triptych_tier3_borderless_gutter(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DISABLE_ONNX", "1")
    client = TestClient(app)

    # Borderless 3-panel image (no white > 225 divider and no narrow uniform bar), with noisy subjects and calm gutters at x=645 & x=1275
    rng = np.random.default_rng(7)
    arr = rng.integers(55, 165, size=(720, 1920, 3), dtype=np.uint8)
    # Smooth gradient gutters (not flat enough for Tier-2 uniform bar, not bright > 225 for Tier-1)
    grad_y = np.linspace(80, 140, 720, dtype=np.uint8)[:, None, None]
    arr[:, 638:652, :] = grad_y
    arr[:, 1268:1282, :] = grad_y
    im = Image.fromarray(arr)
    buf = io.BytesIO()
    im.save(buf, format="PNG")

    res = client.post(
        "/slice-triptych",
        files={"file": ("borderless.png", buf.getvalue(), "image/png")},
    )
    assert res.status_code == 200
    body = res.json()
    d1, d2 = body["dividers"]
    assert d1["tier"] == "min_energy_seam"
    assert d2["tier"] == "min_energy_seam"
    assert 635 <= d1["start"] <= 654
    assert 1265 <= d2["start"] <= 1284
    assert len(body["panels"]) == 3

    # Verify solid/blank panel is flagged qaPassed=False
    blank_res = client.post(
        "/slice-triptych",
        files={"file": ("solid_panels.png", _make_triptych_png(), "image/png")},
    )
    assert blank_res.status_code == 200
    blank_body = blank_res.json()
    assert blank_body["allPanelsGeometryValid"] is True
    assert blank_body["allPanelsQaPassed"] is False


def test_global_config_enrichment_hydration(monkeypatch: pytest.MonkeyPatch) -> None:
    import worker.onnx_manager as onnx_manager_mod

    monkeypatch.delenv("REMBG_MODEL", raising=False)
    monkeypatch.delenv("ONNX_IDLE_UNLOAD_SEC", raising=False)
    monkeypatch.setattr(
        onnx_manager_mod,
        "_read_global_enrichment_config",
        lambda: {"onnxModel": "u2net_cloth_seg", "onnxIdleUnloadSec": 120, "maxZipMb": 95},
    )
    mgr = OnnxSessionManager()
    assert mgr.model_name == "u2net_cloth_seg"
    assert mgr.idle_unload_sec == 120.0


def test_read_global_enrichment_config_shallow_container_path(monkeypatch: pytest.MonkeyPatch) -> None:
    import worker.config as worker_config

    # Inside Docker container, __file__ is /app/worker/config.py (len(parents) == 3 -> no parents[3])
    monkeypatch.setattr(worker_config, "__file__", "/app/worker/config.py")
    cfg = worker_config._read_global_enrichment_config()
    assert isinstance(cfg, dict)


def _make_jpeg_with_exif_datetime(color: tuple[int, int, int], dt_str: str) -> bytes:
    img = Image.new("RGB", (200, 240), color)
    exif = Image.Exif()
    exif[36867] = dt_str  # DateTimeOriginal
    buf = io.BytesIO()
    img.save(buf, format="JPEG", quality=90, exif=exif.tobytes())
    return buf.getvalue()


def test_normalize_batch_preserve_order_ignores_exif_sort(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DISABLE_ONNX", "1")
    client = TestClient(app)

    # First uploaded file has LATER EXIF timestamp than second file
    f1 = _make_jpeg_with_exif_datetime((20, 40, 80), "2026:12:17 12:00:00")
    f2 = _make_jpeg_with_exif_datetime((140, 50, 40), "2026:12:10 08:00:00")

    # Default preserve_order=false sorts chronologically -> 02_older comes first
    default_res = client.post(
        "/normalize-batch",
        files=[
            ("files", ("01_newer.jpg", f1, "image/jpeg")),
            ("files", ("02_older.jpg", f2, "image/jpeg")),
        ],
    )
    assert default_res.status_code == 200
    assert [it["originalFilename"] for it in default_res.json()["items"]] == [
        "02_older.jpg",
        "01_newer.jpg",
    ]

    # preserve_order=true keeps exact upload order -> 01_newer comes first
    preserved_res = client.post(
        "/normalize-batch",
        files=[
            ("files", ("01_newer.jpg", f1, "image/jpeg")),
            ("files", ("02_older.jpg", f2, "image/jpeg")),
        ],
        data={"preserve_order": "true"},
    )
    assert preserved_res.status_code == 200
    assert [it["originalFilename"] for it in preserved_res.json()["items"]] == [
        "01_newer.jpg",
        "02_older.jpg",
    ]

    # camelCase preserveOrder=true alias also honored
    camel_res = client.post(
        "/normalize-batch",
        files=[
            ("files", ("01_newer.jpg", f1, "image/jpeg")),
            ("files", ("02_older.jpg", f2, "image/jpeg")),
        ],
        data={"preserveOrder": "true"},
    )
    assert camel_res.status_code == 200
    assert [it["originalFilename"] for it in camel_res.json()["items"]] == [
        "01_newer.jpg",
        "02_older.jpg",
    ]
