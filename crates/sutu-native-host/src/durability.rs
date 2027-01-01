//! Committed pixels, recoverable checkpoint, and saved target are independent
//! owner-observable versions. Only a matching completion changes either receipt.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct RecoveryToken {
    pub document: u64,
    pub revision: u64,
    pub request: u64,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct SaveToken {
    pub document: u64,
    pub revision: u64,
    pub request: u64,
    pub target_generation: u64,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct DurabilityStatus {
    pub document: u64,
    pub committed: u64,
    pub recoverable: Option<u64>,
    pub saved: Option<u64>,
    pub recovery_pending: bool,
    pub save_pending: bool,
}
impl DurabilityStatus {
    pub fn has_unrecoverable_changes(self) -> bool {
        self.recoverable != Some(self.committed)
    }
    pub fn has_unsaved_changes(self) -> bool {
        self.saved != Some(self.committed)
    }
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DurabilityError {
    Busy,
    Stale,
    Ahead,
    Exhausted,
}
impl std::fmt::Display for DurabilityError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for DurabilityError {}

pub struct Durability {
    document: u64,
    committed: u64,
    recoverable: Option<u64>,
    saved: Option<u64>,
    target_generation: u64,
    last_recovery: u64,
    last_save: u64,
    pending_recovery: Option<RecoveryToken>,
    pending_save: Option<(SaveToken, bool)>,
}
impl Durability {
    pub fn new(document: u64, committed: u64) -> Self {
        Self {
            document,
            committed,
            recoverable: None,
            saved: None,
            target_generation: 0,
            last_recovery: 0,
            last_save: 0,
            pending_recovery: None,
            pending_save: None,
        }
    }
    /// A validated opened file represents the initial committed revision.
    /// This is a clean source baseline, not an asynchronous save receipt.
    pub fn opened(document: u64, revision: u64) -> Self {
        let mut state = Self::new(document, revision);
        state.saved = Some(revision);
        state
    }
    pub fn status(&self) -> DurabilityStatus {
        DurabilityStatus {
            document: self.document,
            committed: self.committed,
            recoverable: self.recoverable,
            saved: self.saved,
            recovery_pending: self.pending_recovery.is_some(),
            save_pending: self.pending_save.is_some(),
        }
    }
    /// Called only by the single writer after actual publication/undo/redo.
    pub fn committed(&mut self, revision: u64) -> Result<(), DurabilityError> {
        if self
            .committed
            .checked_add(1)
            .ok_or(DurabilityError::Exhausted)?
            != revision
        {
            return Err(DurabilityError::Stale);
        }
        self.committed = revision;
        Ok(())
    }
    pub fn begin_recovery(
        &mut self,
        request: u64,
        revision: u64,
    ) -> Result<RecoveryToken, DurabilityError> {
        if self.pending_recovery.is_some() {
            return Err(DurabilityError::Busy);
        }
        if revision > self.committed {
            return Err(DurabilityError::Ahead);
        }
        if request <= self.last_recovery || self.recoverable.is_some_and(|v| v >= revision) {
            return Err(DurabilityError::Stale);
        }
        let token = RecoveryToken {
            document: self.document,
            revision,
            request,
        };
        self.last_recovery = request;
        self.pending_recovery = Some(token);
        Ok(token)
    }
    pub fn recovery_done(
        &mut self,
        token: RecoveryToken,
        durable: Option<(u64, u64)>,
    ) -> Result<(), DurabilityError> {
        if self.pending_recovery != Some(token) {
            return Err(DurabilityError::Stale);
        }
        self.pending_recovery = None;
        match durable {
            None => Ok(()), // failed capture/write: previous recoverable head stays
            Some((document, revision))
                if document == token.document
                    && revision == token.revision
                    && revision <= self.committed =>
            {
                self.recoverable = Some(revision);
                Ok(())
            }
            Some(_) => Err(DurabilityError::Stale),
        }
    }
    pub fn change_target(&mut self) -> Result<u64, DurabilityError> {
        self.target_generation = self
            .target_generation
            .checked_add(1)
            .ok_or(DurabilityError::Exhausted)?;
        self.saved = None;
        self.pending_save = None;
        Ok(self.target_generation)
    }
    pub fn begin_save(
        &mut self,
        request: u64,
        revision: u64,
    ) -> Result<SaveToken, DurabilityError> {
        self.begin_save_kind(request, revision, false)
    }
    /// The new target is only installed by its matching successful receipt.
    /// A failed SaveAs retains the previous target generation and saved head.
    pub fn begin_save_as(
        &mut self,
        request: u64,
        revision: u64,
    ) -> Result<SaveToken, DurabilityError> {
        self.begin_save_kind(request, revision, true)
    }
    fn begin_save_kind(
        &mut self,
        request: u64,
        revision: u64,
        new_target: bool,
    ) -> Result<SaveToken, DurabilityError> {
        if self.pending_save.is_some() {
            return Err(DurabilityError::Busy);
        }
        if revision > self.committed {
            return Err(DurabilityError::Ahead);
        }
        if request <= self.last_save || self.saved.is_some_and(|v| v > revision) {
            return Err(DurabilityError::Stale);
        }
        let target_generation = if new_target {
            self.target_generation
                .checked_add(1)
                .ok_or(DurabilityError::Exhausted)?
        } else {
            self.target_generation
        };
        let token = SaveToken {
            document: self.document,
            revision,
            request,
            target_generation,
        };
        self.last_save = request;
        self.pending_save = Some((token, new_target));
        Ok(token)
    }
    pub fn save_done(
        &mut self,
        token: SaveToken,
        written: Option<(u64, u64, u64)>,
    ) -> Result<(), DurabilityError> {
        let Some((expected, new_target)) = self.pending_save else {
            return Err(DurabilityError::Stale);
        };
        if expected != token {
            return Err(DurabilityError::Stale);
        }
        self.pending_save = None;
        match written {
            None => Ok(()),
            Some((document, revision, target))
                if document == token.document
                    && revision == token.revision
                    && target == token.target_generation
                    && revision <= self.committed =>
            {
                if new_target {
                    self.target_generation = target;
                }
                self.saved = Some(revision);
                Ok(())
            }
            Some(_) => Err(DurabilityError::Stale),
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn save_as_failure_preserves_source_target_and_late_success_only_marks_pinned_revision() {
        let mut d = Durability::opened(7, 0);
        d.committed(1).unwrap();
        let failed = d.begin_save_as(1, 1).unwrap();
        assert_eq!(failed.target_generation, 1);
        d.save_done(failed, None).unwrap();
        assert_eq!(d.status().saved, Some(0));
        let retry = d.begin_save_as(2, 1).unwrap();
        assert_eq!(retry.target_generation, 1);
        assert!(d.save_done(failed, Some((7, 1, 1))).is_err());
        d.committed(2).unwrap();
        d.save_done(retry, Some((7, 1, 1))).unwrap();
        assert_eq!(d.status().saved, Some(1));
        assert!(d.status().has_unsaved_changes());
        let same = d.begin_save(3, 2).unwrap();
        assert_eq!(same.target_generation, 1);
        d.save_done(same, None).unwrap();
        assert_eq!(d.status().saved, Some(1));
    }
    #[test]
    fn delayed_durable_checkpoint_never_marks_unpublished_or_saved() {
        let mut d = Durability::new(7, 1);
        let t = d.begin_recovery(1, 1).unwrap();
        d.committed(2).unwrap();
        assert!(d.status().has_unsaved_changes());
        d.recovery_done(t, Some((7, 1))).unwrap();
        assert_eq!(d.status().recoverable, Some(1));
        assert_eq!(d.status().saved, None);
        assert!(d.status().has_unrecoverable_changes());
        let t = d.begin_recovery(2, 2).unwrap();
        assert!(d.recovery_done(t, Some((7, 3))).is_err());
        assert_eq!(d.status().recoverable, Some(1));
        let t = d.begin_recovery(3, 2).unwrap();
        d.recovery_done(t, None).unwrap();
        assert_eq!(d.status().recoverable, Some(1));
        let t = d.begin_recovery(4, 2).unwrap();
        d.recovery_done(t, Some((7, 2))).unwrap();
        assert!(!d.status().has_unrecoverable_changes());
        assert!(d.status().has_unsaved_changes());
    }
    #[test]
    fn save_as_and_document_change_retire_old_receipts() {
        let mut d = Durability::new(7, 1);
        let old = d.begin_save(1, 1).unwrap();
        let target = d.change_target().unwrap();
        let new = d.begin_save(2, 1).unwrap();
        assert!(d.save_done(old, Some((7, 1, 0))).is_err());
        d.committed(2).unwrap();
        d.save_done(new, Some((7, 1, target))).unwrap();
        assert_eq!(d.status().saved, Some(1));
        assert!(d.status().has_unsaved_changes());
        let pending = d.begin_recovery(1, 2).unwrap();
        let mut other = Durability::new(8, 2);
        let fresh = other.begin_recovery(1, 2).unwrap();
        assert!(other.recovery_done(pending, Some((7, 2))).is_err());
        other.recovery_done(fresh, Some((8, 2))).unwrap();
        assert_eq!(other.status().recoverable, Some(2));
    }
}
