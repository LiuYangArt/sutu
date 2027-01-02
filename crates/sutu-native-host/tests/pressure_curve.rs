use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
use sutu_native_engine::{
    brush::{BrushRecipe, PressureLut, RoundBrushSettings},
    rasterize_cpu, CanvasSize, Complete, Engine, Limits, TileData,
};
use sutu_native_host::{
    CanvasCommand, HostSession, PanelAction, PanelReply, PanelRequest, Viewport,
};
use sutu_native_protocol::{PanelError, PanelUpdate};

fn recipe() -> BrushRecipe {
    BrushRecipe::round_v1(
        RoundBrushSettings {
            size_px: 48.,
            pressure_size: true,
            pressure_flow: true,
            pressure_opacity: true,
            ..Default::default()
        },
        PressureLut::linear(),
    )
    .unwrap()
}
fn event(seq: u64, stroke: u64, phase: Phase, x: f32, y: f32, p: f32) -> NativeTabletEventV3 {
    NativeTabletEventV3 {
        seq,
        stroke_id: stroke,
        pointer_id: 1,
        device_id: "global-pressure-fixture".into(),
        source: Backend::WinTab,
        phase,
        x_px: x,
        y_px: y,
        pressure_0_1: p,
        raw_pressure: None,
        raw_pressure_max: None,
        tilt_x_deg: 0.,
        tilt_y_deg: 0.,
        rotation_deg: 0.,
        host_time_us: seq * 1000,
        device_time_us: None,
        driver_time_us: None,
        debug_coords: None,
    }
}
fn view() -> Viewport {
    Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    }
}
fn req<T: TileData>(h: &mut HostSession<T>, id: u64, action: PanelAction) -> PanelReply {
    let s = h.state();
    h.panel(PanelRequest {
        panel_lease: s.panel_lease,
        document: s.document,
        request_id: id,
        action,
    })
}
fn open<T: TileData>(h: &mut HostSession<T>, id: u64) {
    let config = h.state().config_revision;
    assert!(matches!(
        req(
            h,
            id,
            PanelAction::BeginPressureCurve {
                expected_config_revision: config
            }
        ),
        PanelReply::Accepted { .. }
    ));
}
fn finish<T: TileData>(
    h: &mut HostSession<T>,
    id: u64,
    points: Option<Vec<[u8; 2]>>,
) -> PanelReply {
    let s = h.state();
    req(
        h,
        id,
        PanelAction::FinishPressureCurve {
            session: s.pressure_curve.unwrap().session,
            expected_config_revision: s.config_revision,
            points,
        },
    )
}
#[test]
fn old_typescript_pressure_float32_luts_match_every_bit() {
    // Direct TS buildPressureCurveLut(..., 1025) on the old normalized preset
    // and custom points. FNV-1a of each little-endian Float32 sample.
    for (points, hash) in [
        (vec![[0, 0], [255, 255]], 0x6fb89da6u32),
        (vec![[0, 0], [128, 184], [255, 255]], 0xd93bd25e),
        (vec![[0, 0], [128, 71], [255, 255]], 0x9a0a8b90),
        (vec![[0, 0], [64, 41], [191, 214], [255, 255]], 0xe4d1e12f),
        (vec![[26, 0], [54, 196], [179, 38], [232, 245]], 0x23492f9e),
    ] {
        let lut = PressureLut::from_curve_points(&points).unwrap();
        let actual = lut
            .samples()
            .iter()
            .flat_map(|v| v.to_le_bytes())
            .fold(2166136261u32, |h, b| {
                (h ^ u32::from(b)).wrapping_mul(16777619)
            });
        assert_eq!(actual, hash, "{points:?}");
    }
    assert!(PressureLut::from_curve_points(&[[1, 2], [1, 3]]).is_err());
}
#[test]
fn global_curve_owner_keeps_history_untouched_and_both_profiles_share_lut() {
    let mut h = HostSession::new_round(
        Engine::new(7, CanvasSize::new(520, 260).unwrap(), Limits::default()),
        Backend::WinTab,
        recipe(),
    );
    h.attach_panel().unwrap();
    open(&mut h, 1);
    let initial = h.state();
    assert!(initial.drawing);
    assert_eq!(
        initial.pressure_curve.unwrap().points,
        vec![[0, 0], [255, 255]]
    );
    assert!(h
        .admit_input(
            h.generation(),
            event(1, 1, Phase::Down, 100., 100., 0.5),
            view()
        )
        .unwrap()
        .is_none());
    assert!(matches!(
        finish(&mut h, 2, Some(vec![[0, 0], [0, 50]])),
        PanelReply::Rejected {
            error: PanelError::Rejected,
            ..
        }
    ));
    assert!(h.state().pressure_curve.is_some());
    let curve = vec![[0, 0], [128, 184], [255, 255]];
    assert!(matches!(
        finish(&mut h, 3, Some(curve.clone())),
        PanelReply::Accepted { .. }
    ));
    assert!(h.state().pressure_curve.is_none());
    assert!(h
        .admit_input(
            h.generation(),
            event(2, 1, Phase::Up, 100., 100., 0.),
            view()
        )
        .unwrap()
        .is_none());
    assert_eq!(h.state().doc_revision, 0);
    assert_eq!(h.state().undo, 0);
    let lut = PressureLut::from_curve_points(&curve).unwrap();
    for (cmd, stroke) in [(CanvasCommand::Brush, 2), (CanvasCommand::Eraser, 3)] {
        h.local_command(cmd).unwrap();
        let seq = stroke * 2 - 1;
        h.admit_input(
            h.generation(),
            event(seq, stroke, Phase::Down, 250., 125., 0.5),
            view(),
        )
        .unwrap();
        h.admit_input(
            h.generation(),
            event(seq + 1, stroke, Phase::Up, 250., 125., 0.),
            view(),
        )
        .unwrap();
        let job = h.dispatch_next().unwrap().unwrap();
        assert_eq!(
            job.stroke()
                .unwrap()
                .round()
                .unwrap()
                .recipe()
                .pressure_lut(),
            &lut
        );
        assert!(matches!(
            h.complete_job(job.ticket(), rasterize_cpu(&job)),
            Ok(Complete::Published(_))
        ));
    }
    let prior = h.state();
    open(&mut h, 4);
    assert_eq!(h.state().pressure_curve.unwrap().points, curve);
    assert!(matches!(
        finish(&mut h, 5, None),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(h.state().doc_revision, prior.doc_revision);
    assert_eq!(h.state().undo, prior.undo);
    open(&mut h, 6);
    let old = h.state();
    h.attach_panel().unwrap();
    assert!(h.state().pressure_curve.is_none());
    assert!(matches!(
        h.panel(PanelRequest {
            panel_lease: old.panel_lease,
            document: old.document,
            request_id: 7,
            action: PanelAction::FinishPressureCurve {
                session: old.pressure_curve.unwrap().session,
                expected_config_revision: old.config_revision,
                points: Some(vec![[0, 0], [255, 255]])
            }
        }),
        PanelReply::Rejected {
            error: PanelError::StalePanel,
            ..
        }
    ));
    open(&mut h, 1);
    assert_eq!(h.state().pressure_curve.unwrap().points, curve);
}
#[test]
fn maximal_pressure_editor_with_layer_page_fits_original_frame() {
    let mut h = HostSession::new_round(
        Engine::new(7, CanvasSize::new(520, 260).unwrap(), Limits::default()),
        Backend::WinTab,
        recipe(),
    );
    h.attach_panel().unwrap();
    open(&mut h, 1);
    let mut s = h.state();
    let pc = s.pressure_curve.as_mut().unwrap();
    pc.session = u64::MAX;
    pc.points = (0..32).map(|i| [224 + i, 255]).collect();
    s.layer_rows = std::sync::Arc::new(
        (0..8)
            .map(|_| sutu_native_protocol::PanelLayer {
                blend: sutu_native_protocol::PanelBlendMode::Luminosity,
                id: u64::MAX,
                display_name: "\\\"".repeat(30),
                opacity: 255,
                visible: true,
                locked: false,
            })
            .collect(),
    );
    s.document = u64::MAX;
    s.panel_lease = u64::MAX;
    s.doc_revision = u64::MAX;
    s.config_revision = u64::MAX;
    s.layer_view_revision = u64::MAX;
    s.pixel_selection_revision = u64::MAX;
    s.active_layer = u64::MAX;
    s.layer_count = 256;
    s.layer_page_start = 248;
    s.undo = 32;
    s.redo = 32;
    s.has_pixel_selection = true;
    s.can_delete_selection = true;
    let update = PanelUpdate::Reply {
        request_id: u64::MAX,
        reply: PanelReply::Rejected {
            error: PanelError::RevisionConflict,
            state: s,
        },
    };
    let mut bytes = vec![];
    sutu_native_protocol::write_frame(&mut bytes, &update).unwrap();
    assert_eq!(
        sutu_native_protocol::read_frame::<PanelUpdate>(&mut std::io::Cursor::new(&bytes)).unwrap(),
        Some(update)
    );
    println!(
        "PASS 32 point global pressure modal + eight long layer rows {} wire bytes",
        bytes.len() - 1
    );
}
#[cfg(all(windows, feature = "gpu-runtime"))]
#[test]
#[ignore = "actual GPU, synthetic samples only"]
fn actual_global_pressure_curve_controls_gpu_and_cpu_strokes() {
    use sutu_native_gpu::{GpuTile, GpuWorker};
    let worker = GpuWorker::start().unwrap();
    let size = CanvasSize::new(520, 260).unwrap();
    let mut g = HostSession::new_round(
        Engine::<GpuTile>::new_with_tiles(7, size, Limits::default()),
        Backend::WinTab,
        recipe(),
    );
    let mut c = HostSession::new_round(
        Engine::new(7, size, Limits::default()),
        Backend::WinTab,
        recipe(),
    );
    g.attach_panel().unwrap();
    c.attach_panel().unwrap();
    let mut centers = vec![];
    for (i, curve) in [
        vec![[0, 0], [128, 71], [255, 255]],
        vec![[0, 0], [128, 184], [255, 255]],
    ]
    .into_iter()
    .enumerate()
    {
        let id = (i as u64) * 2 + 1;
        open(&mut g, id);
        open(&mut c, id);
        assert!(matches!(
            finish(&mut g, id + 1, Some(curve.clone())),
            PanelReply::Accepted { .. }
        ));
        assert!(matches!(
            finish(&mut c, id + 1, Some(curve)),
            PanelReply::Accepted { .. }
        ));
        let x = 140. + i as f32 * 180.;
        let seq = (i as u64) * 2 + 1;
        for (n, phase, p) in [(0, Phase::Down, 0.5), (1, Phase::Up, 0.)] {
            let e = event(seq + n, i as u64 + 1, phase, x, 125., p);
            assert_eq!(
                g.admit_input(g.generation(), e.clone(), view()).unwrap(),
                c.admit_input(c.generation(), e, view()).unwrap()
            );
        }
        let job = g.dispatch_next().unwrap().unwrap();
        worker.dispatch(job).unwrap();
        let job = c.dispatch_next().unwrap().unwrap();
        let expected = c.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
        loop {
            if let Some(done) = worker.poll().unwrap() {
                assert_eq!(g.complete_job(done.ticket, done.result).unwrap(), expected);
                break;
            }
            assert!(std::time::Instant::now() < deadline);
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        centers.push(x as usize);
    }
    let gpu = worker.readback_for_validation(g.snapshot()).unwrap();
    let cpu = c.snapshot().rgba8(gpu.len()).unwrap();
    let alpha = gpu
        .as_chunks::<4>()
        .0
        .iter()
        .zip(cpu.as_chunks::<4>().0.iter())
        .map(|(a, b)| a[3].abs_diff(b[3]))
        .max()
        .unwrap();
    assert!(alpha <= 1);
    let a = gpu[(125 * 520 + centers[0]) * 4 + 3];
    let b = gpu[(125 * 520 + centers[1]) * 4 + 3];
    assert!(
        a > 0 && b > a,
        "pressure response must change GPU output: {a}, {b}"
    );
    println!("PASS actual GPU global pressure Hard vs Soft: center alpha {a}/{b}, all {} pixels CPU/GPU alpha delta <= {alpha}",gpu.len()/4);
}
