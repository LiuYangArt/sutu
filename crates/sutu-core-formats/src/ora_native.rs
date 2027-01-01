//! Strict, bounded cold ORA editable subset. The general legacy parser is
//! intentionally permissive; native import never flattens unknown semantics.
use crate::CoreError;
use image::{ImageFormat, ImageReader};
use quick_xml::{
    events::{BytesStart, Event},
    Reader,
};
use std::{
    collections::{BTreeMap, HashSet},
    io::{Cursor, Read},
};
use sutu_core_color::LayerBlend;
use zip::ZipArchive;

#[derive(Debug, Clone, Eq, PartialEq)]
pub struct NativeOraLayer {
    pub name: String,
    pub opacity: u8,
    pub blend: LayerBlend,
    pub visible: bool,
    pub locked: bool,
    pub rgba8: Vec<u8>,
}
#[derive(Debug, Clone, Eq, PartialEq)]
pub struct NativeRasterOra {
    pub width: u32,
    pub height: u32,
    pub dpi: u32,
    /// Bottom to top, matching the native engine order.
    pub layers: Vec<NativeOraLayer>,
}
mod writer;
pub use writer::write_native_raster_ora;
type Result<T> = std::result::Result<T, CoreError>;
fn invalid(reason: &str) -> CoreError {
    CoreError::invalid_file(format!("ORA_NATIVE_INVALID: {reason}"))
}
fn unsupported(reason: &str) -> CoreError {
    CoreError::unsupported_feature(format!(
        "ORA_NATIVE_UNSUPPORTED: {reason}; original retained"
    ))
}
fn budget() -> CoreError {
    invalid("decode budget exceeded")
}

// The zip library deduplicates central-directory names. Compare its exposed
// count against the single-disk non-ZIP64 EOCD count before any lookup.
fn directory_count(bytes: &[u8]) -> Result<usize> {
    let start = bytes.len().saturating_sub(22 + 65535);
    for pos in (start..bytes.len().saturating_sub(21)).rev() {
        let e = &bytes[pos..];
        if &e[..4] != b"PK\x05\x06" {
            continue;
        }
        let u16_at = |i| u16::from_le_bytes([e[i], e[i + 1]]) as usize;
        let u32_at = |i| u32::from_le_bytes([e[i], e[i + 1], e[i + 2], e[i + 3]]) as usize;
        if e.len() != 22 + u16_at(20) {
            continue;
        }
        let count = u16_at(10);
        if u16_at(4) != 0
            || u16_at(6) != 0
            || count != u16_at(8)
            || !(2..=512).contains(&count)
            || u32_at(16).checked_add(u32_at(12)) != Some(pos)
        {
            return Err(unsupported(
                "multi-disk, ZIP64, excess or non-canonical directory",
            ));
        }
        return Ok(count);
    }
    Err(invalid("missing ZIP end record"))
}
fn read_entry(archive: &mut ZipArchive<Cursor<&[u8]>>, name: &str, max: usize) -> Result<Vec<u8>> {
    let mut entry = archive
        .by_name(name)
        .map_err(|_| invalid("missing required archive entry"))?;
    let len = usize::try_from(entry.size()).map_err(|_| budget())?;
    if !entry.is_file() || entry.enclosed_name().is_none() || len > max {
        return Err(budget());
    }
    let mut data = Vec::with_capacity(len);
    entry
        .by_ref()
        .take((max as u64).saturating_add(1))
        .read_to_end(&mut data)
        .map_err(|_| invalid("entry decompression/checksum failed"))?;
    if data.len() != len {
        return Err(invalid("entry length mismatch"));
    }
    Ok(data)
}

type Attrs = BTreeMap<String, String>;
fn attrs(e: &BytesStart<'_>) -> Result<Attrs> {
    let mut result = Attrs::new();
    for item in e.attributes() {
        let a = item.map_err(|_| invalid("malformed or duplicate XML attribute"))?;
        let key = std::str::from_utf8(a.key.as_ref()).map_err(|_| invalid("XML key encoding"))?;
        let value = a
            .unescape_value()
            .map_err(|_| invalid("XML value encoding"))?;
        if result.insert(key.to_owned(), value.into_owned()).is_some() {
            return Err(invalid("duplicate XML attribute"));
        }
    }
    Ok(result)
}
fn take(a: &mut Attrs, key: &str, default: &str) -> String {
    a.remove(key).unwrap_or_else(|| default.to_owned())
}
fn empty(a: &Attrs) -> Result<()> {
    if !a.is_empty() {
        return Err(unsupported("unknown XML semantics"));
    }
    Ok(())
}
fn boolean(value: &str) -> Result<bool> {
    match value {
        "true" => Ok(true),
        "false" => Ok(false),
        _ => Err(invalid("invalid boolean")),
    }
}
fn visibility(value: &str) -> Result<bool> {
    match value {
        "visible" => Ok(true),
        "hidden" => Ok(false),
        _ => Err(invalid("visibility")),
    }
}
fn opacity(value: &str) -> Result<u8> {
    let v = value.parse::<f64>().map_err(|_| invalid("opacity"))?;
    let scaled = v * 255.;
    if !v.is_finite() || !(0. ..=1.).contains(&v) || (scaled - scaled.round()).abs() > 1e-5 {
        return Err(unsupported("opacity not exactly representable as u8"));
    }
    Ok(scaled.round() as u8)
}
fn dpi(value: &str) -> Result<u32> {
    let v = value.parse::<f64>().map_err(|_| invalid("resolution"))?;
    if !v.is_finite() || !(1. ..=65535.).contains(&v) || v.fract() != 0. {
        return Err(unsupported("fractional or invalid resolution"));
    }
    Ok(v as u32)
}
fn number(value: &str) -> Result<u32> {
    let n = value
        .parse::<u32>()
        .map_err(|_| invalid("canvas dimension"))?;
    if !(1..=15000).contains(&n) {
        return Err(budget());
    }
    Ok(n)
}
fn offset(value: &str) -> Result<i32> {
    value.parse().map_err(|_| invalid("layer offset"))
}
fn extension(a: &mut Attrs, key: &str, default: &str) -> Result<String> {
    let s = a.remove(&format!("sutu:{key}"));
    let p = a.remove(&format!("paintboard:{key}"));
    if s.is_some() && p.is_some() {
        return Err(invalid("ambiguous extension attribute"));
    }
    Ok(s.or(p).unwrap_or_else(|| default.to_owned()))
}
#[derive(Debug)]
struct Layer {
    name: String,
    src: String,
    x: i32,
    y: i32,
    opacity: u8,
    blend: LayerBlend,
    visible: bool,
    locked: bool,
}
fn layer(e: &BytesStart<'_>) -> Result<Layer> {
    let mut a = attrs(e)?;
    let src = take(&mut a, "src", "");
    if !src.starts_with("data/")
        || !src.ends_with(".png")
        || src.len() > 512
        || src.contains('\\')
        || src
            .split('/')
            .any(|s| s.is_empty() || s == "." || s == "..")
    {
        return Err(unsupported("layer image path outside ORA data"));
    }
    let id = extension(&mut a, "id", "")?;
    let default = if id.is_empty() {
        src.strip_prefix("data/")
            .unwrap_or(&src)
            .trim_end_matches(".png")
    } else {
        &id
    };
    let name = take(&mut a, "name", default);
    if name.is_empty() || name.len() > 256 || name.contains('\0') || id.len() > 256 {
        return Err(invalid("layer name/id"));
    }
    let blend = match take(&mut a, "composite-op", "svg:src-over").as_str() {
        "svg:src-over" => LayerBlend::Normal,
        "svg:multiply" => LayerBlend::Multiply,
        "svg:screen" => LayerBlend::Screen,
        "svg:overlay" => LayerBlend::Overlay,
        "svg:darken" => LayerBlend::Darken,
        "svg:lighten" => LayerBlend::Lighten,
        "svg:difference" => LayerBlend::Difference,
        "svg:exclusion" => LayerBlend::Exclusion,
        "svg:hard-light" => LayerBlend::HardLight,
        "svg:soft-light" => LayerBlend::SoftLight,
        "svg:color-burn" => LayerBlend::ColorBurn,
        "svg:color-dodge" => LayerBlend::ColorDodge,
        "svg:hue" => LayerBlend::Hue,
        "svg:saturation" => LayerBlend::Saturation,
        "svg:color" => LayerBlend::Color,
        "svg:luminosity" => LayerBlend::Luminosity,
        _ => return Err(unsupported("layer blend mode")),
    };
    if extension(&mut a, "type", "raster")? != "raster"
        || boolean(&extension(&mut a, "is-background", "false")?)?
    {
        return Err(unsupported("layer blend/type/background"));
    }
    let x = offset(&take(&mut a, "x", "0"))?;
    let y = offset(&take(&mut a, "y", "0"))?;
    let opacity = opacity(&take(&mut a, "opacity", "1"))?;
    let visible = visibility(&take(&mut a, "visibility", "visible"))?;
    let locked = boolean(&extension(&mut a, "locked", "false")?)?;
    empty(&a)?;
    Ok(Layer {
        name,
        src,
        x,
        y,
        opacity,
        blend,
        visible,
        locked,
    })
}
fn parse_xml(bytes: &[u8]) -> Result<(u32, u32, u32, Vec<Layer>)> {
    let mut reader = Reader::from_reader(bytes);
    reader.trim_text(true);
    let mut state = 0;
    let mut dims = (0, 0, 72);
    let mut layers = Vec::new();
    let mut srcs = HashSet::new();
    loop {
        match reader
            .read_event()
            .map_err(|_| invalid("malformed stack.xml"))?
        {
            Event::Decl(_) if state == 0 => {}
            Event::Comment(_) => {}
            Event::Text(e) if e.as_ref().iter().all(|b| b.is_ascii_whitespace()) => {}
            Event::Start(e) if state == 0 && e.name().as_ref() == b"image" => {
                let mut a = attrs(&e)?;
                let w = number(&take(&mut a, "w", ""))?;
                let h = number(&take(&mut a, "h", ""))?;
                let x = a.remove("xres");
                let y = a.remove("yres");
                let d = match (x, y) {
                    (None, None) => 72,
                    (Some(x), Some(y)) if dpi(&x)? == dpi(&y)? => dpi(&x)?,
                    _ => return Err(unsupported("non-square or incomplete resolution")),
                };
                let version = take(&mut a, "version", "");
                if !matches!(version.as_str(), "" | "0.0.1" | "0.0.2" | "0.0.3") {
                    return Err(unsupported("ORA version"));
                }
                a.remove("name");
                a.remove("xmlns:sutu");
                a.remove("xmlns:paintboard");
                empty(&a)?;
                dims = (w, h, d);
                state = 1;
            }
            Event::Start(e) if state == 1 && e.name().as_ref() == b"stack" => {
                let mut a = attrs(&e)?;
                if take(&mut a, "composite-op", "svg:src-over") != "svg:src-over"
                    || opacity(&take(&mut a, "opacity", "1"))? != 255
                    || !visibility(&take(&mut a, "visibility", "visible"))?
                    || !matches!(
                        take(&mut a, "isolation", "auto").as_str(),
                        "auto" | "isolate"
                    )
                {
                    return Err(unsupported("nontrivial root stack"));
                }
                // Name is descriptive only at the root, not a nested group.
                a.remove("name");
                empty(&a)?;
                state = 2;
            }
            Event::Empty(e) if state == 2 && e.name().as_ref() == b"layer" => {
                let l = layer(&e)?;
                if !srcs.insert(l.src.clone()) || layers.len() >= 256 {
                    return Err(unsupported("reused raster or excess layers"));
                }
                layers.push(l);
            }
            Event::Start(e) if state == 2 && e.name().as_ref() == b"layer" => {
                let l = layer(&e)?;
                if !srcs.insert(l.src.clone()) || layers.len() >= 256 {
                    return Err(unsupported("reused raster or excess layers"));
                }
                layers.push(l);
                state = 3;
            }
            Event::End(e) if state == 3 && e.name().as_ref() == b"layer" => state = 2,
            Event::End(e) if state == 2 && e.name().as_ref() == b"stack" => state = 4,
            Event::End(e) if state == 4 && e.name().as_ref() == b"image" => state = 5,
            Event::Eof if state == 5 && !layers.is_empty() => break,
            _ => {
                return Err(unsupported(
                    "nested group, mask, unknown content or incomplete stack",
                ))
            }
        }
    }
    layers.reverse();
    Ok((dims.0, dims.1, dims.2, layers))
}

// Match the native sRGB RGBA8 working import: never silently discard ICC,
// video color, animation or non-sRGB gamma/chromaticities.
fn png_header(bytes: &[u8]) -> Result<(u32, u32)> {
    if bytes.len() < 33 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" || &bytes[8..16] != b"\0\0\0\rIHDR" {
        return Err(invalid("PNG header"));
    }
    let w = u32::from_be_bytes(bytes[16..20].try_into().map_err(|_| invalid("PNG width"))?);
    let h = u32::from_be_bytes(
        bytes[20..24]
            .try_into()
            .map_err(|_| invalid("PNG height"))?,
    );
    if w == 0 || h == 0 || w > 15000 || h > 15000 || bytes[24] != 8 {
        return Err(unsupported("PNG dimensions or non-8-bit depth"));
    }
    let mut p = 8usize;
    let mut end = false;
    while p + 12 <= bytes.len() {
        let n = u32::from_be_bytes(
            bytes[p..p + 4]
                .try_into()
                .map_err(|_| invalid("PNG length"))?,
        ) as usize;
        let tail = p
            .checked_add(12)
            .and_then(|v| v.checked_add(n))
            .filter(|v| *v <= bytes.len())
            .ok_or_else(|| invalid("PNG chunk truncation"))?;
        let kind = &bytes[p + 4..p + 8];
        let data = &bytes[p + 8..tail - 4];
        match kind {
            b"iCCP" | b"cICP" | b"mDCV" | b"cLLI" | b"eXIf" | b"acTL" | b"fcTL" | b"fdAT" => {
                return Err(unsupported("PNG profile/animation/orientation"))
            }
            b"gAMA" if data != 45455u32.to_be_bytes() => return Err(unsupported("non-sRGB gamma")),
            b"cHRM" => {
                let srgb = [31270u32, 32900, 64000, 33000, 30000, 60000, 15000, 6000]
                    .into_iter()
                    .flat_map(u32::to_be_bytes)
                    .collect::<Vec<_>>();
                if data != srgb {
                    return Err(unsupported("non-sRGB chromaticities"));
                }
            }
            b"IEND" => {
                end = true;
                p = tail;
                break;
            }
            _ => {}
        }
        p = tail;
    }
    if !end || p != bytes.len() {
        return Err(invalid("PNG trailing or incomplete data"));
    }
    Ok((w, h))
}
fn rgba_len(w: u32, h: u32) -> Result<usize> {
    (w as usize)
        .checked_mul(h as usize)
        .and_then(|n| n.checked_mul(4))
        .ok_or_else(budget)
}

/// Bounded raster-only ORA import. ZIP bytes are caller-owned and already
/// bounded on file read. Source rows are copied to absolute canvas pixels.
pub fn read_native_raster_ora(bytes: &[u8], rgba_budget: usize) -> Result<NativeRasterOra> {
    let count = directory_count(bytes)?;
    let mut archive = ZipArchive::new(Cursor::new(bytes)).map_err(|_| invalid("ZIP"))?;
    if archive.len() != count {
        return Err(invalid("duplicate ZIP entries"));
    }
    if read_entry(&mut archive, "mimetype", 64)? != b"image/openraster" {
        return Err(invalid("mimetype"));
    }
    let xml = read_entry(&mut archive, "stack.xml", 1 << 20)?;
    let (width, height, dpi, layers) = parse_xml(&xml)?;
    let len = rgba_len(width, height)?;
    let retained = len
        .checked_mul(layers.len())
        .filter(|n| *n <= rgba_budget)
        .ok_or_else(budget)?;
    let scratch = rgba_budget - retained;
    let mut out = Vec::with_capacity(layers.len());
    for l in layers {
        let png = read_entry(&mut archive, &l.src, scratch)?;
        let (w, h) = png_header(&png)?;
        let decoded = rgba_len(w, h)?;
        if decoded
            .checked_mul(2)
            .and_then(|n| n.checked_add(png.len()))
            .is_none_or(|n| n > scratch)
        {
            return Err(budget());
        }
        let mut reader = ImageReader::with_format(Cursor::new(&png), ImageFormat::Png);
        let mut limits = image::Limits::default();
        limits.max_image_width = Some(w);
        limits.max_image_height = Some(h);
        limits.max_alloc = Some((scratch - png.len()) as u64);
        reader.limits(limits);
        let image = reader
            .decode()
            .map_err(|_| invalid("PNG decode"))?
            .into_rgba8();
        if image.dimensions() != (w, h) {
            return Err(invalid("PNG extent differs"));
        }
        let mut rgba8 = vec![0; len];
        for (x, y, pixel) in image.enumerate_pixels() {
            let px = i64::from(x) + i64::from(l.x);
            let py = i64::from(y) + i64::from(l.y);
            if px < 0 || py < 0 || px >= i64::from(width) || py >= i64::from(height) {
                if pixel.0 != [0; 4] {
                    return Err(unsupported("nonzero off-canvas layer content"));
                }
                continue;
            }
            let at = (py as usize * width as usize + px as usize) * 4;
            rgba8[at..at + 4].copy_from_slice(&pixel.0);
        }
        out.push(NativeOraLayer {
            name: l.name,
            opacity: l.opacity,
            blend: l.blend,
            visible: l.visible,
            locked: l.locked,
            rgba8,
        });
    }
    Ok(NativeRasterOra {
        width,
        height,
        dpi,
        layers: out,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgba, RgbaImage};
    use std::io::Write;
    use zip::{write::SimpleFileOptions, ZipWriter};
    fn png(w: u32, h: u32, rgba: [u8; 4]) -> Vec<u8> {
        let img = RgbaImage::from_pixel(w, h, Rgba(rgba));
        let mut png = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut png, ImageFormat::Png)
            .unwrap();
        png.into_inner()
    }
    fn archive(xml: &str, files: &[(&str, Vec<u8>)]) -> Vec<u8> {
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        let opt = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Stored);
        zip.start_file("mimetype", opt).unwrap();
        zip.write_all(b"image/openraster").unwrap();
        zip.start_file("stack.xml", opt).unwrap();
        zip.write_all(xml.as_bytes()).unwrap();
        for (name, data) in files {
            zip.start_file(*name, opt).unwrap();
            zip.write_all(data).unwrap();
        }
        zip.finish().unwrap().into_inner()
    }
    #[test]
    fn exact_raster_layer_order_offsets_opacity_and_hidden_locked_state() {
        let xml = r#"<image w="520" h="260" xres="180" yres="180"><stack opacity="1.0" composite-op="svg:src-over"><layer src="data/upper.png" name="A &amp; B" x="518" y="258" visibility="hidden" sutu:locked="true" opacity="0.5019608"/><layer src="data/base.png" name="Base" x="2" y="3" opacity="1"/></stack></image>"#;
        let bytes = archive(
            xml,
            &[
                ("data/upper.png", png(2, 2, [100, 20, 30, 127])),
                ("data/base.png", png(2, 2, [1, 2, 3, 255])),
            ],
        );
        let ora = read_native_raster_ora(&bytes, 16 << 20).unwrap();
        assert_eq!((ora.width, ora.height, ora.dpi), (520, 260, 180));
        assert_eq!(ora.layers.len(), 2);
        assert_eq!(ora.layers[0].name, "Base");
        assert_eq!(
            &ora.layers[0].rgba8[(3 * 520 + 2) * 4..(3 * 520 + 2) * 4 + 4],
            &[1, 2, 3, 255]
        );
        assert_eq!(ora.layers[1].name, "A & B");
        assert_eq!(ora.layers[1].opacity, 128);
        assert!(!ora.layers[1].visible && ora.layers[1].locked);
        assert_eq!(
            &ora.layers[1].rgba8[(259 * 520 + 519) * 4..],
            &[100, 20, 30, 127]
        );
        assert_eq!(&ora.layers[1].rgba8[..4], &[0; 4]);
    }
    #[test]
    fn strict_reader_matches_existing_ora_writer() {
        let make_layer =
            |id: &str, name: &str, locked: bool, value: [u8; 4]| crate::LayerDataCore {
                id: id.into(),
                name: name.into(),
                layer_type: "raster".into(),
                visible: true,
                locked,
                opacity: 1.,
                blend_mode: "normal".into(),
                is_background: Some(false),
                offset_x: 2,
                offset_y: 1,
                raster_payload: None,
                layer_png_bytes: Some(png(2, 2, value)),
                legacy_image_data_base64: None,
            };
        let project = crate::ProjectDataCore {
            width: 6,
            height: 4,
            dpi: 72,
            layers: vec![
                make_layer("base", "Base", true, [20, 30, 40, 255]),
                make_layer("upper", "墨", false, [12, 34, 56, 78]),
            ],
            flattened_png_bytes: None,
            flattened_raster_payload: None,
            thumbnail_png_bytes: None,
            legacy_flattened_image_base64: None,
            legacy_thumbnail_base64: None,
            benchmark: None,
        };
        let bytes = crate::save_project_core_to_bytes(crate::FileFormat::Ora, &project).unwrap();
        let ora = read_native_raster_ora(&bytes, 2 << 20).unwrap();
        assert_eq!(ora.layers.len(), 2);
        assert!(ora.layers[0].locked);
        assert_eq!(ora.layers[1].name, "墨");
        for (i, layer) in ora.layers.iter().enumerate() {
            let mut expected = vec![0; 6 * 4 * 4];
            let value = if i == 0 {
                [20, 30, 40, 255]
            } else {
                [12, 34, 56, 78]
            };
            for y in 1..3 {
                for x in 2..4 {
                    expected[(y * 6 + x) * 4..(y * 6 + x) * 4 + 4].copy_from_slice(&value);
                }
            }
            assert_eq!(layer.rgba8, expected);
        }
    }
    #[test]
    fn reject_groups_blend_background_fractional_opacity_and_corrupt_archive() {
        let files = [("data/a.png", png(2, 2, [1, 2, 3, 255]))];
        for xml in [
            r#"<image w="4" h="4"><stack><stack><layer src="data/a.png"/></stack></stack></image>"#,
            r#"<image w="4" h="4"><stack><layer src="data/a.png" composite-op="svg:dissolve"/></stack></image>"#,
            r#"<image w="4" h="4"><stack><layer src="data/a.png" sutu:is-background="true"/></stack></image>"#,
            r#"<image w="4" h="4"><stack><layer src="data/a.png" opacity="0.5"/></stack></image>"#,
            r#"<image w="4" h="4"><stack><layer src="data/a.png" x="3"/></stack></image>"#,
            r#"<image w="4" h="4"><stack><layer src="data/missing.png"/></stack></image>"#,
            r#"<image w="4" h="4" xres="100" yres="72"><stack><layer src="data/a.png"/></stack></image>"#,
            r#"<image w="4" h="4"><stack><layer src="data/a.png" opacity="NaN"/></stack></image>"#,
            r#"<image w="4" h="4"><stack><layer src="data/a.png" name="x" name="y"/></stack></image>"#,
        ] {
            assert!(
                read_native_raster_ora(&archive(xml, &files), 2 << 20).is_err(),
                "{xml}"
            );
        }
        let ok = r#"<image w="4" h="4"><stack><layer src="data/a.png"/></stack></image>"#;
        let valid = archive(ok, &files);
        assert!(read_native_raster_ora(&valid, 32).is_err());
        assert!(read_native_raster_ora(&valid[..valid.len() - 8], 2 << 20).is_err());
        let mut duplicate = archive(
            ok,
            &[
                ("data/a.png", png(2, 2, [1, 2, 3, 255])),
                ("data/b.png", png(2, 2, [4, 5, 6, 255])),
            ],
        );
        for i in 0..duplicate.len() - 10 {
            if &duplicate[i..i + 10] == b"data/b.png" {
                duplicate[i + 5] = b'a';
            }
        }
        assert!(read_native_raster_ora(&duplicate, 2 << 20).is_err());
    }
}
