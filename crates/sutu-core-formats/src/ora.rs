use crate::benchmark::{generate_session_id, BackendBenchmark};
use crate::raster_payload::{decode_layer_image_for_export, encode_raw_rgba_lz4_payload};
use crate::timing::{elapsed_ms, timing_now};
use crate::{CoreError, LayerDataCore, ProjectDataCore};
use image::{ImageFormat, RgbaImage};
use quick_xml::events::{BytesDecl, BytesEnd, BytesStart, Event};
use quick_xml::{Reader, Writer};
use std::io::{Cursor, Read, Seek, Write};
use zip::write::SimpleFileOptions;
use zip::{ZipArchive, ZipWriter};

const ORA_MIMETYPE: &str = "image/openraster";
const APP_ORA_NAMESPACE: &str = "sutu";
const APP_ORA_LEGACY_NAMESPACE: &str = "paintboard";

struct OraLayerXml<'a> {
    id: &'a str,
    name: &'a str,
    layer_type: &'a str,
    visible: bool,
    locked: bool,
    opacity: f32,
    blend_mode: &'a str,
    is_background: Option<bool>,
    offset_x: i32,
    offset_y: i32,
}

#[derive(Debug)]
struct ParsedOraLayer {
    id: String,
    name: String,
    layer_type: String,
    visible: bool,
    locked: bool,
    opacity: f32,
    blend_mode: String,
    is_background: Option<bool>,
    offset_x: i32,
    offset_y: i32,
    src_path: String,
}

fn ora_attr_key(name: &str) -> String {
    format!("{APP_ORA_NAMESPACE}:{name}")
}

fn ora_legacy_attr_key(name: &str) -> String {
    format!("{APP_ORA_LEGACY_NAMESPACE}:{name}")
}

fn blend_mode_to_ora(mode: &str) -> &'static str {
    match mode {
        "normal" => "svg:src-over",
        "multiply" => "svg:multiply",
        "screen" => "svg:screen",
        "overlay" => "svg:overlay",
        "darken" => "svg:darken",
        "lighten" => "svg:lighten",
        "color-dodge" => "svg:color-dodge",
        "color-burn" => "svg:color-burn",
        "hard-light" => "svg:hard-light",
        "soft-light" => "svg:soft-light",
        "difference" => "svg:difference",
        "exclusion" => "svg:exclusion",
        "hue" => "svg:hue",
        "saturation" => "svg:saturation",
        "color" => "svg:color",
        "luminosity" => "svg:luminosity",
        _ => "svg:src-over",
    }
}

fn ora_to_blend_mode(composite_op: &str) -> String {
    match composite_op {
        "svg:src-over" => "normal",
        "svg:multiply" => "multiply",
        "svg:screen" => "screen",
        "svg:overlay" => "overlay",
        "svg:darken" => "darken",
        "svg:lighten" => "lighten",
        "svg:color-dodge" => "color-dodge",
        "svg:color-burn" => "color-burn",
        "svg:hard-light" => "hard-light",
        "svg:soft-light" => "soft-light",
        "svg:difference" => "difference",
        "svg:exclusion" => "exclusion",
        "svg:hue" => "hue",
        "svg:saturation" => "saturation",
        "svg:color" => "color",
        "svg:luminosity" => "luminosity",
        _ => "normal",
    }
    .to_string()
}

fn resize_thumbnail_if_needed(thumbnail: RgbaImage) -> RgbaImage {
    if thumbnail.width() == 256 && thumbnail.height() == 256 {
        return thumbnail;
    }
    image::imageops::resize(&thumbnail, 256, 256, image::imageops::FilterType::Lanczos3)
}

fn write_layer_xml(
    writer: &mut Writer<Cursor<Vec<u8>>>,
    layer: OraLayerXml<'_>,
) -> Result<(), CoreError> {
    let mut layer_elem = BytesStart::new("layer");
    let layer_src = format!("data/{}.png", layer.id);
    let offset_x = layer.offset_x.to_string();
    let offset_y = layer.offset_y.to_string();
    let opacity = layer.opacity.to_string();
    let locked = layer.locked.to_string();

    layer_elem.push_attribute(("name", layer.name));
    layer_elem.push_attribute(("src", layer_src.as_str()));
    layer_elem.push_attribute(("x", offset_x.as_str()));
    layer_elem.push_attribute(("y", offset_y.as_str()));
    layer_elem.push_attribute(("composite-op", blend_mode_to_ora(layer.blend_mode)));
    layer_elem.push_attribute(("opacity", opacity.as_str()));
    layer_elem.push_attribute((
        "visibility",
        if layer.visible { "visible" } else { "hidden" },
    ));

    let attr_id = ora_attr_key("id");
    let attr_type = ora_attr_key("type");
    let attr_locked = ora_attr_key("locked");
    layer_elem.push_attribute((attr_id.as_str(), layer.id));
    layer_elem.push_attribute((attr_type.as_str(), layer.layer_type));
    layer_elem.push_attribute((attr_locked.as_str(), locked.as_str()));

    if let Some(is_background) = layer.is_background {
        let attr_is_background = ora_attr_key("is-background");
        let is_background_value = is_background.to_string();
        layer_elem.push_attribute((attr_is_background.as_str(), is_background_value.as_str()));
    }

    writer
        .write_event(Event::Empty(layer_elem))
        .map_err(|err| CoreError::encode_failed(format!("Failed to write ORA layer XML: {err}")))?;
    Ok(())
}

fn generate_stack_xml(project: &ProjectDataCore) -> Result<Vec<u8>, CoreError> {
    let mut writer = Writer::new(Cursor::new(Vec::new()));

    writer
        .write_event(Event::Decl(BytesDecl::new("1.0", Some("UTF-8"), None)))
        .map_err(|err| CoreError::encode_failed(format!("Failed to start ORA XML: {err}")))?;

    let mut image_start = BytesStart::new("image");
    let width = project.width.to_string();
    let height = project.height.to_string();
    image_start.push_attribute(("w", width.as_str()));
    image_start.push_attribute(("h", height.as_str()));
    writer
        .write_event(Event::Start(image_start))
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to write ORA image node: {err}"))
        })?;

    let mut stack_start = BytesStart::new("stack");
    stack_start.push_attribute(("composite-op", "svg:src-over"));
    stack_start.push_attribute(("opacity", "1.0"));
    stack_start.push_attribute(("visibility", "visible"));
    writer
        .write_event(Event::Start(stack_start))
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to write ORA stack node: {err}"))
        })?;

    for layer in project.layers.iter().rev() {
        write_layer_xml(
            &mut writer,
            OraLayerXml {
                id: layer.id.as_str(),
                name: layer.name.as_str(),
                layer_type: layer.layer_type.as_str(),
                visible: layer.visible,
                locked: layer.locked,
                opacity: layer.opacity,
                blend_mode: layer.blend_mode.as_str(),
                is_background: layer.is_background,
                offset_x: layer.offset_x,
                offset_y: layer.offset_y,
            },
        )?;
    }

    writer
        .write_event(Event::End(BytesEnd::new("stack")))
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to close ORA stack node: {err}"))
        })?;
    writer
        .write_event(Event::End(BytesEnd::new("image")))
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to close ORA image node: {err}"))
        })?;

    Ok(writer.into_inner().into_inner())
}

fn parse_stack_xml(xml_data: &[u8]) -> Result<(u32, u32, Vec<ParsedOraLayer>), CoreError> {
    let attr_id = ora_attr_key("id");
    let attr_type = ora_attr_key("type");
    let attr_locked = ora_attr_key("locked");
    let attr_is_background = ora_attr_key("is-background");
    let legacy_attr_id = ora_legacy_attr_key("id");
    let legacy_attr_type = ora_legacy_attr_key("type");
    let legacy_attr_locked = ora_legacy_attr_key("locked");
    let legacy_attr_is_background = ora_legacy_attr_key("is-background");

    let mut reader = Reader::from_reader(xml_data);
    reader.trim_text(true);

    let mut buf = Vec::new();
    let mut width = 1920u32;
    let mut height = 1080u32;
    let mut layers = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(ref e)) | Ok(Event::Empty(ref e)) if e.name().as_ref() == b"image" => {
                for attr in e.attributes().flatten() {
                    let key = String::from_utf8_lossy(attr.key.as_ref()).to_string();
                    let value = String::from_utf8_lossy(&attr.value).to_string();
                    match key.as_str() {
                        "w" => width = value.parse().unwrap_or(1920),
                        "h" => height = value.parse().unwrap_or(1080),
                        _ => {}
                    }
                }
            }
            Ok(Event::Empty(ref e)) | Ok(Event::Start(ref e)) if e.name().as_ref() == b"layer" => {
                let mut layer = ParsedOraLayer {
                    id: String::new(),
                    name: String::new(),
                    layer_type: "raster".to_string(),
                    visible: true,
                    locked: false,
                    opacity: 1.0,
                    blend_mode: "normal".to_string(),
                    is_background: None,
                    offset_x: 0,
                    offset_y: 0,
                    src_path: String::new(),
                };

                for attr in e.attributes().flatten() {
                    let key = String::from_utf8_lossy(attr.key.as_ref()).to_string();
                    let value = String::from_utf8_lossy(&attr.value).to_string();

                    match key.as_str() {
                        "name" => layer.name = value,
                        "src" => layer.src_path = value,
                        "x" => layer.offset_x = value.parse().unwrap_or(0),
                        "y" => layer.offset_y = value.parse().unwrap_or(0),
                        "composite-op" => layer.blend_mode = ora_to_blend_mode(&value),
                        "opacity" => layer.opacity = value.parse().unwrap_or(1.0),
                        "visibility" => layer.visible = value != "hidden",
                        _ if key == attr_id || key == legacy_attr_id => layer.id = value,
                        _ if key == attr_type || key == legacy_attr_type => {
                            layer.layer_type = value
                        }
                        _ if key == attr_locked || key == legacy_attr_locked => {
                            layer.locked = value == "true";
                        }
                        _ if key == attr_is_background || key == legacy_attr_is_background => {
                            layer.is_background = Some(value == "true");
                        }
                        _ => {}
                    }
                }

                if layer.id.is_empty() && !layer.src_path.is_empty() {
                    layer.id = layer
                        .src_path
                        .trim_start_matches("data/")
                        .trim_end_matches(".png")
                        .to_string();
                }
                if layer.name.is_empty() {
                    layer.name = layer.id.clone();
                }

                layers.push(layer);
            }
            Ok(Event::Eof) => break,
            Err(err) => {
                return Err(CoreError::invalid_file(format!(
                    "Failed to parse ORA stack.xml: {err}"
                )));
            }
            _ => {}
        }
        buf.clear();
    }

    layers.reverse();
    Ok((width, height, layers))
}

fn write_thumbnail_entry<W: Write + Seek>(
    zip: &mut ZipWriter<W>,
    options: SimpleFileOptions,
    thumbnail_png_bytes: &[u8],
) -> Result<(), CoreError> {
    let thumbnail = image::load_from_memory_with_format(thumbnail_png_bytes, ImageFormat::Png)
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to decode ORA thumbnail PNG: {err}"))
        })?
        .to_rgba8();
    let resized = resize_thumbnail_if_needed(thumbnail);
    let mut data = Cursor::new(Vec::new());
    resized
        .write_to(&mut data, ImageFormat::Png)
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to encode ORA thumbnail PNG: {err}"))
        })?;

    zip.add_directory("Thumbnails", options).map_err(|err| {
        CoreError::encode_failed(format!("Failed to create ORA thumbnail dir: {err}"))
    })?;
    zip.start_file("Thumbnails/thumbnail.png", options)
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to create ORA thumbnail file: {err}"))
        })?;
    zip.write_all(&data.into_inner()).map_err(|err| {
        CoreError::encode_failed(format!("Failed to write ORA thumbnail PNG: {err}"))
    })?;
    Ok(())
}

pub(crate) fn looks_like_ora(bytes: &[u8]) -> bool {
    if !bytes.starts_with(b"PK") {
        return false;
    }

    let mut archive = match ZipArchive::new(Cursor::new(bytes)) {
        Ok(archive) => archive,
        Err(_) => return false,
    };

    let mut mimetype = String::new();
    if let Ok(mut entry) = archive.by_name("mimetype") {
        if entry.read_to_string(&mut mimetype).is_ok() && mimetype.trim() == ORA_MIMETYPE {
            return true;
        }
    }

    let has_stack_xml = archive.by_name("stack.xml").is_ok();
    has_stack_xml
}

pub(crate) fn save_ora_project_to_bytes(project: &ProjectDataCore) -> Result<Vec<u8>, CoreError> {
    let cursor = Cursor::new(Vec::new());
    let mut zip = ZipWriter::new(cursor);

    let options_stored = SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Stored)
        .unix_permissions(0o644);
    let options_deflate = SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated)
        .unix_permissions(0o644);

    zip.start_file("mimetype", options_stored).map_err(|err| {
        CoreError::encode_failed(format!("Failed to create ORA mimetype entry: {err}"))
    })?;
    zip.write_all(ORA_MIMETYPE.as_bytes())
        .map_err(|err| CoreError::encode_failed(format!("Failed to write ORA mimetype: {err}")))?;

    if let Some(icc) = crate::icc::profile(project)? {
        zip.start_file("sutu/source.icc", options_stored)
            .map_err(|e| CoreError::encode_failed(e.to_string()))?;
        zip.write_all(&icc)
            .map_err(|e| CoreError::encode_failed(e.to_string()))?;
    }
    let stack_xml = generate_stack_xml(project)?;
    zip.start_file("stack.xml", options_deflate)
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to create ORA stack.xml entry: {err}"))
        })?;
    zip.write_all(&stack_xml)
        .map_err(|err| CoreError::encode_failed(format!("Failed to write ORA stack.xml: {err}")))?;

    for layer in &project.layers {
        let Some(layer_image) = decode_layer_image_for_export(layer)? else {
            continue;
        };
        let path = format!("data/{}.png", layer.id);
        zip.start_file(path.as_str(), options_deflate)
            .map_err(|err| {
                CoreError::encode_failed(format!("Failed to create ORA layer entry: {err}"))
            })?;
        let mut layer_png = Cursor::new(Vec::new());
        layer_image
            .write_to(&mut layer_png, ImageFormat::Png)
            .map_err(|err| {
                CoreError::encode_failed(format!("Failed to encode ORA layer PNG: {err}"))
            })?;
        zip.write_all(&layer_png.into_inner()).map_err(|err| {
            CoreError::encode_failed(format!("Failed to write ORA layer PNG: {err}"))
        })?;
    }

    if let Some(thumbnail_png_bytes) = project.thumbnail_png_bytes.as_deref() {
        write_thumbnail_entry(&mut zip, options_deflate, thumbnail_png_bytes)?;
    }

    let cursor = zip.finish().map_err(|err| {
        CoreError::encode_failed(format!("Failed to finalize ORA archive: {err}"))
    })?;
    Ok(cursor.into_inner())
}

pub(crate) fn load_ora_project_from_bytes(
    bytes: &[u8],
    source_label: &str,
) -> Result<ProjectDataCore, CoreError> {
    let total_start = timing_now();
    let session_id = generate_session_id();

    let read_start = timing_now();
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|err| CoreError::invalid_file(format!("Failed to open ORA archive: {err}")))?;
    let file_read_ms = elapsed_ms(read_start);

    let parse_start = timing_now();
    let mut mimetype = String::new();
    archive
        .by_name("mimetype")
        .map_err(|err| CoreError::invalid_file(format!("Missing ORA mimetype entry: {err}")))?
        .read_to_string(&mut mimetype)
        .map_err(|err| CoreError::invalid_file(format!("Failed to read ORA mimetype: {err}")))?;

    if mimetype.trim() != ORA_MIMETYPE {
        return Err(CoreError::invalid_file(format!(
            "Invalid ORA mimetype: expected {ORA_MIMETYPE}, got {}",
            mimetype.trim()
        )));
    }

    let metadata = match archive.by_name("sutu/source.icc") {
        Ok(file) => {
            let mut icc = Vec::new();
            file.take(crate::icc::LIMIT as u64 + 1)
                .read_to_end(&mut icc)
                .map_err(|e| CoreError::invalid_file(e.to_string()))?;
            Some(crate::icc::metadata(&icc)?)
        }
        Err(zip::result::ZipError::FileNotFound) => None,
        Err(e) => return Err(CoreError::invalid_file(e.to_string())),
    };
    let mut stack_xml = Vec::new();
    archive
        .by_name("stack.xml")
        .map_err(|err| CoreError::invalid_file(format!("Missing ORA stack.xml entry: {err}")))?
        .read_to_end(&mut stack_xml)
        .map_err(|err| CoreError::invalid_file(format!("Failed to read ORA stack.xml: {err}")))?;
    let (width, height, parsed_layers) = parse_stack_xml(&stack_xml)?;
    let format_parse_ms = elapsed_ms(parse_start);

    let decode_start = timing_now();
    let mut raster_raw_bytes = 0usize;
    let mut raster_payload_bytes = 0usize;
    let mut raster_encode_ms = 0.0;
    let mut layers = Vec::with_capacity(parsed_layers.len());
    for parsed in parsed_layers {
        let raster_payload = if parsed.src_path.is_empty() {
            None
        } else {
            let mut data = Vec::new();
            archive
                .by_name(parsed.src_path.as_str())
                .map_err(|err| {
                    CoreError::invalid_file(format!(
                        "Missing ORA layer image {}: {err}",
                        parsed.src_path
                    ))
                })?
                .read_to_end(&mut data)
                .map_err(|err| {
                    CoreError::decode_failed(format!(
                        "Failed to read ORA layer image {}: {err}",
                        parsed.src_path
                    ))
                })?;
            let image = image::load_from_memory_with_format(&data, ImageFormat::Png)
                .map_err(|err| {
                    CoreError::decode_failed(format!(
                        "Failed to decode ORA layer image {}: {err}",
                        parsed.src_path
                    ))
                })?
                .to_rgba8();
            let rgba_width = image.width();
            let rgba_height = image.height();
            raster_raw_bytes += image.as_raw().len();
            let raster_encode_start = timing_now();
            let payload = encode_raw_rgba_lz4_payload(
                image.into_raw(),
                rgba_width,
                rgba_height,
                parsed.offset_x,
                parsed.offset_y,
            )?;
            raster_encode_ms += elapsed_ms(raster_encode_start);
            raster_payload_bytes += payload.rgba_bytes.len();
            Some(payload)
        };

        layers.push(LayerDataCore {
            id: parsed.id,
            name: parsed.name,
            layer_type: parsed.layer_type,
            visible: parsed.visible,
            locked: parsed.locked,
            opacity: parsed.opacity,
            blend_mode: parsed.blend_mode,
            is_background: parsed.is_background,
            offset_x: parsed.offset_x,
            offset_y: parsed.offset_y,
            raster_payload,
            layer_png_bytes: None,
            legacy_image_data_base64: None,
        });
    }

    let thumbnail_png_bytes = match archive.by_name("Thumbnails/thumbnail.png") {
        Ok(mut entry) => {
            let mut data = Vec::new();
            entry.read_to_end(&mut data).map_err(|err| {
                CoreError::decode_failed(format!("Failed to read ORA thumbnail PNG: {err}"))
            })?;
            Some(data)
        }
        Err(_) => None,
    };
    let decode_cache_ms = elapsed_ms(decode_start);
    let total_ms = elapsed_ms(total_start);
    let layer_count = layers.len();

    Ok(ProjectDataCore {
        metadata,
        width,
        height,
        dpi: 72,
        layers,
        flattened_raster_payload: None,
        flattened_png_bytes: None,
        thumbnail_png_bytes,
        legacy_flattened_image_base64: None,
        legacy_thumbnail_base64: None,
        benchmark: Some(BackendBenchmark {
            session_id,
            file_path: source_label.to_string(),
            format: "ora".to_string(),
            file_read_ms,
            format_parse_ms,
            decode_cache_ms,
            layer_decode_ms: (decode_cache_ms - raster_encode_ms).max(0.0),
            raster_encode_ms,
            raster_raw_bytes,
            raster_payload_bytes,
            total_ms,
            layer_count,
            send_timestamp: None,
        }),
    })
}
