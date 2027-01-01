use crate::app_meta::APP_LOG_TARGET;
use crate::core::contracts::ProjectDataCore;
use crate::file::FileFormat;
use crate::workspace::{
    save_workspace_checkpoint_with_metrics, WorkspaceCheckpointReason,
    WorkspaceCheckpointSaveRequest, WorkspaceCheckpointSaveResult, WorkspaceRecoveryPayload,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::ops::Range;
use std::time::Instant;

const WORKSPACE_RAW_MAGIC: &[u8; 4] = b"SUWC";
const WORKSPACE_RAW_VERSION: u32 = 1;
const WORKSPACE_RAW_PREFIX_LEN: usize = 12;
const PNG_SIGNATURE: &[u8; 8] = b"\x89PNG\r\n\x1a\n";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceCheckpointRawHeader {
    reason: WorkspaceCheckpointReason,
    source_file_path: Option<String>,
    source_format_hint: Option<FileFormat>,
    #[serde(default)]
    clear_recoverable: bool,
    #[serde(default)]
    keep_autosave_count: Option<u32>,
    project: ProjectDataCore,
    #[serde(default)]
    layer_blobs: Vec<WorkspaceRawLayerBlob>,
    #[serde(default)]
    thumbnail_blob: Option<WorkspaceRawBlob>,
    #[serde(default)]
    flattened_blob: Option<WorkspaceRawBlob>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceRawLayerBlob {
    layer_id: String,
    offset: usize,
    byte_length: usize,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceRawBlob {
    offset: usize,
    byte_length: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceRecoveryHeader {
    #[serde(flatten)]
    payload: WorkspaceRecoveryPayload,
    layer_blobs: Vec<WorkspaceRawLayerBlob>,
    thumbnail_blob: Option<WorkspaceRawBlob>,
    flattened_blob: Option<WorkspaceRawBlob>,
}

// Reuse the SUWC save layout in the reverse direction. Serializing even one
// 10k PNG as a JSON byte array can exceed WebView2's V8 string length limit.
pub(super) fn workspace_recovery_response(
    payload: Option<WorkspaceRecoveryPayload>,
) -> Result<tauri::ipc::Response, String> {
    let Some(mut payload) = payload else {
        return Ok(tauri::ipc::Response::new(
            tauri::ipc::InvokeResponseBody::Json("null".into()),
        ));
    };
    let project = &mut payload.project;
    let mut blobs = Vec::new();
    let mut size = 0usize;
    let mut append = |bytes: Vec<u8>| -> Result<WorkspaceRawBlob, String> {
        let offset = size;
        let byte_length = bytes.len();
        size = size
            .checked_add(byte_length)
            .ok_or("Workspace PNG size overflow")?;
        blobs.push(bytes);
        Ok(WorkspaceRawBlob {
            offset,
            byte_length,
        })
    };
    let mut layer_blobs = Vec::new();
    for layer in &mut project.layers {
        if layer.raster_payload.is_some() || layer.legacy_image_data_base64.is_some() {
            return Err(format!(
                "Unexpected inline pixels for workspace layer {}",
                layer.id
            ));
        }
        if let Some(bytes) = layer.layer_png_bytes.take() {
            let blob = append(bytes)?;
            layer_blobs.push(WorkspaceRawLayerBlob {
                layer_id: layer.id.clone(),
                offset: blob.offset,
                byte_length: blob.byte_length,
            });
        }
    }
    if project.flattened_raster_payload.is_some()
        || project.legacy_flattened_image_base64.is_some()
        || project.legacy_thumbnail_base64.is_some()
    {
        return Err("Unexpected inline workspace preview pixels".into());
    }
    let thumbnail_blob = project
        .thumbnail_png_bytes
        .take()
        .map(&mut append)
        .transpose()?;
    let flattened_blob = project.flattened_png_bytes.take().map(append).transpose()?;
    let header = WorkspaceRecoveryHeader {
        payload,
        layer_blobs,
        thumbnail_blob,
        flattened_blob,
    };
    let mut frame = Vec::from(*WORKSPACE_RAW_MAGIC);
    frame.extend_from_slice(&WORKSPACE_RAW_VERSION.to_le_bytes());
    frame.extend_from_slice(&0u32.to_le_bytes());
    serde_json::to_writer(&mut frame, &header).map_err(|error| error.to_string())?;
    let header_len = u32::try_from(frame.len() - WORKSPACE_RAW_PREFIX_LEN)
        .map_err(|_| "Workspace recovery header exceeds u32 limit")?;
    frame[8..12].copy_from_slice(&header_len.to_le_bytes());
    frame
        .try_reserve_exact(size)
        .map_err(|error| error.to_string())?;
    for bytes in blobs {
        frame.extend_from_slice(&bytes);
    }
    Ok(tauri::ipc::Response::new(frame))
}

#[tauri::command]
pub async fn save_workspace_checkpoint_raw(
    request: tauri::ipc::Request<'_>,
) -> Result<WorkspaceCheckpointSaveResult, String> {
    let raw_bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.to_vec(),
        tauri::ipc::InvokeBody::Json(_) => {
            return Err("save_workspace_checkpoint_raw expects a raw invoke body".to_string())
        }
    };

    tauri::async_runtime::spawn_blocking(move || {
        let parse_start = Instant::now();
        let parsed_request = parse_workspace_checkpoint_raw_frame(&raw_bytes)?;
        let parse_ms = parse_start.elapsed().as_secs_f64() * 1000.0;
        drop(raw_bytes);

        tracing::info!(
            target: APP_LOG_TARGET,
            "[workspace] save_workspace_checkpoint_raw received: reason={} size={}x{} layers={} clear_recoverable={} parse_ms={:.2}",
            parsed_request.reason.as_str(),
            parsed_request.project.width,
            parsed_request.project.height,
            parsed_request.project.layers.len(),
            parsed_request.clear_recoverable,
            parse_ms
        );
        save_workspace_checkpoint_with_metrics(parsed_request, "raw", parse_ms)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn read_u32_le(frame: &[u8], offset: usize, label: &str) -> Result<u32, String> {
    let end = offset
        .checked_add(4)
        .ok_or_else(|| format!("Workspace raw frame {label} offset overflow"))?;
    let bytes = frame
        .get(offset..end)
        .ok_or_else(|| format!("Workspace raw frame is missing {label}"))?;
    Ok(u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]))
}

fn validate_png_blob_range(
    offset: usize,
    byte_length: usize,
    blob_bytes: &[u8],
    label: &str,
) -> Result<Range<usize>, String> {
    if byte_length == 0 {
        return Err(format!("Empty PNG blob for {label}"));
    }
    let end = offset
        .checked_add(byte_length)
        .ok_or_else(|| format!("Workspace raw frame blob range overflow for {label}"))?;
    if end > blob_bytes.len() {
        return Err(format!(
            "Workspace raw frame blob is out of bounds for {label}: end {end}, blob area length {}",
            blob_bytes.len()
        ));
    }
    let slice = &blob_bytes[offset..end];
    if !slice.starts_with(PNG_SIGNATURE) {
        return Err(format!("Invalid PNG signature for {label}"));
    }
    if !slice.ends_with(b"\x00\x00\x00\x00IEND\xaeB\x60\x82") {
        return Err(format!("Missing PNG end marker for {label}"));
    }
    Ok(offset..end)
}

pub(crate) fn parse_workspace_checkpoint_raw_frame(
    frame: &[u8],
) -> Result<WorkspaceCheckpointSaveRequest, String> {
    if frame.len() < WORKSPACE_RAW_PREFIX_LEN {
        return Err(format!(
            "Workspace raw frame is too short: expected at least {WORKSPACE_RAW_PREFIX_LEN} bytes, got {}",
            frame.len()
        ));
    }
    if &frame[0..4] != WORKSPACE_RAW_MAGIC {
        return Err("Invalid workspace checkpoint raw frame magic".to_string());
    }

    let version = read_u32_le(frame, 4, "version")?;
    if version != WORKSPACE_RAW_VERSION {
        return Err(format!(
            "Unsupported workspace checkpoint raw frame version: {version}"
        ));
    }

    let header_len = read_u32_le(frame, 8, "header length")? as usize;
    let header_end = WORKSPACE_RAW_PREFIX_LEN
        .checked_add(header_len)
        .ok_or_else(|| "Workspace checkpoint raw header length overflow".to_string())?;
    if header_end > frame.len() {
        return Err(format!(
            "Workspace checkpoint raw header is truncated: header end {header_end}, frame length {}",
            frame.len()
        ));
    }

    let header_json = std::str::from_utf8(&frame[WORKSPACE_RAW_PREFIX_LEN..header_end])
        .map_err(|error| format!("Workspace checkpoint raw header is not valid UTF-8: {error}"))?;
    let header: WorkspaceCheckpointRawHeader =
        serde_json::from_str(header_json).map_err(|error| {
            format!("Failed to parse workspace checkpoint raw header JSON: {error}")
        })?;
    let blob_bytes = &frame[header_end..];

    let mut project = header.project;
    let mut project_ids = HashSet::new();
    for layer in &project.layers {
        if !project_ids.insert(&layer.id) {
            return Err(format!("Duplicate workspace layer ID {}", layer.id));
        }
        if layer.layer_png_bytes.is_some()
            || layer.raster_payload.is_some()
            || layer.legacy_image_data_base64.is_some()
        {
            return Err(format!("Unexpected inline pixels for layer {}", layer.id));
        }
    }
    project.thumbnail_png_bytes = None;
    project.flattened_png_bytes = None;
    project.flattened_raster_payload = None;
    project.legacy_thumbnail_base64 = None;
    project.legacy_flattened_image_base64 = None;

    let mut seen_layers = HashSet::new();
    let mut next_offset = 0;
    let mut take_blob = |range: Range<usize>| -> Result<Vec<u8>, String> {
        if range.start != next_offset {
            return Err("Non-contiguous workspace checkpoint blobs".to_string());
        }
        next_offset = range.end;
        Ok(blob_bytes[range].to_vec())
    };
    for layer_blob in &header.layer_blobs {
        if !seen_layers.insert(layer_blob.layer_id.as_str()) {
            return Err(format!(
                "Duplicate workspace checkpoint blob for layer {}",
                layer_blob.layer_id
            ));
        }
        let range = validate_png_blob_range(
            layer_blob.offset,
            layer_blob.byte_length,
            blob_bytes,
            &format!("layer {}", layer_blob.layer_id),
        )?;
        let layer = project
            .layers
            .iter_mut()
            .find(|candidate| candidate.id == layer_blob.layer_id)
            .ok_or_else(|| {
                format!(
                    "Workspace checkpoint raw blob references missing layer {}",
                    layer_blob.layer_id
                )
            })?;
        if layer.layer_type != "raster" {
            return Err(format!(
                "Non-raster layer {} ({}) must not attach a raster PNG blob",
                layer.id, layer.layer_type
            ));
        }
        layer.layer_png_bytes = Some(take_blob(range)?);
    }

    for layer in &project.layers {
        if layer.layer_type == "raster"
            && !layer
                .layer_png_bytes
                .as_deref()
                .is_some_and(|bytes| bytes.starts_with(PNG_SIGNATURE))
        {
            return Err(format!("Missing PNG blob for raster layer {}", layer.id));
        }
    }

    if let Some(blob) = header.thumbnail_blob.as_ref() {
        let range =
            validate_png_blob_range(blob.offset, blob.byte_length, blob_bytes, "thumbnail")?;
        project.thumbnail_png_bytes = Some(take_blob(range)?);
    }

    if let Some(blob) = header.flattened_blob.as_ref() {
        let range =
            validate_png_blob_range(blob.offset, blob.byte_length, blob_bytes, "flattened image")?;
        project.flattened_png_bytes = Some(take_blob(range)?);
    }
    if next_offset != blob_bytes.len() {
        return Err("Unexpected trailing workspace checkpoint bytes".to_string());
    }

    Ok(WorkspaceCheckpointSaveRequest {
        project,
        reason: header.reason,
        source_file_path: header.source_file_path,
        source_format_hint: header.source_format_hint,
        clear_recoverable: header.clear_recoverable,
        keep_autosave_count: header.keep_autosave_count,
    })
}

#[cfg(test)]
#[allow(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::workspace::sqlite_adapter::{
        load_workspace_recovery_from_path_for_test, save_workspace_checkpoint_to_path,
    };
    use image::{ImageBuffer, ImageFormat, Rgba};
    use serde_json::json;
    use std::io::Cursor;
    use sutu_core_formats::{generate_session_id, LayerDataCore};

    fn encode_solid_png(width: u32, height: u32, rgba: [u8; 4]) -> Vec<u8> {
        let img = ImageBuffer::from_pixel(width, height, Rgba(rgba));
        let mut cursor = Cursor::new(Vec::new());
        image::DynamicImage::ImageRgba8(img)
            .write_to(&mut cursor, ImageFormat::Png)
            .expect("png encode should succeed");
        cursor.into_inner()
    }

    fn sample_project_shell() -> ProjectDataCore {
        ProjectDataCore {
            metadata: None,
            width: 8,
            height: 8,
            dpi: 144,
            layers: vec![
                LayerDataCore {
                    id: "layer_bg".to_string(),
                    name: "Background".to_string(),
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
                    id: "layer_group".to_string(),
                    name: "Group 1".to_string(),
                    layer_type: "group".to_string(),
                    visible: true,
                    locked: false,
                    opacity: 1.0,
                    blend_mode: "normal".to_string(),
                    is_background: Some(false),
                    offset_x: 0,
                    offset_y: 0,
                    raster_payload: None,
                    layer_png_bytes: None,
                    legacy_image_data_base64: None,
                },
                LayerDataCore {
                    id: "layer_top".to_string(),
                    name: "Top".to_string(),
                    layer_type: "raster".to_string(),
                    visible: false,
                    locked: true,
                    opacity: 0.75,
                    blend_mode: "multiply".to_string(),
                    is_background: Some(false),
                    offset_x: 2,
                    offset_y: -3,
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

    #[test]
    fn recovery_returns_raw_suwc_and_roundtrips_pngs_without_json_pixels() {
        use tauri::ipc::{InvokeResponseBody, IpcResponse};
        let mut project = sample_project_shell();
        let png = encode_solid_png(8, 8, [42, 11, 7, 255]);
        let top = encode_solid_png(8, 8, [4, 2, 1, 80]);
        project.layers[0].layer_png_bytes = Some(png.clone());
        project.layers[2].layer_png_bytes = Some(top.clone());
        project.thumbnail_png_bytes = Some(encode_solid_png(1, 1, [15, 22, 31, 255]));
        project.flattened_png_bytes = Some(png);
        let payload = WorkspaceRecoveryPayload {
            journal_degraded: true,
            journal_revision: 0,
            checkpoint_id: "ws_roundtrip".into(),
            created_at_ms: 1234,
            reason: WorkspaceCheckpointReason::Autosave,
            source_file_path: Some("test.psd".into()),
            source_format_hint: None,
            project: project.clone(),
        };
        let response = workspace_recovery_response(Some(payload)).unwrap();
        let InvokeResponseBody::Raw(frame) = response.body().unwrap() else {
            panic!("Workspace pixels must not go through JSON");
        };
        let header_len = u32::from_le_bytes(frame[8..12].try_into().unwrap()) as usize;
        let header: serde_json::Value =
            serde_json::from_slice(&frame[12..12 + header_len]).unwrap();
        assert_eq!(header["journalRevision"], 0);
        assert_eq!(header["journalDegraded"], true);
        assert_eq!(header["checkpointId"], "ws_roundtrip");
        assert_eq!(header["createdAtMs"], 1234);
        assert_eq!(header["sourceFilePath"], "test.psd");
        assert_eq!(header["layerBlobs"].as_array().unwrap().len(), 2);
        let restored = parse_workspace_checkpoint_raw_frame(&frame).unwrap();
        assert_eq!(
            serde_json::to_value(restored.project).unwrap(),
            serde_json::to_value(project).unwrap()
        );
        assert!(matches!(
            workspace_recovery_response(None).unwrap().body().unwrap(),
            InvokeResponseBody::Json(value) if value == "null"
        ));
    }

    fn make_frame(header: serde_json::Value, blobs: &[u8]) -> Vec<u8> {
        let header_bytes = serde_json::to_vec(&header).unwrap();
        let mut frame = Vec::new();
        frame.extend_from_slice(WORKSPACE_RAW_MAGIC);
        frame.extend_from_slice(&WORKSPACE_RAW_VERSION.to_le_bytes());
        frame.extend_from_slice(&(header_bytes.len() as u32).to_le_bytes());
        frame.extend_from_slice(&header_bytes);
        frame.extend_from_slice(blobs);
        frame
    }

    fn valid_frame_fixture() -> (serde_json::Value, Vec<u8>, Vec<u8>, Vec<u8>) {
        let bg_png = encode_solid_png(8, 8, [255, 20, 40, 255]);
        let top_png = encode_solid_png(8, 8, [10, 180, 240, 160]);
        let mut blobs = Vec::new();
        blobs.extend_from_slice(&bg_png);
        blobs.extend_from_slice(&top_png);
        let header = json!({
            "reason": "autosave",
            "sourceFilePath": "C:/work/scene.psd",
            "sourceFormatHint": "psd",
            "clearRecoverable": false,
            "keepAutosaveCount": 3,
            "project": sample_project_shell(),
            "layerBlobs": [
                { "layerId": "layer_bg", "offset": 0, "byteLength": bg_png.len() },
                { "layerId": "layer_top", "offset": bg_png.len(), "byteLength": top_png.len() }
            ],
            "thumbnailBlob": null,
            "flattenedBlob": null
        });
        (header, blobs, bg_png, top_png)
    }

    #[test]
    fn parses_valid_workspace_raw_frame() {
        let (header, blobs, bg_png, top_png) = valid_frame_fixture();
        let parsed = parse_workspace_checkpoint_raw_frame(&make_frame(header, &blobs)).unwrap();

        assert_eq!(parsed.reason, WorkspaceCheckpointReason::Autosave);
        assert_eq!(
            parsed.source_file_path.as_deref(),
            Some("C:/work/scene.psd")
        );
        assert_eq!(parsed.source_format_hint, Some(FileFormat::Psd));
        assert!(!parsed.clear_recoverable);
        assert_eq!(parsed.keep_autosave_count, Some(3));
        assert_eq!(parsed.project.layers.len(), 3);
        assert_eq!(
            parsed.project.layers[0].layer_png_bytes.as_deref(),
            Some(bg_png.as_slice())
        );
        assert!(parsed.project.layers[1].layer_png_bytes.is_none());
        assert_eq!(
            parsed.project.layers[2].layer_png_bytes.as_deref(),
            Some(top_png.as_slice())
        );
    }

    #[test]
    fn rejects_invalid_magic_and_version() {
        let (header, blobs, _, _) = valid_frame_fixture();
        let mut bad_magic = make_frame(header.clone(), &blobs);
        bad_magic[0] = b'X';
        assert!(parse_workspace_checkpoint_raw_frame(&bad_magic)
            .unwrap_err()
            .contains("magic"));

        let mut bad_version = make_frame(header, &blobs);
        bad_version[4..8].copy_from_slice(&2_u32.to_le_bytes());
        assert!(parse_workspace_checkpoint_raw_frame(&bad_version)
            .unwrap_err()
            .contains("version"));
    }

    #[test]
    fn rejects_truncated_header() {
        let mut frame = Vec::new();
        frame.extend_from_slice(WORKSPACE_RAW_MAGIC);
        frame.extend_from_slice(&WORKSPACE_RAW_VERSION.to_le_bytes());
        frame.extend_from_slice(&256_u32.to_le_bytes());
        frame.extend_from_slice(b"{}");
        assert!(parse_workspace_checkpoint_raw_frame(&frame)
            .unwrap_err()
            .contains("truncated"));
    }

    #[test]
    fn rejects_out_of_bounds_blob_offset() {
        let (mut header, blobs, _, _) = valid_frame_fixture();
        header["layerBlobs"][0]["offset"] = json!(blobs.len() + 10);
        let frame = make_frame(header, &blobs);
        assert!(parse_workspace_checkpoint_raw_frame(&frame)
            .unwrap_err()
            .contains("out of bounds"));
    }

    #[test]
    fn rejects_duplicate_layer_id() {
        let (mut header, blobs, bg_png, _) = valid_frame_fixture();
        header["layerBlobs"] = json!([
            { "layerId": "layer_bg", "offset": 0, "byteLength": bg_png.len() },
            { "layerId": "layer_bg", "offset": 0, "byteLength": bg_png.len() }
        ]);
        let frame = make_frame(header, &blobs);
        assert!(parse_workspace_checkpoint_raw_frame(&frame)
            .unwrap_err()
            .contains("Duplicate"));
    }

    #[test]
    fn rejects_missing_raster_layer_blob() {
        let (mut header, blobs, bg_png, _) = valid_frame_fixture();
        header["layerBlobs"] = json!([
            { "layerId": "layer_bg", "offset": 0, "byteLength": bg_png.len() }
        ]);
        let frame = make_frame(header, &blobs);
        assert!(parse_workspace_checkpoint_raw_frame(&frame)
            .unwrap_err()
            .contains("Missing PNG blob for raster layer layer_top"));
    }

    #[test]
    fn rejects_non_raster_layer_with_blob() {
        let (mut header, blobs, bg_png, top_png) = valid_frame_fixture();
        header["layerBlobs"] = json!([
            { "layerId": "layer_bg", "offset": 0, "byteLength": bg_png.len() },
            { "layerId": "layer_group", "offset": 0, "byteLength": bg_png.len() },
            { "layerId": "layer_top", "offset": bg_png.len(), "byteLength": top_png.len() }
        ]);
        let frame = make_frame(header, &blobs);
        assert!(parse_workspace_checkpoint_raw_frame(&frame)
            .unwrap_err()
            .contains("Non-raster layer layer_group"));
    }

    #[test]
    fn rejects_duplicate_metadata_ids_and_inconsistent_payload_boundaries() {
        let (header, mut blobs, bg_png, top_png) = valid_frame_fixture();
        let mut duplicate = header.clone();
        duplicate["project"]["layers"][1]["id"] = json!("layer_bg");
        assert!(parse_workspace_checkpoint_raw_frame(&make_frame(duplicate, &blobs)).is_err());
        let mut overlap = header.clone();
        overlap["layerBlobs"][1]["offset"] = json!(0);
        overlap["layerBlobs"][1]["byteLength"] = json!(bg_png.len());
        assert!(parse_workspace_checkpoint_raw_frame(&make_frame(overlap, &blobs)).is_err());
        let mut truncated = header;
        blobs.pop();
        truncated["layerBlobs"][1]["byteLength"] = json!(top_png.len() - 1);
        assert!(parse_workspace_checkpoint_raw_frame(&make_frame(truncated, &blobs)).is_err());
    }

    #[test]
    fn rejects_invalid_png_signature() {
        let (header, mut blobs, _, _) = valid_frame_fixture();
        blobs[0] = b'J';
        blobs[1] = b'P';
        let frame = make_frame(header, &blobs);
        assert!(parse_workspace_checkpoint_raw_frame(&frame)
            .unwrap_err()
            .contains("Invalid PNG signature"));
    }

    #[test]
    #[ignore = "large single-layer recovery check, run explicitly"]
    fn large_canvas_recovery_preserves_every_pixel() {
        for (width, height) in [(7680, 4320), (7000, 7000)] {
            let mut project = sample_project_shell();
            project.width = width;
            project.height = height;
            project.layers.truncate(1);
            let mut seed = 1u32;
            let pixels = ImageBuffer::from_fn(width, height, |x, y| {
                seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
                Rgba([
                    (seed >> 24) as u8,
                    (seed >> 16) as u8,
                    (x / 32) as u8,
                    y as u8,
                ])
            });
            let mut png = Cursor::new(Vec::new());
            pixels.write_to(&mut png, ImageFormat::Png).unwrap();
            let png = png.into_inner();
            let header = json!({
                "reason": "autosave",
                "clearRecoverable": false,
                "project": project,
                "layerBlobs": [{"layerId":"layer_bg", "offset":0, "byteLength":png.len()}]
            });
            let frame = make_frame(header, &png);
            drop(png);
            let request = parse_workspace_checkpoint_raw_frame(&frame).unwrap();
            drop(frame);
            let db =
                std::env::temp_dir().join(format!("sutu_ws_pixels_{}.db", generate_session_id()));
            save_workspace_checkpoint_to_path(&db, &request).unwrap();
            drop(request);
            let recovered = load_workspace_recovery_from_path_for_test(&db)
                .unwrap()
                .unwrap();
            std::fs::remove_file(db).unwrap();
            assert_eq!(
                (recovered.project.width, recovered.project.height),
                (width, height)
            );
            assert_eq!(recovered.project.dpi, 144);
            let bytes = recovered.project.layers[0]
                .layer_png_bytes
                .as_ref()
                .unwrap();
            let decoded = image::load_from_memory(bytes).unwrap().into_rgba8();
            assert!(decoded == pixels);
        }
    }

    #[test]
    fn raw_and_json_paths_produce_identical_sqlite_recovery_roundtrip() {
        let (header, blobs, bg_png, top_png) = valid_frame_fixture();
        let raw_request =
            parse_workspace_checkpoint_raw_frame(&make_frame(header, &blobs)).unwrap();

        let mut json_project = sample_project_shell();
        json_project.layers[0].layer_png_bytes = Some(bg_png);
        json_project.layers[2].layer_png_bytes = Some(top_png);
        let json_request = WorkspaceCheckpointSaveRequest {
            project: json_project,
            reason: WorkspaceCheckpointReason::Autosave,
            source_file_path: Some("C:/work/scene.psd".to_string()),
            source_format_hint: Some(FileFormat::Psd),
            clear_recoverable: false,
            keep_autosave_count: Some(3),
        };

        let raw_db =
            std::env::temp_dir().join(format!("sutu_ws_raw_parity_{}.db", generate_session_id()));
        let json_db =
            std::env::temp_dir().join(format!("sutu_ws_json_parity_{}.db", generate_session_id()));

        save_workspace_checkpoint_to_path(&raw_db, &raw_request).unwrap();
        save_workspace_checkpoint_to_path(&json_db, &json_request).unwrap();

        let raw_recovered = load_workspace_recovery_from_path_for_test(&raw_db)
            .unwrap()
            .expect("raw recovery should exist");
        let json_recovered = load_workspace_recovery_from_path_for_test(&json_db)
            .unwrap()
            .expect("json recovery should exist");

        assert_eq!(raw_recovered.reason, json_recovered.reason);
        assert_eq!(
            raw_recovered.source_file_path,
            json_recovered.source_file_path
        );
        assert_eq!(
            raw_recovered.source_format_hint,
            json_recovered.source_format_hint
        );
        assert_eq!(raw_recovered.project.width, json_recovered.project.width);
        assert_eq!(raw_recovered.project.height, json_recovered.project.height);
        assert_eq!(raw_recovered.project.dpi, json_recovered.project.dpi);
        assert_eq!(
            raw_recovered.project.layers.len(),
            json_recovered.project.layers.len()
        );
        for (raw_layer, json_layer) in raw_recovered
            .project
            .layers
            .iter()
            .zip(json_recovered.project.layers.iter())
        {
            assert_eq!(raw_layer.id, json_layer.id);
            assert_eq!(raw_layer.name, json_layer.name);
            assert_eq!(raw_layer.layer_type, json_layer.layer_type);
            assert_eq!(raw_layer.visible, json_layer.visible);
            assert_eq!(raw_layer.locked, json_layer.locked);
            assert_eq!(raw_layer.opacity, json_layer.opacity);
            assert_eq!(raw_layer.blend_mode, json_layer.blend_mode);
            assert_eq!(raw_layer.offset_x, json_layer.offset_x);
            assert_eq!(raw_layer.offset_y, json_layer.offset_y);
            assert_eq!(raw_layer.layer_png_bytes, json_layer.layer_png_bytes);
        }

        let _ = std::fs::remove_file(&raw_db);
        let _ = std::fs::remove_file(format!("{}-wal", raw_db.display()));
        let _ = std::fs::remove_file(format!("{}-shm", raw_db.display()));
        let _ = std::fs::remove_file(&json_db);
        let _ = std::fs::remove_file(format!("{}-wal", json_db.display()));
        let _ = std::fs::remove_file(format!("{}-shm", json_db.display()));
    }
}
