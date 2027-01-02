//! Native hidden recovery-open acceptance. The source is a real current-schema SUTR
//! fixture; prove the new application uses its complete root and writes only
//! to a new independent recovery store.
use super::{
    lifetime::run as run_application, startup::StartupSource, NativeBrushMode, NativeInputBackend,
    NativePaintMode, Result,
};
use std::{
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};
use sutu_native_engine::{CanvasSize, DocumentProfile, LayerId, LayerInfo, LayerManifest};
use sutu_native_storage::recovery::{read_recovery, RecoveryBudget, RecoveryWriter};

fn path_for_probe() -> Result<PathBuf> {
    let nonce = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
    let p = std::env::temp_dir().join(format!(
        "sutu-native-restore-proof-{}-{nonce}",
        std::process::id()
    ));
    std::fs::create_dir(&p)?;
    Ok(p)
}
pub(super) fn run() -> Result<()> {
    let dir = path_for_probe()?;
    let source = dir.join("source.sqlite");
    let target = dir.join("new.sqlite");
    let occupied = dir.join("occupied.sqlite");
    let result = (|| -> Result<()> {
        let budget = RecoveryBudget::default();
        let size = CanvasSize::new(1024, 768)?;
        let ids = [
            LayerId::from_raw(1)?,
            LayerId::from_raw(3)?,
            LayerId::from_raw(5)?,
        ];
        let manifest = LayerManifest {
            pixel_selection: Default::default(),
            layers: vec![
                LayerInfo {
                    blend: sutu_native_engine::LayerBlend::Normal,
                    id: ids[0],
                    name: "Locked source".into(),
                    opacity: 194,
                    visible: true,
                    locked: true,
                },
                LayerInfo {
                    blend: sutu_native_engine::LayerBlend::Normal,
                    id: ids[1],
                    name: "Active source".into(),
                    opacity: 230,
                    visible: true,
                    locked: false,
                },
                LayerInfo {
                    blend: sutu_native_engine::LayerBlend::Normal,
                    id: ids[2],
                    name: "Hidden source".into(),
                    opacity: 80,
                    visible: false,
                    locked: false,
                },
            ],
            active: ids[1],
            next_layer: 10,
        };
        let mut layers = vec![vec![0u8; 1024 * 768 * 4]; 3];
        for (i, (x, y, rgba)) in [
            (10, 10, [23, 71, 211, 83]),
            (800, 600, [85, 113, 17, 200]),
            (450, 500, [55, 34, 209, 111]),
        ]
        .into_iter()
        .enumerate()
        {
            let index = (y * 1024 + x) * 4;
            layers[i][index..index + 4].copy_from_slice(&rgba);
        }
        let views = layers.iter().map(Vec::as_slice).collect::<Vec<_>>();
        let mut image = sutu_native_gpu::import_rgba8_layered(
            41,
            size,
            DocumentProfile::psd8(180)?,
            manifest,
            &views,
            budget,
            32 * 1024 * 1024,
        )?;
        image.head.revision = 11;
        let rect = sutu_native_engine::PixelRect::new([0, 0], [400, 400])?;
        image.manifest.pixel_selection = sutu_native_engine::PixelSelectionState {
            shape: sutu_native_engine::PixelSelection::Rect(rect),
            revision: 10,
        };
        // Inject a valid arbitrary F16 pattern, not one representable by an
        // 8-bit round trip, into the untouched active layer.
        let key = sutu_native_engine::LayerTileKey {
            layer: ids[1],
            coord: sutu_native_engine::TileCoord(3, 2),
        };
        let tile = image
            .tiles
            .get_mut(&key)
            .ok_or("missing source active tile")?;
        let offset = (88 * 256 + 32) * 8;
        for (i, bits) in [0x2d55u16, 0x2aab, 0x2866, 0x3501].into_iter().enumerate() {
            tile[offset + 2 * i..offset + 2 * i + 2].copy_from_slice(&bits.to_le_bytes());
        }
        let mut writer = RecoveryWriter::create(&source, budget)?;
        writer.checkpoint(None, &image)?;
        drop(writer);
        let source_bytes = std::fs::read(&source)?;
        let mode = NativePaintMode {
            input: NativeInputBackend::Pointer,
            brush: NativeBrushMode::Round,
        };
        std::fs::write(&occupied, b"external file")?;
        if run_application(
            occupied.clone(),
            true,
            None,
            None,
            Some(StartupSource::Recovery(source.clone(), None)),
            None,
            mode.clone(),
        )
        .is_ok()
            || std::fs::read(&occupied)? != b"external file"
        {
            return Err("Occupied recovery destination was not protected".into());
        }
        run_application(
            target.clone(),
            true,
            None,
            None,
            Some(StartupSource::Recovery(source.clone(), None)),
            None,
            mode,
        )?;
        let next = read_recovery(&target, budget)?.ok_or("missing reopened recovery image")?;
        if next.head.document == image.head.document
            || next.head.revision != 13
            || next.head.size != image.head.size
            || next.head.profile != image.head.profile
            || next.manifest != image.manifest
            || next.tiles.len() <= image.tiles.len()
        {
            return Err("Independent reopened recovery lost identity, profile, revision, layer manifest or edits".into());
        }
        for (key, bytes) in &image.tiles {
            if next.tiles.get(key) != Some(bytes) {
                return Err("untouched restored tile differs".into());
            }
        }
        if next
            .tiles
            .keys()
            .any(|key| !image.tiles.contains_key(key) && key.layer != ids[1])
        {
            return Err("Recovery editing retargeted a locked or hidden layer".into());
        }
        let edge = sutu_native_engine::TILE_EDGE;
        let mut affected = 0;
        for (key, bytes) in next
            .tiles
            .iter()
            .filter(|(key, _)| !image.tiles.contains_key(key))
        {
            for (i, px) in bytes.as_chunks::<8>().0.iter().enumerate() {
                let p = [
                    key.coord.0 * edge + i as u32 % edge,
                    key.coord.1 * edge + i as u32 / edge,
                ];
                if px.iter().any(|&b| b != 0) {
                    if !rect.contains(p) {
                        return Err("restored selection allowed new pixel outside mask".into());
                    }
                    affected += 1;
                }
            }
        }
        if affected == 0 {
            return Err("recovered selection produced no pixels".into());
        }
        println!("PASS actual SUTR restored selection rev10: {affected} new pixels constrained to hard rectangle, original source untouched");
        if std::fs::read(&source)? != source_bytes
            || read_recovery(&source, budget)?.as_ref() != Some(&image)
        {
            return Err("Original SUTR recovery source changed".into());
        }
        println!("PASS actual recovery Open: source doc41 rev11 retained byte exact; fresh doc{} rev13, {} layers profile180dpi watermark10, {} original exact tiles, {} new active-layer tiles, saved=None",next.head.document,image.manifest.layers.len(),image.tiles.len(),next.tiles.len()-image.tiles.len());
        Ok(())
    })();
    for name in [
        "source.sqlite",
        "source.sqlite-wal",
        "source.sqlite-shm",
        "source.sqlite-journal",
        "new.sqlite",
        "new.sqlite-wal",
        "new.sqlite-shm",
        "new.sqlite-journal",
        "occupied.sqlite",
    ] {
        let _ = std::fs::remove_file(dir.join(name));
    }
    let _ = std::fs::remove_dir(&dir);
    result
}
