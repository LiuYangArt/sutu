//! Bounded strict ORA 8-bit interchange writer, independent of legacy writer.
//! Store already compressed PNG entries; preserve ordered raster-layer state.
use super::{budget, invalid, read_native_raster_ora, rgba_len, NativeRasterOra, Result};
use crate::{raster_payload::composite_raster_rgba8, CoreError};
use image::{codecs::png::PngEncoder, ExtendedColorType, ImageEncoder};
use quick_xml::{
    events::{BytesDecl, BytesEnd, BytesStart, Event},
    Writer,
};
use std::io::{self, Cursor, Seek, SeekFrom, Write};
use zip::{write::SimpleFileOptions, CompressionMethod, ZipWriter};

struct BoundedCursor {
    inner: Cursor<Vec<u8>>,
    max: u64,
}
impl Write for BoundedCursor {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        if self
            .inner
            .position()
            .checked_add(data.len() as u64)
            .is_none_or(|end| end > self.max)
        {
            return Err(io::Error::other("ORA file budget exceeded"));
        }
        self.inner.write(data)
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
impl Seek for BoundedCursor {
    fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
        let before = self.inner.position();
        let after = self.inner.seek(pos)?;
        if after > self.max {
            self.inner.set_position(before);
            return Err(io::Error::other("ORA seek exceeded budget"));
        }
        Ok(after)
    }
}
fn stack_xml(ora: &NativeRasterOra) -> Result<Vec<u8>> {
    let mut xml = Writer::new(Vec::new());
    let mut image = BytesStart::new("image");
    let (w, h, dpi) = (
        ora.width.to_string(),
        ora.height.to_string(),
        ora.dpi.to_string(),
    );
    image.push_attribute(("w", w.as_str()));
    image.push_attribute(("h", h.as_str()));
    image.push_attribute(("version", "0.0.3"));
    image.push_attribute(("xres", dpi.as_str()));
    image.push_attribute(("yres", dpi.as_str()));
    image.push_attribute(("xmlns:sutu", "urn:sutu:ora:1"));
    xml.write_event(Event::Decl(BytesDecl::new("1.0", Some("UTF-8"), None)))
        .map_err(xml_error)?;
    xml.write_event(Event::Start(image)).map_err(xml_error)?;
    xml.write_event(Event::Start(BytesStart::new("stack")))
        .map_err(xml_error)?;
    for (i, l) in ora.layers.iter().enumerate().rev() {
        if l.name.is_empty()
            || l.name.len() > 256
            || l.name
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\t' | '\n' | '\r'))
        {
            return Err(invalid("invalid layer name"));
        }
        let mut layer = BytesStart::new("layer");
        let src = format!("data/layer-{i}.png");
        let opacity = (f64::from(l.opacity) / 255.).to_string();
        let id = format!("layer-{i}");
        layer.push_attribute(("name", l.name.as_str()));
        layer.push_attribute(("src", src.as_str()));
        layer.push_attribute(("x", "0"));
        layer.push_attribute(("y", "0"));
        layer.push_attribute(("opacity", opacity.as_str()));
        layer.push_attribute(("visibility", if l.visible { "visible" } else { "hidden" }));
        layer.push_attribute((
            "composite-op",
            match l.blend {
                sutu_core_color::LayerBlend::Normal => "svg:src-over",
                sutu_core_color::LayerBlend::Multiply => "svg:multiply",
                sutu_core_color::LayerBlend::Screen => "svg:screen",
                sutu_core_color::LayerBlend::Overlay => "svg:overlay",
                sutu_core_color::LayerBlend::Darken => "svg:darken",
                sutu_core_color::LayerBlend::Lighten => "svg:lighten",
                sutu_core_color::LayerBlend::Difference => "svg:difference",
                sutu_core_color::LayerBlend::Exclusion => "svg:exclusion",
                sutu_core_color::LayerBlend::HardLight => "svg:hard-light",
                sutu_core_color::LayerBlend::SoftLight => "svg:soft-light",
                sutu_core_color::LayerBlend::ColorBurn => "svg:color-burn",
                sutu_core_color::LayerBlend::ColorDodge => "svg:color-dodge",
                sutu_core_color::LayerBlend::Hue => "svg:hue",
                sutu_core_color::LayerBlend::Saturation => "svg:saturation",
                sutu_core_color::LayerBlend::Color => "svg:color",
                sutu_core_color::LayerBlend::Luminosity => "svg:luminosity",
                _ => {
                    return Err(super::unsupported(
                        "layer blend is not expressible in strict ORA",
                    ))
                }
            },
        ));
        layer.push_attribute(("sutu:id", id.as_str()));
        layer.push_attribute(("sutu:type", "raster"));
        layer.push_attribute(("sutu:locked", if l.locked { "true" } else { "false" }));
        xml.write_event(Event::Empty(layer)).map_err(xml_error)?;
    }
    xml.write_event(Event::End(BytesEnd::new("stack")))
        .map_err(xml_error)?;
    xml.write_event(Event::End(BytesEnd::new("image")))
        .map_err(xml_error)?;
    Ok(xml.into_inner())
}
fn xml_error(e: impl std::fmt::Display) -> CoreError {
    CoreError::encode_failed(format!("ORA XML: {e}"))
}
fn zip_error(e: zip::result::ZipError) -> CoreError {
    CoreError::encode_failed(format!("ORA ZIP: {e}"))
}

/// Encode and independently decode every editable layer before returning the
/// completed archive. This is explicitly SDR 8-bit compatibility, not a
/// full-precision native document save.
pub fn write_native_raster_ora(
    ora: &NativeRasterOra,
    file_budget: usize,
    rgba_budget: usize,
) -> Result<Vec<u8>> {
    if ora.width == 0
        || ora.height == 0
        || ora.width > 15000
        || ora.height > 15000
        || !(1..=65535).contains(&ora.dpi)
        || ora.layers.is_empty()
        || ora.layers.len() > 256
    {
        return Err(invalid("invalid native ORA document"));
    }
    let len = rgba_len(ora.width, ora.height)?;
    // Hold caller layers, verification layers and one composite/decode scratch.
    if len
        .checked_mul(ora.layers.len() * 2 + 3)
        .is_none_or(|n| n > rgba_budget)
    {
        return Err(budget());
    }
    let stack = stack_xml(ora)?;
    let composite = composite_raster_rgba8(
        len,
        ora.width as usize,
        ora.layers
            .iter()
            .map(|l| (l.rgba8.as_slice(), l.visible, l.opacity, l.blend)),
        rgba_budget,
    )?;
    let mut zip = ZipWriter::new(BoundedCursor {
        inner: Cursor::new(Vec::new()),
        max: file_budget as u64,
    });
    let opt = SimpleFileOptions::default()
        .compression_method(CompressionMethod::Stored)
        .unix_permissions(0o644);
    zip.start_file("mimetype", opt).map_err(zip_error)?;
    zip.write_all(b"image/openraster").map_err(xml_error)?;
    zip.start_file("stack.xml", opt).map_err(zip_error)?;
    zip.write_all(&stack).map_err(xml_error)?;
    for (i, l) in ora.layers.iter().enumerate() {
        zip.start_file(format!("data/layer-{i}.png"), opt)
            .map_err(zip_error)?;
        PngEncoder::new(&mut zip)
            .write_image(&l.rgba8, ora.width, ora.height, ExtendedColorType::Rgba8)
            .map_err(|e| CoreError::encode_failed(format!("ORA layer PNG: {e}")))?;
    }
    zip.start_file("mergedimage.png", opt).map_err(zip_error)?;
    PngEncoder::new(&mut zip)
        .write_image(&composite, ora.width, ora.height, ExtendedColorType::Rgba8)
        .map_err(|e| CoreError::encode_failed(format!("ORA merged PNG: {e}")))?;
    drop(composite);
    let bytes = zip.finish().map_err(zip_error)?.inner.into_inner();
    let verification_budget = rgba_budget - len * ora.layers.len();
    if &read_native_raster_ora(&bytes, verification_budget)? != ora {
        return Err(CoreError::encode_failed("ORA editable roundtrip mismatch"));
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::super::NativeOraLayer;
    use super::*;
    use std::io::Read;
    #[test]
    fn preserves_dpi_lock_hidden_alpha_names_and_writes_merged_preview() {
        let ora = NativeRasterOra {
            width: 2,
            height: 1,
            dpi: 180,
            layers: vec![
                NativeOraLayer {
                    blend: sutu_core_color::LayerBlend::Normal,
                    name: "Base & 墨".into(),
                    opacity: 255,
                    visible: true,
                    locked: true,
                    rgba8: vec![255, 0, 0, 255, 0, 0, 0, 0],
                },
                NativeOraLayer {
                    blend: sutu_core_color::LayerBlend::Normal,
                    name: "Blue".into(),
                    opacity: 128,
                    visible: true,
                    locked: false,
                    rgba8: vec![0, 0, 255, 255, 0, 20, 30, 127],
                },
                NativeOraLayer {
                    blend: sutu_core_color::LayerBlend::Normal,
                    name: "Hidden".into(),
                    opacity: 255,
                    visible: false,
                    locked: false,
                    rgba8: vec![0, 255, 0, 255, 1, 2, 3, 255],
                },
            ],
        };
        let bytes = write_native_raster_ora(&ora, 1 << 20, 1 << 20).unwrap();
        assert_eq!(read_native_raster_ora(&bytes, 1 << 20).unwrap(), ora);
        let mut zip = zip::ZipArchive::new(Cursor::new(&bytes)).unwrap();
        let mut png = Vec::new();
        zip.by_name("mergedimage.png")
            .unwrap()
            .read_to_end(&mut png)
            .unwrap();
        let merged = image::load_from_memory_with_format(&png, image::ImageFormat::Png)
            .unwrap()
            .into_rgba8();
        assert_eq!(&merged.as_raw()[..4], &[127, 0, 128, 255]);
        for (mode, expected) in [
            (sutu_core_color::LayerBlend::Multiply, [127, 0, 0, 255]),
            (sutu_core_color::LayerBlend::Screen, [255, 0, 128, 255]),
            (sutu_core_color::LayerBlend::Overlay, [255, 0, 0, 255]),
            (sutu_core_color::LayerBlend::Darken, [127, 0, 0, 255]),
            (sutu_core_color::LayerBlend::Lighten, [255, 0, 128, 255]),
            (sutu_core_color::LayerBlend::Difference, [255, 0, 128, 255]),
            (sutu_core_color::LayerBlend::Exclusion, [255, 0, 128, 255]),
            (sutu_core_color::LayerBlend::HardLight, [127, 0, 128, 255]),
            (sutu_core_color::LayerBlend::SoftLight, [255, 0, 0, 255]),
            (sutu_core_color::LayerBlend::ColorBurn, [255, 0, 0, 255]),
            (sutu_core_color::LayerBlend::ColorDodge, [255, 0, 128, 255]),
            (sutu_core_color::LayerBlend::Hue, [127, 0, 128, 255]),
            (sutu_core_color::LayerBlend::Saturation, [255, 0, 0, 255]),
            (sutu_core_color::LayerBlend::Color, [154, 27, 128, 255]),
            (sutu_core_color::LayerBlend::Luminosity, [174, 0, 0, 255]),
        ] {
            let mut mixed = ora.clone();
            mixed.layers[1].blend = mode;
            let bytes = write_native_raster_ora(&mixed, 1 << 20, 1 << 20).unwrap();
            assert_eq!(read_native_raster_ora(&bytes, 1 << 20).unwrap(), mixed);
            let mut archive = zip::ZipArchive::new(Cursor::new(&bytes)).unwrap();
            let mut preview = Vec::new();
            archive
                .by_name("mergedimage.png")
                .unwrap()
                .read_to_end(&mut preview)
                .unwrap();
            let pixels = image::load_from_memory_with_format(&preview, image::ImageFormat::Png)
                .unwrap()
                .into_rgba8();
            assert_eq!(&pixels.as_raw()[..4], &expected);
            assert_eq!(&pixels.as_raw()[4..8], &[0, 20, 30, 64]);
        }
        for mode in [
            sutu_core_color::LayerBlend::LinearBurn,
            sutu_core_color::LayerBlend::LinearDodge,
            sutu_core_color::LayerBlend::VividLight,
            sutu_core_color::LayerBlend::LinearLight,
            sutu_core_color::LayerBlend::PinLight,
            sutu_core_color::LayerBlend::Subtract,
            sutu_core_color::LayerBlend::Divide,
            sutu_core_color::LayerBlend::HardMix,
            sutu_core_color::LayerBlend::DarkerColor,
            sutu_core_color::LayerBlend::LighterColor,
            sutu_core_color::LayerBlend::Dissolve,
        ] {
            let mut unsupported = ora.clone();
            unsupported.layers[1].blend = mode;
            assert!(write_native_raster_ora(&unsupported, 1 << 20, 1 << 20).is_err());
        }
        assert!(write_native_raster_ora(&ora, 16, 1 << 20).is_err());
        assert!(write_native_raster_ora(&ora, 1 << 20, 16).is_err());
    }
}
