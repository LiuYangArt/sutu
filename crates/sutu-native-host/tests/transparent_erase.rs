use sutu_input::types::{InputPhaseV3 as Phase, InputSourceV3 as Backend, NativeTabletEventV3};
use sutu_native_engine::{
    brush::{BrushRecipe, PressureLut, RoundBrushSettings, StrokeComposite},
    CanvasSize, Complete, Engine, Limits,
};
use sutu_native_host::{HostSession, PanelAction, PanelReply, PanelRequest, Viewport};
use sutu_native_protocol::RoundBrushEdit;

fn point(seq: u64, stroke: u64, phase: Phase, x: f32, pressure: f32) -> NativeTabletEventV3 {
    NativeTabletEventV3 {
        seq,
        stroke_id: stroke,
        pointer_id: 3,
        device_id: "synthetic".into(),
        source: Backend::WinTab,
        phase,
        x_px: x,
        y_px: 125.,
        pressure_0_1: pressure,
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
#[test]
fn panel_erase_switch_is_frozen_for_each_stroke_and_history_preserves_color() {
    use Phase::*;
    let recipe = BrushRecipe::round_v1(
        RoundBrushSettings {
            color: [231, 17, 83],
            ..RoundBrushSettings::default()
        },
        PressureLut::linear(),
    )
    .unwrap();
    let mut h = HostSession::new_round(
        Engine::new(7, CanvasSize::new(520, 260).unwrap(), Limits::default()),
        Backend::WinTab,
        recipe,
    );
    let v = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    let lease = h.attach_panel().unwrap().panel_lease;
    let command = |request_id, action| PanelRequest {
        panel_lease: lease,
        request_id,
        document: 7,
        action,
    };
    h.input(0, point(1, 1, Down, 245., 1.), v).unwrap();
    let reply = h.panel(command(
        1,
        PanelAction::EditRoundBrush {
            expected_config_revision: 0,
            edit: RoundBrushEdit::TransparentErase { enabled: true },
        },
    ));
    assert!(matches!(reply, PanelReply::Accepted { .. }));
    assert!(h.state().round_brush.unwrap().transparent_erase);
    h.input(0, point(2, 1, Move, 270., 1.), v).unwrap();
    assert_eq!(
        h.preview_work()
            .unwrap()
            .unwrap()
            .stroke()
            .round()
            .unwrap()
            .recipe()
            .composite(),
        StrokeComposite::Paint
    );
    assert_eq!(
        h.input(0, point(3, 1, Up, 270., 0.), v).unwrap(),
        Some(Complete::Published(1))
    );
    let painted = h.snapshot();
    let old = painted.pixel(255, 125).unwrap();
    assert_eq!(old, [231, 17, 83, 255]);
    assert!(painted.tile_count() >= 2);
    h.input(0, point(4, 2, Down, 245., 0.5), v).unwrap();
    h.input(0, point(5, 2, Move, 270., 0.5), v).unwrap();
    assert_eq!(
        h.preview_work()
            .unwrap()
            .unwrap()
            .stroke()
            .round()
            .unwrap()
            .recipe()
            .composite(),
        StrokeComposite::TransparentErase
    );
    let reply = h.panel(command(
        2,
        PanelAction::EditRoundBrush {
            expected_config_revision: 1,
            edit: RoundBrushEdit::TransparentErase { enabled: false },
        },
    ));
    assert!(matches!(reply, PanelReply::Accepted { .. }));
    assert_eq!(
        h.input(0, point(6, 2, Up, 270., 0.), v).unwrap(),
        Some(Complete::Published(2))
    );
    let erased = h.snapshot();
    let px = erased.pixel(255, 125).unwrap();
    assert_eq!(&px[..3], &old[..3]);
    assert!(px[3] > 0 && px[3] < old[3]);
    assert_eq!(painted.pixel(255, 125).unwrap(), old);
    assert!(matches!(
        h.panel(command(
            3,
            PanelAction::Undo {
                expected_doc_revision: 2
            }
        )),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(h.snapshot().pixel(255, 125).unwrap(), old);
    assert!(matches!(
        h.panel(command(
            4,
            PanelAction::Redo {
                expected_doc_revision: 3
            }
        )),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(h.snapshot().pixel(255, 125).unwrap(), px);
    assert!(matches!(
        h.panel(command(
            5,
            PanelAction::EditRoundBrush {
                expected_config_revision: 2,
                edit: RoundBrushEdit::TransparentErase { enabled: true }
            }
        )),
        PanelReply::Accepted { .. }
    ));
    h.input(0, point(7, 3, Down, 245., 1.), v).unwrap();
    h.input(0, point(8, 3, Move, 270., 1.), v).unwrap();
    let generation = h.fence().unwrap();
    assert!(h.input(0, point(9, 3, Up, 270., 0.), v).unwrap().is_none());
    assert_eq!(h.snapshot().pixel(255, 125).unwrap(), px);
    assert_eq!(h.snapshot().revision(), 4);
    h.input(generation, point(1, 4, Down, 470., 1.), v).unwrap();
    h.input(generation, point(2, 4, Move, 490., 1.), v).unwrap();
    assert_eq!(
        h.input(generation, point(3, 4, Up, 490., 0.), v).unwrap(),
        Some(Complete::NoChange(4))
    );
    assert_eq!(h.snapshot().tile_count(), erased.tile_count());
}
