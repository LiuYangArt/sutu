use std::collections::BTreeMap;
use sutu_native_engine::*;

#[derive(Clone, Debug, PartialEq)]
struct DeviceTile(TileCoord, u32);
impl TileData for DeviceTile {
    const DEVICE_OWNED: bool = true;
    fn valid_for(&self, coord: TileCoord) -> bool {
        self.0 == coord
    }
    fn compatible_with(&self, other: &Self) -> bool {
        self.1 == other.1
    }
    fn is_empty(&self) -> bool {
        false
    }
}
fn stroke() -> Stroke {
    Stroke {
        points: vec![Point {
            x: 0,
            y: 0,
            pressure: 65535,
        }],
        diameter: 1,
        color: [1, 2, 3, 255],
    }
}
#[test]
fn device_loss_freezes_writes_and_invalidates_ready_and_waiting_saves() {
    let mut e = Engine::<DeviceTile>::new_with_tiles(
        1,
        CanvasSize::new(300, 300).unwrap(),
        Limits::default(),
    );
    e.submit(1, 0, Source::Human, stroke()).unwrap();
    let job = e.job(1).unwrap();
    let tile = TileCoord(0, 0);
    assert_eq!(
        e.complete(
            job.ticket(),
            Ok(job.candidate(BTreeMap::from([(tile, DeviceTile(tile, 1))])))
        ),
        Complete::Published(1)
    );
    e.request_save(2).unwrap();
    e.submit(3, 1, Source::Human, stroke()).unwrap();
    let pending = e.job(3).unwrap();
    e.request_save(4).unwrap();
    e.device_lost().unwrap();
    assert!(e.requires_recovery());
    assert!(matches!(
        e.save_state(2),
        Some(SaveResult::Failed(EngineError::DeviceLost))
    ));
    assert!(matches!(
        e.save_state(4),
        Some(SaveResult::Failed(EngineError::DeviceLost))
    ));
    assert_eq!(
        e.complete(pending.ticket(), Ok(pending.candidate(BTreeMap::new()))),
        Complete::Stale
    );
    assert_eq!(
        e.submit(5, 1, Source::Human, stroke()),
        Err(EngineError::DeviceLost)
    );
    assert_eq!(e.request_save(6), Err(EngineError::DeviceLost));
    assert_eq!(e.undo(), Err(EngineError::DeviceLost));
    assert_eq!(e.redo(), Err(EngineError::DeviceLost));
    assert_eq!(e.snapshot().revision(), 1);
}
#[test]
fn mismatched_tile_address_is_never_published() {
    let mut e = Engine::<DeviceTile>::new_with_tiles(
        1,
        CanvasSize::new(300, 300).unwrap(),
        Limits::default(),
    );
    e.submit(1, 0, Source::Human, stroke()).unwrap();
    let job = e.job(1).unwrap();
    assert_eq!(
        e.complete(
            job.ticket(),
            Ok(job.candidate(BTreeMap::from([(
                TileCoord(0, 0),
                DeviceTile(TileCoord(1, 1), 0)
            )])))
        ),
        Complete::Failed(EngineError::InvalidCandidate)
    );
    assert_eq!(e.snapshot().revision(), 0);
    assert_eq!(e.history_depth(), (0, 0));
}

#[test]
fn incompatible_device_handles_cannot_be_mixed_in_a_root() {
    let mut e = Engine::<DeviceTile>::new_with_tiles(
        8,
        CanvasSize::new(300, 300).unwrap(),
        Limits::default(),
    );
    e.submit(1, 0, Source::Human, stroke()).unwrap();
    let job = e.job(1).unwrap();
    let a = TileCoord(0, 0);
    assert_eq!(
        e.complete(
            job.ticket(),
            Ok(job.candidate(BTreeMap::from([(a, DeviceTile(a, 1))])))
        ),
        Complete::Published(1)
    );
    e.submit(2, 1, Source::Human, stroke()).unwrap();
    let job = e.job(2).unwrap();
    let b = TileCoord(1, 1);
    assert_eq!(
        e.complete(
            job.ticket(),
            Ok(job.candidate(BTreeMap::from([(b, DeviceTile(b, 2))])))
        ),
        Complete::Failed(EngineError::InvalidCandidate)
    );
    assert_eq!(e.snapshot().tile_count(), 1);
    assert_eq!(e.snapshot().revision(), 1);
}
