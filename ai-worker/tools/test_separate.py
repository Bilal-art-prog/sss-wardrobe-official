"""Separate and combined tests on real product photos.

For every photo in sss-kit/test-photos:
  A. BiRefNet alone: original -> transparent cut-out (+ preview on the SSS cream stage)
  B. Real-ESRGAN alone: a 512 px copy of the photo (simulating a small phone photo)
     upscaled 2x, compared with ordinary bicubic resizing, with a zoomed detail crop
  C. Recommended pipeline: enhance the full photo first (only if short side < 1000 px),
     then cut out. This avoids the dark edge halo seen when enhancing a cut-out.
Records time, peak memory (RSS) and average CPU use for every step.
Outputs: ai-worker/output/<photo>/
"""
import glob
import os
import sys
import threading
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import compat  # noqa: E402
import test_inference as ti  # noqa: E402

import numpy as np  # noqa: E402
import psutil  # noqa: E402
from PIL import Image, ImageDraw, ImageFilter  # noqa: E402

PROC = psutil.Process()


class Meter:
    """Measure wall time, peak RSS and average CPU while a step runs."""
    def __enter__(self):
        self.peak = PROC.memory_info().rss
        self.stop = False
        psutil.cpu_percent(None)
        self.t = time.perf_counter()

        def sample():
            while not self.stop:
                self.peak = max(self.peak, PROC.memory_info().rss)
                time.sleep(0.2)
        self.th = threading.Thread(target=sample, daemon=True)
        self.th.start()
        return self

    def __exit__(self, *exc):
        self.secs = time.perf_counter() - self.t
        self.cpu = psutil.cpu_percent(None)
        self.stop = True
        self.th.join()
        self.peak_gb = self.peak / 1024 ** 3

    def __str__(self):
        return f"{self.secs:.1f}s, peak RAM {self.peak_gb:.2f} GB, CPU {self.cpu:.0f}%"


def esrgan_rgb(upsampler, rgb, outscale):
    import cv2
    out, _ = upsampler.enhance(cv2.cvtColor(np.asarray(rgb), cv2.COLOR_RGB2BGR), outscale=outscale)
    return Image.fromarray(cv2.cvtColor(out, cv2.COLOR_BGR2RGB))


def stage(cutout, size=900):
    """Preview on a cream arch stage similar to the store (day mode)."""
    w, h = size, int(size * 1.25)
    bg = Image.new("RGB", (w, h), (244, 238, 228))
    d = ImageDraw.Draw(bg)
    d.rounded_rectangle([w * .12, h * .1, w * .88, h * .86], radius=int(w * .38), fill=(236, 226, 210))
    d.ellipse([w * .2, h * .8, w * .8, h * .9], fill=(214, 198, 175))
    bbox = cutout.getbbox() or (0, 0, cutout.width, cutout.height)
    obj = cutout.crop(bbox)
    k = min(w * .62 / obj.width, h * .58 / obj.height)
    obj = obj.resize((max(1, int(obj.width * k)), max(1, int(obj.height * k))), Image.LANCZOS)
    shadow = Image.new("L", (int(obj.width * 1.05), max(8, int(obj.height * .08))), 0)
    ImageDraw.Draw(shadow).ellipse([0, 0, shadow.width - 1, shadow.height - 1], fill=110)
    shadow = shadow.filter(ImageFilter.GaussianBlur(12))
    x, y = (w - obj.width) // 2, int(h * .84) - obj.height
    bg.paste((60, 45, 30), (int((w - shadow.width) / 2), int(h * .84) - shadow.height // 2), shadow)
    bg.paste(obj, (x, y), obj)
    return bg


def labelled_row(items, path, footer, H=380):
    tiles = []
    for title, im in items:
        k = H / im.height
        im = im.resize((max(1, int(im.width * k)), H), Image.LANCZOS)
        if im.mode == "RGBA":
            base = ti.checker(im.size)
            base.paste(im, (0, 0), im)
            im = base
        c = Image.new("RGB", (im.width, H + 26), "white")
        c.paste(im.convert("RGB"), (0, 26))
        ImageDraw.Draw(c).text((6, 7), title, fill=(30, 24, 17))
        tiles.append(c)
    W = sum(t.width for t in tiles) + 10 * (len(tiles) + 1)
    out = Image.new("RGB", (W, H + 26 + 40), (247, 243, 236))
    x = 10
    for t in tiles:
        out.paste(t, (x, 10))
        x += t.width + 10
    ImageDraw.Draw(out).text((10, H + 44), footer, fill=(30, 24, 17))
    out.save(path, quality=90)


def main():
    photos = sorted(p for p in glob.glob(os.path.join(ti.SITE_ROOT, "test-photos", "*")) if p.lower().endswith((".png", ".jpg", ".jpeg", ".webp")))
    print(f"machine: {psutil.cpu_count(False)} cores / {psutil.cpu_count()} threads, RAM {psutil.virtual_memory().total / 1024**3:.1f} GB, free {psutil.virtual_memory().available / 1024**3:.1f} GB")
    with Meter() as m:
        state, report = ti.verify_checkpoints()
        biref = ti.load_birefnet(state)
        up = ti.load_realesrgan()
    print(f"models loaded: {m}")
    errors = []
    for p in photos:
        name = os.path.splitext(os.path.basename(p))[0]
        out = os.path.join(ti.OUT_ROOT, name)
        os.makedirs(out, exist_ok=True)
        try:
            img = Image.open(p).convert("RGB")
            print(f"\n=== {name} ({img.width}x{img.height})")

            # A. BiRefNet alone
            with Meter() as m:
                cut, mask = ti.remove_background(biref, img)
            mk = np.asarray(mask)
            stats = f"foreground {(mk > 127).mean() * 100:.1f}%, soft edge {((mk > 10) & (mk < 245)).mean() * 100:.1f}%"
            cut.save(os.path.join(out, "A_cutout.png"))
            st = stage(cut)
            st.save(os.path.join(out, "A_on_stage.jpg"), quality=90)
            labelled_row([("Original", img), ("BiRefNet cut-out", cut), ("On the SSS stage (preview)", st)], os.path.join(out, "A_birefnet.jpg"), f"{name}: BiRefNet {m} | {stats}")
            print(f"A. BiRefNet: {m} | {stats}")

            # B. Real-ESRGAN alone on a small copy
            k = 512 / min(img.size)
            small = img.resize((round(img.width * k), round(img.height * k)), Image.LANCZOS)
            with Meter() as m:
                sr = esrgan_rgb(up, small, 2.0)
            bic = small.resize(sr.size, Image.BICUBIC)
            ref = img.resize(sr.size, Image.LANCZOS)
            bx = cut.getbbox() or (0, 0, img.width, img.height)
            cx, cy = (bx[0] + bx[2]) / 2 * sr.width / img.width, (bx[1] + bx[3]) / 2 * sr.height / img.height
            c = (int(cx - 160), int(cy - 160), int(cx + 160), int(cy + 160))
            labelled_row([("Small input (512 px)", small), ("Bicubic 2x", bic), ("Real-ESRGAN 2x", sr), ("Zoom: real photo", ref.crop(c)), ("Zoom: bicubic", bic.crop(c)), ("Zoom: Real-ESRGAN", sr.crop(c))],
                         os.path.join(out, "B_realesrgan.jpg"), f"{name}: Real-ESRGAN {small.width}x{small.height} -> {sr.width}x{sr.height} in {m}")
            print(f"B. Real-ESRGAN 2x on {small.width}x{small.height}: {m}")

            # C. Recommended pipeline: enhance first (only if small), then cut out
            with Meter() as m:
                if min(img.size) < ti.UPSCALE_IF_SHORT_SIDE_UNDER:
                    base = esrgan_rgb(up, img, 2.0)
                    note = f"enhanced 2x to {base.width}x{base.height}, then cut"
                else:
                    base = img
                    note = "already large: enhancement skipped, cut only"
                final, _ = ti.remove_background(biref, base)
            final.save(os.path.join(out, "C_final.png"))
            fst = stage(final)
            fst.save(os.path.join(out, "C_on_stage.jpg"), quality=90)
            labelled_row([("Original", img), ("Final cut-out", final), ("On the SSS stage", fst)], os.path.join(out, "C_pipeline.jpg"), f"{name}: pipeline {m} | {note}")
            print(f"C. Pipeline: {m} | {note}")
        except Exception as e:  # report and continue with the next photo
            errors.append(f"{name}: {type(e).__name__}: {e}")
            print(f"ERROR {name}: {type(e).__name__}: {e}")
    print("\nerrors:", errors or "none")


if __name__ == "__main__":
    main()
