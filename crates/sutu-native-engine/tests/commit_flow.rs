use sutu_native_engine::*;

fn engine() -> Engine {
    Engine::new(42, CanvasSize::new(520, 260).unwrap(), Limits::default())
}

fn brush(color: [u8; 4], points: &[(u32, u32)]) -> Stroke {
    Stroke {
        points: points
            .iter()
            .map(|&(x, y)| Point {
                x,
                y,
                pressure: u16::MAX,
            })
            .collect(),
        color,
        diameter: 4,
    }
}

fn publish(engine: &mut Engine, id: RequestId) -> Complete {
    let job = engine.job(id).unwrap();
    let candidate = rasterize_cpu(&job);
    engine.complete(job.ticket(), candidate)
}

#[test]
fn actual_pixels_cross_tiles_and_keep_snapshot() {
    let mut e = engine();
    let before = e.snapshot();
    let stroke = brush([255, 0, 0, 255], &[(250, 128), (267, 128)]);
    assert_eq!(
        e.submit(1, 0, Source::Human, stroke),
        Ok(RequestState::Pending)
    );
    assert_eq!(publish(&mut e, 1), Complete::Published(1));
    assert_eq!(e.snapshot().tile_count(), 2);
    for x in 250..=267 {
        assert_eq!(e.snapshot().pixel(x, 128).unwrap(), [255, 0, 0, 255]);
    }
    assert_eq!(before.pixel(260, 128).unwrap(), [0; 4]);
    let painted = e.snapshot().rgba8(520 * 260 * 4).unwrap();
    e.undo().unwrap();
    assert_eq!(e.snapshot().pixel(260, 128).unwrap(), [0; 4]);
    e.redo().unwrap();
    assert_eq!(e.snapshot().rgba8(520 * 260 * 4).unwrap(), painted);
    assert_eq!(e.snapshot().revision(), 3);
}

#[test]
fn reversed_worker_results_do_not_change_order_or_save_barrier() {
    let mut e = engine();
    let a = brush([255, 0, 0, 255], &[(300, 100)]);
    let b = brush([0, 0, 255, 255], &[(300, 100)]);
    e.submit(1, 0, Source::Human, a).unwrap();
    e.request_save(10).unwrap();
    e.submit(2, 0, Source::Human, b).unwrap();
    let old_b = e.job(2).unwrap();
    assert_eq!(
        e.complete(old_b.ticket(), rasterize_cpu(&old_b)),
        Complete::Recompute
    );
    assert_eq!(e.snapshot().revision(), 0);
    assert_eq!(publish(&mut e, 1), Complete::Published(1));
    assert!(matches!(e.save_state(10), Some(SaveResult::Ready(s)) if s.revision()==1));
    assert_eq!(
        e.complete(old_b.ticket(), rasterize_cpu(&old_b)),
        Complete::Recompute
    );
    assert_eq!(publish(&mut e, 2), Complete::Published(2));
    let Some(SaveResult::Ready(saved)) = e.save_state(10) else {
        panic!("save not ready")
    };
    assert_eq!(saved.pixel(300, 100).unwrap(), [255, 0, 0, 255]);
    assert_eq!(e.snapshot().pixel(300, 100).unwrap(), [0, 0, 255, 255]);
}

#[test]
fn failure_and_cancellation_leave_committed_root_and_fail_save() {
    let mut e = engine();
    let a = brush([255, 0, 0, 255], &[(22, 22)]);
    e.submit(1, 0, Source::Human, a.clone()).unwrap();
    e.request_save(20).unwrap();
    let job = e.job(1).unwrap();
    assert_eq!(
        e.complete(job.ticket(), Err(EngineError::BudgetExceeded)),
        Complete::Failed(EngineError::BudgetExceeded)
    );
    assert!(matches!(
        e.save_state(20),
        Some(SaveResult::Failed(EngineError::PriorEditFailed))
    ));
    assert_eq!(e.snapshot().revision(), 0);
    assert_eq!(
        e.submit(1, 0, Source::Human, a.clone()),
        Ok(RequestState::Failed(EngineError::BudgetExceeded))
    );
    e.submit(2, 0, Source::Human, a).unwrap();
    e.request_save(21).unwrap();
    e.undo().unwrap();
    assert_eq!(
        e.request_state(2),
        Some(RequestState::Failed(EngineError::Cancelled))
    );
    assert!(matches!(
        e.save_state(21),
        Some(SaveResult::Failed(EngineError::Cancelled))
    ));
    assert_eq!(e.history_depth(), (0, 0));
}

#[test]
fn duplicate_stale_and_device_generation_protection() {
    let mut e = engine();
    let a = brush([255, 0, 0, 255], &[(22, 22)]);
    let b = brush([0, 0, 255, 255], &[(22, 22)]);
    e.submit(1, 0, Source::Human, a.clone()).unwrap();
    assert_eq!(
        e.submit(1, 0, Source::Human, a.clone()),
        Ok(RequestState::Pending)
    );
    assert_eq!(
        e.submit(1, 0, Source::Human, b.clone()),
        Err(EngineError::IdReused)
    );
    assert_eq!(
        e.submit(2, 0, Source::External, b.clone()),
        Err(EngineError::Busy)
    );
    assert_eq!(publish(&mut e, 1), Complete::Published(1));
    assert_eq!(
        e.submit(1, 0, Source::Human, a),
        Ok(RequestState::Published(1))
    );
    assert_eq!(
        e.submit(2, 0, Source::External, b.clone()),
        Err(EngineError::RevisionConflict)
    );
    e.submit(2, 1, Source::External, b).unwrap();
    let job = e.job(2).unwrap();
    e.request_save(3).unwrap();
    e.device_lost().unwrap();
    assert_eq!(
        e.complete(job.ticket(), rasterize_cpu(&job)),
        Complete::Stale
    );
    assert_eq!(e.snapshot().pixel(22, 22).unwrap(), [255, 0, 0, 255]);
    assert!(matches!(
        e.save_state(3),
        Some(SaveResult::Failed(EngineError::DeviceLost))
    ));
}

#[test]
fn sparse_budget_and_export_budget_fail_closed() {
    let limits = Limits {
        max_changed_tiles: 1,
        full_document_round_budget: true,
        ..Limits::default()
    };
    let mut e = Engine::new(42, CanvasSize::new(520, 260).unwrap(), limits);
    e.submit(
        1,
        0,
        Source::Human,
        brush([5, 8, 12, 255], &[(255, 128), (257, 128)]),
    )
    .unwrap();
    assert_eq!(
        publish(&mut e, 1),
        Complete::Failed(EngineError::BudgetExceeded)
    );
    assert_eq!(e.snapshot().tile_count(), 0);
    assert_eq!(e.snapshot().rgba8(1), Err(EngineError::BudgetExceeded));
}

#[test]
fn zero_coverage_does_not_publish_or_destroy_redo() {
    let mut e = engine();
    let normal = brush([10, 20, 30, 255], &[(12, 12)]);
    e.submit(1, 0, Source::Human, normal.clone()).unwrap();
    assert_eq!(publish(&mut e, 1), Complete::Published(1));
    e.undo().unwrap();
    assert_eq!(e.history_depth(), (0, 1));
    let mut zero = normal;
    zero.points[0].pressure = 0;
    e.submit(2, 2, Source::Human, zero).unwrap();
    assert_eq!(publish(&mut e, 2), Complete::NoChange(2));
    assert_eq!(e.history_depth(), (0, 1));
    assert_eq!(e.snapshot().revision(), 2);
    e.redo().unwrap();
    assert_eq!(e.snapshot().pixel(12, 12).unwrap(), [10, 20, 30, 255]);
}

#[test]
fn local_owner_retires_terminal_receipts_without_replay_or_lost_pending_and_external() {
    let mut e = Engine::new(
        42,
        CanvasSize::new(520, 260).unwrap(),
        Limits {
            max_requests: 3,
            ..Default::default()
        },
    );
    let stroke = brush([255, 0, 0, 255], &[(20, 20)]);
    e.submit(1, 0, Source::External, stroke.clone()).unwrap();
    assert_eq!(publish(&mut e, 1), Complete::Published(1));
    e.submit_local(2, 1, brush([0, 255, 0, 255], &[(40, 20)]))
        .unwrap();
    assert_eq!(publish(&mut e, 2), Complete::Published(2));
    e.submit_local(3, 2, brush([0, 0, 255, 255], &[(60, 20)]))
        .unwrap();
    let pending = e.job(3).unwrap();
    e.submit_local(4, 2, brush([0, 0, 255, 255], &[(80, 20)]))
        .unwrap();
    assert_eq!(e.request_state(2), None);
    assert_eq!(e.request_state(3), Some(RequestState::Pending));
    assert_eq!(
        e.submit(1, 0, Source::External, stroke.clone()),
        Ok(RequestState::Published(1))
    );
    assert_eq!(
        e.submit_local(2, 2, stroke.clone()),
        Err(EngineError::IdReused)
    );
    assert_eq!(
        e.submit(2, 2, Source::External, stroke),
        Err(EngineError::IdReused)
    );
    assert_eq!(
        e.complete(pending.ticket(), rasterize_cpu(&pending)),
        Complete::Published(3)
    );
    assert_eq!(publish(&mut e, 4), Complete::Published(4));
    let final_pixels = e.snapshot().rgba8(520 * 260 * 4).unwrap();
    assert_eq!(e.history_depth().0, 4);
    e.undo().unwrap();
    e.redo().unwrap();
    assert_eq!(e.snapshot().rgba8(520 * 260 * 4).unwrap(), final_pixels);
}
