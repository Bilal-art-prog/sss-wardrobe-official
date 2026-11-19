"""Option 1 test: Gemini locates the product, BiRefNet cuts out only that area.

1. Gemini (GEMINI_MODEL) gets the photo and returns the product's bounding box
   (box_2d = [ymin, xmin, ymax, xmax], 0-1000) as structured JSON.
2. The photo is cropped to that box plus a small margin.
3. BiRefNet_lite runs on the crop; anything outside the box is cleared.
Compares against BiRefNet on the full photo (test A) and saves D_detect_crop.jpg.
The Gemini key is read from sss-kit/.env.local and never printed.
"""
import base64
import glob
import io
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import test_inference as ti  # noqa: E402
import test_separate as ts  # noqa: E402

import numpy as np  # noqa: E402
import requests  # noqa: E402
from PIL import Image, ImageDraw  # noqa: E402

MARGIN = 0.04


def read_env(path):
    env = {}
    with open(path, encoding="utf-8-sig") as f:
        for line in f:
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    return env


ENV = read_env(os.path.join(ti.SITE_ROOT, ".env.local"))
KEY = ENV.get("GEMINI_API_KEY", "")
MODEL = ENV.get("GEMINI_MODEL") or "gemini-3.6-flash"

PROMPT = (
    "You are preparing a product photo for an online store that sells bags, caps, belts and accessories.\n"
    "Find the single product being sold in this photo. It is NOT a person, hand, arm, clothing being worn, book, glass, bed, sheet or any other prop.\n"
    "Return its tight bounding box as box_2d = [ymin, xmin, ymax, xmax], normalised to 0-1000. Include the whole product: straps, handles, chains and hardware.\n"
    "Say whether a hand or person overlaps the product. If hands, fingers or arms touch or overlap the product, return the box of each one as hands_2d (same format); otherwise an empty list.\n"
    "Never name a brand."
)
BOX = {"type": "array", "items": {"type": "integer"}, "minItems": 4, "maxItems": 4}
SCHEMA = {
    "type": "object",
    "properties": {
        "found": {"type": "boolean"},
        "label": {"type": "string"},
        "box_2d": BOX,
        "hand_or_person_overlaps": {"type": "boolean"},
        "hands_2d": {"type": "array", "items": BOX},
    },
    "required": ["found", "label", "box_2d", "hand_or_person_overlaps", "hands_2d"],
}


def detect(img):
    small = img.copy()
    small.thumbnail((1280, 1280))
    buf = io.BytesIO()
    small.save(buf, "JPEG", quality=88)
    body = {
        "contents": [{"role": "user", "parts": [
            {"text": PROMPT},
            {"inline_data": {"mime_type": "image/jpeg", "data": base64.b64encode(buf.getvalue()).decode()}},
        ]}],
        "generationConfig": {"responseMimeType": "application/json", "responseJsonSchema": SCHEMA, "temperature": 0},
    }
    url = f"https://generativelanguage.googleapis.com/v1beta/models/{MODEL}:generateContent"
    t = time.perf_counter()
    for attempt, wait in enumerate((0, 3, 8, 20), 1):
        time.sleep(wait)
        r = requests.post(url, headers={"x-goog-api-key": KEY, "Content-Type": "application/json"}, json=body, timeout=60)
        if r.status_code not in (429, 500, 502, 503, 504):
            break
        print(f"   Gemini HTTP {r.status_code} on attempt {attempt}, retrying")
    secs = time.perf_counter() - t
    data = r.json()
    if r.status_code != 200:
        msg = (data.get("error") or {}).get("message", "")
        raise RuntimeError(f"Gemini HTTP {r.status_code}: {msg.replace(KEY, '[KEY]')[:200]}")
    text = "".join(p.get("text", "") for p in data["candidates"][0]["content"]["parts"])
    return json.loads(text), secs, data.get("usageMetadata", {})


def detect_cached(img, out):
    """Gemini detection, saved to detect.json so pipeline changes can be re-tested without new API calls."""
    path = os.path.join(out, "detect.json")
    if os.path.exists(path) and "--fresh" not in sys.argv:
        with open(path, encoding="utf-8") as f:
            d = json.load(f)
        if "hands_2d" in d.get("det", {}):
            return d["det"], 0.0, {"cached": True}
    det, secs, usage = detect(img)
    os.makedirs(out, exist_ok=True)
    with open(path, "w", encoding="utf-8") as f:
        json.dump({"model": MODEL, "det": det}, f, indent=1)
    return det, secs, usage


def crop_cut(pipe, img, box):
    """Uses the worker's real pipeline (crop to box + BiRefNet + spill trim + mask clean-up)."""
    r = pipe.process(img, box=box)
    return r["cutout"], r["rect"], r["notes"]


def main():
    if not KEY:
        sys.exit("GEMINI_API_KEY missing in .env.local")
    print(f"model: {MODEL}")
    pipe = ti.pipeline.Pipeline()
    photos = sorted(p for p in glob.glob(os.path.join(ti.SITE_ROOT, "test-photos", "*")) if p.lower().endswith((".png", ".jpg", ".jpeg", ".webp")))
    for p in photos:
        name = os.path.splitext(os.path.basename(p))[0]
        out = os.path.join(ti.OUT_ROOT, name)
        img = Image.open(p).convert("RGB")
        try:
            det, g_secs, usage = detect_cached(img, out)
            hands = det.get("hands_2d") or []
            print(f"\n=== {name}: Gemini {'cached' if usage.get('cached') else f'{g_secs:.1f}s'} | found={det['found']} label='{det['label']}' box={det['box_2d']} hand/person overlaps={det['hand_or_person_overlaps']} hands={hands}")
            if not det["found"]:
                print("   no product found: would fall back to the full-photo cut-out")
                continue
            with ts.Meter() as m:
                cut, rect, notes = crop_cut(pipe, img, det["box_2d"])
            mk = np.asarray(cut.split()[-1])
            print(f"   BiRefNet on crop {rect[2] - rect[0]}x{rect[3] - rect[1]}: {m} | cut-out {cut.width}x{cut.height}, {(mk > 127).mean() * 100:.1f}% opaque | notes: {'; '.join(notes) or 'nothing needed'}")
            cut.save(os.path.join(out, "D_cutout.png"))
            boxed = img.copy()
            dr = ImageDraw.Draw(boxed)
            lw = max(3, img.width // 300)
            dr.rectangle(rect, outline=(220, 40, 40), width=lw)
            for hb in hands:
                x0, y0, x1, y1 = __import__("pipeline").box_to_px(hb, img.size)
                dr.rectangle((x0, y0, x1, y1), outline=(40, 90, 220), width=lw)
            row = [("Gemini box red, hands blue", boxed), ("Cut-out (spill trimmed)", cut), ("Cut-out on the SSS stage", ts.stage(cut))]
            ts.labelled_row(row, os.path.join(out, "E_detect_crop.jpg"), f"{name}: BiRefNet {m.secs:.1f}s | label '{det['label']}' | {'; '.join(notes)}"[:200])
        except Exception as e:
            print(f"ERROR {name}: {type(e).__name__}: {e}")


if __name__ == "__main__":
    main()
