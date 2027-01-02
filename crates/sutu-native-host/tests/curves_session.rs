use sutu_input::types::InputSourceV3 as Backend;
use sutu_native_engine::*;
use sutu_native_host::HostSession;
use sutu_native_protocol::{CurvePoints, PanelAction, PanelError, PanelReply, PanelRequest};
fn pts() -> CurvePoints {
    let mut p = std::array::from_fn(|_| vec![[0, 0], [255, 255]]);
    p[0].insert(1, [50, 172]);
    p
}
#[test]
fn curves_session_preview_cancel_commit_and_lease_are_versioned() {
    let size = CanvasSize::new(40, 40).unwrap();
    let image = [120u8, 80, 60, 200].repeat(1600);
    let root = Snapshot::from_rgba8(5, size, &image, 4).unwrap();
    let e = Engine::from_recovered_root(root, Limits::default()).unwrap();
    let mut h = HostSession::new(e, Backend::WinTab);
    let lease = h.attach_panel().unwrap().panel_lease;
    let request = |i, action| PanelRequest {
        document: 5,
        panel_lease: lease,
        request_id: i,
        action,
    };
    let begin = PanelAction::BeginCurves {
        expected_doc_revision: 0,
        layer: 1,
    };
    assert!(matches!(
        h.panel(request(1, begin.clone())),
        PanelReply::Accepted { .. }
    ));
    let first = h.state().curves.unwrap();
    assert!(h.preview_work().unwrap().is_none());
    assert!(matches!(
        h.panel(request(
            2,
            PanelAction::UpdateCurves {
                session: first.session,
                expected_sequence: 0,
                points: pts(),
                preview: true
            }
        )),
        PanelReply::Accepted { .. }
    ));
    let key = h.preview_key().unwrap();
    assert_eq!(key.domain, PreviewDomain::Curves);
    assert!(h.preview_work().unwrap().unwrap().curves().is_some());
    h.fence().unwrap(); // panel focus and geometry fences must not retire its own valid curve session.
    assert_eq!(h.state().curves.unwrap().session, first.session);
    assert!(!h.admits_preview(key));
    assert!(h.preview_key().is_some());
    assert_eq!(h.state().doc_revision, 0);
    assert_eq!(h.state().undo, 0);
    assert!(matches!(
        h.panel(request(
            3,
            PanelAction::UpdateCurves {
                session: first.session,
                expected_sequence: 1,
                points: pts(),
                preview: false
            }
        )),
        PanelReply::Accepted { .. }
    ));
    assert!(!h.admits_preview(key));
    assert!(h.preview_key().is_none());
    assert!(matches!(
        h.panel(request(
            4,
            PanelAction::FinishCurves {
                session: first.session,
                expected_sequence: 2,
                apply: false
            }
        )),
        PanelReply::Accepted { .. }
    ));
    assert_eq!(h.snapshot().rgba8(6400).unwrap(), image);
    assert!(matches!(
        h.panel(request(5, begin)),
        PanelReply::Accepted { .. }
    ));
    let second = h.state().curves.unwrap();
    assert_ne!(first.session, second.session);
    assert!(matches!(
        h.panel(request(
            6,
            PanelAction::FinishCurves {
                session: first.session,
                expected_sequence: 0,
                apply: true
            }
        )),
        PanelReply::Rejected {
            error: PanelError::RevisionConflict,
            ..
        }
    ));
    assert!(matches!(
        h.panel(request(
            7,
            PanelAction::UpdateCurves {
                session: second.session,
                expected_sequence: 0,
                points: pts(),
                preview: true
            }
        )),
        PanelReply::Accepted { .. }
    ));
    assert!(matches!(
        h.panel(request(
            8,
            PanelAction::FinishCurves {
                session: second.session,
                expected_sequence: 1,
                apply: true
            }
        )),
        PanelReply::Accepted { .. }
    ));
    assert!(h.state().curves.is_none());
    assert!(!h.admits_preview(key));
    let job = h.dispatch_next().unwrap().unwrap();
    let result = rasterize_cpu(&job);
    assert_eq!(
        h.complete_job(job.ticket(), result).unwrap(),
        Complete::Published(1)
    );
    assert_eq!(h.state().undo, 1);
    assert_eq!(h.snapshot().pixel(2, 2).unwrap()[3], 200);
    assert_ne!(h.snapshot().rgba8(6400).unwrap(), image);
    let newlease = h.attach_panel().unwrap().panel_lease;
    assert!(matches!(
        h.panel(PanelRequest {
            document: 5,
            panel_lease: newlease,
            request_id: 1,
            action: PanelAction::BeginCurves {
                expected_doc_revision: 1,
                layer: 1
            }
        }),
        PanelReply::Accepted { .. }
    ));
    assert!(h.state().curves.is_some());
    h.attach_panel().unwrap();
    assert!(h.state().curves.is_none());
}
