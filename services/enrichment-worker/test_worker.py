import base64
import io
import time
import zipfile

from fastapi.testclient import TestClient
from PIL import Image, ImageDraw
import numpy as np
import pytest

from app import app
from pipeline import OnnxSessionManager, _harden_onnx_alpha, oklab_border_matte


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
