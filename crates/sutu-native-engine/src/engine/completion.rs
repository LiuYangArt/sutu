//! Atomic publication of worker results, including selection changes.
use super::*;
impl<T: TileData> Engine<T> {
    pub fn complete(
        &mut self,
        ticket: Ticket,
        result: Result<Candidate<T>, EngineError>,
    ) -> Complete {
        if self.requires_recovery
            || ticket.document != self.current.document
            || ticket.device != self.device
            || self.request_state(ticket.request) != Some(RequestState::Pending)
        {
            return Complete::Stale;
        }
        if ticket.layer != self.current.layer_id()
            || ticket.revision != self.current.revision
            || !matches!(self.queue.front(), Some(Entry::Edit(id)) if *id == ticket.request)
        {
            return Complete::Recompute;
        }
        let applied = result.and_then(|candidate| {
            if candidate.ticket != ticket {
                return Err(EngineError::InvalidCandidate);
            }
            if candidate
                .changed
                .len()
                .saturating_add(candidate.removed.len())
                > self.requests[&ticket.request]
                    .edit
                    .effective_limits(self.limits)
                    .max_changed_tiles
            {
                return Err(EngineError::BudgetExceeded);
            }
            let requires_selection = matches!(
                self.requests[&ticket.request].edit.as_ref(),
                RasterEdit::Transform(_)
            ) && matches!(
                self.current.pixel_selection.shape,
                PixelSelection::Rect(_) | PixelSelection::Mask(_)
            );
            if candidate.selection.is_some() != requires_selection {
                return Err(EngineError::InvalidCandidate);
            }
            let pixel_selection = candidate
                .selection
                .unwrap_or_else(|| self.current.pixel_selection.shape.clone());
            pixel_selection.validate(self.current.size())?;
            let layers =
                self.current
                    .apply(candidate.changed, candidate.removed, self.limits.max_tiles)?;
            Ok(HistoryRoot {
                layers,
                pixel_selection,
            })
        });
        let applied = applied.and_then(|tiles| {
            self.current
                .revision
                .checked_add(1)
                .map(|rev| (tiles, rev))
                .ok_or(EngineError::IdentityExhausted)
        });
        self.queue.pop_front();
        let (state, outcome) = match applied {
            Ok((root, _))
                if Arc::ptr_eq(&root.layers, &self.current.layers)
                    && root.pixel_selection == self.current.pixel_selection.shape =>
            {
                let rev = self.current.revision;
                (RequestState::NoChange(rev), Complete::NoChange(rev))
            }
            Ok((root, rev)) => {
                self.push_undo(self.current.history_root());
                self.redo.clear();
                self.current.install_history(root, rev);
                self.current.revision = rev;
                (RequestState::Published(rev), Complete::Published(rev))
            }
            Err(error) => {
                self.fail_queued_saves(EngineError::PriorEditFailed);
                (RequestState::Failed(error), Complete::Failed(error))
            }
        };
        if let Some(r) = self.requests.get_mut(&ticket.request) {
            r.state = state;
        }
        self.flush_saves();
        outcome
    }
}
