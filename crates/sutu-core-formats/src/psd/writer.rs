use super::blend_mode_to_psd;
use super::compression::encode_channel;
use super::types::{
    ChannelInfo, ImageResourceId, LayerFlags, PreparedChannel, PreparedLayer, PsdHeader,
    ResolutionInfo,
};
use crate::raster_payload::{decode_flattened_raster_image, decode_layer_image_for_export};
use crate::{CoreError, LayerDataCore, ProjectDataCore};
use byteorder::{BigEndian, WriteBytesExt};
use image::{ImageFormat, RgbaImage};
use std::io::Write;

pub(crate) fn save_psd_project_to_bytes(project: &ProjectDataCore) -> Result<Vec<u8>, CoreError> {
    if !(1..=30000).contains(&project.width)
        || !(1..=30000).contains(&project.height)
        || project.layers.len() > i16::MAX as usize
    {
        return Err(CoreError::invalid_input("Document exceeds PSD limits"));
    }
    let mut writer = Vec::new();
    let prepared_layers = prepare_layers_core(project)?;

    let header = PsdHeader::new_rgba(project.width, project.height);
    header
        .write(&mut writer)
        .map_err(|err| CoreError::encode_failed(format!("Failed to write PSD header: {err}")))?;

    writer.write_u32::<BigEndian>(0).map_err(|err| {
        CoreError::encode_failed(format!("Failed to write PSD color mode length: {err}"))
    })?;
    write_image_resources(&mut writer, project.dpi)?;
    write_layer_section(&mut writer, &prepared_layers)?;
    write_composite_image_core(&mut writer, project)?;
    if writer.len() > i32::MAX as usize {
        return Err(CoreError::invalid_input(
            "Encoded document exceeds PSD size limit",
        ));
    }
    Ok(writer)
}

fn prepare_layers_core(project: &ProjectDataCore) -> Result<Vec<PreparedLayer>, CoreError> {
    let mut prepared = Vec::with_capacity(project.layers.len());
    for layer in &project.layers {
        let Some(image) = decode_layer_image_for_export(layer)? else {
            if layer.layer_type == "raster" {
                return Err(CoreError::invalid_input(format!(
                    "Missing PSD raster for {}",
                    layer.name
                )));
            }
            continue;
        };
        let (image, left, top) = local_raster(image, layer, project)?;
        let (width, height) = image.dimensions();
        let channels = prepare_channels(&image, width, height)?;
        prepared.push(PreparedLayer {
            name: layer.name.clone(),
            top,
            left,
            bottom: top + height as i32,
            right: left + width as i32,
            opacity: (layer.opacity * 255.0).round() as u8,
            blend_mode: blend_mode_to_psd(&layer.blend_mode),
            flags: LayerFlags {
                visible: layer.visible,
                has_useful_info: true,
                ..Default::default()
            },
            channels,
        });
    }
    Ok(prepared)
}

// Preserve explicit local bounds. For full-canvas exports trim only zero RGBA,
// not colored pixels with zero alpha. Keep empty layers as transparent records.
fn local_raster(
    image: RgbaImage,
    layer: &LayerDataCore,
    project: &ProjectDataCore,
) -> Result<(RgbaImage, i32, i32), CoreError> {
    let (w, h) = image.dimensions();
    let (left, top) = (layer.offset_x, layer.offset_y);
    if w == 0
        || h == 0
        || w > 30000
        || h > 30000
        || left.checked_add(w as i32).is_none()
        || top.checked_add(h as i32).is_none()
    {
        return Err(CoreError::invalid_input("Invalid PSD layer extent"));
    }
    if (left, top, w, h) != (0, 0, project.width, project.height) {
        return Ok((image, left, top));
    }
    let mut min_x = w;
    let mut min_y = h;
    let mut max_x = 0;
    let mut max_y = 0;
    for (y, row) in image.as_raw().chunks_exact(w as usize * 4).enumerate() {
        let mut pixels = row.as_chunks::<4>().0.iter().copied();
        let Some(first) = pixels.position(|p| p != [0, 0, 0, 0]) else {
            continue;
        };
        let last = pixels
            .rev()
            .position(|p| p != [0, 0, 0, 0])
            .map_or(first as u32, |i| w - 1 - i as u32);
        min_x = min_x.min(first as u32);
        max_x = max_x.max(last);
        min_y = min_y.min(y as u32);
        max_y = y as u32;
    }
    if min_y == h {
        return Ok((RgbaImage::new(1, 1), 0, 0));
    }
    if (min_x, min_y, max_x + 1, max_y + 1) == (0, 0, w, h) {
        return Ok((image, 0, 0));
    }
    let cropped =
        image::imageops::crop_imm(&image, min_x, min_y, max_x - min_x + 1, max_y - min_y + 1);
    Ok((cropped.to_image(), min_x as i32, min_y as i32))
}

fn prepare_channels(
    image: &RgbaImage,
    width: u32,
    height: u32,
) -> Result<Vec<PreparedChannel>, CoreError> {
    let mut channels = Vec::with_capacity(4);
    let channel_ids = [-1i16, 0, 1, 2];

    for (channel_index, channel_id) in channel_ids.iter().enumerate() {
        let mut rows = Vec::with_capacity(height as usize);
        for y in 0..height {
            let mut row = Vec::with_capacity(width as usize);
            for x in 0..width {
                let pixel = image.get_pixel(x, y);
                let value = match channel_index {
                    0 => pixel[3],
                    1 => pixel[0],
                    2 => pixel[1],
                    3 => pixel[2],
                    _ => 0,
                };
                row.push(value);
            }
            rows.push(row);
        }

        let row_refs: Vec<&[u8]> = rows.iter().map(|row| row.as_slice()).collect();
        let (row_counts, compressed_data) = encode_channel(&row_refs);
        channels.push(PreparedChannel {
            id: *channel_id,
            row_counts,
            compressed_data,
        });
    }

    Ok(channels)
}

fn write_image_resources<W: Write>(writer: &mut W, dpi: u32) -> Result<(), CoreError> {
    let mut buffer = Vec::new();
    write_image_resource(
        &mut buffer,
        ImageResourceId::ResolutionInfo as u16,
        |resource| {
            let resolution = ResolutionInfo::new(dpi);
            resolution.write(resource).map_err(|err| {
                CoreError::encode_failed(format!("Failed to write PSD resolution info: {err}"))
            })
        },
    )?;

    writer
        .write_u32::<BigEndian>(buffer.len() as u32)
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to write PSD image resources length: {err}"))
        })?;
    writer.write_all(&buffer).map_err(|err| {
        CoreError::encode_failed(format!("Failed to write PSD image resources: {err}"))
    })?;
    Ok(())
}

fn write_image_resource<W: Write, F>(
    writer: &mut W,
    id: u16,
    write_data: F,
) -> Result<(), CoreError>
where
    F: FnOnce(&mut Vec<u8>) -> Result<(), CoreError>,
{
    writer.write_all(b"8BIM").map_err(|err| {
        CoreError::encode_failed(format!("Failed to write PSD resource signature: {err}"))
    })?;
    writer.write_u16::<BigEndian>(id).map_err(|err| {
        CoreError::encode_failed(format!("Failed to write PSD resource id: {err}"))
    })?;
    writer
        .write_u8(0)
        .and_then(|_| writer.write_u8(0))
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to write PSD resource name: {err}"))
        })?;

    let mut data = Vec::new();
    write_data(&mut data)?;

    writer
        .write_u32::<BigEndian>(data.len() as u32)
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to write PSD resource length: {err}"))
        })?;
    writer.write_all(&data).map_err(|err| {
        CoreError::encode_failed(format!("Failed to write PSD resource payload: {err}"))
    })?;
    if data.len() % 2 != 0 {
        writer.write_u8(0).map_err(|err| {
            CoreError::encode_failed(format!("Failed to write PSD resource padding: {err}"))
        })?;
    }
    Ok(())
}

fn write_layer_section<W: Write>(
    writer: &mut W,
    layers: &[PreparedLayer],
) -> Result<(), CoreError> {
    if layers.is_empty() {
        writer.write_u32::<BigEndian>(0).map_err(|err| {
            CoreError::encode_failed(format!("Failed to write empty PSD layer section: {err}"))
        })?;
        return Ok(());
    }

    let mut layer_info = Vec::new();
    layer_info
        .write_i16::<BigEndian>(-(layers.len() as i16))
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to write PSD layer count: {err}"))
        })?;

    for layer in layers {
        write_layer_record(&mut layer_info, layer)?;
    }

    for layer in layers {
        for channel in &layer.channels {
            layer_info.write_u16::<BigEndian>(1).map_err(|err| {
                CoreError::encode_failed(format!("Failed to write PSD channel compression: {err}"))
            })?;
            for count in &channel.row_counts {
                layer_info.write_u16::<BigEndian>(*count).map_err(|err| {
                    CoreError::encode_failed(format!(
                        "Failed to write PSD channel row count: {err}"
                    ))
                })?;
            }
            layer_info
                .write_all(&channel.compressed_data)
                .map_err(|err| {
                    CoreError::encode_failed(format!("Failed to write PSD channel payload: {err}"))
                })?;
        }
    }

    while layer_info.len() % 4 != 0 {
        layer_info.push(0);
    }

    let section_length = 4 + layer_info.len() + 4;
    writer
        .write_u32::<BigEndian>(section_length as u32)
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to write PSD layer section length: {err}"))
        })?;
    writer
        .write_u32::<BigEndian>(layer_info.len() as u32)
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to write PSD layer info length: {err}"))
        })?;
    writer.write_all(&layer_info).map_err(|err| {
        CoreError::encode_failed(format!("Failed to write PSD layer info: {err}"))
    })?;
    writer.write_u32::<BigEndian>(0).map_err(|err| {
        CoreError::encode_failed(format!("Failed to write PSD global layer mask: {err}"))
    })?;
    Ok(())
}

fn write_layer_record<W: Write>(writer: &mut W, layer: &PreparedLayer) -> Result<(), CoreError> {
    writer
        .write_i32::<BigEndian>(layer.top)
        .and_then(|_| writer.write_i32::<BigEndian>(layer.left))
        .and_then(|_| writer.write_i32::<BigEndian>(layer.bottom))
        .and_then(|_| writer.write_i32::<BigEndian>(layer.right))
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to write PSD layer bounds: {err}"))
        })?;

    writer
        .write_u16::<BigEndian>(layer.channels.len() as u16)
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to write PSD layer channel count: {err}"))
        })?;

    for channel in &layer.channels {
        let info = ChannelInfo {
            id: channel.id,
            data_length: channel.data_length(),
        };
        info.write(writer).map_err(|err| {
            CoreError::encode_failed(format!("Failed to write PSD layer channel info: {err}"))
        })?;
    }

    writer
        .write_all(b"8BIM")
        .and_then(|_| writer.write_all(&layer.blend_mode))
        .and_then(|_| writer.write_u8(layer.opacity))
        .and_then(|_| writer.write_u8(0))
        .and_then(|_| writer.write_u8(layer.flags.to_byte()))
        .and_then(|_| writer.write_u8(0))
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to write PSD layer header: {err}"))
        })?;

    let extra_data = build_extra_data(layer)?;
    writer
        .write_u32::<BigEndian>(extra_data.len() as u32)
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to write PSD layer extra length: {err}"))
        })?;
    writer.write_all(&extra_data).map_err(|err| {
        CoreError::encode_failed(format!("Failed to write PSD layer extra data: {err}"))
    })?;
    Ok(())
}

fn build_extra_data(layer: &PreparedLayer) -> Result<Vec<u8>, CoreError> {
    let mut extra = Vec::new();
    extra
        .write_u32::<BigEndian>(0)
        .and_then(|_| extra.write_u32::<BigEndian>(0))
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to write PSD layer mask/blend data: {err}"))
        })?;
    write_pascal_string(&mut extra, &layer.name)?;
    Ok(extra)
}

fn write_pascal_string<W: Write>(writer: &mut W, value: &str) -> Result<(), CoreError> {
    let bytes = value.as_bytes();
    let len = bytes.len().min(255);
    let total = 1 + len;
    let padded_len = (total + 3) & !3;

    writer
        .write_u8(len as u8)
        .and_then(|_| writer.write_all(&bytes[..len]))
        .map_err(|err| {
            CoreError::encode_failed(format!("Failed to write PSD Pascal string: {err}"))
        })?;
    for _ in total..padded_len {
        writer.write_u8(0).map_err(|err| {
            CoreError::encode_failed(format!("Failed to write PSD Pascal string padding: {err}"))
        })?;
    }
    Ok(())
}

fn write_composite_image_core<W: Write>(
    writer: &mut W,
    project: &ProjectDataCore,
) -> Result<(), CoreError> {
    let composite = create_composite_core(project)?;
    write_composite_rle_rgba(writer, &composite)
}

fn write_composite_rle_rgba<W: Write>(
    writer: &mut W,
    composite: &RgbaImage,
) -> Result<(), CoreError> {
    let width = composite.width();
    let height = composite.height();

    writer.write_u16::<BigEndian>(1).map_err(|err| {
        CoreError::encode_failed(format!("Failed to write PSD composite compression: {err}"))
    })?;

    let mut all_row_counts = Vec::new();
    let mut all_channel_data = Vec::new();
    for channel_index in 0..4 {
        let mut rows = Vec::with_capacity(height as usize);
        for y in 0..height {
            let mut row = Vec::with_capacity(width as usize);
            for x in 0..width {
                row.push(composite.get_pixel(x, y)[channel_index]);
            }
            rows.push(row);
        }

        let row_refs: Vec<&[u8]> = rows.iter().map(|row| row.as_slice()).collect();
        let (row_counts, compressed) = encode_channel(&row_refs);
        all_row_counts.extend(row_counts);
        all_channel_data.extend(compressed);
    }

    for count in all_row_counts {
        writer.write_u16::<BigEndian>(count).map_err(|err| {
            CoreError::encode_failed(format!("Failed to write PSD composite row count: {err}"))
        })?;
    }
    writer.write_all(&all_channel_data).map_err(|err| {
        CoreError::encode_failed(format!("Failed to write PSD composite payload: {err}"))
    })?;
    Ok(())
}

fn create_composite_core(project: &ProjectDataCore) -> Result<RgbaImage, CoreError> {
    if let Some(flattened_payload) = project.flattened_raster_payload.as_ref() {
        let flattened = decode_flattened_raster_image(flattened_payload)?;
        if flattened.width() == project.width && flattened.height() == project.height {
            return Ok(flattened);
        }
    }
    if let Some(flattened_png_bytes) = project.flattened_png_bytes.as_deref() {
        let flattened = decode_png_bytes(flattened_png_bytes)?;
        if flattened.width() == project.width && flattened.height() == project.height {
            return Ok(flattened);
        }
    }

    let mut composite = RgbaImage::new(project.width, project.height);
    for pixel in composite.pixels_mut() {
        *pixel = image::Rgba([255, 255, 255, 255]);
    }

    for layer in &project.layers {
        if !layer.visible {
            continue;
        }
        if let Some(layer_image) = decode_layer_image_for_export(layer)? {
            blend_layer_onto_composite(
                &mut composite,
                &layer_image,
                layer.opacity,
                layer.offset_x,
                layer.offset_y,
            );
        }
    }

    Ok(composite)
}

fn blend_layer_onto_composite(
    composite: &mut RgbaImage,
    layer_image: &RgbaImage,
    opacity: f32,
    offset_x: i32,
    offset_y: i32,
) {
    for y in 0..layer_image.height() {
        let target_y = offset_y + y as i32;
        if target_y < 0 || target_y >= composite.height() as i32 {
            continue;
        }
        for x in 0..layer_image.width() {
            let target_x = offset_x + x as i32;
            if target_x < 0 || target_x >= composite.width() as i32 {
                continue;
            }
            let src = layer_image.get_pixel(x, y);
            let dst = composite.get_pixel(target_x as u32, target_y as u32);

            let src_a = (src[3] as f32 / 255.0) * opacity;
            if src_a <= 0.0 {
                continue;
            }

            let dst_a = dst[3] as f32 / 255.0;
            let out_a = src_a + dst_a * (1.0 - src_a);
            if out_a <= 0.0 {
                continue;
            }

            let blend = |source: u8, dest: u8| -> u8 {
                let source = source as f32 / 255.0;
                let dest = dest as f32 / 255.0;
                (((source * src_a + dest * dst_a * (1.0 - src_a)) / out_a) * 255.0).round() as u8
            };

            composite.put_pixel(
                target_x as u32,
                target_y as u32,
                image::Rgba([
                    blend(src[0], dst[0]),
                    blend(src[1], dst[1]),
                    blend(src[2], dst[2]),
                    (out_a * 255.0).round() as u8,
                ]),
            );
        }
    }
}

fn decode_png_bytes(bytes: &[u8]) -> Result<RgbaImage, CoreError> {
    image::load_from_memory_with_format(bytes, ImageFormat::Png)
        .map_err(|err| CoreError::decode_failed(format!("Failed to decode PNG layer bytes: {err}")))
        .map(|image| image.to_rgba8())
}
