use std::{
    collections::{BTreeMap, BTreeSet},
    sync::Arc,
};
use sutu_native_engine::*;

fn fixture() -> Engine {
    let size = CanvasSize::new(520, 260).unwrap();
    let mut tiles = BTreeMap::new();
    for ty in 0..2 {
        for tx in 0..3 {
            let mut bytes = vec![0; 256 * 256 * 4];
            for y in 0..256u32 {
                for x in 0..256u32 {
                    if size.contains(tx * 256 + x, ty * 256 + y) {
                        let i = ((y * 256 + x) * 4) as usize;
                        bytes[i..i + 4].copy_from_slice(&[43, 57, 89, 201]);
                    }
                }
            }
            tiles.insert(TileCoord(tx, ty), Arc::from(bytes));
        }
    }
    Engine::from_recovered_root(
        Snapshot::from_recovered_cpu_tiles(7, 0, size, tiles, 16).unwrap(),
        Limits::default(),
    )
    .unwrap()
}
#[test]
fn hard_clear_uses_authoritative_rect_and_removes_full_valid_tiles() {
    let mut e = fixture();
    let before = e.snapshot();
    e.request_save(90).unwrap();
    let rect = PixelRect::new([254, 0], [520, 260]).unwrap();
    let plan = plan_clear_rect(&before, rect, Limits::default()).unwrap();
    assert_eq!(plan.len(), 6);
    assert_eq!(plan.iter().filter(|p| p.fully_covered).count(), 4);
    e.submit(1, 0, Source::Human, rect).unwrap();
    assert_eq!(
        e.submit(1, 0, Source::Human, rect),
        Ok(RequestState::Pending)
    );
    assert_eq!(
        e.submit(1, 0, Source::Human, PixelRect::new([0, 0], [1, 1]).unwrap()),
        Err(EngineError::IdReused)
    );
    assert_eq!(e.submit(2, 0, Source::Human, rect), Err(EngineError::Busy));
    let key = PreviewKey {
        domain: sutu_native_engine::PreviewDomain::Paint,
        document: 7,
        revision: 0,
        layer: before.layer_id(),
        generation: 0,
        pending: e.pending_preview_key(),
        active: false,
        stroke: 0,
        stroke_start: 0,
        sequence: 0,
    };
    assert!(matches!(e.preview_paint(key, None), Err(EngineError::Busy)));
    e.request_save(91).unwrap();
    let job = e.next_job().unwrap().unwrap();
    let result = rasterize_cpu(&job).unwrap();
    assert_eq!(result.changed_tile_count(), 6);
    assert_eq!(e.complete(job.ticket(), Ok(result)), Complete::Published(1));
    let after = e.snapshot();
    assert_eq!(after.tile_count(), 2);
    for y in 0..260 {
        for x in 0..520 {
            assert_eq!(
                after.pixel(x, y).unwrap(),
                if x >= 254 {
                    [0; 4]
                } else {
                    before.pixel(x, y).unwrap()
                }
            );
        }
    }
    assert!(
        matches!(e.save_state(90),Some(SaveResult::Ready(root)) if root.tile_count()==6&&root.revision()==0)
    );
    assert!(
        matches!(e.save_state(91),Some(SaveResult::Ready(root)) if root.tile_count()==2&&root.revision()==1)
    );
    e.undo().unwrap();
    assert_eq!(
        e.snapshot().rgba8(520 * 260 * 4).unwrap(),
        before.rgba8(520 * 260 * 4).unwrap()
    );
    e.redo().unwrap();
    assert_eq!(
        e.snapshot().rgba8(520 * 260 * 4).unwrap(),
        after.rgba8(520 * 260 * 4).unwrap()
    );
}
#[test]
fn discrete_clear_rejects_invalid_bounds_budget_overlap_and_preserves_empty_redo() {
    let size = CanvasSize::new(15_000, 15_000).unwrap();
    let mut tiles = BTreeMap::new();
    tiles.insert(TileCoord(0, 0), Arc::from(vec![100; 256 * 256 * 4]));
    let mut e = Engine::from_recovered_root(
        Snapshot::from_recovered_cpu_tiles(7, 0, size, tiles, 16).unwrap(),
        Limits::default(),
    )
    .unwrap();
    let all = PixelRect::new([0, 0], [15_000, 15_000]).unwrap();
    assert!(PixelRect::new([2, 1], [2, 5]).is_err());
    let tiny = PixelRect::new([1, 1], [2, 2]).unwrap();
    assert!(matches!(
        plan_clear_rect(
            &e.snapshot(),
            tiny,
            Limits {
                max_raster_work: 1,
                ..Limits::default()
            }
        ),
        Err(EngineError::BudgetExceeded)
    ));
    assert_eq!(
        plan_clear_rect(
            &e.snapshot(),
            all,
            Limits {
                max_raster_work: 1,
                ..Limits::default()
            }
        )
        .unwrap()
        .len(),
        1
    );
    e.submit(1, 0, Source::Human, all).unwrap();
    let job = e.next_job().unwrap().unwrap();
    let bad = job.candidate_with_removals(
        BTreeMap::from([(TileCoord(0, 0), Arc::from(vec![100; 256 * 256 * 4]))]),
        BTreeSet::from([TileCoord(0, 0)]),
    );
    assert_eq!(
        e.complete(job.ticket(), Ok(bad)),
        Complete::Failed(EngineError::InvalidCandidate)
    );
    assert_eq!(e.snapshot().revision(), 0);
    e.submit(2, 0, Source::Human, all).unwrap();
    let j = e.next_job().unwrap().unwrap();
    assert_eq!(
        e.complete(j.ticket(), rasterize_cpu(&j)),
        Complete::Published(1)
    );
    assert_eq!(e.snapshot().tile_count(), 0);
    e.undo().unwrap();
    let rev = e.snapshot().revision();
    let empty = PixelRect::new([1000, 1000], [15_000, 15_000]).unwrap();
    e.submit(3, rev, Source::Human, empty).unwrap();
    let j = e.next_job().unwrap().unwrap();
    assert_eq!(
        e.complete(j.ticket(), rasterize_cpu(&j)),
        Complete::NoChange(rev)
    );
    assert_eq!(e.history_depth(), (0, 1));
    e.redo().unwrap();
    assert_eq!(e.snapshot().tile_count(), 0);
}
