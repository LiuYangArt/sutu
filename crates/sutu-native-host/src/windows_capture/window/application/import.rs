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
}
pub(super) fn prepare(path: PathBuf, ctx: &Context, events: &Receiver<Event>) -> Result<Loaded> {
    super::startup::read_on_worker("PSD", ctx, events, move || {
        use sutu_native_engine::{LayerId, LayerInfo, LayerManifest};
        let opened = open_native_raster_psd(&path, 128 * 1024 * 1024, 128 * 1024 * 1024)?;
        let infos = opened
            .layers
            .iter()
            .enumerate()
            .map(|(i, v)| {
                Ok(LayerInfo {
                    blend: sutu_native_engine::LayerBlend::Normal,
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
            RecoveryBudget::default(),
            128 * 1024 * 1024,
        )?;
        Ok(Loaded {
            meta: OpenedMeta {
                source: opened.source,
            },
            image,
        })
    })
}
