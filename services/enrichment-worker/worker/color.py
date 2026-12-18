"""OKLab colour math, border matte fallback and 3-cluster OKLCH swatch extraction."""
from __future__ import annotations

import math
from typing import Any

import numpy as np
from PIL import Image, ImageFilter
from scipy import ndimage
from sklearn.cluster import KMeans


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
