"""Core photo pipeline for the SSS AI worker (single source of truth).

  original photo
    -> optional crop to the product box found by Gemini (box_2d, 0-1000)
    -> BiRefNet_lite mask
    -> spill trim: a piece that leaves the product box and runs off the crop
       (an arm, a hand, a sleeve) is cut at the box edge
    -> mask clean-up: drop small stray pieces, fill holes that are the
       product's own colour (a hole showing background, e.g. inside a
       handle, stays transparent)
    -> transparent PNG cut-out
    -> optional Real-ESRGAN (off by default): the full crop is enhanced
       first and the upscaled mask applied afterwards, so no dark halo

Never alters the product on purpose; enhancement is opt-in because tests
showed it can change leather texture.
"""
import os
import sys
import threading
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "tools"))
import compat  # noqa: E402

import numpy as np  # noqa: E402
import torch  # noqa: E402
from PIL import Image  # noqa: E402
from scipy import ndimage as ndi  # noqa: E402

MODELS = compat.MODELS_DIR
BIREFNET_FILE = os.path.join(MODELS, "BiRefNet_lite.safetensors")
ESRGAN_FILE = os.path.join(MODELS, "realesr-general-x4v3.pth")
BOX_MARGIN = 0.04
ENHANCE_IF_SHORT_SIDE_UNDER = 1000
MAX_ENHANCED_LONG_SIDE = 2400
MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32)
STD = np.array([0.229, 0.224, 0.225], dtype=np.float32)

torch.set_num_threads(max(1, (os.cpu_count() or 2) // 2))


# ---------------- model loading ----------------
def load_birefnet():
    from safetensors.torch import load_file
    compat.setup_birefnet_imports("swin_v1_t")
    from models.birefnet import BiRefNet
    from utils import check_state_dict
    model = BiRefNet(bb_pretrained=False)
    missing, unexpected = model.load_state_dict(check_state_dict(dict(load_file(BIREFNET_FILE))), strict=False)
    if missing or unexpected:
        raise RuntimeError(f"BiRefNet weights do not match the model ({len(missing)} missing, {len(unexpected)} unexpected)")
    return model.eval()


def load_realesrgan():
    compat.setup_realesrgan_imports()
    from realesrgan import RealESRGANer
    from realesrgan.archs.srvgg_arch import SRVGGNetCompact
    net = SRVGGNetCompact(num_in_ch=3, num_out_ch=3, num_feat=64, num_conv=32, upscale=4, act_type="prelu")
    return RealESRGANer(scale=4, model_path=ESRGAN_FILE, model=net, tile=0, pre_pad=10, half=False, device=torch.device("cpu"))


# ---------------- steps ----------------
def birefnet_mask(model, rgb):
    """Returns an 8-bit mask the size of rgb."""
    x = np.asarray(rgb.resize((1024, 1024), Image.BILINEAR), dtype=np.float32) / 255.0
    x = torch.from_numpy(((x - MEAN) / STD).transpose(2, 0, 1)).unsqueeze(0)
    with torch.inference_mode():
        pred = model(x)[-1].sigmoid()[0, 0].numpy()
    return Image.fromarray((pred * 255).clip(0, 255).astype(np.uint8)).resize(rgb.size, Image.BILINEAR)


def clean_mask(rgb, mask):
    """Drop small stray pieces and fill holes that look like the product.
    Returns (mask, notes)."""
    a = np.asarray(mask).copy()
    px = np.asarray(rgb, dtype=np.float32)
    fg = a > 127
    notes = []
    if not fg.any():
        return mask, ["no foreground found"]

    lab, n = ndi.label(fg)
    if n > 1:
        sizes = ndi.sum(fg, lab, index=np.arange(1, n + 1))
        keep_ids = np.flatnonzero(sizes >= max(sizes.max() * 0.08, fg.size * 0.0015)) + 1
        keep = np.isin(lab, keep_ids)
        dropped = n - len(keep_ids)
        if dropped:
            stray = fg & ~keep
            a[ndi.binary_dilation(stray, iterations=2) & ~keep] = 0
            notes.append(f"removed {dropped} stray piece(s)")
        fg = keep

    holes_lab, hn = ndi.label(ndi.binary_fill_holes(fg) & ~fg)
    if hn:
        outside = (a < 20) & (holes_lab == 0)
        fg_ref = np.median(px[fg], axis=0)
        bg_ref = np.median(px[outside], axis=0) if outside.any() else None
        filled = 0
        for i in range(1, hn + 1):
            h = holes_lab == i
            if h.sum() < 16:
                a[h] = 255
                continue
            c = np.median(px[h], axis=0)
            if bg_ref is None or np.linalg.norm(c - fg_ref) < np.linalg.norm(c - bg_ref):
                a[h] = 255
                filled += 1
        if filled:
            notes.append(f"filled {filled} hole(s) inside the product")
    return Image.fromarray(a), notes


def box_to_px(box, size, rect=(0, 0)):
    """box_2d (0-1000, [ymin, xmin, ymax, xmax]) -> (x0, y0, x1, y1) pixels relative to rect's origin."""
    W, H = size
    ymin, xmin, ymax, xmax = [max(0.0, min(1000.0, float(v))) / 1000 for v in box]
    return xmin * W - rect[0], ymin * H - rect[1], xmax * W - rect[0], ymax * H - rect[1]


def clip_spill(mask, rect, box, size, tol_ratio=0.015):
    """Something that leaves the product box and runs off the crop (an arm, a hand, a
    sleeve) is not the product: inside the margin strip outside the box, drop the mask
    pieces that touch a crop edge which is not the photo's own edge. Pieces in the strip
    that do not reach the crop edge (e.g. a strap tip the box missed) are kept.
    Returns (mask, spill_bool_array, sides)."""
    a = np.asarray(mask).copy()
    h, w = a.shape
    bx0, by0, bx1, by1 = box_to_px(box, size, rect)
    tol = tol_ratio * max(bx1 - bx0, by1 - by0)
    yy, xx = np.mgrid[0:h, 0:w]
    strip = (xx < bx0 - tol) | (xx > bx1 + tol) | (yy < by0 - tol) | (yy > by1 + tol)
    edge = np.zeros_like(strip)
    sides = []
    W, H = size
    if rect[0] > 0: edge[:, :2] = True
    if rect[1] > 0: edge[:2, :] = True
    if rect[2] < W: edge[:, -2:] = True
    if rect[3] < H: edge[-2:, :] = True
    lab, n = ndi.label((a > 40) & strip)
    spill = np.zeros_like(strip)
    if n:
        touching = np.unique(lab[edge & (lab > 0)])
        if len(touching):
            spill = np.isin(lab, touching)
            for name, sl in (("left", (slice(None), slice(0, 2))), ("top", (slice(0, 2), slice(None))), ("right", (slice(None), slice(-2, None))), ("bottom", (slice(-2, None), slice(None)))):
                if (spill[sl] & edge[sl]).any():
                    sides.append(name)
            a[ndi.binary_dilation(spill, iterations=1) & strip] = 0
    return Image.fromarray(a), spill, sides


def crop_to_box(img, box):
    ymin, xmin, ymax, xmax = [max(0.0, min(1000.0, float(v))) / 1000 for v in box]
    if ymax - ymin < 0.02 or xmax - xmin < 0.02:
        raise ValueError("box is too small")
    W, H = img.size
    mx, my = BOX_MARGIN * W, BOX_MARGIN * H
    rect = (int(max(0, xmin * W - mx)), int(max(0, ymin * H - my)), int(min(W, xmax * W + mx)), int(min(H, ymax * H + my)))
    return img.crop(rect), rect


def trim_box(rgba, pad_ratio=0.02):
    bbox = Image.fromarray((np.asarray(rgba.split()[-1]) > 8).astype(np.uint8) * 255).getbbox()
    if not bbox:
        return (0, 0, rgba.width, rgba.height)
    pad = int(max(rgba.size) * pad_ratio)
    return (max(0, bbox[0] - pad), max(0, bbox[1] - pad), min(rgba.width, bbox[2] + pad), min(rgba.height, bbox[3] + pad))


def trim(rgba, pad_ratio=0.02):
    return rgba.crop(trim_box(rgba, pad_ratio))


class Pipeline:
    def __init__(self, warm_esrgan=False):
        t = time.perf_counter()
        self.birefnet = load_birefnet()
        self._esrgan = load_realesrgan() if warm_esrgan else None
        self._esrgan_lock = threading.Lock()
        self.load_seconds = time.perf_counter() - t

    @property
    def esrgan(self):
        with self._esrgan_lock:
            if self._esrgan is None:
                self._esrgan = load_realesrgan()
            return self._esrgan

    def enhance_rgb(self, rgb):
        import cv2
        scale = min(2.0, MAX_ENHANCED_LONG_SIDE / max(rgb.size))
        out, _ = self.esrgan.enhance(cv2.cvtColor(np.asarray(rgb), cv2.COLOR_RGB2BGR), outscale=scale)
        return Image.fromarray(cv2.cvtColor(out, cv2.COLOR_BGR2RGB))

    def process(self, img, box=None, enhance=False):
        """img: PIL image. box: product box_2d (0-1000). Returns dict with cutout (RGBA),
        enhanced (RGBA or None), rect, origin (cut-out's top-left in the photo), timings, notes."""
        notes, timings = [], {}
        rgb = img.convert("RGB")
        size = rgb.size
        rect = (0, 0, rgb.width, rgb.height)
        if box:
            try:
                rgb, rect = crop_to_box(rgb, box)
            except ValueError as e:
                notes.append(f"product box ignored: {e}")
                box = None
        t = time.perf_counter()
        mask = birefnet_mask(self.birefnet, rgb)
        if box:
            mask, _, sides = clip_spill(mask, rect, box, size)
            if sides:
                notes.append(f"trimmed something running out of the product box ({', '.join(sides)} side): likely a hand, arm or prop")
        mask, clean_notes = clean_mask(rgb, mask)
        notes += clean_notes
        timings["birefnet"] = round(time.perf_counter() - t, 2)
        cut = rgb.copy()
        cut.putalpha(mask)
        # origin = where the cut-out sits in the original photo, so a manual touch-up can
        # restore original pixels exactly.
        tb = trim_box(cut)
        origin = [rect[0] + tb[0], rect[1] + tb[1]]

        enhanced = None
        if enhance:
            if min(rgb.size) >= ENHANCE_IF_SHORT_SIDE_UNDER:
                notes.append("enhancement skipped: photo is already large enough")
            else:
                t = time.perf_counter()
                big = self.enhance_rgb(rgb)
                enhanced = big.copy()
                enhanced.putalpha(mask.resize(big.size, Image.BILINEAR))
                enhanced = trim(enhanced)
                timings["realesrgan"] = round(time.perf_counter() - t, 2)
        return {"cutout": cut.crop(tb), "enhanced": enhanced, "rect": rect, "origin": origin, "timings": timings, "notes": notes}
