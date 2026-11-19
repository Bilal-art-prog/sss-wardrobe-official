"""Real inference test with the downloaded pretrained weights.

For each input photo:
  1. BiRefNet_lite removes the background -> transparent PNG cut-out
  2. Real-ESRGAN (realesr-general-x4v3, the small model) enhances the cut-out
     when the photo is small (short side < 1000 px), 2x up to a sane size
  3. A side-by-side comparison sheet is saved for review

Usage:
  .venv/Scripts/python.exe tools/test_inference.py [photo ...]
With no arguments it processes every image in sss-kit/test-photos.
Outputs go to ai-worker/output/<photo name>/.
"""
import glob
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import compat  # noqa: E402

import numpy as np  # noqa: E402
import torch  # noqa: E402
from PIL import Image, ImageDraw  # noqa: E402

MODELS = compat.MODELS_DIR
OUT_ROOT = os.path.join(compat.WORKER_ROOT, "output")
SITE_ROOT = os.path.dirname(compat.WORKER_ROOT)
UPSCALE_IF_SHORT_SIDE_UNDER = 1000
torch.set_num_threads(max(1, os.cpu_count() // 2))


# ---------------- checkpoint verification ----------------
def verify_checkpoints():
    from safetensors.torch import load_file
    report = {}
    sd = load_file(os.path.join(MODELS, "BiRefNet_lite.safetensors"))
    report["BiRefNet_lite.safetensors"] = f"safetensors OK, {len(sd)} tensors"
    for name in ("realesr-general-x4v3.pth", "RealESRGAN_x4plus.pth"):
        ck = torch.load(os.path.join(MODELS, name), map_location="cpu", weights_only=True)
        key = "params_ema" if "params_ema" in ck else ("params" if "params" in ck else None)
        report[name] = f"torch checkpoint OK, key '{key}', {len(ck[key]) if key else len(ck)} tensors"
    return sd, report


# ---------------- models: the single implementation lives in ai-worker/pipeline.py ----------------
sys.path.insert(0, compat.WORKER_ROOT)
import pipeline  # noqa: E402

load_realesrgan = pipeline.load_realesrgan


def load_birefnet(state_dict=None):
    return pipeline.load_birefnet()


def remove_background(model, img):
    rgb = img.convert("RGB")
    mask = pipeline.birefnet_mask(model, rgb)
    out = rgb.copy()
    out.putalpha(mask)
    return out, mask


def enhance(upsampler, rgba):
    import cv2
    short = min(rgba.size)
    if short >= UPSCALE_IF_SHORT_SIDE_UNDER:
        return rgba, 1.0
    outscale = min(2.0, UPSCALE_IF_SHORT_SIDE_UNDER * 1.6 / short)
    bgra = cv2.cvtColor(np.asarray(rgba), cv2.COLOR_RGBA2BGRA)
    out, _ = upsampler.enhance(bgra, outscale=outscale)
    return Image.fromarray(cv2.cvtColor(out, cv2.COLOR_BGRA2RGBA)), outscale


# ---------------- comparison sheet ----------------
def checker(size, cell=16):
    w, h = size
    bg = Image.new("RGB", size, (235, 235, 235))
    d = ImageDraw.Draw(bg)
    for yy in range(0, h, cell):
        for xx in range(0, w, cell):
            if (xx // cell + yy // cell) % 2:
                d.rectangle([xx, yy, xx + cell - 1, yy + cell - 1], fill=(205, 205, 205))
    return bg


def sheet(original, cutout, enhanced, path, label):
    tiles, H = [], 420
    for title, im in (("Original", original), ("BiRefNet cut-out", cutout), ("Real-ESRGAN enhanced", enhanced)):
        k = H / im.height
        im = im.resize((max(1, int(im.width * k)), H), Image.LANCZOS)
        if im.mode == "RGBA":
            base = checker(im.size)
            base.paste(im, (0, 0), im)
            im = base
        canvas = Image.new("RGB", (im.width, H + 28), "white")
        canvas.paste(im.convert("RGB"), (0, 28))
        ImageDraw.Draw(canvas).text((6, 7), title, fill=(30, 24, 17))
        tiles.append(canvas)
    W = sum(t.width for t in tiles) + 10 * (len(tiles) + 1)
    out = Image.new("RGB", (W, H + 28 + 40), (247, 243, 236))
    x = 10
    for t in tiles:
        out.paste(t, (x, 10))
        x += t.width + 10
    ImageDraw.Draw(out).text((10, H + 46), label, fill=(30, 24, 17))
    out.save(path, quality=90)


def main(paths):
    t0 = time.perf_counter()
    state, report = verify_checkpoints()
    for k, v in report.items():
        print(f"checkpoint {k}: {v}")
    t = time.perf_counter()
    biref = load_birefnet(state)
    print(f"BiRefNet_lite loaded with strict key match in {time.perf_counter() - t:.1f}s")
    t = time.perf_counter()
    upsampler = load_realesrgan()
    print(f"Real-ESRGAN realesr-general-x4v3 loaded in {time.perf_counter() - t:.1f}s")

    for p in paths:
        name = os.path.splitext(os.path.basename(p))[0]
        out_dir = os.path.join(OUT_ROOT, name)
        os.makedirs(out_dir, exist_ok=True)
        img = Image.open(p)
        img.load()
        t = time.perf_counter()
        cut, mask = remove_background(biref, img)
        t_bg = time.perf_counter() - t
        t = time.perf_counter()
        enh, scale = enhance(upsampler, cut)
        t_sr = time.perf_counter() - t
        cut.save(os.path.join(out_dir, "cutout.png"))
        enh.save(os.path.join(out_dir, "enhanced.png"))
        m = np.asarray(mask)
        fg = (m > 127).mean() * 100
        soft = ((m > 10) & (m < 245)).mean() * 100
        label = f"{os.path.basename(p)}  {img.width}x{img.height}  |  BiRefNet {t_bg:.1f}s  |  Real-ESRGAN {('x%.2f, %.1fs' % (scale, t_sr)) if scale != 1 else 'skipped (already large)'}  ->  {enh.width}x{enh.height}"
        sheet(img.convert("RGB"), cut, enh, os.path.join(out_dir, "comparison.jpg"), label)
        print(f"{os.path.basename(p)}: {img.width}x{img.height} | BiRefNet {t_bg:.1f}s | foreground {fg:.1f}% | soft-edge pixels {soft:.1f}% | Real-ESRGAN {'x%.2f in %.1fs' % (scale, t_sr) if scale != 1 else 'skipped (already large)'} -> {enh.width}x{enh.height} | {out_dir}")
    print(f"total {time.perf_counter() - t0:.1f}s")


if __name__ == "__main__":
    args = sys.argv[1:]
    if not args:
        args = sorted(p for p in glob.glob(os.path.join(SITE_ROOT, "test-photos", "*")) if p.lower().endswith((".jpg", ".jpeg", ".png", ".webp")))
    if not args:
        sys.exit("No photos given and sss-kit/test-photos is empty.")
    main(args)
