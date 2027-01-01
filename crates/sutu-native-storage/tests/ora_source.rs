#![cfg(feature = "ora-import")]
use std::{
    fs,
    io::Write,
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};
use sutu_core_formats::{
    save_project_core_to_bytes, FileFormat, LayerDataCore, LayerRasterPayloadCore, ProjectDataCore,
};
use sutu_native_storage::open_native_raster_ora;

fn fixture() -> Vec<u8> {
    let layer =
        |id: &str, name: &str, locked: bool, x: i32, y: i32, color: [u8; 4]| LayerDataCore {
            id: id.into(),
            name: name.into(),
            layer_type: "raster".into(),
            visible: true,
            locked,
            opacity: 1.,
            blend_mode: if id == "upper" { "screen" } else { "normal" }.into(),
            is_background: Some(false),
            offset_x: x,
            offset_y: y,
            raster_payload: Some(LayerRasterPayloadCore {
                rgba_bytes: lz4_flex::compress_prepend_size(&color.repeat(4)),
                rgba_width: 2,
                rgba_height: 2,
                rgba_codec: "raw_rgba_lz4".into(),
                offset_x: x,
                offset_y: y,
            }),
            layer_png_bytes: None,
            legacy_image_data_base64: None,
        };
    save_project_core_to_bytes(
        FileFormat::Ora,
        &ProjectDataCore {
            width: 520,
            height: 260,
            dpi: 72,
            layers: vec![
                layer("base", "Locked base", true, 3, 4, [20, 40, 60, 255]),
                layer("upper", "Paint", false, 518, 258, [180, 10, 20, 127]),
            ],
            flattened_png_bytes: None,
            flattened_raster_payload: None,
            thumbnail_png_bytes: None,
            legacy_flattened_image_base64: None,
            legacy_thumbnail_base64: None,
            benchmark: None,
        },
    )
    .unwrap()
}
fn new_file(path: &std::path::Path, bytes: &[u8]) {
    let mut f = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .unwrap();
    f.write_all(bytes).unwrap();
    f.sync_all().unwrap();
}
#[test]
fn bounded_ora_source_preserves_sha_and_exact_manifest() {
    let bytes = fixture();
    let path = std::env::temp_dir().join(format!(
        "sutu-ora-{}-{}.ora",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    new_file(&path, &bytes);
    let opened = open_native_raster_ora(&path, 16 << 20, 16 << 20).unwrap();
    assert_eq!(opened.size.width(), 520);
    assert_eq!(opened.dpi, 72);
    let manifest = opened.native_manifest().unwrap();
    assert!(manifest.layers[0].locked);
    assert_eq!(
        manifest.layers[1].blend,
        sutu_native_engine::LayerBlend::Screen
    );
    assert_eq!(manifest.active, manifest.layers[1].id);
    assert_eq!(
        &opened.layers[1].rgba8[(259 * 520 + 519) * 4..],
        &[180, 10, 20, 127]
    );
    assert_eq!(fs::read(&path).unwrap(), bytes);
    assert!(open_native_raster_ora(&path, 16, 16 << 20).is_err());
    assert!(open_native_raster_ora(&path, 16 << 20, 16).is_err());
    fs::write(&path, b"changed").unwrap();
    assert!(opened.source.revalidate_original(16 << 20).is_err());
    fs::remove_file(&path).unwrap();
    if let Some(path) = std::env::var_os("SUTU_ORA_PROBE_FIXTURE") {
        let path = PathBuf::from(path);
        assert!(path.is_absolute());
        new_file(&path, &bytes);
    }
}

#[test]
fn quantized_ora_copy_roundtrips_and_cannot_clobber() {
    use sutu_core_formats::{NativeOraLayer, NativeRasterOra};
    let ora = NativeRasterOra {
        width: 2,
        height: 1,
        dpi: 180,
        layers: vec![
            NativeOraLayer {
                blend: sutu_native_engine::LayerBlend::Normal,
                name: "Base".into(),
                opacity: 255,
                visible: true,
                locked: true,
                rgba8: vec![11, 22, 33, 255, 0, 0, 0, 0],
            },
            NativeOraLayer {
                blend: sutu_native_engine::LayerBlend::Normal,
                name: "Hidden".into(),
                opacity: 127,
                visible: false,
                locked: false,
                rgba8: vec![0, 0, 0, 0, 70, 90, 110, 128],
            },
        ],
    };
    let dir = std::env::temp_dir().join(format!(
        "sutu-ora-copy-{}-{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos()
    ));
    fs::create_dir(&dir).unwrap();
    let target = dir.join("copy.ora");
    let receipt =
        sutu_native_storage::write_new_ora_raster_copy(&target, &ora, 1 << 20, 1 << 20).unwrap();
    let bytes = fs::read(&target).unwrap();
    assert_eq!(bytes.len(), receipt.bytes);
    let opened = open_native_raster_ora(&target, 1 << 20, 1 << 20).unwrap();
    assert_eq!(opened.layers, ora.layers);
    assert_eq!(opened.dpi, 180);
    assert!(
        sutu_native_storage::write_new_ora_raster_copy(&target, &ora, 1 << 20, 1 << 20).is_err()
    );
    assert_eq!(fs::read(&target).unwrap(), bytes);
    let absent = dir.join("budget.ora");
    assert!(sutu_native_storage::write_new_ora_raster_copy(&absent, &ora, 64, 1 << 20).is_err());
    assert!(!absent.exists());
    // A mode without an ORA representation must never be exported as
    // Normal, even when the offending layer is currently hidden.
    let mut unsupported = ora.clone();
    unsupported.layers[1].blend = sutu_native_engine::LayerBlend::Divide;
    let absent_mode = dir.join("unsupported.ora");
    assert!(sutu_native_storage::write_new_ora_raster_copy(
        &absent_mode,
        &unsupported,
        1 << 20,
        1 << 20
    )
    .is_err());
    assert!(!absent_mode.exists());
    assert_eq!(fs::read(&target).unwrap(), bytes);
    fs::remove_file(&target).unwrap();
    fs::remove_dir(&dir).unwrap();
}
