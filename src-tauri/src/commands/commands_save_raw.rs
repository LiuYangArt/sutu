use super::{build_workspace_checkpoint_request, WorkspaceCheckpointOptions};
use crate::core::contracts::ProjectDataCore;
use crate::core::errors::CoreError;
use crate::file::{FileFormat, FileOperationResult};
use crate::workspace::save_workspace_checkpoint as save_workspace_checkpoint_impl;
use image::{ImageFormat, RgbaImage};
use serde::Deserialize;
use std::collections::HashSet;
use std::io::Cursor;
use std::ops::Range;
use std::path::Path;
use sutu_core_formats::{LayerRasterPayloadCore, ProjectFlattenedRasterPayloadCore};

const RAW_SAVE_MAGIC: &[u8; 4] = b"SUTB";
const RAW_SAVE_VERSION: u32 = 1;
const RAW_SAVE_PREFIX_LEN: usize = 12;
const RASTER_CODEC_RAW_RGBA: &str = "raw_rgba";
const RASTER_CODEC_RAW_RGBA_LZ4: &str = "raw_rgba_lz4";
const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

#[derive(Debug)]
struct RawSaveFrame {
    path: String,
    format: FileFormat,
    project: ProjectDataCore,
    workspace_checkpoint: Option<WorkspaceCheckpointOptions>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawSaveHeader {
    path: String,
    format: FileFormat,
    workspace_checkpoint: Option<WorkspaceCheckpointOptions>,
    project: ProjectDataCore,
    layer_blobs: Vec<RawLayerBlob>,
    flattened_blob: Option<RawBlob>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawLayerBlob {
    layer_id: String,
    width: u32,
    height: u32,
    offset: usize,
    byte_length: usize,
    codec: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawBlob {
    width: u32,
    height: u32,
    offset: usize,
    byte_length: usize,
    codec: String,
}

#[tauri::command]
pub async fn save_project_v2_raw(
    request: tauri::ipc::Request<'_>,
) -> Result<FileOperationResult, String> {
    let frame = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => parse_raw_save_frame(bytes)?,
        tauri::ipc::InvokeBody::Json(_) => {
            return Err("save_project_v2_raw expects a raw invoke body".to_string())
        }
    };
    tracing::info!(
        "Saving project via raw IPC to: {} (format: {:?})",
        frame.path,
        frame.format
    );

    let RawSaveFrame {
        path,
        format,
        project,
        workspace_checkpoint,
    } = frame;
    let save_path = path.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let path_ref = Path::new(&save_path);
        crate::core::formats::save_project_core(path_ref, format, &project)?;
        let workspace_synced = if let Some(options) = workspace_checkpoint {
            let checkpoint_project = build_workspace_checkpoint_project(&project)?;
            let request = build_workspace_checkpoint_request(checkpoint_project, options);
            match save_workspace_checkpoint_impl(request) {
                Ok(_) => Some(true),
                Err(error) => {
                    tracing::warn!(
                        "Failed to sync desktop workspace after raw manual save: {}",
                        error
                    );
                    Some(false)
                }
            }
        } else {
            None
        };
        Ok::<Option<bool>, CoreError>(workspace_synced)
    })
    .await
    .map_err(|error| error.to_string())?;

    match result {
        Ok(workspace_synced) => {
            tracing::info!("Project saved successfully via raw IPC: {}", path);
            Ok(FileOperationResult::success_with_workspace_sync(
                path,
                workspace_synced,
            ))
        }
        Err(error) => {
            tracing::error!("Failed to save project via raw IPC: {}", error);
            Ok(FileOperationResult::error(error.to_string()))
        }
    }
}

fn parse_raw_save_frame(frame: &[u8]) -> Result<RawSaveFrame, String> {
    if frame.len() < RAW_SAVE_PREFIX_LEN {
        return Err(format!(
            "Raw save frame is too short: expected at least {RAW_SAVE_PREFIX_LEN} bytes, got {}",
            frame.len()
        ));
    }
    if &frame[0..4] != RAW_SAVE_MAGIC {
        return Err("Invalid raw save frame magic".to_string());
    }

    let version = read_u32_le(frame, 4, "version")?;
    if version != RAW_SAVE_VERSION {
        return Err(format!("Unsupported raw save frame version: {version}"));
    }

    let header_len = read_u32_le(frame, 8, "header length")? as usize;
    let header_end = RAW_SAVE_PREFIX_LEN
        .checked_add(header_len)
        .ok_or_else(|| "Raw save header length overflow".to_string())?;
    if header_end > frame.len() {
        return Err(format!(
            "Raw save header is truncated: header end {header_end}, frame length {}",
            frame.len()
        ));
    }

    let header_json = std::str::from_utf8(&frame[RAW_SAVE_PREFIX_LEN..header_end])
        .map_err(|error| format!("Raw save header is not valid UTF-8: {error}"))?;
    let header: RawSaveHeader = serde_json::from_str(header_json)
        .map_err(|error| format!("Failed to parse raw save header JSON: {error}"))?;
    let blob_bytes = &frame[header_end..];
    let project = attach_raw_blobs_to_project(
        header.project,
        &header.layer_blobs,
        header.flattened_blob.as_ref(),
        blob_bytes,
    )?;

    Ok(RawSaveFrame {
        path: header.path,
        format: header.format,
        project,
        workspace_checkpoint: header.workspace_checkpoint,
    })
}

fn read_u32_le(frame: &[u8], offset: usize, label: &str) -> Result<u32, String> {
    let end = offset
        .checked_add(4)
        .ok_or_else(|| format!("Raw save {label} offset overflow"))?;
    let bytes = frame
        .get(offset..end)
        .ok_or_else(|| format!("Raw save frame is missing {label}"))?;
    Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn attach_raw_blobs_to_project(
    mut project: ProjectDataCore,
    layer_blobs: &[RawLayerBlob],
    flattened_blob: Option<&RawBlob>,
    blob_bytes: &[u8],
) -> Result<ProjectDataCore, String> {
    let mut seen_layers = HashSet::new();
    for layer_blob in layer_blobs {
        if !seen_layers.insert(layer_blob.layer_id.as_str()) {
            return Err(format!(
                "Duplicate raw save blob for layer {}",
                layer_blob.layer_id
            ));
        }
        let range = validate_blob_range(
            layer_blob.width,
            layer_blob.height,
            layer_blob.offset,
            layer_blob.byte_length,
            &layer_blob.codec,
            blob_bytes.len(),
            &format!("layer {}", layer_blob.layer_id),
        )?;
        let layer = project
            .layers
            .iter_mut()
            .find(|layer| layer.id == layer_blob.layer_id)
            .ok_or_else(|| {
                format!(
                    "Raw save blob references missing layer {}",
                    layer_blob.layer_id
                )
            })?;
        layer.layer_png_bytes = None;
        layer.raster_payload = Some(LayerRasterPayloadCore {
            rgba_bytes: blob_bytes[range].to_vec(),
            rgba_width: layer_blob.width,
            rgba_height: layer_blob.height,
            rgba_codec: layer_blob.codec.clone(),
            offset_x: layer.offset_x,
            offset_y: layer.offset_y,
        });
    }

    if let Some(blob) = flattened_blob {
        let range = validate_blob_range(
            blob.width,
            blob.height,
            blob.offset,
            blob.byte_length,
            &blob.codec,
            blob_bytes.len(),
            "flattened image",
        )?;
        if blob.width != project.width || blob.height != project.height {
            return Err(format!(
                "Flattened raw blob dimensions mismatch: expected {}x{}, got {}x{}",
                project.width, project.height, blob.width, blob.height
            ));
        }
        project.flattened_png_bytes = None;
        project.flattened_raster_payload = Some(ProjectFlattenedRasterPayloadCore {
            rgba_bytes: blob_bytes[range].to_vec(),
            rgba_width: blob.width,
            rgba_height: blob.height,
            rgba_codec: blob.codec.clone(),
        });
    }

    Ok(project)
}

fn validate_blob_range(
    width: u32,
    height: u32,
    offset: usize,
    byte_length: usize,
    codec: &str,
    blob_area_len: usize,
    label: &str,
) -> Result<Range<usize>, String> {
    let expected_len = checked_rgba_len(width, height)
        .map_err(|error| format!("Invalid raw save dimensions for {label}: {error}"))?;
    match codec {
        RASTER_CODEC_RAW_RGBA => {
            if byte_length != expected_len {
                return Err(format!(
                    "Invalid raw save byte length for {label}: expected {expected_len}, got {byte_length}"
                ));
            }
        }
        RASTER_CODEC_RAW_RGBA_LZ4 => {
            if byte_length == 0 {
                return Err(format!("Invalid raw save byte length for {label}: got 0"));
            }
        }
        _ => return Err(format!("Unsupported raw save codec for {label}: {codec}")),
    }
    let end = offset
        .checked_add(byte_length)
        .ok_or_else(|| format!("Raw save blob range overflow for {label}"))?;
    if end > blob_area_len {
        return Err(format!(
            "Raw save blob is out of bounds for {label}: end {end}, blob area length {blob_area_len}"
        ));
    }
    Ok(offset..end)
}

fn build_workspace_checkpoint_project(
    project: &ProjectDataCore,
) -> Result<ProjectDataCore, CoreError> {
    let mut checkpoint_project = project.clone();
    for layer in &mut checkpoint_project.layers {
        if layer.layer_png_bytes.is_none() {
            if let Some(payload) = layer.raster_payload.as_ref() {
                layer.layer_png_bytes = Some(encode_raster_payload_png(
                    payload,
                    &format!("layer {}", layer.id),
                )?);
            }
        }
        layer.raster_payload = None;
    }

    if let Some(payload) = checkpoint_project.flattened_raster_payload.as_ref() {
        checkpoint_project.flattened_png_bytes =
            Some(encode_flattened_raster_payload_png(payload)?);
        checkpoint_project.flattened_raster_payload = None;
    } else if let Some(bytes) = checkpoint_project.flattened_png_bytes.as_deref() {
        if should_treat_flattened_bytes_as_raw(project.width, project.height, bytes)? {
            checkpoint_project.flattened_png_bytes = Some(encode_raw_rgba_png(
                bytes.to_vec(),
                project.width,
                project.height,
                "flattened image",
            )?);
        }
    }

    Ok(checkpoint_project)
}

fn should_treat_flattened_bytes_as_raw(
    width: u32,
    height: u32,
    bytes: &[u8],
) -> Result<bool, CoreError> {
    if bytes.starts_with(PNG_SIGNATURE) {
        return Ok(false);
    }
    Ok(bytes.len() == checked_rgba_len(width, height)?)
}

fn encode_flattened_raster_payload_png(
    payload: &ProjectFlattenedRasterPayloadCore,
) -> Result<Vec<u8>, CoreError> {
    let rgba_bytes = decode_raster_payload_bytes(
        payload.rgba_codec.as_str(),
        &payload.rgba_bytes,
        checked_rgba_len(payload.rgba_width, payload.rgba_height)?,
        "flattened image",
    )?;
    encode_raw_rgba_png(
        rgba_bytes,
        payload.rgba_width,
        payload.rgba_height,
        "flattened image",
    )
}

fn encode_raster_payload_png(
    payload: &LayerRasterPayloadCore,
    label: &str,
) -> Result<Vec<u8>, CoreError> {
    let rgba_bytes = decode_layer_raster_payload_bytes(payload, label)?;
    encode_raw_rgba_png(rgba_bytes, payload.rgba_width, payload.rgba_height, label)
}

fn decode_layer_raster_payload_bytes(
    payload: &LayerRasterPayloadCore,
    label: &str,
) -> Result<Vec<u8>, CoreError> {
    decode_raster_payload_bytes(
        payload.rgba_codec.as_str(),
        &payload.rgba_bytes,
        checked_rgba_len(payload.rgba_width, payload.rgba_height)?,
        label,
    )
}

fn decode_raster_payload_bytes(
    codec: &str,
    bytes: &[u8],
    expected_len: usize,
    label: &str,
) -> Result<Vec<u8>, CoreError> {
    let rgba_bytes = match codec {
        RASTER_CODEC_RAW_RGBA => bytes.to_vec(),
        RASTER_CODEC_RAW_RGBA_LZ4 => {
            lz4_flex::decompress_size_prepended(bytes).map_err(|error| {
                CoreError::FileFormat(format!(
                    "Failed to decompress workspace checkpoint raster payload for {label}: {error}"
                ))
            })?
        }
        codec => {
            return Err(CoreError::FileFormat(format!(
                "Unsupported workspace checkpoint raster codec for {label}: {codec}"
            )))
        }
    };
    if rgba_bytes.len() != expected_len {
        return Err(CoreError::FileFormat(format!(
            "Invalid workspace checkpoint raster payload size for {label}: expected {expected_len}, got {}",
            rgba_bytes.len()
        )));
    }
    Ok(rgba_bytes)
}

fn encode_raw_rgba_png(
    rgba_bytes: Vec<u8>,
    width: u32,
    height: u32,
    label: &str,
) -> Result<Vec<u8>, CoreError> {
    let image = RgbaImage::from_raw(width, height, rgba_bytes).ok_or_else(|| {
        CoreError::FileFormat(format!(
            "Invalid workspace checkpoint raster dimensions for {label}"
        ))
    })?;
    let mut cursor = Cursor::new(Vec::new());
    image
        .write_to(&mut cursor, ImageFormat::Png)
        .map_err(|error| {
            CoreError::FileFormat(format!(
                "Failed to encode workspace checkpoint PNG for {label}: {error}"
            ))
        })?;
    Ok(cursor.into_inner())
}

fn checked_rgba_len(width: u32, height: u32) -> Result<usize, CoreError> {
    let pixels = (width as usize)
        .checked_mul(height as usize)
        .ok_or_else(|| CoreError::FileFormat("RGBA dimensions overflow".to_string()))?;
    pixels
        .checked_mul(4)
        .ok_or_else(|| CoreError::FileFormat("RGBA byte length overflow".to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::contracts::LayerDataCore;
    use serde_json::json;

    fn sample_project() -> ProjectDataCore {
        ProjectDataCore {
            metadata: None,
            width: 4,
            height: 4,
            dpi: 72,
            layers: vec![
                LayerDataCore {
                    id: "bottom".to_string(),
                    name: "Bottom".to_string(),
                    layer_type: "raster".to_string(),
                    visible: true,
                    locked: false,
                    opacity: 1.0,
                    blend_mode: "normal".to_string(),
                    is_background: Some(true),
                    offset_x: 0,
                    offset_y: 0,
                    raster_payload: None,
                    layer_png_bytes: None,
                    legacy_image_data_base64: None,
                },
                LayerDataCore {
                    id: "top".to_string(),
                    name: "Top".to_string(),
                    layer_type: "raster".to_string(),
                    visible: true,
                    locked: false,
                    opacity: 0.5,
                    blend_mode: "multiply".to_string(),
                    is_background: Some(false),
                    offset_x: 1,
                    offset_y: 2,
                    raster_payload: None,
                    layer_png_bytes: None,
                    legacy_image_data_base64: None,
                },
            ],
            flattened_raster_payload: None,
            flattened_png_bytes: None,
            thumbnail_png_bytes: None,
            legacy_flattened_image_base64: None,
            legacy_thumbnail_base64: None,
            benchmark: None,
        }
    }

    fn make_frame(header: serde_json::Value, blobs: &[u8]) -> Vec<u8> {
        let header_bytes = serde_json::to_vec(&header).unwrap_or_default();
        let mut frame = Vec::new();
        frame.extend_from_slice(RAW_SAVE_MAGIC);
        frame.extend_from_slice(&RAW_SAVE_VERSION.to_le_bytes());
        frame.extend_from_slice(&(header_bytes.len() as u32).to_le_bytes());
        frame.extend_from_slice(&header_bytes);
        frame.extend_from_slice(blobs);
        frame
    }

    fn valid_header() -> (serde_json::Value, Vec<u8>, Vec<u8>, Vec<u8>) {
        let bottom = [255, 0, 0, 255].repeat(16);
        let top = [0, 255, 0, 128].repeat(16);
        let flattened = [10, 20, 30, 255].repeat(16);
        let mut blobs = Vec::new();
        blobs.extend_from_slice(&bottom);
        blobs.extend_from_slice(&top);
        blobs.extend_from_slice(&flattened);
        let header = json!({
            "path": "F:/tmp/raw-save.psd",
            "format": "psd",
            "workspaceCheckpoint": null,
            "project": sample_project(),
            "layerBlobs": [
                { "layerId": "bottom", "width": 4, "height": 4, "offset": 0, "byteLength": 64, "codec": "raw_rgba" },
                { "layerId": "top", "width": 4, "height": 4, "offset": 64, "byteLength": 64, "codec": "raw_rgba" }
            ],
            "flattenedBlob": { "width": 4, "height": 4, "offset": 128, "byteLength": 64, "codec": "raw_rgba" }
        });
        (header, bottom, top, flattened)
    }

    #[test]
    fn parses_raw_save_frame_and_attaches_blobs() {
        let (header, bottom, top, flattened) = valid_header();
        let mut blob_bytes = Vec::new();
        blob_bytes.extend_from_slice(&bottom);
        blob_bytes.extend_from_slice(&top);
        blob_bytes.extend_from_slice(&flattened);

        let parsed = parse_raw_save_frame(&make_frame(header, &blob_bytes)).unwrap();

        assert_eq!(parsed.path, "F:/tmp/raw-save.psd");
        assert_eq!(parsed.format, FileFormat::Psd);
        assert_eq!(parsed.project.layers.len(), 2);
        let bottom_payload = parsed.project.layers[0].raster_payload.as_ref().unwrap();
        assert_eq!(bottom_payload.rgba_codec, RASTER_CODEC_RAW_RGBA);
        assert_eq!(bottom_payload.rgba_width, 4);
        assert_eq!(bottom_payload.rgba_height, 4);
        assert_eq!(bottom_payload.offset_x, 0);
        assert_eq!(bottom_payload.offset_y, 0);
        assert_eq!(bottom_payload.rgba_bytes, bottom);
        let top_payload = parsed.project.layers[1].raster_payload.as_ref().unwrap();
        assert_eq!(top_payload.rgba_bytes, top);
        assert_eq!(top_payload.offset_x, 1);
        assert_eq!(top_payload.offset_y, 2);
        let flattened_payload = parsed.project.flattened_raster_payload.as_ref().unwrap();
        assert_eq!(flattened_payload.rgba_codec, RASTER_CODEC_RAW_RGBA);
        assert_eq!(flattened_payload.rgba_width, 4);
        assert_eq!(flattened_payload.rgba_height, 4);
        assert_eq!(flattened_payload.rgba_bytes, flattened);
        assert!(parsed.project.flattened_png_bytes.is_none());
    }

    #[test]
    fn rejects_bad_magic() {
        let (header, _, _, _) = valid_header();
        let mut frame = make_frame(header, &[]);
        frame[0] = b'X';
        assert!(parse_raw_save_frame(&frame).unwrap_err().contains("magic"));
    }

    #[test]
    fn rejects_truncated_header() {
        let mut frame = Vec::new();
        frame.extend_from_slice(RAW_SAVE_MAGIC);
        frame.extend_from_slice(&RAW_SAVE_VERSION.to_le_bytes());
        frame.extend_from_slice(&100_u32.to_le_bytes());
        frame.extend_from_slice(b"{}");
        assert!(parse_raw_save_frame(&frame)
            .unwrap_err()
            .contains("truncated"));
    }

    #[test]
    fn rejects_out_of_bounds_blob() {
        let (mut header, _, _, _) = valid_header();
        header["layerBlobs"][0]["offset"] = json!(1024);
        let frame = make_frame(header, &[0; 64]);
        assert!(parse_raw_save_frame(&frame)
            .unwrap_err()
            .contains("out of bounds"));
    }

    #[test]
    fn raw_frame_psd_roundtrip_matches_png_json_path_pixels() {
        let width = 64;
        let height = 64;
        let bottom = deterministic_rgba(width, height, 17);
        let top = deterministic_rgba(width, height, 93);
        let flattened = deterministic_rgba(width, height, 141);
        let png_project = project_with_png_layers(
            width,
            height,
            encode_test_png(&bottom, width, height),
            encode_test_png(&top, width, height),
            encode_test_png(&flattened, width, height),
        );
        let raw_project_shell = sample_project_for_size(width, height);
        let bottom_len = bottom.len();
        let top_len = top.len();
        let mut blobs = Vec::new();
        blobs.extend_from_slice(&bottom);
        blobs.extend_from_slice(&top);
        blobs.extend_from_slice(&flattened);
        let header = json!({
            "path": "F:/tmp/raw-save-e2e.psd",
            "format": "psd",
            "workspaceCheckpoint": null,
            "project": raw_project_shell,
            "layerBlobs": [
                { "layerId": "bottom", "width": width, "height": height, "offset": 0, "byteLength": bottom_len, "codec": "raw_rgba" },
                { "layerId": "top", "width": width, "height": height, "offset": bottom_len, "byteLength": top_len, "codec": "raw_rgba" }
            ],
            "flattenedBlob": { "width": width, "height": height, "offset": bottom_len + top_len, "byteLength": flattened.len(), "codec": "raw_rgba" }
        });
        let raw_project = parse_raw_save_frame(&make_frame(header, &blobs))
            .unwrap()
            .project;
        let png_path = temp_psd_path("png-json");
        let raw_path = temp_psd_path("raw-frame");

        crate::core::formats::save_project_core(&png_path, FileFormat::Psd, &png_project).unwrap();
        crate::core::formats::save_project_core(&raw_path, FileFormat::Psd, &raw_project).unwrap();
        let png_loaded = crate::core::formats::load_project_core(&png_path).unwrap();
        let raw_loaded = crate::core::formats::load_project_core(&raw_path).unwrap();

        assert_loaded_pixels_match(&raw_loaded, &png_loaded);

        let _ = std::fs::remove_file(png_path);
        let _ = std::fs::remove_file(raw_path);
    }

    fn sample_project_for_size(width: u32, height: u32) -> ProjectDataCore {
        let mut project = sample_project();
        project.width = width;
        project.height = height;
        project
    }

    fn project_with_png_layers(
        width: u32,
        height: u32,
        bottom_png: Vec<u8>,
        top_png: Vec<u8>,
        flattened_png: Vec<u8>,
    ) -> ProjectDataCore {
        let mut project = sample_project_for_size(width, height);
        project.layers[0].layer_png_bytes = Some(bottom_png);
        project.layers[1].layer_png_bytes = Some(top_png);
        project.flattened_png_bytes = Some(flattened_png.clone());
        project.thumbnail_png_bytes = Some(flattened_png);
        project
    }

    fn deterministic_rgba(width: u32, height: u32, seed: u8) -> Vec<u8> {
        let mut bytes = Vec::with_capacity(width as usize * height as usize * 4);
        for y in 0..height {
            for x in 0..width {
                let n = ((x * 31 + y * 17 + seed as u32) % 251) as u8;
                bytes.extend_from_slice(&[
                    n,
                    n.wrapping_mul(3).wrapping_add(seed),
                    n.wrapping_mul(5).wrapping_add(11),
                    96 + (n % 160),
                ]);
            }
        }
        bytes
    }

    fn encode_test_png(rgba: &[u8], width: u32, height: u32) -> Vec<u8> {
        let image = RgbaImage::from_raw(width, height, rgba.to_vec()).unwrap();
        let mut cursor = Cursor::new(Vec::new());
        image.write_to(&mut cursor, ImageFormat::Png).unwrap();
        cursor.into_inner()
    }

    fn temp_psd_path(label: &str) -> std::path::PathBuf {
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        std::env::temp_dir().join(format!("sutu_raw_save_{label}_{ts}.psd"))
    }

    fn assert_loaded_pixels_match(actual: &ProjectDataCore, expected: &ProjectDataCore) {
        assert_eq!(actual.width, expected.width);
        assert_eq!(actual.height, expected.height);
        assert_eq!(actual.layers.len(), expected.layers.len());
        for (actual_layer, expected_layer) in actual.layers.iter().zip(expected.layers.iter()) {
            assert_eq!(actual_layer.name, expected_layer.name);
            assert_eq!(
                decode_loaded_layer_rgba(actual_layer),
                decode_loaded_layer_rgba(expected_layer)
            );
        }
        assert_eq!(
            decode_png_rgba(actual.flattened_png_bytes.as_deref().unwrap()),
            decode_png_rgba(expected.flattened_png_bytes.as_deref().unwrap())
        );
    }

    fn decode_loaded_layer_rgba(layer: &LayerDataCore) -> Vec<u8> {
        let payload = layer.raster_payload.as_ref().unwrap();
        assert_eq!(payload.rgba_codec, RASTER_CODEC_RAW_RGBA_LZ4);
        lz4_flex::decompress_size_prepended(&payload.rgba_bytes).unwrap()
    }

    fn decode_png_rgba(bytes: &[u8]) -> Vec<u8> {
        image::load_from_memory_with_format(bytes, ImageFormat::Png)
            .unwrap()
            .to_rgba8()
            .into_raw()
    }
}
