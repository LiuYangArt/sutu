"""Independently verify the edited composite and all 12 layers."""
from pathlib import Path
import csv
import sys

from PIL import Image, ImageChops
from psd_tools import PSDImage

root = Path(sys.argv[1])
original = PSDImage.open(root / "psd-warm/sparse.psd")
assert original.size == (4096,4096) and len(original)==12
x = (11*349)%3841+48
y = (11*733)%3841+42
rect = (x,y,x+32,y+4)
color = (255,0,127,255)


def canvas(layer):
    result = Image.new("RGBA",original.size)
    result.paste(layer.topil().convert("RGBA"),layer.offset)
    return result


for variant in sys.argv[2:] or ["baseline","cropped"]:
    after = PSDImage.open(root / f"edit-{variant}/copy.psd")
    assert len(after)==len(original)
    assert after.size==original.size
    expected = original.topil().convert("RGB")
    expected.paste(color[:3],rect)
    assert not ImageChops.difference(expected,after.topil().convert("RGB")).getbbox()
    for src, dest in zip(original,after):
        assert (src.name,src.visible,src.opacity)==(dest.name,dest.visible,dest.opacity)
        if variant in ("cropped", "current"):
            assert src.bbox==dest.bbox
        ref = canvas(src)
        if src.name=="Sheet11":
            ref.paste(color,rect)
        assert not ImageChops.difference(ref,canvas(dest)).getbbox(alpha_only=False)
    print(variant,"PASS dab, layer names, visibility, opacity, pixels, RGB composite")
    rows = list(csv.DictReader((root/f"edit-{variant}.csv").open()))[1:]
    assert len(rows)==20
    for key in ["open_ms","save_ms","sync_ms"]:
        vals=sorted(float(r[key]) for r in rows)
        print(variant,key,"P50",vals[9],"P95",vals[18])
