"""Generate synthetic PSDs, run the real Rust codec and compare with psd-tools."""
from pathlib import Path
import csv
import io
import json
import math
import subprocess
import sys
import time

import numpy as np
import psutil
from PIL import Image, ImageChops
from psd_tools import PSDImage
from psd_tools.constants import Compression

EXE = Path(sys.argv[3]) if len(sys.argv)>3 else Path("crates/sutu-core-formats/target/release/examples/psd_preflight.exe")


def fixture(path, size, count, side):
    rng = np.random.default_rng(20270101)
    doc = PSDImage.new("RGB", (size, size))
    composite = Image.new("RGB", (size, size))
    for i in range(count):
        x = (349 * i) % (size - side + 1)
        y = (733 * i) % (size - side + 1)
        image = Image.fromarray(rng.integers(0, 256, (side, side, 3), dtype=np.uint8))
        layer = doc.create_pixel_layer(image.convert("RGBA"), name=f"Sheet{i}", left=x, top=y)
        layer.visible = i != 1
        if layer.visible:
            composite.paste(image, (x, y))
    # Supply the known RGB composite without relying on an optional renderer.
    raw = doc.low_level
    raw.image_data.compression = Compression.RLE
    raw.image_data.set_data([c.tobytes() for c in composite.split()], raw.header)
    with path.open("xb") as dest:
        raw.write(dest)
    assert len(PSDImage.open(path)) == count


def describe(doc):
    return [(l.name, l.kind, l.visible, l.opacity, str(l.blend_mode), list(l.bbox))
            for l in doc.descendants()]


def compare(original, copy):
    a, b = map(PSDImage.open, (original, copy))
    before, after = describe(a), describe(b)
    pixel_diffs = []
    if [i[:2] for i in before] == [i[:2] for i in after]:
        for la, lb in zip(a.descendants(), b.descendants()):
            if la.kind != "pixel":
                continue
            def canvas(layer):
                c = Image.new("RGBA", a.size)
                c.paste(layer.topil().convert("RGBA"), layer.offset)
                return c
            delta = ImageChops.difference(canvas(la), canvas(lb))
            if delta.getbbox(alpha_only=False):
                pixel_diffs.append(la.name)
    else:
        pixel_diffs = None
    diff = ImageChops.difference(a.topil().convert("RGB"), b.topil().convert("RGB"))
    return dict(before=before, after=after, composite_diff_bbox=diff.getbbox(),
                layer_pixels_different=pixel_diffs, depth=[a.depth,b.depth],
                structure_equal=before == after)


def run(root, name, source, runs):
    directory = root / name
    with (root / (name + ".stderr")).open("w") as err:
        child = subprocess.Popen([EXE, source, directory, str(runs+1)],
                                 stdout=subprocess.PIPE, stderr=err, text=True)
        process = psutil.Process(child.pid)
        peak = 0
        while child.poll() is None:
            try:
                peak = max(peak, process.memory_info().peak_wset)
            except psutil.NoSuchProcess:
                break
            time.sleep(.01)
        output, _ = child.communicate()
    (root / (name+".csv")).write_text(output)
    if child.returncode:
        return dict(error=child.returncode, peak_mib=peak / 2**20)
    rows = list(csv.DictReader(io.StringIO(output)))
    assert len(rows) == runs+1
    def times(key):
        vals = sorted(float(row[key]) for row in rows[1:])
        return dict(first=float(rows[0][key]), p50=vals[(runs-1)//2],
                    p95=vals[math.ceil(.95*runs)-1])
    summary = dict(sample=name, warm_runs=runs, peak_mib=round(peak/2**20,1),
                   in_bytes=int(rows[0]["in_bytes"]), out_bytes=int(rows[0]["out_bytes"]),
                   **{k:times(k) for k in ["open_ms","parse_ms","decode_cache_ms","save_ms","sync_ms"]})
    summary.update(compare(source,directory/"copy.psd"))
    return summary


def main():
    root = Path(sys.argv[1])
    root.mkdir(parents=True,exist_ok=False)
    cases = {"icon": Path("src-tauri/icons/icon.psd")}
    for name,size,n,side in [("small",1024,8,128), ("dense",1024,8,1024),
                             ("sparse",4096,12,256)]:
        if len(sys.argv)>4:
            path = Path(sys.argv[4]) / (name+".psd")
        else:
            path = root / (name+".psd")
            fixture(path,size,n,side)
        cases[name]=path
    errors = []
    for name, path in cases.items():
        out = run(root,name,path,int(sys.argv[2]))
        if "error" in out:
            errors.append(name)
        print(name,{k:v for k,v in out.items() if k not in ["before","after"]},flush=True)
        (root/(name+".json")).write_text(json.dumps(out,indent=2),encoding="utf-8")
    if errors:
        raise RuntimeError(f"Codec failures: {errors}")


if __name__ == "__main__":
    main()
