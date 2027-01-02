//! Owner-side latest sample scheduler. It never asks the worker to read pixels
//! for a paint stroke, and retires results against all relevant identities.
use crate::{HostSession, PickIntent};
use sutu_native_engine::EngineError;
use sutu_native_gpu::{GpuTile, GpuWorker, PickRequest};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Default)]
pub(crate) struct LivePick {
    next_id: u64,
    in_flight: Option<(u64, PickIntent)>,
    pub warning: Option<String>,
}
impl LivePick {
    pub fn rebind_terminal(&mut self, old: PickIntent, new: PickIntent) {
        if let Some((id, intent)) = self.in_flight {
            if intent == old {
                self.in_flight = Some((id, new));
            }
        }
    }
    pub fn refresh(
        &mut self,
        session: &mut HostSession<GpuTile>,
        geometry_revision: u64,
        worker: &GpuWorker,
    ) -> Result<()> {
        if self.in_flight.is_some() || worker.pick_pending() {
            return Ok(());
        }
        let Some(intent) = session.queued_pick() else {
            return Ok(());
        };
        if !session.current_pick(intent)
            || intent.viewport != geometry_revision
            || intent.point.is_none()
        {
            session.handled_pick(intent);
            return Ok(());
        }
        let id = self
            .next_id
            .checked_add(1)
            .ok_or(EngineError::IdentityExhausted)?;
        let request = PickRequest {
            id,
            root: session.snapshot(),
            point: intent.point.expect("checked point"),
            sample_size: intent.sample_size,
        };
        match worker.dispatch_pick(request) {
            Ok(()) => {
                self.next_id = id;
                self.in_flight = Some((id, intent));
                self.warning = None;
                session.handled_pick(intent);
            }
            Err(EngineError::Busy) => {}
            Err(e) => return Err(e.into()),
        }
        Ok(())
    }
    pub fn poll(
        &mut self,
        session: &mut HostSession<GpuTile>,
        geometry_revision: u64,
        worker: &GpuWorker,
    ) -> Result<()> {
        let Some(done) = worker.poll_pick()? else {
            return Ok(());
        };
        let Some((id, intent)) = self.in_flight.take() else {
            return Err("unexpected pick completion".into());
        };
        if done.id != id {
            return Err("mismatched pick completion ID".into());
        }
        if !session.current_pick(intent) || intent.viewport != geometry_revision {
            return Ok(());
        }
        match done.result {
            Ok(sample) => {
                if sample.document != intent.document || sample.revision != intent.revision {
                    return Err("pick root identity mismatch".into());
                }
                if let Some(rgb) = sample.rgb {
                    session
                        .commit_pick(intent, rgb)
                        .map_err(|e| format!("sample foreground update rejected: {e:?}"))?;
                }
            }
            Err(error) => self.warning = Some(format!("Eyedropper sample failed: {error}")),
        }
        Ok(())
    }
}
