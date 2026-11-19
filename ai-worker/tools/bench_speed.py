"""Hardware feasibility test: build the real BiRefNet_lite and Real-ESRGAN
architectures from the official code and time them on this machine.

The networks here have UNTRAINED weights, so the output pictures mean nothing.
Only the timing and memory are meaningful, because speed does not depend on
the weight values. Real quality tests need the pretrained weights.
"""
import gc
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import compat  # noqa: E402
import torch  # noqa: E402

try:
    import psutil
    PROC = psutil.Process()
except ImportError:
    PROC = None


def rss_gb():
    return PROC.memory_info().rss / 1024 ** 3 if PROC else float("nan")


def timed(fn, runs):
    times = []
    for _ in range(runs):
        t = time.perf_counter()
        fn()
        times.append(time.perf_counter() - t)
    return times


torch.set_num_threads(max(1, os.cpu_count() // 2))
print(f"torch {torch.__version__} | CUDA {torch.cuda.is_available()} | threads {torch.get_num_threads()} | start RSS {rss_gb():.2f} GB")

# ---------- BiRefNet_lite (swin_v1_t) at its native 1024x1024 ----------
compat.setup_birefnet_imports("swin_v1_t")
from models.birefnet import BiRefNet  # noqa: E402

model = BiRefNet(bb_pretrained=False).eval()
params = sum(p.numel() for p in model.parameters()) / 1e6
x = torch.randn(1, 3, 1024, 1024)
with torch.inference_mode():
    warm = timed(lambda: model(x), 1)
    runs = timed(lambda: model(x), 2)
print(f"BiRefNet_lite: {params:.1f}M params | 1024x1024 | warm-up {warm[0]:.1f}s | runs {', '.join(f'{t:.1f}s' for t in runs)} | RSS {rss_gb():.2f} GB")
del model, x
gc.collect()

# ---------- Real-ESRGAN ----------
compat.setup_realesrgan_imports()
from basicsr.archs.rrdbnet_arch import RRDBNet  # noqa: E402
from realesrgan.archs.srvgg_arch import SRVGGNetCompact  # noqa: E402

for name, net, size in [
    ("realesr-general-x4v3 (small)", SRVGGNetCompact(num_in_ch=3, num_out_ch=3, num_feat=64, num_conv=32, upscale=4, act_type="prelu"), 512),
    ("RealESRGAN_x4plus (large)", RRDBNet(num_in_ch=3, num_out_ch=3, num_feat=64, num_block=23, num_grow_ch=32, scale=4), 256),
]:
    net = net.eval()
    x = torch.rand(1, 3, size, size)
    with torch.inference_mode():
        t = timed(lambda: net(x), 2)
    out = size * 4
    print(f"{name}: {size}x{size} -> {out}x{out} | runs {', '.join(f'{s:.1f}s' for s in t)} | RSS {rss_gb():.2f} GB")
    del net, x
    gc.collect()

print("NOTE: untrained weights - timings only, not quality.")
