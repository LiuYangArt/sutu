#![cfg(feature = "legacy-sutu")]

use image::{DynamicImage, ImageFormat, RgbaImage};
use rusqlite::{params, Connection};
use sha2::{Digest, Sha256};
use std::{
    io::Cursor,
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};
use sutu_native_storage::legacy_sutu::{
    extract_canvas, extract_selected_canvas, inspect_canvases, list_canvases, LegacyBudget,
};
const TILE: usize = 256 * 256 * 4;
static NEXT_FIXTURE: AtomicUsize = AtomicUsize::new(0);

struct Fixture {
    dir: PathBuf,
    file: PathBuf,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        for suffix in ["", "-wal", "-shm", "-journal"] {
            let mut path = self.file.as_os_str().to_os_string();
            path.push(suffix);
            let _ = std::fs::remove_file(path);
        }
        let _ = std::fs::remove_file(self.dir.join("not-to-be-read.psd"));
        let _ = std::fs::remove_dir(&self.dir);
    }
}
fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

impl Fixture {
    fn new() -> Self {
        let n = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        // Some platform clocks have coarser resolution than parallel test startup.
        let id = NEXT_FIXTURE.fetch_add(1, Ordering::Relaxed);
        let dir =
            std::env::temp_dir().join(format!("sutu legacy #{}-{n}-{id}", std::process::id()));
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("旧画稿.sutu");
        let c = Connection::open(&file).unwrap();
        // Schema from the legacy workspace's sutu_file.rs / sutu_sessions.rs.
        // Use the same blob digests, 256px tiles, base PNG and zstd level 3.
        c.execute_batch(r#"
        PRAGMA journal_mode=WAL;
        CREATE TABLE sutu_meta(singleton INTEGER PRIMARY KEY CHECK(singleton=1),schema_version INTEGER NOT NULL,app_version TEXT NOT NULL,app_display_name TEXT NOT NULL,created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
        CREATE TABLE artboard_document(singleton INTEGER PRIMARY KEY CHECK(singleton=1),board_json TEXT NOT NULL,updated_at INTEGER NOT NULL);
        CREATE TABLE canvas_snapshots(item_id TEXT PRIMARY KEY,width INTEGER NOT NULL,height INTEGER NOT NULL,dpi INTEGER NOT NULL,layer_count INTEGER NOT NULL,thumbnail_blob_id TEXT,flattened_blob_id TEXT,updated_at INTEGER NOT NULL);
        CREATE TABLE canvas_layers(item_id TEXT NOT NULL,layer_order INTEGER NOT NULL,layer_id TEXT NOT NULL,name TEXT NOT NULL,layer_type TEXT NOT NULL,visible INTEGER NOT NULL,locked INTEGER NOT NULL,opacity REAL NOT NULL,blend_mode TEXT NOT NULL,is_background INTEGER,offset_x INTEGER NOT NULL,offset_y INTEGER NOT NULL,layer_blob_id TEXT,PRIMARY KEY(item_id,layer_order),FOREIGN KEY(item_id) REFERENCES canvas_snapshots(item_id) ON DELETE CASCADE);
        CREATE TABLE binary_blobs(blob_id TEXT PRIMARY KEY,content_hash TEXT NOT NULL UNIQUE,media_kind TEXT NOT NULL,byte_length INTEGER NOT NULL,created_at INTEGER NOT NULL,bytes BLOB NOT NULL);
        CREATE TABLE tile_blobs(blob_id TEXT PRIMARY KEY,codec TEXT NOT NULL,width INTEGER NOT NULL,height INTEGER NOT NULL,content_hash TEXT,is_empty INTEGER NOT NULL DEFAULT 0,is_solid_color INTEGER NOT NULL DEFAULT 0,solid_color_rgba TEXT,byte_length INTEGER NOT NULL,payload BLOB,created_at_ms INTEGER NOT NULL);
        CREATE TABLE layer_tile_heads(canvas_id TEXT NOT NULL,layer_id TEXT NOT NULL,tile_x INTEGER NOT NULL,tile_y INTEGER NOT NULL,blob_id TEXT,commit_id TEXT NOT NULL,updated_at_ms INTEGER NOT NULL,PRIMARY KEY(canvas_id,layer_id,tile_x,tile_y));
        CREATE TABLE app_sessions(session_id TEXT PRIMARY KEY,opened_at_ms INTEGER NOT NULL,last_heartbeat_at_ms INTEGER NOT NULL,pid_hint INTEGER,host_hint TEXT,status TEXT NOT NULL CHECK(status IN ('open','closed','crashed')));
        CREATE TABLE project_heads(head_kind TEXT PRIMARY KEY,commit_id TEXT NOT NULL,updated_at_ms INTEGER NOT NULL);
        CREATE TABLE commits(commit_id TEXT PRIMARY KEY,commit_kind TEXT NOT NULL,created_at_ms INTEGER NOT NULL,metadata_json TEXT);
        INSERT INTO sutu_meta VALUES(1,1,'0.24.3','Sutu',1,2);
        INSERT INTO app_sessions VALUES('s1',1,2,NULL,NULL,'closed');
        INSERT INTO commits VALUES('c1','manual',1,NULL);
        INSERT INTO project_heads VALUES('active','c1',1),('last_good','c1',1);
        INSERT INTO canvas_snapshots VALUES('embedded',520,260,180,2,NULL,NULL,2);
        "#).unwrap();
        let board = serde_json::json!({"version":1,"boardId":"B","title":"Test board","items":[
            {"id":"embedded","name":"画稿","kind":"canvas","source":{"ownership":"managed","runtime":"desktop-file","format":"ora"}},
            {"id":"outside","name":"Other","kind":"canvas","source":{"ownership":"external","format":"psd","path":"not-to-be-read.psd"}}
        ]});
        c.execute(
            "INSERT INTO artboard_document VALUES(1,?1,2)",
            [board.to_string()],
        )
        .unwrap();
        let rgba = RgbaImage::from_pixel(6, 6, image::Rgba([210, 50, 80, 124]));
        let mut png = Cursor::new(Vec::new());
        DynamicImage::ImageRgba8(rgba)
            .write_to(&mut png, ImageFormat::Png)
            .unwrap();
        let bytes = png.into_inner();
        let hash = digest(&bytes);
        c.execute(
            "INSERT INTO binary_blobs VALUES(?1,?1,'layer-png',?2,1,?3)",
            params![hash, bytes.len(), bytes],
        )
        .unwrap();
        c.execute("INSERT INTO canvas_layers VALUES('embedded',0,'base','背景','raster',1,1,1.0,'normal',1,0,0,NULL)",[]).unwrap();
        c.execute("INSERT INTO canvas_layers VALUES('embedded',1,'upper','墨','raster',0,0,0.72,'multiply',0,254,254,?1)",[hash]).unwrap();
        let solid = [10, 20, 30, 255].repeat(TILE / 4);
        let hash = digest(&solid);
        c.execute(
            "INSERT INTO tile_blobs VALUES(?1,'solid_rgba',256,256,?1,0,1,'0a141eff',0,NULL,1)",
            [&hash],
        )
        .unwrap();
        c.execute(
            "INSERT INTO layer_tile_heads VALUES('embedded','base',0,0,?1,'c1',1)",
            [hash],
        )
        .unwrap();
        let mut raw = vec![0u8; TILE];
        raw[..4].copy_from_slice(&[200, 60, 30, 92]);
        raw[4..8].copy_from_slice(&[10, 150, 20, 255]);
        let hash = digest(&raw);
        let payload = zstd::stream::encode_all(Cursor::new(raw), 3).unwrap();
        c.execute(
            "INSERT INTO tile_blobs VALUES(?1,'raw_rgba_zstd',256,256,?1,0,0,NULL,?2,?3,1)",
            params![hash, payload.len(), payload],
        )
        .unwrap();
        c.execute(
            "INSERT INTO layer_tile_heads VALUES('embedded','upper',2,1,?1,'c1',1)",
            [hash],
        )
        .unwrap();
        c.execute(
            "INSERT INTO layer_tile_heads VALUES('embedded','upper',1,1,NULL,'c1',1)",
            [],
        )
        .unwrap();
        c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
        drop(c);
        Self { dir, file }
    }
    fn edit(&self, sql: &str) {
        let c = Connection::open(&self.file).unwrap();
        c.execute_batch(sql).unwrap();
        c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
        drop(c);
    }
}

#[test]
fn duplicate_names_are_bound_to_stable_ids_and_inspected_source() {
    let f = Fixture::new();
    let unrelated = f.dir.join("not-to-be-read.psd");
    std::fs::write(
        &unrelated,
        b"not a valid PSD; not part of the managed board",
    )
    .unwrap();
    let c = Connection::open(&f.file).unwrap();
    let text: String = c
        .query_row("SELECT board_json FROM artboard_document", [], |r| r.get(0))
        .unwrap();
    let mut board: serde_json::Value = serde_json::from_str(&text).unwrap();
    board["items"].as_array_mut().unwrap().insert(
        1,
        serde_json::json!({
            "id":"embedded-second","name":"画稿","kind":"canvas",
            "source":{"ownership":"managed","runtime":"desktop-file","format":"ora"}
        }),
    );
    board["items"][2]["source"]["path"] = serde_json::json!(unrelated);
    c.execute(
        "UPDATE artboard_document SET board_json=?1",
        [board.to_string()],
    )
    .unwrap();
    c.execute(
        "INSERT INTO canvas_snapshots VALUES('embedded-second',32,48,300,1,NULL,NULL,2)",
        [],
    )
    .unwrap();
    c.execute("INSERT INTO canvas_layers VALUES('embedded-second',0,'second','Second','raster',1,0,1.0,'normal',0,0,0,NULL)",[]).unwrap();
    let raw = [80, 120, 180, 255].repeat(TILE / 4);
    let hash = digest(&raw);
    c.execute(
        "INSERT INTO tile_blobs VALUES(?1,'solid_rgba',256,256,?1,0,1,'5078b4ff',0,NULL,1)",
        [&hash],
    )
    .unwrap();
    c.execute(
        "INSERT INTO layer_tile_heads VALUES('embedded-second','second',0,0,?1,'c1',1)",
        [&hash],
    )
    .unwrap();
    c.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);").unwrap();
    drop(c);
    let before = std::fs::read(&f.file).unwrap();
    let listing = inspect_canvases(&f.file, LegacyBudget::default()).unwrap();
    assert_eq!(listing.board_item_count, 3);
    assert_eq!(listing.entries().len(), 2);
    assert_eq!(listing.entries()[0].name, listing.entries()[1].name);
    assert!(listing.select("画稿").is_err());
    assert!(listing.select("outside").is_err());
    let chosen = listing.select("embedded-second").unwrap();
    let canvas = extract_selected_canvas(&f.file, &chosen, LegacyBudget::default()).unwrap();
    assert_eq!(canvas.item_id, "embedded-second");
    assert_eq!(
        (canvas.size.width(), canvas.size.height(), canvas.dpi),
        (32, 48, 300)
    );
    assert_eq!(canvas.layers[0].rgba8, [80, 120, 180, 255].repeat(32 * 48));
    assert!(canvas.native_manifest().is_ok());
    assert_eq!(std::fs::read(&f.file).unwrap(), before);
    assert_eq!(
        std::fs::read(&unrelated).unwrap(),
        b"not a valid PSD; not part of the managed board"
    );
    for suffix in ["-wal", "-shm", "-journal"] {
        let mut side = f.file.as_os_str().to_os_string();
        side.push(suffix);
        assert!(!std::path::Path::new(&side).exists());
    }
    // Changes after chooser display invalidate even an otherwise valid ID.
    f.edit("UPDATE sutu_meta SET updated_at=3;");
    let err = extract_selected_canvas(&f.file, &chosen, LegacyBudget::default()).unwrap_err();
    assert!(err.to_string().contains("changed since canvas selection"));
    let current = inspect_canvases(&f.file, LegacyBudget::default()).unwrap();
    assert!(extract_selected_canvas(
        &f.file,
        &current.select("embedded-second").unwrap(),
        LegacyBudget::default()
    )
    .is_ok());
}

#[test]
fn exact_legacy_png_zstd_solid_and_null_heads_keep_layer_metadata_and_source() {
    let f = Fixture::new();
    let before = std::fs::read(&f.file).unwrap();
    let entries = list_canvases(&f.file, LegacyBudget::default()).unwrap();
    assert_eq!(entries.len(), 1);
    assert_eq!(entries[0].item_id, "embedded");
    assert_eq!(entries[0].name, "画稿");
    assert_eq!(entries[0].size.width(), 520);
    let canvas = extract_canvas(&f.file, "embedded", LegacyBudget::default()).unwrap();
    assert_eq!(
        (canvas.size.width(), canvas.size.height(), canvas.dpi),
        (520, 260, 180)
    );
    assert_eq!(canvas.source_commit, "c1");
    assert_eq!(canvas.board_item_count, 2);
    assert_eq!(canvas.name, "画稿");
    assert_eq!(canvas.source_format, "ora");
    assert_eq!(canvas.layers.len(), 2);
    assert_eq!(canvas.layers[0].is_background, Some(true));
    assert!(canvas.layers[0].locked);
    assert!(!canvas.layers[1].visible);
    assert_eq!(canvas.layers[1].blend_mode, "multiply");
    assert_eq!(canvas.layers[1].opacity, 0.72);
    assert_eq!(canvas.layers[1].original_offset, [254, 254]);
    let pixel = |layer: usize, x: usize, y: usize| -> &[u8] {
        let i = (y * 520 + x) * 4;
        &canvas.layers[layer].rgba8[i..i + 4]
    };
    assert_eq!(pixel(0, 255, 255), [10, 20, 30, 255]);
    assert_eq!(pixel(0, 256, 255), [0, 0, 0, 0]);
    assert_eq!(pixel(1, 254, 254), [210, 50, 80, 124]);
    assert_eq!(pixel(1, 256, 256), [0, 0, 0, 0]); // NULL overwrite
    assert_eq!(pixel(1, 512, 256), [200, 60, 30, 92]);
    assert_eq!(pixel(1, 513, 256), [10, 150, 20, 255]);
    assert_eq!(pixel(1, 514, 256), [0, 0, 0, 0]); // decoded transparent
                                                  // No silent multiply/background/continuous alpha conversion.
    assert!(canvas.native_manifest().is_err());
    assert_eq!(std::fs::read(&f.file).unwrap(), before);
    assert_eq!(
        canvas.source_sha256,
        <[u8; 32]>::from(Sha256::digest(&before))
    );
    for suffix in ["-wal", "-shm", "-journal"] {
        assert!(!PathBuf::from(format!("{}{suffix}", f.file.display())).exists());
    }
    assert!(extract_canvas(&f.file, "outside", LegacyBudget::default()).is_err());
    assert!(extract_canvas(&f.file, "missing", LegacyBudget::default()).is_err());
}

#[test]
fn legacy_reader_fails_closed_for_unsettled_corrupt_and_over_budget_sources() {
    let f = Fixture::new();
    let budget = LegacyBudget::default();
    assert!(extract_canvas(
        &f.file,
        "embedded",
        LegacyBudget {
            max_raster_bytes: 1024,
            ..budget
        }
    )
    .is_err());
    assert!(extract_canvas(
        &f.file,
        "embedded",
        LegacyBudget {
            max_tile_heads: 1,
            ..budget
        }
    )
    .is_err());
    f.edit("UPDATE app_sessions SET status='open'");
    assert!(extract_canvas(&f.file, "embedded", budget).is_err());
    f.edit("UPDATE app_sessions SET status='crashed'");
    assert!(extract_canvas(&f.file, "embedded", budget).is_err());
    f.edit("UPDATE app_sessions SET status='closed';UPDATE project_heads SET commit_id='missing' WHERE head_kind='active'");
    assert!(extract_canvas(&f.file, "embedded", budget).is_err());
    f.edit("UPDATE project_heads SET commit_id='c1';UPDATE layer_tile_heads SET blob_id='missing' WHERE tile_x=2");
    assert!(extract_canvas(&f.file, "embedded", budget).is_err());
}

#[test]
fn no_sidecar_creation_and_corrupt_hash_and_unknown_schema_rejected() {
    let f = Fixture::new();
    let path = PathBuf::from(format!("{}-wal", f.file.display()));
    std::fs::write(&path, b"must retain").unwrap();
    let before = std::fs::read(&f.file).unwrap();
    assert!(extract_canvas(&f.file, "embedded", LegacyBudget::default()).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), b"must retain");
    assert_eq!(std::fs::read(&f.file).unwrap(), before);
    std::fs::remove_file(path).unwrap();
    f.edit("UPDATE tile_blobs SET solid_color_rgba='ffffffff' WHERE codec='solid_rgba'");
    assert!(extract_canvas(&f.file, "embedded", LegacyBudget::default()).is_err());
    f.edit("UPDATE sutu_meta SET schema_version=2");
    assert!(extract_canvas(&f.file, "embedded", LegacyBudget::default()).is_err());
}

#[test]
fn native_copy_manifest_accepts_only_representable_source_semantics() {
    let f = Fixture::new();
    f.edit("UPDATE canvas_layers SET is_background=0,blend_mode='normal',opacity=1.0");
    let canvas = extract_canvas(&f.file, "embedded", LegacyBudget::default()).unwrap();
    let manifest = canvas.native_manifest().unwrap();
    assert_eq!(manifest.layers.len(), 2);
    assert_eq!(manifest.layers[0].name, "背景");
    assert!(manifest.layers[0].locked);
    assert!(!manifest.layers[1].visible);
    assert_eq!(manifest.active, manifest.layers[1].id);
    // Optional explicit hardware certificate input; tests never write a
    // project fixture unless the caller names a new absolute output file.
    if let Some(path) = std::env::var_os("SUTU_LEGACY_PROBE_FIXTURE") {
        use std::io::Write;
        let path = PathBuf::from(path);
        assert!(path.is_absolute());
        f.edit("UPDATE canvas_layers SET visible=1 WHERE layer_order=1");
        let mut output = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .unwrap();
        output.write_all(&std::fs::read(&f.file).unwrap()).unwrap();
    }
    f.edit("UPDATE canvas_layers SET opacity=0.5 WHERE layer_order=1");
    assert!(extract_canvas(&f.file, "embedded", LegacyBudget::default())
        .unwrap()
        .native_manifest()
        .is_err());
}

#[test]
fn old_partial_tile_padding_is_clipped_like_legacy_reader_not_a_lossy_flatten() {
    let f = Fixture::new();
    f.edit("UPDATE layer_tile_heads SET blob_id=(SELECT blob_id FROM tile_blobs WHERE codec='solid_rgba') WHERE tile_x=2");
    let canvas = extract_canvas(&f.file, "embedded", LegacyBudget::default()).unwrap();
    let layer = &canvas.layers[1].rgba8;
    assert_eq!(
        &layer[(256 * 520 + 512) * 4..(256 * 520 + 512) * 4 + 4],
        &[10, 20, 30, 255]
    );
    assert_eq!(
        &layer[(259 * 520 + 519) * 4..(259 * 520 + 519) * 4 + 4],
        &[10, 20, 30, 255]
    );
    assert_eq!(layer.len(), 520 * 260 * 4);
}

#[test]
#[ignore = "requires the isolated shipping-writer fixture"]
fn shipping_writer_fixture_matches_legacy_reader() {
    let dir = PathBuf::from(std::env::var_os("SUTU_LEGACY_WRITER_PROOF_DIR").unwrap());
    let source = dir.join("shipping-writer.sutu");
    let before = std::fs::read(&source).unwrap();
    let expected: serde_json::Value =
        serde_json::from_slice(&std::fs::read(dir.join("expected.json")).unwrap()).unwrap();
    assert_eq!(digest(&before), expected["sha256"].as_str().unwrap());
    let list = list_canvases(&source, LegacyBudget::default()).unwrap();
    assert_eq!(list.len(), 1);
    let canvas = extract_canvas(
        &source,
        expected["item"].as_str().unwrap(),
        LegacyBudget::default(),
    )
    .unwrap();
    assert_eq!(canvas.source_commit, expected["commit"].as_str().unwrap());
    assert_eq!(
        u64::from(canvas.size.width()),
        expected["width"].as_u64().unwrap()
    );
    assert_eq!(
        u64::from(canvas.size.height()),
        expected["height"].as_u64().unwrap()
    );
    assert_eq!(u64::from(canvas.dpi), expected["dpi"].as_u64().unwrap());
    let layers = expected["layers"].as_array().unwrap();
    assert_eq!(canvas.layers.len(), layers.len());
    for (i, (actual, old)) in canvas.layers.iter().zip(layers).enumerate() {
        assert_eq!(actual.id, old["id"].as_str().unwrap());
        assert_eq!(actual.name, old["name"].as_str().unwrap());
        assert_eq!(actual.visible, old["visible"].as_bool().unwrap());
        assert_eq!(actual.locked, old["locked"].as_bool().unwrap());
        assert_eq!(actual.opacity, old["opacity"].as_f64().unwrap());
        assert_eq!(actual.blend_mode, old["blendMode"].as_str().unwrap());
        assert_eq!(actual.is_background, old["background"].as_bool());
        assert_eq!(
            actual.rgba8,
            std::fs::read(dir.join(format!("layer-{i}.rgba"))).unwrap()
        );
    }
    let manifest = canvas.native_manifest().unwrap();
    for (layer, old) in manifest.layers.iter().zip(layers) {
        assert_eq!(layer.blend.as_str(), old["blendMode"].as_str().unwrap());
    }
    assert_eq!(std::fs::read(&source).unwrap(), before);
    for suffix in ["-wal", "-shm", "-journal"] {
        assert!(!PathBuf::from(format!("{}{suffix}", source.display())).exists());
    }
}

#[test]
fn supported_legacy_layer_blend_exactly_maps_and_unknown_modes_remain_rejected() {
    use sutu_native_engine::LayerBlend;
    let f = Fixture::new();
    f.edit("UPDATE canvas_layers SET is_background=0,blend_mode='normal',opacity=1.0");
    f.edit("UPDATE canvas_layers SET visible=1,opacity=128.0/255.0 WHERE layer_order=1");
    for (value, mode) in [
        ("multiply", LayerBlend::Multiply),
        ("screen", LayerBlend::Screen),
        ("overlay", LayerBlend::Overlay),
        ("darken", LayerBlend::Darken),
        ("lighten", LayerBlend::Lighten),
        ("difference", LayerBlend::Difference),
        ("exclusion", LayerBlend::Exclusion),
        ("hard-light", LayerBlend::HardLight),
        ("soft-light", LayerBlend::SoftLight),
        ("color-burn", LayerBlend::ColorBurn),
        ("color-dodge", LayerBlend::ColorDodge),
        ("linear-burn", LayerBlend::LinearBurn),
        ("linear-dodge", LayerBlend::LinearDodge),
        ("vivid-light", LayerBlend::VividLight),
        ("linear-light", LayerBlend::LinearLight),
        ("pin-light", LayerBlend::PinLight),
        ("subtract", LayerBlend::Subtract),
        ("divide", LayerBlend::Divide),
        ("hard-mix", LayerBlend::HardMix),
        ("darker-color", LayerBlend::DarkerColor),
        ("lighter-color", LayerBlend::LighterColor),
        ("hue", LayerBlend::Hue),
        ("saturation", LayerBlend::Saturation),
        ("color", LayerBlend::Color),
        ("luminosity", LayerBlend::Luminosity),
        ("dissolve", LayerBlend::Dissolve),
    ] {
        f.edit(&format!(
            "UPDATE canvas_layers SET blend_mode='{value}' WHERE layer_order=1"
        ));
        let before = std::fs::read(&f.file).unwrap();
        let canvas = extract_canvas(&f.file, "embedded", LegacyBudget::default()).unwrap();
        let manifest = canvas.native_manifest().unwrap();
        assert_eq!(manifest.layers[0].blend, LayerBlend::Normal);
        assert_eq!(manifest.layers[1].blend, mode);
        assert_eq!(manifest.layers[1].opacity, 128);
        assert_eq!(std::fs::read(&f.file).unwrap(), before);
    }
    // A fresh explicit diagnostic fixture, never a user drawing or old writer
    // proof: use Screen on the editable top layer for the real hidden app test.
    if let Some(path) = std::env::var_os("SUTU_LEGACY_BLEND_PROBE_FIXTURE") {
        use std::io::Write;
        let path = PathBuf::from(path);
        assert!(path.is_absolute());
        f.edit("UPDATE canvas_layers SET blend_mode='screen' WHERE layer_order=1");
        let mut output = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)
            .unwrap();
        output.write_all(&std::fs::read(&f.file).unwrap()).unwrap();
    }
    f.edit("UPDATE canvas_layers SET blend_mode='unsupported-mode' WHERE layer_order=1");
    assert!(extract_canvas(&f.file, "embedded", LegacyBudget::default())
        .unwrap()
        .native_manifest()
        .is_err());
}
