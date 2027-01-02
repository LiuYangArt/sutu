//! Hidden owner validation against independent committed CPU content.
use sutu_native_engine::{CpuTile, Snapshot};
use sutu_native_protocol::TransformState;
pub(super) fn exact(
    tx: TransformState,
    root: &Snapshot<CpuTile>,
) -> Result<(), Box<dyn std::error::Error>> {
    let expected = root.alpha_bounds().ok_or("empty CPU alpha bounds")?;
    if !tx.exact_layer_bounds
        || tx.bounds_pending
        || tx.source
            != [
                expected.min()[0],
                expected.min()[1],
                expected.max()[0],
                expected.max()[1],
            ]
    {
        return Err(format!(
            "GPU alpha extent {:?} differs from CPU content bounds {expected:?}",
            tx.source
        )
        .into());
    }
    println!(
        "PASS native cold alpha content bounds {:?}, exact CPU/GPU, 16-byte reduction",
        tx.source
    );
    Ok(())
}
