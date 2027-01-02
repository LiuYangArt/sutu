//! PSD file reads and pixel conversion are not window-thread work.
use super::{Context, Event, PathBuf, Result};
use std::sync::mpsc::Receiver;
use sutu_native_storage::{
    open_native_raster_psd,
    recovery::{RecoveryBudget, RecoveryImage},
    PsdSource,
};
#[derive(Clone)]
pub(super) struct OpenedMeta {
    pub source: PsdSource,
}
pub(super) struct Loaded {
    pub meta: OpenedMeta,
    pub image: RecoveryImage,
    pub capacity: Option<sutu_native_gpu::RecoveryGpuCapacity>,
}
pub(super) fn prepare(path: PathBuf, ctx: &Context, events: &Receiver<Event>) -> Result<Loaded> {
    super::startup::read_on_worker("PSD", ctx, events, move || load(path))
}
fn load(path: PathBuf) -> Result<Loaded> {
    use sutu_native_engine::{LayerId, LayerInfo, LayerManifest};
    let byte_budget = super::native_capacity::psd_io_budget()?;
    let opened = open_native_raster_psd(&path, byte_budget, byte_budget)?;
    let infos = opened
        .layers
        .iter()
        .enumerate()
        .map(|(i, v)| {
            Ok(LayerInfo {
                blend: v.blend,
                id: LayerId::from_raw((i + 1) as u64)?,
                name: v.name.clone(),
                opacity: v.opacity,
                visible: v.visible,
                locked: false,
            })
        })
        .collect::<std::result::Result<Vec<_>, sutu_native_engine::EngineError>>()?;
    let active = infos
        .iter()
        .rev()
        .find(|v| v.visible)
        .or_else(|| infos.last())
        .ok_or("no editable raster layer")?
        .id;
    let manifest = LayerManifest {
        pixel_selection: Default::default(),
        next_layer: infos.len() as u64 + 1,
        active,
        layers: infos,
    };
    let pixels = opened
        .layers
        .iter()
        .map(|v| v.rgba8.as_slice())
        .collect::<Vec<_>>();
    let image = sutu_native_gpu::import_rgba8_layered(
        0,
        opened.size,
        sutu_native_engine::DocumentProfile::psd8(opened.dpi)?,
        manifest,
        &pixels,
        super::native_capacity::import_tile_budget()?,
        byte_budget,
    )?;
    let capacity = super::native_capacity::admit(opened.size, image.tiles.len())?;
    image.validate(capacity.map_or_else(
        RecoveryBudget::default,
        sutu_native_gpu::RecoveryGpuCapacity::recovery_budget,
    ))?;
    Ok(Loaded {
        capacity,
        meta: OpenedMeta {
            source: opened.source,
        },
        image,
    })
}

#[cfg(test)]
mod workflow_proof {
    use super::*;
    use crate::LivePsdCopy;
    use std::{
        collections::BTreeMap,
        time::{Duration, Instant, SystemTime, UNIX_EPOCH},
    };
    use sutu_native_engine::{
        brush::{
            BrushPhase, BrushRecipe, BrushSample, PressureLut, RoundBrushSettings, RoundStroke,
        },
        CanvasSize, Complete, DocumentProfile, Engine, LayerManifest, Source,
    };
    use sutu_native_gpu::{GpuWorker, RecoveryCaptureRequest};
    use sutu_native_storage::recovery::{RecoveryHead, TileEncoding};

    #[test]
    #[ignore = "actual GPU, large cold PSD encode/decode; product workflow acceptance"]
    fn screenshot_size_psd_roundtrip_after_consecutive_wide_strokes() {
        let size = CanvasSize::new(4386, 5397).unwrap();
        let profile = DocumentProfile::psd8(72).unwrap();
        // A constrained real 1GiB resident allocation budget, not the user's
        // entire 5090, exercises the same resource-derived document policy.
        let cap = super::super::native_capacity::interactive_admit(2048, 0).unwrap();
        let mut limits = cap.engine_limits();
        limits.full_document_round_budget = true;
        let blank = super::super::startup::blank_engine(
            Some(sutu_native_protocol::NewPsdSpec {
                width: size.width(),
                height: size.height(),
                dpi: 72,
            }),
            None,
            false,
            limits,
        )
        .unwrap()
        .snapshot();
        assert_eq!(blank.size(), size);
        assert_eq!(blank.total_tile_count(), 0);
        assert_eq!(blank.profile(), profile);
        let capacity = cap;
        let budget = capacity.recovery_budget();
        let mut gpu = GpuWorker::start_restored_with_capacity(
            RecoveryImage {
                head: RecoveryHead {
                    document: 1,
                    revision: 0,
                    size,
                    encoding: TileEncoding::GpuRgba16fPremultiplied,
                    profile,
                },
                manifest: LayerManifest::plain(),
                tiles: BTreeMap::new(),
            },
            7,
            capacity,
        )
        .unwrap();
        let mut doc =
            Engine::from_recovered_root(gpu.take_startup_root().unwrap(), limits).unwrap();
        let recipe = BrushRecipe::round_v1(
            RoundBrushSettings {
                size_px: 1024.,
                hardness: 0.7,
                flow: 0.85,
                color: [25, 63, 180],
                ..Default::default()
            },
            PressureLut::linear(),
        )
        .unwrap();
        for id in 1..=3 {
            if id == 3 {
                doc.add_raster_layer("Second paint".into()).unwrap();
            }
            let samples = (0..424)
                .map(|i| {
                    let t = f64::from(i) / 423.;
                    let y = if id == 2 {
                        5100. - 4800. * t
                    } else {
                        300. + 4700. * t
                    };
                    BrushSample {
                        position: [300. + 3700. * t, y],
                        pressure: if i == 423 { 0. } else { 1. },
                        tilt_deg: [0.; 2],
                        rotation_deg: 0.,
                        time_us: (i as u64 + 1) * 5000,
                        phase: if i == 0 {
                            BrushPhase::Down
                        } else if i == 423 {
                            BrushPhase::Up
                        } else {
                            BrushPhase::Move
                        },
                    }
                })
                .collect();
            let previous = doc.snapshot().revision();
            doc.submit(
                id,
                previous,
                Source::Human,
                RoundStroke::new(recipe.clone(), samples),
            )
            .unwrap();
            let job = doc.next_job().unwrap().unwrap();
            gpu.dispatch(job).unwrap();
            let deadline = Instant::now() + Duration::from_secs(30);
            loop {
                if let Some(result) = gpu.poll().unwrap() {
                    assert_eq!(
                        doc.complete(result.ticket, result.result),
                        Complete::Published(previous + 1)
                    );
                    break;
                }
                assert!(Instant::now() < deadline, "stroke timed out");
                std::thread::sleep(Duration::from_millis(1));
            }
        }
        let root = doc.snapshot();
        assert!(root.total_tile_count() > 256);
        assert_eq!(root.layer_count(), 2);
        let id = gpu.next_capture_id().unwrap();
        gpu.dispatch_capture(RecoveryCaptureRequest {
            id,
            root: root.clone(),
            budget,
        })
        .unwrap();
        let deadline = Instant::now() + Duration::from_secs(60);
        let expected = loop {
            if let Some(c) = gpu.poll_capture().unwrap() {
                break c.result.unwrap();
            }
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(1));
        };
        super::super::native_capacity::admit_psd_save(size, 2).unwrap();
        let io_budget = super::super::native_capacity::psd_io_budget().unwrap();
        let psd_oracle =
            sutu_native_gpu::declared_psd8_layers_rgba8(&expected, budget, io_budget).unwrap();
        let dir = std::env::temp_dir().join(format!(
            "sutu-large-psd-flow-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir(&dir).unwrap();
        let target = dir.join("large.psd");
        struct Scratch(PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = std::fs::remove_file(self.0.join("large.psd"));
                let _ = std::fs::remove_dir(&self.0);
            }
        }
        let _scratch = Scratch(dir);
        let mut files = LivePsdCopy::start(
            budget,
            super::super::native_capacity::MAX_PSD_IO_BYTES,
            || true,
        )
        .unwrap();
        let token = files.request_save_as(root.clone(), target.clone()).unwrap();
        files.refresh(&gpu).unwrap();
        let deadline = Instant::now() + Duration::from_secs(180);
        while files.is_pending() {
            assert!(Instant::now() < deadline, "large PSD save timed out");
            files.poll(&gpu).unwrap();
            files.refresh(&gpu).unwrap();
            std::thread::sleep(Duration::from_millis(1));
        }
        let receipt = files.last_receipt().unwrap();
        assert_eq!(receipt.token, token);
        assert!(receipt.result.is_ok(), "PSD writer: {:?}", receipt.result);
        let loaded = load(target.clone()).unwrap();
        assert_eq!(loaded.image.head.size, size);
        assert_eq!(loaded.image.head.profile, profile);
        let reopened_capacity = loaded.capacity.unwrap();
        let decoded = sutu_native_gpu::declared_psd8_layers_rgba8(
            &loaded.image,
            reopened_capacity.recovery_budget(),
            io_budget,
        )
        .unwrap();
        assert!(decoded == psd_oracle, "reopened PSD RGBA8 or layer metadata mismatch");
        let reopened =
            GpuWorker::start_restored_with_capacity(loaded.image, 9, reopened_capacity).unwrap();
        drop(reopened);
        println!("PASS {}x{} PSD8: three consecutive 1024px strokes, two layers, {} live tiles; exact decoded RGBA8 and new GPU restore; saved bytes={}",size.width(),size.height(),root.total_tile_count(),std::fs::metadata(&target).unwrap().len());
    }
}
