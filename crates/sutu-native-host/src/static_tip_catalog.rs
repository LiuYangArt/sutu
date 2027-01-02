//! Read-once bounded static-tip catalog. The picker receives metadata and
//! small sampled-mask previews, never a path or mutable asset/document.
use std::{io::Read, path::Path};
use sutu_core_formats::abr::{parse_static_tips, StaticTipSample, MAX_STATIC_TIP_SOURCE};
use sutu_native_engine::brush::{StaticTip, TipTexture};
use sutu_native_protocol::{BrushTipPickerRow, BRUSH_TIP_PREVIEW_EDGE, MAX_BRUSH_TIP_ROWS};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
pub struct StaticTipCatalog {
    samples: Vec<StaticTipSample>,
}
impl StaticTipCatalog {
    pub fn read(path: &Path) -> Result<Self> {
        if !path.is_absolute()
            || !path
                .extension()
                .and_then(|v| v.to_str())
                .is_some_and(|v| v.eq_ignore_ascii_case("abr"))
        {
            return Err("explicit absolute ABR source required".into());
        }
        let file = std::fs::File::open(path)?;
        let meta = file.metadata()?;
        if !meta.is_file() || meta.len() > MAX_STATIC_TIP_SOURCE {
            return Err("ABR source exceeds static-tip budget".into());
        }
        let mut data = Vec::new();
        file.take(MAX_STATIC_TIP_SOURCE + 1)
            .read_to_end(&mut data)?;
        Self::from_bytes(&data)
    }
    pub fn from_bytes(data: &[u8]) -> Result<Self> {
        let samples = parse_static_tips(data)?;
        if samples.is_empty() || samples.len() > MAX_BRUSH_TIP_ROWS {
            return Err("no eligible bounded static tip samples".into());
        }
        Ok(Self { samples })
    }
    pub fn rows(&self) -> Vec<BrushTipPickerRow> {
        self.samples
            .iter()
            .map(|sample| BrushTipPickerRow {
                ordinal: sample.ordinal,
                label: format!(
                    "{} · {}",
                    sample.ordinal + 1,
                    sample
                        .label
                        .chars()
                        .filter(|c| !c.is_control())
                        .take(100)
                        .collect::<String>()
                ),
                width: sample.image.width,
                height: sample.image.height,
                preview_gray: thumbnail(sample),
            })
            .collect()
    }
    pub fn choose(self, ordinal: u32) -> Result<StaticTip> {
        let sample = self
            .samples
            .into_iter()
            .find(|s| s.ordinal == ordinal)
            .ok_or("unknown static tip record")?;
        let image = sample.image;
        let texture = TipTexture::new(image.width, image.height, image.data)?;
        Ok(StaticTip::new(texture, 1., 0.)?)
    }
}
fn thumbnail(sample: &StaticTipSample) -> Vec<u8> {
    let e = BRUSH_TIP_PREVIEW_EDGE;
    let w = sample.image.width as usize;
    let h = sample.image.height as usize;
    let scale = e as f64 / w.max(h) as f64;
    let tw = ((w as f64 * scale).round() as usize).clamp(1, e);
    let th = ((h as f64 * scale).round() as usize).clamp(1, e);
    let mut out = vec![0; e * e];
    let left = (e - tw) / 2;
    let top = (e - th) / 2;
    for y in 0..th {
        for x in 0..tw {
            let x0 = x * w / tw;
            let y0 = y * h / th;
            let x1 = ((x + 1) * w / tw).max(x0 + 1).min(w);
            let y1 = ((y + 1) * h / th).max(y0 + 1).min(h);
            let mut sum = 0u64;
            for sy in y0..y1 {
                for sx in x0..x1 {
                    sum += u64::from(sample.image.data[sy * w + sx]);
                }
            }
            let count = ((x1 - x0) * (y1 - y0)) as u64;
            out[(top + y) * e + left + x] = ((sum + count / 2) / count) as u8;
        }
    }
    out
}

/// A child receives only bounded display rows and returns one opaque ordinal.
/// No asset path or document authority crosses the pipe.
#[cfg(windows)]
pub fn choose_with_panel(
    catalog: StaticTipCatalog,
    panel: &Path,
    args: &[&str],
) -> Result<Option<StaticTip>> {
    use std::{
        io::BufReader,
        os::windows::process::CommandExt,
        process::{Command, Stdio},
    };
    use sutu_native_protocol::{read_frame, write_frame, BrushTipPickerDecision};
    let mut child = Command::new(panel)
        .args(args)
        .creation_flags(0x08000000)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()?;
    let result = (|| -> Result<Option<StaticTip>> {
        let mut input = child
            .stdin
            .take()
            .ok_or("static tip picker has no input pipe")?;
        for row in catalog.rows() {
            write_frame(&mut input, &row)?;
        }
        drop(input);
        let mut reader = BufReader::new(
            child
                .stdout
                .take()
                .ok_or("static tip picker has no reply pipe")?,
        );
        let decision = read_frame::<BrushTipPickerDecision>(&mut reader)?
            .ok_or("static tip picker sent no decision")?;
        let tip = match decision {
            BrushTipPickerDecision::Select { ordinal } => Some(catalog.choose(ordinal)?),
            BrushTipPickerDecision::Cancel {} => None,
        };
        if read_frame::<BrushTipPickerDecision>(&mut reader)?.is_some() {
            return Err("static tip picker sent more than one decision".into());
        }
        Ok(tip)
    })();
    if result.is_err() {
        let _ = child.kill();
    }
    let status = child.wait()?;
    if !status.success() && result.is_ok() {
        return Err("static tip picker failed after decision".into());
    }
    result
}
