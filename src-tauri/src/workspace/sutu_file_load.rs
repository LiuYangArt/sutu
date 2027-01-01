use super::sutu_file::SutuPreviewPayload;
use crate::core::contracts::{LayerDataCore, ProjectDataCore};
use image::{DynamicImage, ImageFormat, RgbaImage};
use lz4_flex::compress_prepend_size;
use rusqlite::{params, Connection, OptionalExtension};
use std::collections::HashMap;
use std::io::Cursor;
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SutuCanvasLayerRasterPayload {
    pub id: String,
    pub rgba_bytes: Vec<u8>,
    pub rgba_width: u32,
    pub rgba_height: u32,
    pub rgba_codec: String,
    pub offset_x: i32,
    pub offset_y: i32,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SutuCanvasLoadPayloadV2 {
    pub project_shell: ProjectDataCore,
    pub raster_layers: Vec<SutuCanvasLayerRasterPayload>,
}
pub(super) fn load_previews(
    connection: &Connection,
) -> Result<HashMap<String, SutuPreviewPayload>, String> {
    let mut stmt = connection
        .prepare(
            "SELECT item_id, mime_type, preview_blob_id
             FROM previews",
        )
        .map_err(|err| err.to_string())?;
    let rows = stmt
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
            ))
        })
        .map_err(|err| err.to_string())?;

    let mut previews = HashMap::new();
    for row in rows {
        let (item_id, mime_type, blob_id) = row.map_err(|err| err.to_string())?;
        if let Some(bytes) = load_blob_bytes(connection, Some(blob_id.as_str()))? {
            previews.insert(
                item_id,
                SutuPreviewPayload {
                    mime_type,
                    bytes,
                    bytes_base64: None,
                    byte_length: None,
                },
            );
        }
    }
    Ok(previews)
}

pub(super) fn load_all_canvas_snapshots(
    connection: &Connection,
) -> Result<HashMap<String, ProjectDataCore>, String> {
    let mut stmt = connection
        .prepare(
            "SELECT item_id
             FROM canvas_snapshots",
        )
        .map_err(|err| err.to_string())?;
    let rows = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|err| err.to_string())?;

    let mut snapshots = HashMap::new();
    for row in rows {
        let item_id = row.map_err(|err| err.to_string())?;
        if let Some(snapshot) = load_canvas_snapshot(connection, item_id.as_str())? {
            snapshots.insert(item_id, snapshot);
        }
    }
    Ok(snapshots)
}

pub(super) fn load_canvas_snapshot(
    connection: &Connection,
    item_id: &str,
) -> Result<Option<ProjectDataCore>, String> {
    let snapshot_row = connection
        .query_row(
            "SELECT width, height, dpi, thumbnail_blob_id, flattened_blob_id
             FROM canvas_snapshots
             WHERE item_id = ?1",
            params![item_id],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            },
        )
        .optional()
        .map_err(|err| err.to_string())?;

    let Some((width, height, dpi, thumbnail_blob_id, flattened_blob_id)) = snapshot_row else {
        return Ok(None);
    };

    Ok(Some(ProjectDataCore {
        metadata: None,
        width: width as u32,
        height: height as u32,
        dpi: dpi as u32,
        layers: load_canvas_layers(connection, item_id, width as u32, height as u32)?,
        thumbnail_png_bytes: load_blob_bytes(connection, thumbnail_blob_id.as_deref())?,
        flattened_raster_payload: None,
        flattened_png_bytes: load_blob_bytes(connection, flattened_blob_id.as_deref())?,
        legacy_thumbnail_base64: None,
        legacy_flattened_image_base64: None,
        benchmark: None,
    }))
}

pub(super) fn load_canvas_snapshot_transport(
    connection: &Connection,
    item_id: &str,
) -> Result<Option<SutuCanvasLoadPayloadV2>, String> {
    let snapshot_row = connection
        .query_row(
            "SELECT width, height, dpi, thumbnail_blob_id, flattened_blob_id
             FROM canvas_snapshots
             WHERE item_id = ?1",
            params![item_id],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, Option<String>>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            },
        )
        .optional()
        .map_err(|err| err.to_string())?;

    let Some((width, height, dpi, thumbnail_blob_id, flattened_blob_id)) = snapshot_row else {
        return Ok(None);
    };

    Ok(Some(SutuCanvasLoadPayloadV2 {
        project_shell: ProjectDataCore {
            metadata: None,
            width: width as u32,
            height: height as u32,
            dpi: dpi as u32,
            layers: load_canvas_layer_shells(connection, item_id)?,
            thumbnail_png_bytes: load_blob_bytes(connection, thumbnail_blob_id.as_deref())?,
            flattened_raster_payload: None,
            flattened_png_bytes: load_blob_bytes(connection, flattened_blob_id.as_deref())?,
            legacy_thumbnail_base64: None,
            legacy_flattened_image_base64: None,
            benchmark: None,
        },
        raster_layers: load_canvas_layer_raster_payloads(
            connection,
            item_id,
            width as u32,
            height as u32,
        )?,
    }))
}
fn load_canvas_layer_shells(
    connection: &Connection,
    item_id: &str,
) -> Result<Vec<LayerDataCore>, String> {
    connection
        .prepare(
            "SELECT
                layer_id,
                name,
                layer_type,
                visible,
                locked,
                opacity,
                blend_mode,
                is_background,
                offset_x,
                offset_y
             FROM canvas_layers
             WHERE item_id = ?1
             ORDER BY layer_order ASC",
        )
        .map_err(|err| err.to_string())?
        .query_map(params![item_id], |row| {
            Ok(LayerDataCore {
                id: row.get::<_, String>(0)?,
                name: row.get::<_, String>(1)?,
                layer_type: row.get::<_, String>(2)?,
                visible: row.get::<_, bool>(3)?,
                locked: row.get::<_, bool>(4)?,
                opacity: row.get::<_, f32>(5)?,
                blend_mode: row.get::<_, String>(6)?,
                is_background: row.get::<_, Option<bool>>(7)?,
                offset_x: row.get::<_, i32>(8)?,
                offset_y: row.get::<_, i32>(9)?,
                raster_payload: None,
                layer_png_bytes: None,
                legacy_image_data_base64: None,
            })
        })
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())
}

fn load_canvas_layer_raster_payloads(
    connection: &Connection,
    item_id: &str,
    canvas_width: u32,
    canvas_height: u32,
) -> Result<Vec<SutuCanvasLayerRasterPayload>, String> {
    let mut stmt = connection
        .prepare(
            "SELECT
                layer_id,
                layer_blob_id,
                offset_x,
                offset_y,
                EXISTS(
                    SELECT 1
                    FROM layer_tile_heads
                    WHERE canvas_id = canvas_layers.item_id
                      AND layer_id = canvas_layers.layer_id
                )
             FROM canvas_layers
             WHERE item_id = ?1
             ORDER BY layer_order ASC",
        )
        .map_err(|err| err.to_string())?;
    let rows = stmt
        .query_map(params![item_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<String>>(1)?,
                row.get::<_, i32>(2)?,
                row.get::<_, i32>(3)?,
                row.get::<_, bool>(4)?,
            ))
        })
        .map_err(|err| err.to_string())?;

    let mut payloads = Vec::new();
    for row in rows {
        let (layer_id, layer_blob_id, offset_x, offset_y, has_tile_heads) =
            row.map_err(|err| err.to_string())?;
        let context = LayerCanvasLoadContext {
            item_id,
            canvas_width,
            canvas_height,
        };
        let source = LayerRasterSource {
            layer_id: layer_id.as_str(),
            offset_x,
            offset_y,
            layer_blob_id: layer_blob_id.as_deref(),
        };
        if let Some(payload) =
            load_layer_raster_payload(connection, context, source, has_tile_heads)?
        {
            payloads.push(payload);
        }
    }
    Ok(payloads)
}

fn load_canvas_layers(
    connection: &Connection,
    item_id: &str,
    canvas_width: u32,
    canvas_height: u32,
) -> Result<Vec<LayerDataCore>, String> {
    let mut stmt = connection
        .prepare(
            "SELECT
                layer_id,
                name,
                layer_type,
                visible,
                locked,
                opacity,
                blend_mode,
                is_background,
                offset_x,
                offset_y,
                layer_blob_id,
                EXISTS(
                    SELECT 1
                    FROM layer_tile_heads
                    WHERE canvas_id = canvas_layers.item_id
                      AND layer_id = canvas_layers.layer_id
                )
             FROM canvas_layers
             WHERE item_id = ?1
             ORDER BY layer_order ASC",
        )
        .map_err(|err| err.to_string())?;
    let rows = stmt
        .query_map(params![item_id], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, String>(2)?,
                row.get::<_, bool>(3)?,
                row.get::<_, bool>(4)?,
                row.get::<_, f32>(5)?,
                row.get::<_, String>(6)?,
                row.get::<_, Option<bool>>(7)?,
                row.get::<_, i32>(8)?,
                row.get::<_, i32>(9)?,
                row.get::<_, Option<String>>(10)?,
                row.get::<_, bool>(11)?,
            ))
        })
        .map_err(|err| err.to_string())?;

    let mut layers = Vec::new();
    for row in rows {
        let (
            id,
            name,
            layer_type,
            visible,
            locked,
            opacity,
            blend_mode,
            is_background,
            offset_x,
            offset_y,
            layer_blob_id,
            has_tile_heads,
        ) = row.map_err(|err| err.to_string())?;
        let (layer_png_bytes, next_offset_x, next_offset_y) = if has_tile_heads {
            let context = LayerCanvasLoadContext {
                item_id,
                canvas_width,
                canvas_height,
            };
            let source = LayerRasterSource {
                layer_id: id.as_str(),
                offset_x,
                offset_y,
                layer_blob_id: layer_blob_id.as_deref(),
            };
            load_layer_png_bytes_from_tile_heads(connection, context, source)?
        } else {
            (
                load_blob_bytes(connection, layer_blob_id.as_deref())?,
                offset_x,
                offset_y,
            )
        };
        layers.push(LayerDataCore {
            id,
            name,
            layer_type,
            visible,
            locked,
            opacity,
            blend_mode,
            is_background,
            offset_x: next_offset_x,
            offset_y: next_offset_y,
            raster_payload: None,
            layer_png_bytes,
            legacy_image_data_base64: None,
        });
    }
    Ok(layers)
}

#[derive(Debug)]
struct LayerTileHeadRecord {
    tile_x: i32,
    tile_y: i32,
    codec: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
    payload: Option<Vec<u8>>,
    solid_color_rgba: Option<String>,
}

#[derive(Clone, Copy, Debug)]
struct LayerCanvasLoadContext<'a> {
    item_id: &'a str,
    canvas_width: u32,
    canvas_height: u32,
}

#[derive(Clone, Copy, Debug)]
struct LayerRasterSource<'a> {
    layer_id: &'a str,
    offset_x: i32,
    offset_y: i32,
    layer_blob_id: Option<&'a str>,
}

/// Layer PNG with its tile heads drawn over the base blob, cropped to its content.
/// Returns the PNG (`None` when fully transparent) and the new layer offset.
pub(super) fn compose_layer_png_with_tile_heads(
    connection: &Connection,
    item_id: &str,
    layer_id: &str,
    canvas_width: u32,
    canvas_height: u32,
    (offset_x, offset_y): (i32, i32),
    layer_blob_id: Option<&str>,
) -> Result<(Option<Vec<u8>>, i32, i32), String> {
    load_layer_png_bytes_from_tile_heads(
        connection,
        LayerCanvasLoadContext {
            item_id,
            canvas_width,
            canvas_height,
        },
        LayerRasterSource {
            layer_id,
            offset_x,
            offset_y,
            layer_blob_id,
        },
    )
}

fn load_layer_png_bytes_from_tile_heads(
    connection: &Connection,
    context: LayerCanvasLoadContext<'_>,
    source: LayerRasterSource<'_>,
) -> Result<(Option<Vec<u8>>, i32, i32), String> {
    let LayerCanvasLoadContext {
        item_id,
        canvas_width,
        canvas_height,
    } = context;
    let LayerRasterSource {
        layer_id,
        offset_x,
        offset_y,
        layer_blob_id,
    } = source;
    let mut canvas_rgba = vec![0u8; canvas_width as usize * canvas_height as usize * 4];

    if let Some(bytes) = load_blob_bytes(connection, layer_blob_id)? {
        blit_layer_png_into_canvas(
            &mut canvas_rgba,
            canvas_width,
            canvas_height,
            offset_x,
            offset_y,
            bytes.as_slice(),
        )?;
    }

    for tile in load_layer_tile_head_records(connection, item_id, layer_id)? {
        let tile_rgba = decode_tile_head_rgba(&tile)?;
        blit_tile_head_into_canvas(
            &mut canvas_rgba,
            canvas_width,
            canvas_height,
            &tile,
            tile_rgba,
        );
    }

    crop_canvas_rgba_to_layer_png(&canvas_rgba, canvas_width, canvas_height)
}

fn load_layer_tile_head_records(
    connection: &Connection,
    item_id: &str,
    layer_id: &str,
) -> Result<Vec<LayerTileHeadRecord>, String> {
    connection
        .prepare(
            "SELECT
                h.tile_x,
                h.tile_y,
                b.codec,
                b.width,
                b.height,
                b.payload,
                b.solid_color_rgba
             FROM layer_tile_heads h
             LEFT JOIN tile_blobs b ON b.blob_id = h.blob_id
             WHERE h.canvas_id = ?1 AND h.layer_id = ?2
             ORDER BY h.tile_y ASC, h.tile_x ASC",
        )
        .map_err(|err| err.to_string())?
        .query_map(params![item_id, layer_id], |row| {
            Ok(LayerTileHeadRecord {
                tile_x: row.get::<_, i32>(0)?,
                tile_y: row.get::<_, i32>(1)?,
                codec: row.get::<_, Option<String>>(2)?,
                width: row.get::<_, Option<i64>>(3)?.map(|value| value as u32),
                height: row.get::<_, Option<i64>>(4)?.map(|value| value as u32),
                payload: row.get::<_, Option<Vec<u8>>>(5)?,
                solid_color_rgba: row.get::<_, Option<String>>(6)?,
            })
        })
        .map_err(|err| err.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| err.to_string())
}

#[derive(Debug)]
struct CroppedLayerRaster {
    rgba_bytes: Vec<u8>,
    width: u32,
    height: u32,
    offset_x: i32,
    offset_y: i32,
}

fn load_layer_raster_payload(
    connection: &Connection,
    context: LayerCanvasLoadContext<'_>,
    source: LayerRasterSource<'_>,
    has_tile_heads: bool,
) -> Result<Option<SutuCanvasLayerRasterPayload>, String> {
    if has_tile_heads {
        return load_layer_raster_payload_from_tile_heads(connection, context, source);
    }

    let LayerRasterSource {
        layer_id,
        offset_x,
        offset_y,
        layer_blob_id,
    } = source;
    let Some(layer_png_bytes) = load_blob_bytes(connection, layer_blob_id)? else {
        return Ok(None);
    };
    let image = image::load_from_memory_with_format(layer_png_bytes.as_slice(), ImageFormat::Png)
        .map_err(|err| format!("[sutu] failed to decode layer png for raster load: {err}"))?
        .to_rgba8();
    let image_width = image.width();
    let image_height = image.height();
    Ok(Some(encode_layer_raster_payload(
        layer_id.to_string(),
        image.into_raw(),
        image_width,
        image_height,
        offset_x,
        offset_y,
    )))
}

fn load_layer_raster_payload_from_tile_heads(
    connection: &Connection,
    context: LayerCanvasLoadContext<'_>,
    source: LayerRasterSource<'_>,
) -> Result<Option<SutuCanvasLayerRasterPayload>, String> {
    let LayerCanvasLoadContext {
        item_id,
        canvas_width,
        canvas_height,
    } = context;
    let LayerRasterSource {
        layer_id,
        offset_x,
        offset_y,
        layer_blob_id,
    } = source;
    let mut canvas_rgba = vec![0u8; canvas_width as usize * canvas_height as usize * 4];

    if let Some(bytes) = load_blob_bytes(connection, layer_blob_id)? {
        blit_layer_png_into_canvas(
            &mut canvas_rgba,
            canvas_width,
            canvas_height,
            offset_x,
            offset_y,
            bytes.as_slice(),
        )?;
    }

    for tile in load_layer_tile_head_records(connection, item_id, layer_id)? {
        let tile_rgba = decode_tile_head_rgba(&tile)?;
        blit_tile_head_into_canvas(
            &mut canvas_rgba,
            canvas_width,
            canvas_height,
            &tile,
            tile_rgba,
        );
    }

    let Some(cropped) = crop_canvas_rgba_to_layer_raster(&canvas_rgba, canvas_width, canvas_height)
    else {
        return Ok(None);
    };

    Ok(Some(encode_layer_raster_payload(
        layer_id.to_string(),
        cropped.rgba_bytes,
        cropped.width,
        cropped.height,
        cropped.offset_x,
        cropped.offset_y,
    )))
}

fn encode_layer_raster_payload(
    layer_id: String,
    rgba_bytes: Vec<u8>,
    rgba_width: u32,
    rgba_height: u32,
    offset_x: i32,
    offset_y: i32,
) -> SutuCanvasLayerRasterPayload {
    SutuCanvasLayerRasterPayload {
        id: layer_id,
        rgba_bytes: compress_prepend_size(&rgba_bytes),
        rgba_width,
        rgba_height,
        rgba_codec: "raw_rgba_lz4".to_string(),
        offset_x,
        offset_y,
    }
}

fn blit_layer_png_into_canvas(
    canvas_rgba: &mut [u8],
    canvas_width: u32,
    canvas_height: u32,
    offset_x: i32,
    offset_y: i32,
    layer_png_bytes: &[u8],
) -> Result<(), String> {
    let image = image::load_from_memory_with_format(layer_png_bytes, ImageFormat::Png)
        .map_err(|err| format!("[sutu] failed to decode baseline layer png: {err}"))?
        .to_rgba8();

    for source_y in 0..image.height() {
        let canvas_y = source_y as i32 + offset_y;
        if canvas_y < 0 || canvas_y >= canvas_height as i32 {
            continue;
        }
        for source_x in 0..image.width() {
            let canvas_x = source_x as i32 + offset_x;
            if canvas_x < 0 || canvas_x >= canvas_width as i32 {
                continue;
            }
            let pixel = image.get_pixel(source_x, source_y).0;
            write_canvas_pixel(
                canvas_rgba,
                canvas_width,
                canvas_x as u32,
                canvas_y as u32,
                pixel,
            );
        }
    }

    Ok(())
}

fn decode_tile_head_rgba(tile: &LayerTileHeadRecord) -> Result<Option<Vec<u8>>, String> {
    let Some(codec) = tile.codec.as_deref() else {
        return Ok(None);
    };
    let tile_width = tile.width.unwrap_or(256) as usize;
    let tile_height = tile.height.unwrap_or(256) as usize;
    let byte_len = tile_width * tile_height * 4;
    match codec {
        "raw_rgba_zstd" => {
            let payload = tile
                .payload
                .as_deref()
                .ok_or_else(|| "[sutu] missing tile payload for raw_rgba_zstd head".to_string())?;
            let bytes = zstd::stream::decode_all(Cursor::new(payload))
                .map_err(|err| format!("[sutu] failed to decode tile payload: {err}"))?;
            if bytes.len() != byte_len {
                return Err(format!(
                    "[sutu] decoded tile payload size mismatch: expected {byte_len}, got {}",
                    bytes.len()
                ));
            }
            Ok(Some(bytes))
        }
        "solid_rgba" => {
            let rgba =
                parse_solid_rgba_hex(tile.solid_color_rgba.as_deref().ok_or_else(|| {
                    "[sutu] missing solid_color_rgba for solid tile".to_string()
                })?)?;
            let mut bytes = vec![0u8; byte_len];
            for pixel in bytes.chunks_exact_mut(4) {
                pixel.copy_from_slice(&rgba);
            }
            Ok(Some(bytes))
        }
        other => Err(format!("[sutu] unsupported tile codec: {other}")),
    }
}

fn parse_solid_rgba_hex(encoded: &str) -> Result<[u8; 4], String> {
    if encoded.len() != 8 {
        return Err(format!(
            "[sutu] invalid solid tile rgba payload length: {}",
            encoded.len()
        ));
    }
    Ok([
        u8::from_str_radix(&encoded[0..2], 16).map_err(|err| err.to_string())?,
        u8::from_str_radix(&encoded[2..4], 16).map_err(|err| err.to_string())?,
        u8::from_str_radix(&encoded[4..6], 16).map_err(|err| err.to_string())?,
        u8::from_str_radix(&encoded[6..8], 16).map_err(|err| err.to_string())?,
    ])
}

fn blit_tile_head_into_canvas(
    canvas_rgba: &mut [u8],
    canvas_width: u32,
    canvas_height: u32,
    tile: &LayerTileHeadRecord,
    tile_rgba: Option<Vec<u8>>,
) {
    let tile_width = tile.width.unwrap_or(256);
    let tile_height = tile.height.unwrap_or(256);
    let tile_origin_x = tile.tile_x * 256;
    let tile_origin_y = tile.tile_y * 256;

    for tile_y in 0..tile_height {
        let canvas_y = tile_origin_y + tile_y as i32;
        if canvas_y < 0 || canvas_y >= canvas_height as i32 {
            continue;
        }
        for tile_x in 0..tile_width {
            let canvas_x = tile_origin_x + tile_x as i32;
            if canvas_x < 0 || canvas_x >= canvas_width as i32 {
                continue;
            }
            let pixel = tile_rgba
                .as_ref()
                .map(|bytes| {
                    let offset = ((tile_y * tile_width + tile_x) * 4) as usize;
                    [
                        bytes[offset],
                        bytes[offset + 1],
                        bytes[offset + 2],
                        bytes[offset + 3],
                    ]
                })
                .unwrap_or([0, 0, 0, 0]);
            write_canvas_pixel(
                canvas_rgba,
                canvas_width,
                canvas_x as u32,
                canvas_y as u32,
                pixel,
            );
        }
    }
}

fn write_canvas_pixel(
    canvas_rgba: &mut [u8],
    canvas_width: u32,
    canvas_x: u32,
    canvas_y: u32,
    pixel: [u8; 4],
) {
    let offset = ((canvas_y * canvas_width + canvas_x) * 4) as usize;
    canvas_rgba[offset..offset + 4].copy_from_slice(&pixel);
}

fn crop_canvas_rgba_to_layer_raster(
    canvas_rgba: &[u8],
    canvas_width: u32,
    canvas_height: u32,
) -> Option<CroppedLayerRaster> {
    let mut min_x = canvas_width;
    let mut min_y = canvas_height;
    let mut max_x = 0u32;
    let mut max_y = 0u32;
    let mut has_visible_pixel = false;

    for canvas_y in 0..canvas_height {
        for canvas_x in 0..canvas_width {
            let offset = ((canvas_y * canvas_width + canvas_x) * 4) as usize;
            if canvas_rgba[offset + 3] == 0 {
                continue;
            }
            has_visible_pixel = true;
            min_x = min_x.min(canvas_x);
            min_y = min_y.min(canvas_y);
            max_x = max_x.max(canvas_x);
            max_y = max_y.max(canvas_y);
        }
    }

    if !has_visible_pixel {
        return None;
    }

    let crop_width = max_x - min_x + 1;
    let crop_height = max_y - min_y + 1;
    let mut rgba_bytes = vec![0u8; (crop_width * crop_height * 4) as usize];
    for canvas_y in min_y..=max_y {
        for canvas_x in min_x..=max_x {
            let source_offset = ((canvas_y * canvas_width + canvas_x) * 4) as usize;
            let dest_offset = (((canvas_y - min_y) * crop_width + (canvas_x - min_x)) * 4) as usize;
            rgba_bytes[dest_offset..dest_offset + 4]
                .copy_from_slice(&canvas_rgba[source_offset..source_offset + 4]);
        }
    }

    Some(CroppedLayerRaster {
        rgba_bytes,
        width: crop_width,
        height: crop_height,
        offset_x: min_x as i32,
        offset_y: min_y as i32,
    })
}

fn crop_canvas_rgba_to_layer_png(
    canvas_rgba: &[u8],
    canvas_width: u32,
    canvas_height: u32,
) -> Result<(Option<Vec<u8>>, i32, i32), String> {
    let Some(cropped) = crop_canvas_rgba_to_layer_raster(canvas_rgba, canvas_width, canvas_height)
    else {
        return Ok((None, 0, 0));
    };

    let image = RgbaImage::from_raw(cropped.width, cropped.height, cropped.rgba_bytes)
        .ok_or_else(|| "[sutu] failed to create raster image from cropped bytes".to_string())?;
    let mut cursor = Cursor::new(Vec::new());
    DynamicImage::ImageRgba8(image)
        .write_to(&mut cursor, ImageFormat::Png)
        .map_err(|err| format!("[sutu] failed to encode reconstructed layer png: {err}"))?;
    Ok((
        Some(cursor.into_inner()),
        cropped.offset_x,
        cropped.offset_y,
    ))
}
pub(super) fn load_blob_bytes(
    connection: &Connection,
    blob_id: Option<&str>,
) -> Result<Option<Vec<u8>>, String> {
    let Some(blob_id) = blob_id else {
        return Ok(None);
    };
    connection
        .query_row(
            "SELECT bytes FROM binary_blobs WHERE blob_id = ?1",
            params![blob_id],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| err.to_string())
}
