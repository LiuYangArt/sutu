use super::sutu_file::SutuDirtyTileCoord;
use crate::core::contracts::{LayerDataCore, ProjectDataCore};
use image::{ImageFormat, RgbaImage};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::io::Cursor;

pub const SUTU_TILE_SIZE: usize = 256;
const SUTU_TILE_SIZE_I32: i32 = 256;
const SUTU_TILE_RGBA_BYTES: usize = SUTU_TILE_SIZE * SUTU_TILE_SIZE * 4;
const SUTU_TILE_CODEC_RAW_RGBA_ZSTD: &str = "raw_rgba_zstd";
const SUTU_TILE_CODEC_SOLID_RGBA: &str = "solid_rgba";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SutuDirtyTileRasterPayload {
    pub x: i32,
    pub y: i32,
    pub rgba_bytes: Vec<u8>,
}

pub type SutuDirtyTilePayloadsByLayer = HashMap<String, Vec<SutuDirtyTileRasterPayload>>;
pub type SutuDirtyTilePayloadsByItem = HashMap<String, SutuDirtyTilePayloadsByLayer>;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SutuTileBlobRecord {
    pub blob_id: String,
    pub codec: String,
    pub width: i32,
    pub height: i32,
    pub content_hash: Option<String>,
    pub is_empty: bool,
    pub is_solid_color: bool,
    pub solid_color_rgba: Option<String>,
    pub byte_length: i64,
    pub payload: Option<Vec<u8>>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct SutuTileWriteRecord {
    pub canvas_id: String,
    pub layer_id: String,
    pub tile_x: i32,
    pub tile_y: i32,
    pub blob: Option<SutuTileBlobRecord>,
}

pub fn collect_dirty_tile_write_records(
    managed_snapshots: &HashMap<String, ProjectDataCore>,
    dirty_tiles_by_item: &HashMap<String, HashMap<String, Vec<SutuDirtyTileCoord>>>,
    dirty_tile_payloads_by_item: &SutuDirtyTilePayloadsByItem,
    board_item_ids: &HashSet<&str>,
) -> Result<Vec<SutuTileWriteRecord>, String> {
    let mut records = Vec::new();
    let item_ids: HashSet<&str> = dirty_tiles_by_item
        .keys()
        .map(String::as_str)
        .chain(dirty_tile_payloads_by_item.keys().map(String::as_str))
        .collect();

    for item_id in item_ids {
        if !board_item_ids.contains(item_id) {
            continue;
        }
        let snapshot = managed_snapshots.get(item_id);
        let layer_tiles = dirty_tiles_by_item.get(item_id);
        let layer_payloads = dirty_tile_payloads_by_item.get(item_id);
        let layer_ids: HashSet<&str> = layer_tiles
            .into_iter()
            .flat_map(|layers| layers.keys().map(String::as_str))
            .chain(
                layer_payloads
                    .into_iter()
                    .flat_map(|layers| layers.keys().map(String::as_str)),
            )
            .collect();

        for layer_id in layer_ids {
            if let Some(payload_index) = layer_payloads
                .and_then(|layers| layers.get(layer_id))
                .map(|payloads| index_tile_payloads(payloads.as_slice()))
                .transpose()?
            {
                for ((tile_x, tile_y), tile_rgba) in payload_index {
                    records.push(SutuTileWriteRecord {
                        canvas_id: item_id.to_string(),
                        layer_id: layer_id.to_string(),
                        tile_x,
                        tile_y,
                        blob: build_tile_blob_record(tile_rgba)?,
                    });
                }
                continue;
            }

            let Some(snapshot) = snapshot else {
                continue;
            };
            let Some(layer) = snapshot
                .layers
                .iter()
                .find(|candidate| candidate.id == layer_id)
            else {
                continue;
            };
            let unique_tiles: HashSet<(i32, i32)> = layer_tiles
                .and_then(|layers| layers.get(layer_id))
                .into_iter()
                .flat_map(|tiles| tiles.iter().map(|tile| (tile.x, tile.y)))
                .collect();
            if unique_tiles.is_empty() {
                continue;
            }
            let decoded_layer = decode_layer_rgba(layer)?;
            for (tile_x, tile_y) in unique_tiles {
                let tile_rgba = extract_layer_tile_rgba(
                    snapshot,
                    layer,
                    decoded_layer.as_ref(),
                    tile_x,
                    tile_y,
                );
                records.push(SutuTileWriteRecord {
                    canvas_id: item_id.to_string(),
                    layer_id: layer_id.to_string(),
                    tile_x,
                    tile_y,
                    blob: build_tile_blob_record(tile_rgba)?,
                });
            }
        }
    }
    Ok(records)
}

fn index_tile_payloads(
    payloads: &[SutuDirtyTileRasterPayload],
) -> Result<HashMap<(i32, i32), Vec<u8>>, String> {
    let mut indexed = HashMap::with_capacity(payloads.len());
    for payload in payloads {
        if payload.rgba_bytes.len() != SUTU_TILE_RGBA_BYTES {
            return Err(format!(
                "[sutu] invalid dirty tile payload size for ({}, {}): expected {}, got {}",
                payload.x,
                payload.y,
                SUTU_TILE_RGBA_BYTES,
                payload.rgba_bytes.len()
            ));
        }
        indexed.insert((payload.x, payload.y), payload.rgba_bytes.clone());
    }
    Ok(indexed)
}

fn decode_layer_rgba(layer: &LayerDataCore) -> Result<Option<RgbaImage>, String> {
    let Some(layer_png_bytes) = layer.layer_png_bytes.as_deref() else {
        return Ok(None);
    };
    image::load_from_memory_with_format(layer_png_bytes, ImageFormat::Png)
        .map(|image| Some(image.to_rgba8()))
        .map_err(|err| format!("[sutu] failed to decode layer png for tile extraction: {err}"))
}

fn extract_layer_tile_rgba(
    snapshot: &ProjectDataCore,
    layer: &LayerDataCore,
    decoded_layer: Option<&RgbaImage>,
    tile_x: i32,
    tile_y: i32,
) -> Vec<u8> {
    let mut tile_rgba = vec![0u8; SUTU_TILE_RGBA_BYTES];
    let Some(decoded_layer) = decoded_layer else {
        return tile_rgba;
    };

    let tile_origin_x = tile_x * SUTU_TILE_SIZE_I32;
    let tile_origin_y = tile_y * SUTU_TILE_SIZE_I32;
    let canvas_left = tile_origin_x.max(0);
    let canvas_top = tile_origin_y.max(0);
    let canvas_right = (tile_origin_x + SUTU_TILE_SIZE_I32).min(snapshot.width as i32);
    let canvas_bottom = (tile_origin_y + SUTU_TILE_SIZE_I32).min(snapshot.height as i32);

    if canvas_left >= canvas_right || canvas_top >= canvas_bottom {
        return tile_rgba;
    }

    for canvas_y in canvas_top..canvas_bottom {
        let source_y = canvas_y - layer.offset_y;
        if source_y < 0 || source_y >= decoded_layer.height() as i32 {
            continue;
        }
        for canvas_x in canvas_left..canvas_right {
            let source_x = canvas_x - layer.offset_x;
            if source_x < 0 || source_x >= decoded_layer.width() as i32 {
                continue;
            }
            let pixel = decoded_layer.get_pixel(source_x as u32, source_y as u32).0;
            let dest_x = (canvas_x - tile_origin_x) as usize;
            let dest_y = (canvas_y - tile_origin_y) as usize;
            let dest_offset = (dest_y * SUTU_TILE_SIZE + dest_x) * 4;
            tile_rgba[dest_offset..dest_offset + 4].copy_from_slice(&pixel);
        }
    }

    tile_rgba
}

fn build_tile_blob_record(tile_rgba: Vec<u8>) -> Result<Option<SutuTileBlobRecord>, String> {
    if tile_rgba.iter().all(|channel| *channel == 0) {
        return Ok(None);
    }

    let first_pixel = [tile_rgba[0], tile_rgba[1], tile_rgba[2], tile_rgba[3]];
    let is_solid_color = tile_rgba
        .chunks_exact(4)
        .all(|pixel| pixel == first_pixel.as_slice());
    let content_hash = hash_bytes(&tile_rgba);

    if is_solid_color {
        return Ok(Some(SutuTileBlobRecord {
            blob_id: content_hash.clone(),
            codec: SUTU_TILE_CODEC_SOLID_RGBA.to_string(),
            width: SUTU_TILE_SIZE_I32,
            height: SUTU_TILE_SIZE_I32,
            content_hash: Some(content_hash),
            is_empty: false,
            is_solid_color: true,
            solid_color_rgba: Some(format!(
                "{:02x}{:02x}{:02x}{:02x}",
                first_pixel[0], first_pixel[1], first_pixel[2], first_pixel[3]
            )),
            byte_length: 0,
            payload: None,
        }));
    }

    let payload = zstd::stream::encode_all(Cursor::new(tile_rgba.as_slice()), 3)
        .map_err(|err| format!("[sutu] failed to encode tile payload: {err}"))?;
    Ok(Some(SutuTileBlobRecord {
        blob_id: content_hash.clone(),
        codec: SUTU_TILE_CODEC_RAW_RGBA_ZSTD.to_string(),
        width: SUTU_TILE_SIZE_I32,
        height: SUTU_TILE_SIZE_I32,
        content_hash: Some(content_hash),
        is_empty: false,
        is_solid_color: false,
        solid_color_rgba: None,
        byte_length: payload.len() as i64,
        payload: Some(payload),
    }))
}

fn hash_bytes(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}
