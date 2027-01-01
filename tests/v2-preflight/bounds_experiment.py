"""Build a local test-only copy with cropped raster bounds. No product edits."""
import shutil
import subprocess
import sys
from pathlib import Path

src = Path("crates/sutu-core-formats")
dst = Path(sys.argv[1])
if (src/"src/psd/disk.rs").exists():
    raise SystemExit("Historical experiment only: current codec already uses local bounds. See README.")
dst.mkdir(parents=True, exist_ok=False)
for name in ("Cargo.toml","Cargo.lock"):
    shutil.copyfile(src/name, dst/name)
for name in ("src","examples"):
    shutil.copytree(src/name,dst/name)

reader=dst/"src/psd/mod.rs"
s=reader.read_text(encoding="utf-8")
s=s.replace("(psd_layer.layer_right() - psd_layer.layer_left()).max(0) as u32","u32::from(psd_layer.width())")
s=s.replace("(psd_layer.layer_bottom() - psd_layer.layer_top()).max(0) as u32","u32::from(psd_layer.height())")
start=s.index("    if rgba_data.len() == layer_size")
s=s[:start]+"""    // Only in-bounds raster fixtures qualify for this experiment.
    if rgba_data.len() == full_canvas_size && layer_left >= 0 && layer_top >= 0
        && layer_width > 0 && layer_height > 0
        && (layer_left as u32 + layer_width) <= doc_width
        && (layer_top as u32 + layer_height) <= doc_height {
        let mut cropped = Vec::with_capacity(layer_size);
        for y in 0..layer_height {
            let first = (((layer_top as u32+y)*doc_width+layer_left as u32)*4) as usize;
            cropped.extend_from_slice(&rgba_data[first..first+layer_width as usize*4]);
        }
        let image = RgbaImage::from_raw(layer_width,layer_height,cropped).unwrap();
        return Ok((image,layer_left,layer_top));
    }
"""+s[start:]
reader.write_text(s,encoding="utf-8")
writer=dst/"src/psd/writer.rs"
s=writer.read_text(encoding="utf-8")
start=s.index("        let image = expand_layer_to_document")
end=s.index("    Ok(prepared)",start)
s=s[:start]+"""        let mut record = build_prepared_layer(
            &layer.name,layer.visible,layer.opacity,layer.blend_mode.as_str(),
            &image,image.width(),image.height())?;
        record.left=layer.offset_x;
        record.top=layer.offset_y;
        record.right+=record.left;
        record.bottom+=record.top;
        prepared.push(record);
    }
"""+s[end:]
s=s[:s.index("fn expand_layer_to_document")]+s[s.index("fn build_prepared_layer"):]
writer.write_text(s.replace("CoreError, LayerDataCore, ProjectDataCore","CoreError, ProjectDataCore"),encoding="utf-8")
subprocess.run(["cargo","build","--offline","--locked","--release","--manifest-path",dst/"Cargo.toml",
                "--example","psd_preflight"],check=True)
