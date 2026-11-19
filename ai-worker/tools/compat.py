"""Load the official BiRefNet, BasicSR and Real-ESRGAN code from ai-worker/vendor
without editing it, with two small in-memory fixes needed on Python 3.13 and
current torchvision:

1. BasicSR and Real-ESRGAN normally generate a version.py while installing.
   Their installers crash on Python 3.13 (KeyError: '__version__'), so we
   register the version modules directly instead.
2. BasicSR imports torchvision.transforms.functional_tensor, which newer
   torchvision removed. The same functions live in torchvision.transforms.functional.
"""
import os
import sys
import types

WORKER_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
VENDOR = os.path.join(WORKER_ROOT, "vendor")
MODELS_DIR = os.path.join(WORKER_ROOT, "models")


def _version_module(name, path):
    mod = types.ModuleType(name)
    try:
        with open(path, encoding="utf-8") as f:
            mod.__version__ = f.read().strip()
    except OSError:
        mod.__version__ = "0.0.0"
    mod.__gitsha__ = "unknown"
    mod.version_info = tuple(int(p) if p.isdigit() else p for p in mod.__version__.split("."))
    sys.modules[name] = mod


def setup_realesrgan_imports():
    for sub in ("BasicSR", "Real-ESRGAN"):
        p = os.path.join(VENDOR, sub)
        if p not in sys.path:
            sys.path.insert(0, p)
    import torchvision.transforms.functional as tv_functional
    sys.modules.setdefault("torchvision.transforms.functional_tensor", tv_functional)
    _version_module("basicsr.version", os.path.join(VENDOR, "BasicSR", "VERSION"))
    _version_module("realesrgan.version", os.path.join(VENDOR, "Real-ESRGAN", "VERSION"))


def setup_birefnet_imports(backbone="swin_v1_t"):
    """Make the official BiRefNet code build the requested backbone.
    BiRefNet_lite uses swin_v1_t; the repo's config defaults to swin_v1_l."""
    p = os.path.join(VENDOR, "BiRefNet")
    if p not in sys.path:
        sys.path.insert(0, p)
    import config as birefnet_config

    lateral = {
        "swin_v1_l": [1536, 768, 384, 192],
        "swin_v1_b": [1024, 512, 256, 128],
        "swin_v1_s": [768, 384, 192, 96],
        "swin_v1_t": [768, 384, 192, 96],
    }[backbone]
    original_init = birefnet_config.Config.__init__
    if getattr(original_init, "_sss_patched", False):
        return

    def patched_init(self, *args, **kwargs):
        original_init(self, *args, **kwargs)
        self.bb = backbone
        self.freeze_bb = False
        lat = [c * 2 for c in lateral] if self.mul_scl_ipt == "cat" else list(lateral)
        self.lateral_channels_in_collection = lat
        self.cxt = lat[1:][::-1][-self.cxt_num:] if self.cxt_num else []

    patched_init._sss_patched = True
    birefnet_config.Config.__init__ = patched_init
