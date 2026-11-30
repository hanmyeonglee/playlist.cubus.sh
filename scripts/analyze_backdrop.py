#!/usr/bin/env python3
"""
Production backdrop matcher, subject-selective depth blur baker, and 8x5 Card Size Catalog solver.
Uses Wallhaven (2D illustrations + photos, SFW 16:9) + optional Pixabay (PIXABAY_API_KEY).
"""
import argparse
import io
import json
import os
import random
import urllib.parse
import urllib.request

import numpy as np
from PIL import Image, ImageEnhance, ImageFilter

CARD_CATALOG = {
    "info": [(2, 2), (2, 1), (1, 1)],
    "player": [(3, 1), (2, 1), (1, 1)],
    "clock": [(2, 1), (1, 1), (2, 2)],
    "queue": [(2, 3), (2, 2), (1, 2)],
    "lyrics": [(3, 3), (2, 3), (3, 4), (2, 1)],
}

VIZ_CATALOG = {
    "orb": [(2, 2), (1, 1)],
    "beat": [(2, 2), (2, 1), (1, 1)],
    "drums": [(2, 2), (3, 1), (2, 1)],
    "wave": [(2, 2), (3, 1), (4, 1), (2, 1)],
    "spectrum": [(2, 2), (3, 1), (4, 1), (2, 1)],
}


def build_queries(title, artist, bpm, viz_mode):
    low = f"{title} {artist}".lower()
    if any(k in low for k in ("별", "행성", "star", "planet", "cosmos", "moon", "galaxy", "night")):
        return [("starry night sky", "010"), ("galaxy cosmos", "010"), ("milky way night", "100")], "illustration"
    if any(k in low for k in ("light", "neon", "city", "midnight", "cyber", "drive")) or bpm >= 150:
        return [("neon city night", "010"), ("cyberpunk street", "010"), ("neon night city", "100")], "illustration"
    if viz_mode == "wave" or bpm < 95:
        return [("dreamy sunset landscape", "010"), ("peaceful night sky", "010"), ("misty forest morning", "100")], "illustration"
    return [("warm city lights", "100"), ("golden hour bokeh", "100"), ("sunset skyline", "010")], "photo"


def fetch_candidates(queries, pixabay_key):
    cands = []
    seen = set()

    for q, cat in queries:
        params = urllib.parse.urlencode({
            "q": q,
            "categories": cat,
            "purity": "100",
            "ratios": "16x9,16x10",
            "sorting": "favorites",
        })
        url = f"https://wallhaven.cc/api/v1/search?{params}"
        req = urllib.request.Request(url, headers={"User-Agent": "playlist.cubus.sh/1.0"})
        try:
            with urllib.request.urlopen(req, timeout=8) as r:
                d = json.loads(r.read().decode())
            for it in d.get("data", [])[:3]:
                wid = "wh_" + it["id"]
                if wid in seen:
                    continue
                seen.add(wid)
                cands.append({
                    "id": wid,
                    "style": "illustration" if cat == "010" else "photo",
                    "thumb_url": it["thumbs"]["large"],
                    "full_url": it["path"],
                    "source": it["url"],
                })
        except Exception:
            pass

    if pixabay_key:
        q0 = queries[0][0]
        params = urllib.parse.urlencode({
            "key": pixabay_key,
            "q": q0,
            "image_type": "all",
            "orientation": "horizontal",
            "safesearch": "true",
            "per_page": 6,
        })
        try:
            req = urllib.request.Request(f"https://pixabay.com/api/?{params}", headers={"User-Agent": "playlist.cubus.sh/1.0"})
            with urllib.request.urlopen(req, timeout=8) as r:
                d = json.loads(r.read().decode())
            for it in d.get("hits", [])[:4]:
                pid = f"px_{it['id']}"
                if pid in seen:
                    continue
                seen.add(pid)
                cands.append({
                    "id": pid,
                    "style": "illustration" if it.get("type") == "illustration" else "photo",
                    "thumb_url": it.get("webformatURL", ""),
                    "full_url": it.get("largeImageURL", ""),
                    "source": it.get("pageURL", ""),
                })
        except Exception:
            pass

    return cands[:8]


def download_img(url):
    req = urllib.request.Request(url, headers={"User-Agent": "playlist.cubus.sh/1.0"})
    with urllib.request.urlopen(req, timeout=15) as r:
        return Image.open(io.BytesIO(r.read())).convert("RGB")


def crop_16_9(img, tw=1920, th=1080):
    w, h = img.size
    tr, cr = tw / th, w / h
    if cr > tr:
        nw = int(h * tr)
        img = img.crop(((w - nw) // 2, 0, (w - nw) // 2 + nw, h))
    else:
        nh = int(w / tr)
        img = img.crop((0, (h - nh) // 2, w, (h - nh) // 2 + nh))
    return img.resize((tw, th), Image.Resampling.LANCZOS)


def compute_saliency_mask(img):
    """Dark-probe gamma boost + center-weighted color/edge contrast saliency (fast pure NumPy/Pillow)."""
    small = img.resize((320, 180), Image.Resampling.LANCZOS)
    probe = ImageEnhance.Brightness(small).enhance(1.35)
    rgb = np.asarray(probe, dtype=np.float32) / 255.0
    gray = 0.2126 * rgb[:, :, 0] + 0.7152 * rgb[:, :, 1] + 0.0722 * rgb[:, :, 2]

    gx = np.abs(np.diff(gray, axis=1, prepend=gray[:, :1]))
    gy = np.abs(np.diff(gray, axis=0, prepend=gray[:1, :]))
    edge = gx + gy

    mean_rgb = rgb.mean(axis=(0, 1), keepdims=True)
    color_dist = np.sqrt(((rgb - mean_rgb) ** 2).sum(axis=2))

    # Rule-of-thirds / center compositional prior (penalizes cropped edge objects)
    yy, xx = np.mgrid[0:180, 0:320]
    cx = (xx / 320.0 - 0.5) / 0.36
    cy = (yy / 180.0 - 0.52) / 0.38
    center_w = np.exp(-0.5 * (cx * cx + cy * cy))

    sal = (edge * 1.8 + color_dist * 0.9) * (0.25 + 0.75 * center_w)
    sal_img = Image.fromarray((np.clip(sal / (sal.max() + 1e-6), 0, 1) * 255).astype(np.uint8), mode="L")
    sal_img = sal_img.filter(ImageFilter.GaussianBlur(radius=12))
    arr = np.asarray(sal_img, dtype=np.float32) / 255.0
    if arr.max() > 0:
        arr = np.clip((arr - 0.25) / 0.65, 0.0, 1.0)
    mask = Image.fromarray((arr * 255).astype(np.uint8), mode="L")
    return mask, arr


def mask_to_grid(arr):
    h, w = arr.shape
    return [
        [round(float(arr[int(r * h / 5):int((r + 1) * h / 5), int(c * w / 8):int((c + 1) * w / 8)].mean()), 3)
         for c in range(8)]
        for r in range(5)
    ]


def extract_palette(img):
    small = img.resize((48, 27), Image.Resampling.LANCZOS)
    pixels = list(small.getdata())
    def lum(c): return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]
    def sat(c):
        mx, mn = max(c), min(c)
        return 0 if mx == 0 else (mx - mn) / mx
    by_lum = sorted(pixels, key=lum)
    dark = by_lum[len(by_lum) // 10]
    dark = (max(10, min(42, dark[0])), max(12, min(48, dark[1])), max(20, min(64, dark[2])))
    vibrant = sorted(pixels, key=lambda c: sat(c) * (0.35 + 0.65 * (lum(c) / 255.0)), reverse=True)
    c0 = vibrant[len(vibrant) // 12]
    c1 = next((c for c in vibrant if sum(abs(a - b) for a, b in zip(c, c0)) > 95), vibrant[len(vibrant) // 3])
    bright = sorted(pixels, key=lambda c: lum(c) * (0.55 + 0.45 * sat(c)), reverse=True)
    c3 = bright[len(bright) // 10]
    return ["#{:02x}{:02x}{:02x}".format(*c) for c in (c0, c1, dark, c3)]


def solve_layout(grid, viz_mode, include_lyrics, seed=None):
    rng = random.Random(seed)
    cards = ["lyrics", "queue", "visualizer", "info", "player", "clock"] if include_lyrics else [
        "queue", "visualizer", "info", "player", "clock"
    ]
    cat = dict(CARD_CATALOG)
    cat["visualizer"] = VIZ_CATALOG.get(viz_mode, [(2, 2), (2, 1)])

    # Pick one of 6 distinct compositional archetypes so every song feels fresh while avoiding the Subject
    archetype = rng.choice([
        "left_heavy",
        "right_heavy",
        "split_frame",
        "cinematic_bands",
        "diagonal_a",
        "diagonal_b",
    ])

    def occ(x, y, w, h):
        tot = pk = 0.0
        for yy in range(y, y + h):
            for xx in range(x, x + w):
                v = grid[yy][xx]
                tot += v * v
                if v > pk:
                    pk = v
        return tot, pk

    def prior(cid, x, y, w, h):
        cx = x + w / 2.0
        cy = y + h / 2.0
        b = rng.uniform(-0.55, 0.55)

        if archetype == "left_heavy":
            b += (cx / 8.0) * 1.1
        elif archetype == "right_heavy":
            b += ((8.0 - cx) / 8.0) * 1.1
        elif archetype == "split_frame":
            b -= (abs(cx - 4.0) / 4.0) * 1.1
        elif archetype == "cinematic_bands":
            b -= (abs(cy - 2.5) / 2.5) * 1.2
        elif archetype == "diagonal_a":
            b += abs((cx / 8.0) - (cy / 5.0)) * 0.9
        elif archetype == "diagonal_b":
            b += abs(((8.0 - cx) / 8.0) - (cy / 5.0)) * 0.9

        if cid == "player" and (y == 4 or y == 0):
            b -= 0.9
        elif cid == "lyrics" and h >= 3:
            b -= 0.45
        elif cid == "visualizer" and w * h >= 2:
            b -= 0.3
        return b

    rng.shuffle(cards)
    if "lyrics" in cards:
        cards.remove("lyrics")
        cards.insert(0, "lyrics")

    cand_lists = {}
    for cid in cards:
        cs = []
        for w, h in cat[cid]:
            for y in range(6 - h):
                for x in range(9 - w):
                    o, pk = occ(x, y, w, h)
                    cs.append((o * 14.0 + (pk ** 2) * 4.0 + prior(cid, x, y, w, h), x, y, w, h))
        cs.sort(key=lambda t: t[0])
        cand_lists[cid] = cs[:26]

    beam = [(0.0, 0, {})]
    for cid in cards:
        nxt = []
        for cost, mask, placed in beam:
            for sc, x, y, w, h in cand_lists[cid]:
                cm = 0
                for yy in range(y, y + h):
                    for xx in range(x, x + w):
                        cm |= 1 << (yy * 8 + xx)
                if mask & cm:
                    continue
                np_map = dict(placed)
                np_map[cid] = {"x": x, "y": y, "w": w, "h": h}
                nxt.append((cost + sc, mask | cm, np_map))
        nxt.sort(key=lambda t: t[0])
        beam = nxt[:50]

    best = min(beam, key=lambda item: item[0] + max(0, sum(v["w"] * v["h"] for v in item[2].values()) - 26) * 0.6)
    return best[2]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--title", required=True)
    ap.add_argument("--artist", default="")
    ap.add_argument("--bpm", type=float, default=120)
    ap.add_argument("--viz", default="orb")
    ap.add_argument("--queries", default="")
    ap.add_argument("--image-url", default="")
    ap.add_argument("--style", default="photo")
    ap.add_argument("--source", default="")
    ap.add_argument("--has-lyrics", action="store_true")
    ap.add_argument("--out", required=True)
    args = ap.parse_args()

    scored = []
    if args.image_url.strip():
        winner = {
            "id": "custom",
            "style": args.style or "photo",
            "full_url": args.image_url.strip(),
            "source": args.source or "",
        }
    else:
        queries, pref_style = build_queries(args.title, args.artist, args.bpm, args.viz)
        if args.queries.strip():
            llm_qs = [q.strip() for q in args.queries.split("|") if q.strip()]
            if llm_qs:
                cat_primary = "010" if pref_style == "illustration" else "100"
                cat_alt = "100" if cat_primary == "010" else "010"
                queries = [(llm_qs[0], cat_primary), (llm_qs[0], cat_alt)] + [(q, cat_primary) for q in llm_qs[1:2]] + queries[:1]
        cands = fetch_candidates(queries, os.environ.get("PIXABAY_API_KEY", "").strip())
        if not cands:
            raise SystemExit("no backdrop candidates found")

        for c in cands:
            try:
                thumb = download_img(c["thumb_url"])
                _, arr = compute_saliency_mask(thumb)
                cov = float(arr.mean())
                comp = max(0.0, 1.0 - abs(cov - 0.30) / 0.35)
                bias = 0.08 if c["style"] == pref_style else 0.0
                scored.append((comp + bias, c))
            except Exception:
                pass
        if not scored:
            raise SystemExit("all candidates failed download")

        scored.sort(key=lambda x: x[0], reverse=True)
        winner = scored[0][1]

    full_img = crop_16_9(download_img(winner["full_url"]))
    mask, arr = compute_saliency_mask(full_img)

    cov = float(arr.mean())
    if cov < 0.03 or cov > 0.65:
        comp = ImageEnhance.Brightness(full_img.filter(ImageFilter.GaussianBlur(radius=3))).enhance(0.82)
    else:
        feathered = mask.resize(full_img.size, Image.Resampling.BICUBIC).filter(ImageFilter.GaussianBlur(radius=14))
        bg = ImageEnhance.Brightness(full_img.filter(ImageFilter.GaussianBlur(radius=6))).enhance(0.76)
        fg = ImageEnhance.Brightness(full_img).enhance(0.96)
        comp = Image.composite(fg, bg, feathered)
    comp.save(args.out, format="WEBP", quality=84, method=4)

    grid = mask_to_grid(arr)
    layout = solve_layout(grid, args.viz, args.has_lyrics)
    palette = extract_palette(full_img)

    out_payload = {
        "backdrop_style": winner["style"],
        "backdrop_source": winner["source"],
        "palette": palette,
        "subject_grid": grid,
        "layout": layout,
    }
    if scored:
        out_payload["backdrop_candidates"] = [
            {
                "id": c["id"],
                "style": c["style"],
                "thumb_url": c["thumb_url"],
                "full_url": c["full_url"],
                "source": c["source"],
            }
            for _, c in scored[:5]
        ]
    print(json.dumps(out_payload))


if __name__ == "__main__":
    main()
