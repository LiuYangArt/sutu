use sutu_native_engine::*;

fn brush(color: [u8; 4]) -> Stroke {
    Stroke {
        points: vec![Point {
            x: 12,
            y: 12,
            pressure: u16::MAX,
        }],
        diameter: 4,
        color,
    }
}
fn publish(e: &mut Engine, id: RequestId, color: [u8; 4]) -> Complete {
    e.submit(id, e.snapshot().revision(), Source::Human, brush(color))
        .unwrap();
    let job = e.job(id).unwrap();
    assert_eq!(job.ticket().layer(), e.snapshot().layer_id());
    e.complete(job.ticket(), rasterize_cpu(&job))
}
fn pixel(root: &Snapshot, layer: LayerId) -> [u8; 4] {
    root.for_layer(layer).unwrap().pixel(12, 12).unwrap()
}
const RED: [u8; 4] = [255, 0, 0, 255];
const BLUE: [u8; 4] = [0, 0, 255, 255];

#[test]
fn whole_root_history_keeps_distinct_tiles_and_target_identity() {
    let mut e = Engine::new(7, CanvasSize::new(32, 32).unwrap(), Limits::default());
    assert_eq!(publish(&mut e, 1, RED), Complete::Published(1));
    let base = e.snapshot();
    let top = e.add_raster_layer("Top".into()).unwrap();
    assert_eq!(e.snapshot().layer_id(), top);
    assert_eq!(e.snapshot().revision(), 2);
    e.submit(2, 2, Source::Human, brush(BLUE)).unwrap();
    let job = e.job(2).unwrap();
    assert_eq!(job.ticket().layer(), top);
    assert_eq!(e.select_layer(LayerId::BASE), Err(EngineError::Busy));
    assert_eq!(e.add_raster_layer("Busy".into()), Err(EngineError::Busy));
    assert_eq!(
        e.complete(job.ticket(), rasterize_cpu(&job)),
        Complete::Published(3)
    );
    let both = e.snapshot();
    assert_eq!(
        both.layer_info().map(|v| v.id).collect::<Vec<_>>(),
        [LayerId::BASE, top]
    );
    assert_eq!(both.total_tile_count(), 2);
    assert_eq!(both.tile_count(), 1);
    assert_eq!(pixel(&both, LayerId::BASE), RED);
    assert_eq!(pixel(&both, top), BLUE);
    assert_eq!(base.layer_count(), 1);
    assert_eq!(pixel(&base, LayerId::BASE), RED);
    assert_eq!(
        both.rgba8(4096),
        Err(EngineError::UnsupportedLayeredDocument)
    );
    assert_eq!(both.layer_rgba8(4096).unwrap().len(), 4096);
    e.request_save(99).unwrap();
    let SaveResult::Ready(saved) = e.release_save(99).unwrap() else {
        panic!("not pinned")
    };
    e.select_layer(LayerId::BASE).unwrap();
    assert_eq!(e.snapshot().revision(), 3);
    assert_eq!(e.history_depth(), (3, 0));
    assert_eq!(
        e.submit(2, 2, Source::Human, brush(BLUE)),
        Err(EngineError::IdReused)
    );
    e.undo().unwrap();
    assert_eq!(pixel(&e.snapshot(), LayerId::BASE), RED);
    assert_eq!(pixel(&e.snapshot(), top), [0; 4]);
    e.undo().unwrap();
    assert_eq!(e.snapshot().layer_count(), 1);
    assert_eq!(e.select_layer(top), Err(EngineError::InvalidLayer));
    e.redo().unwrap();
    e.redo().unwrap();
    assert_eq!(pixel(&e.snapshot(), top), BLUE);
    assert_eq!(pixel(&saved, top), BLUE);
    assert_eq!(saved.revision(), 3);
    e.undo().unwrap();
    e.undo().unwrap();
    let another = e.add_raster_layer("New".into()).unwrap();
    assert_ne!(top, another);
    assert_eq!(e.redo(), Err(EngineError::NoHistory));
}

#[test]
fn total_tile_budget_and_stale_preview_are_document_scoped() {
    let limits = Limits {
        max_tiles: 1,
        ..Limits::default()
    };
    let mut e = Engine::new(8, CanvasSize::new(32, 32).unwrap(), limits);
    assert_eq!(publish(&mut e, 1, RED), Complete::Published(1));
    let top = e.add_raster_layer("Top".into()).unwrap();
    let current = e.snapshot();
    let key = PreviewKey {
        domain: sutu_native_engine::PreviewDomain::Paint,
        document: 8,
        revision: current.revision(),
        layer: top,
        generation: 1,
        pending: None,
        active: true,
        stroke: 2,
        stroke_start: 0,
        sequence: 1,
    };
    assert!(e.preview(key, Some(brush(BLUE))).is_ok());
    e.select_layer(LayerId::BASE).unwrap();
    assert!(matches!(
        e.preview(key, Some(brush(BLUE))),
        Err(EngineError::RevisionConflict)
    ));
    e.select_layer(top).unwrap();
    assert_eq!(
        publish(&mut e, 2, BLUE),
        Complete::Failed(EngineError::BudgetExceeded)
    );
    assert_eq!(e.snapshot().revision(), 2);
    assert_eq!(e.snapshot().total_tile_count(), 1);
    assert_eq!(pixel(&e.snapshot(), LayerId::BASE), RED);
    assert_eq!(pixel(&e.snapshot(), top), [0; 4]);
}

#[test]
fn ordered_layer_metadata_composite_and_history() {
    let mut e = Engine::new(9, CanvasSize::new(32, 32).unwrap(), Limits::default());
    assert_eq!(publish(&mut e, 1, RED), Complete::Published(1));
    let top = e.add_raster_layer("Top".into()).unwrap();
    assert_eq!(publish(&mut e, 2, BLUE), Complete::Published(3));
    let composite_pixel = |r: &Snapshot| {
        let pixels = r.composite_rgba8(4096, 2048).unwrap();
        let i = (12 * 32 + 12) * 4;
        <[u8; 4]>::try_from(&pixels[i..i + 4]).unwrap()
    };
    assert_eq!(composite_pixel(&e.snapshot()), BLUE);
    assert_eq!(
        e.snapshot().composite_rgba8(4096, 2047),
        Err(EngineError::BudgetExceeded)
    );
    assert_eq!(
        e.snapshot().composite_rgba8(4095, 2048),
        Err(EngineError::BudgetExceeded)
    );
    assert_eq!(
        e.edit_layer(2, top, LayerEdit::Opacity(128)),
        Err(EngineError::RevisionConflict)
    );
    assert!(e.edit_layer(3, top, LayerEdit::Opacity(128)).unwrap());
    let mixed = e.snapshot();
    assert_eq!(composite_pixel(&mixed), [127, 0, 128, 255]);
    assert_eq!(pixel(&mixed, top), BLUE); // opacity never rewrites tile bytes
    assert!(!e.edit_layer(4, top, LayerEdit::Opacity(128)).unwrap());
    assert_eq!(e.snapshot().revision(), 4);
    assert!(e.edit_layer(4, top, LayerEdit::Visible(false)).unwrap());
    assert_eq!(composite_pixel(&e.snapshot()), RED);
    assert_eq!(
        e.submit(3, 5, Source::Human, brush(BLUE)),
        Err(EngineError::LayerNotEditable)
    );
    assert!(e.edit_layer(5, top, LayerEdit::Visible(true)).unwrap());
    assert!(e.edit_layer(6, top, LayerEdit::Locked(true)).unwrap());
    assert_eq!(
        e.submit(3, 7, Source::Human, brush(BLUE)),
        Err(EngineError::LayerNotEditable)
    );
    // A locked target remains visible. Selecting the base is not an edit.
    assert_eq!(composite_pixel(&e.snapshot()), [127, 0, 128, 255]);
    let key = PreviewKey {
        domain: sutu_native_engine::PreviewDomain::Paint,
        document: 9,
        revision: 7,
        layer: top,
        generation: 1,
        pending: None,
        active: true,
        stroke: 3,
        stroke_start: 0,
        sequence: 1,
    };
    assert!(matches!(
        e.preview(key, Some(brush(BLUE))),
        Err(EngineError::LayerNotEditable)
    ));
    assert!(e.edit_layer(7, top, LayerEdit::MoveTo(0)).unwrap());
    assert_eq!(composite_pixel(&e.snapshot()), RED);
    assert!(e
        .edit_layer(8, top, LayerEdit::Rename("Renamed".into()))
        .unwrap());
    assert_eq!(e.snapshot().layer_info().next().unwrap().name, "Renamed");
    assert!(e.edit_layer(9, top, LayerEdit::Delete).unwrap());
    assert_eq!(e.snapshot().layer_count(), 1);
    assert_eq!(e.snapshot().layer_id(), LayerId::BASE);
    assert_eq!(
        e.edit_layer(10, LayerId::BASE, LayerEdit::Delete),
        Err(EngineError::InvalidLayer)
    );
    e.undo().unwrap(); // Restore deleted layer and exact metadata.
    assert_eq!(e.snapshot().layer_info().next().unwrap().name, "Renamed");
    let info = e.snapshot().layer_info().next().unwrap().clone();
    assert!(info.locked && info.visible && info.opacity == 128);
    assert_eq!(pixel(&e.snapshot(), top), BLUE);
    e.undo().unwrap(); // Return original layer name, order stays reversed.
    assert_eq!(e.snapshot().layer_info().next().unwrap().name, "Top");
    e.undo().unwrap(); // Undo move; blend now top blue again.
    assert_eq!(composite_pixel(&e.snapshot()), [127, 0, 128, 255]);
    assert_eq!(composite_pixel(&mixed), [127, 0, 128, 255]);
    assert_eq!(mixed.revision(), 4);
}

#[test]
fn layer_blend_is_versioned_metadata_with_independent_pixels_and_undo() {
    let mut e = Engine::new(9, CanvasSize::new(32, 32).unwrap(), Limits::default());
    assert_eq!(publish(&mut e, 1, RED), Complete::Published(1));
    let top = e.add_raster_layer("Top".into()).unwrap();
    assert_eq!(publish(&mut e, 2, BLUE), Complete::Published(3));
    let normal = e.snapshot();
    let index = (12 * 32 + 12) * 4;
    let composite =
        |root: &Snapshot| root.composite_rgba8(4096, 2048).unwrap()[index..index + 4].to_vec();
    assert_eq!(composite(&normal), BLUE);
    assert!(e
        .edit_layer(3, top, LayerEdit::Blend(LayerBlend::Multiply))
        .unwrap());
    let multiply = e.snapshot();
    assert_eq!(composite(&multiply), [0, 0, 0, 255]);
    assert_eq!(pixel(&multiply, top), BLUE);
    assert_eq!(pixel(&multiply, LayerId::BASE), RED);
    assert_eq!(composite(&normal), BLUE);
    assert!(!e
        .edit_layer(4, top, LayerEdit::Blend(LayerBlend::Multiply))
        .unwrap());
    assert!(e
        .edit_layer(4, top, LayerEdit::Blend(LayerBlend::Screen))
        .unwrap());
    assert_eq!(composite(&e.snapshot()), [255, 0, 255, 255]);
    e.undo().unwrap();
    assert_eq!(
        e.snapshot().manifest().layers[1].blend,
        LayerBlend::Multiply
    );
    assert_eq!(composite(&e.snapshot()), [0, 0, 0, 255]);
    e.redo().unwrap();
    assert_eq!(e.snapshot().manifest().layers[1].blend, LayerBlend::Screen);
    assert_eq!(composite(&e.snapshot()), [255, 0, 255, 255]);
}
