use sutu_native_host::{CanvasGeometry, CanvasPlacement, GeometryError};

fn fixture() -> CanvasGeometry {
    CanvasGeometry::new(
        7,
        CanvasPlacement {
            screen_origin: [-1400., -200.],
            physical_extent: [900, 600],
            document_origin: [35.5, 88.25],
            logical_zoom: 2.,
            dpi_scale: 1.5,
        },
    )
    .unwrap()
}
fn anchor_doc(g: CanvasGeometry, screen: [f32; 2]) -> [f32; 2] {
    let v = g.input_viewport();
    [
        (screen[0] - v.physical_origin_x) / v.physical_per_document_pixel,
        (screen[1] - v.physical_origin_y) / v.physical_per_document_pixel,
    ]
}
#[test]
fn wheel_preserves_anchor_and_gpu_inverse_across_negative_screen_origin() {
    let a = fixture();
    let screen = [-1103., 57.];
    let doc = anchor_doc(a, screen);
    let b = a.wheel_zoom(screen, 120).unwrap();
    assert_eq!(b.revision(), 8);
    assert!((b.placement().logical_zoom - 2.4).abs() < 1e-6);
    for i in 0..2 {
        assert!((anchor_doc(b, screen)[i] - doc[i]).abs() < 1e-4);
        let (_, origin, scale) = b.render_parameters();
        let local = (doc[i] - origin[i]) * scale;
        assert!((local - (screen[i] - b.placement().screen_origin[i])).abs() < 1e-3);
    }
    let c = a
        .wheel_zoom(screen, 60)
        .unwrap()
        .wheel_zoom(screen, 60)
        .unwrap();
    assert!((c.placement().logical_zoom - b.placement().logical_zoom).abs() < 1e-6);
    assert!((anchor_doc(c, screen)[0] - doc[0]).abs() < 1e-4);
    let d = b.wheel_zoom(screen, -120).unwrap();
    assert!((d.placement().logical_zoom - 2.).abs() < 1e-6);
    for i in 0..2 {
        assert!((d.placement().document_origin[i] - a.placement().document_origin[i]).abs() < 1e-4);
    }
}

#[test]
fn camera_clamps_zoom_and_window_resize_preserves_view_without_revision_on_noop() {
    let a = fixture();
    let point = [-1200., 0.];
    assert_eq!(a.wheel_zoom(point, 0).unwrap(), a);
    assert_eq!(a.wheel_zoom([0., 0.], 120).unwrap(), a);
    assert_eq!(
        a.wheel_zoom([f32::NAN, 0.], 120),
        Err(GeometryError::InvalidTransform)
    );
    let max = a.wheel_zoom(point, i16::MAX).unwrap();
    assert_eq!(max.placement().logical_zoom, 32.);
    assert_eq!(max.wheel_zoom(point, 120).unwrap(), max);
    let min = a.wheel_zoom(point, i16::MIN).unwrap();
    assert_eq!(min.placement().logical_zoom, 0.1);
    assert_eq!(min.wheel_zoom(point, -120).unwrap(), min);
    let window = CanvasPlacement {
        screen_origin: [-1200., 20.],
        physical_extent: [600, 410],
        document_origin: [0.; 2],
        logical_zoom: 1.,
        dpi_scale: 2.,
    };
    let moved = max.update_window(window).unwrap();
    assert_eq!(
        moved.placement().document_origin,
        max.placement().document_origin
    );
    assert_eq!(moved.placement().logical_zoom, max.placement().logical_zoom);
    assert_eq!(moved.placement().physical_extent, window.physical_extent);
    assert_eq!(moved.update_window(window).unwrap(), moved);
    let high = moved
        .update_window(CanvasPlacement {
            dpi_scale: 5.,
            ..window
        })
        .unwrap();
    assert_eq!(high.physical_scale(), 128.);
    assert_eq!(
        high.placement().document_origin,
        moved.placement().document_origin
    );
}

#[cfg(windows)]
mod capture {
    use super::*;
    use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3, NativeTabletEventV3};
    use sutu_native_engine::{rasterize_cpu, CanvasSize, Complete, Engine, Limits};
    use sutu_native_host::{windows_capture::PointerOwner, CanvasCommand, HostSession, PanelError};
    fn point(seq: u64, stroke: u64, phase: Phase, x: f32, y: f32) -> NativeTabletEventV3 {
        NativeTabletEventV3 {
            seq,
            stroke_id: stroke,
            pointer_id: 2,
            device_id: "pan-proof".into(),
            source: InputSourceV3::WinTab,
            phase,
            x_px: x,
            y_px: y,
            pressure_0_1: if phase == Phase::Up { 0. } else { 1. },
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
    fn host_geometry() -> (HostSession, CanvasGeometry, PointerOwner) {
        let h = HostSession::new(
            Engine::new(7, CanvasSize::new(520, 260).unwrap(), Limits::default()),
            InputSourceV3::WinTab,
        );
        let g = CanvasGeometry::new(
            1,
            CanvasPlacement {
                screen_origin: [0.; 2],
                physical_extent: [1000, 500],
                document_origin: [0.; 2],
                logical_zoom: 2.,
                dpi_scale: 1.,
            },
        )
        .unwrap();
        (h, g, PointerOwner::default())
    }
    #[test]
    fn space_pan_releases_to_fresh_paint_down_in_same_wintab_batch() {
        use Phase::*;
        let (mut h, mut g, mut owner) = host_geometry();
        h.set_pan_modifier(true);
        owner
            .accept_wintab(
                &mut h,
                0,
                vec![point(1, 1, Down, 100., 100.), point(2, 1, Move, 122., 118.)],
                &mut g,
            )
            .unwrap();
        assert!(h.pan_active());
        assert_eq!(g.placement().document_origin, [-11., -9.]);
        assert_eq!(h.state().doc_revision, 0);
        assert!(h.preview_work().unwrap().is_none());
        assert_eq!(
            h.local_command(CanvasCommand::Rectangle),
            Err(PanelError::Busy)
        );
        // Space releases during the pan: Up must still pan, and a new Down
        // in the same native packet batch must already use the new camera.
        h.set_pan_modifier(false);
        owner
            .accept_wintab(
                &mut h,
                0,
                vec![
                    point(3, 1, Up, 140., 120.),
                    point(4, 2, Down, 140., 120.),
                    point(5, 2, Up, 140., 120.),
                ],
                &mut g,
            )
            .unwrap();
        assert!(!h.pan_active());
        assert_eq!(g.placement().document_origin, [-20., -10.]);
        let job = h.dispatch_next().unwrap().unwrap();
        assert_eq!(
            h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
            Complete::Published(1)
        );
        assert!(h.snapshot().pixel(50, 50).unwrap()[3] > 0);
        assert_eq!(h.snapshot().pixel(70, 60).unwrap(), [0; 4]);
        assert_eq!(h.state().undo, 1);
    }
    #[test]
    fn modifier_does_not_retarget_held_stroke_and_fence_retires_pan_tail() {
        use Phase::*;
        let (mut h, mut g, mut owner) = host_geometry();
        owner
            .accept_wintab(&mut h, 0, vec![point(1, 1, Down, 100., 100.)], &mut g)
            .unwrap();
        let baseline = g;
        h.set_pan_modifier(true);
        owner
            .accept_wintab(
                &mut h,
                0,
                vec![point(2, 1, Move, 120., 100.), point(3, 1, Up, 120., 100.)],
                &mut g,
            )
            .unwrap();
        assert_eq!(g, baseline);
        let job = h.dispatch_next().unwrap().unwrap();
        assert_eq!(
            h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
            Complete::Published(1)
        );
        owner
            .accept_wintab(
                &mut h,
                0,
                vec![point(4, 2, Down, 100., 100.), point(5, 2, Move, 120., 110.)],
                &mut g,
            )
            .unwrap();
        let moved = g;
        assert!(h.pan_active());
        assert_eq!(h.state().doc_revision, 1);
        owner.fence_to(&mut h, 1).unwrap();
        assert!(!h.pan_active());
        assert_eq!(
            owner
                .accept_wintab(&mut h, 0, vec![point(6, 2, Up, 140., 120.)], &mut g)
                .unwrap(),
            0
        );
        assert_eq!(g, moved);
        assert_eq!(h.state().doc_revision, 1);
        // No stale modifier after fence; fresh contact paints on panned view.
        owner
            .accept_wintab(
                &mut h,
                1,
                vec![point(7, 3, Down, 200., 180.), point(8, 3, Up, 200., 180.)],
                &mut g,
            )
            .unwrap();
        let job = h.dispatch_next().unwrap().unwrap();
        assert_eq!(
            h.complete_job(job.ticket(), rasterize_cpu(&job)).unwrap(),
            Complete::Published(2)
        );
        assert_eq!(g, moved);
    }
}

#[test]
fn untitled_initial_view_shows_all_document_edges_and_round_trips_coordinates() {
    let size = sutu_native_engine::CanvasSize::new(1024, 768).unwrap();
    let g = fixture().fit_document(size).unwrap();
    let (extent, origin, scale) = g.render_parameters();
    let dims = [1024., 768.];
    for i in 0..2 {
        let start = -origin[i] * scale;
        let end = (dims[i] - origin[i]) * scale;
        assert!(start >= 35.9 && end <= extent[i] as f32 - 35.9);
        assert!((start - (extent[i] as f32 - end)).abs() < 0.001);
    }
    let screen = std::array::from_fn(|i| {
        g.placement().screen_origin[i] + (dims[i] * 0.5 - origin[i]) * scale
    });
    let mapped = anchor_doc(g, screen);
    assert!((mapped[0] - 512.).abs() < 0.001 && (mapped[1] - 384.).abs() < 0.001);
}
