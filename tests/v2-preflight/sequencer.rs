//! Isolated CPU model, not the shipping engine. Run with rustc --test.
use std::collections::{HashMap, VecDeque};

type Pixel = [u8; 3];
const WHITE: Pixel = [255; 3];
const RED: Pixel = [255, 0, 0];
const BLUE: Pixel = [0, 0, 255];

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
struct Root {
    rev: u64,
    pixel: Pixel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Ticket {
    epoch: u64,
    device: u64,
    op: u64,
    based_on: u64,
}

#[derive(Debug, PartialEq)]
enum Reply {
    Published,
    Recompute,
    Stale,
    Failed,
}

#[derive(Clone, Copy)]
enum Entry {
    Stroke(u64),
    Save(u64),
}

#[derive(Default)]
struct Queue {
    epoch: u64,
    device: u64,
    revision: u64,
    history: Vec<Pixel>,
    redo: Vec<Pixel>,
    entries: VecDeque<Entry>,
    requests: HashMap<u64, Pixel>,
    rejected: HashMap<u64, &'static str>,
    snapshots: HashMap<u64, Result<Root, &'static str>>,
    modal: Option<Pixel>,
}

impl Queue {
    fn root(&self) -> Root {
        Root {
            rev: self.revision,
            pixel: self.history.last().copied().unwrap_or(WHITE),
        }
    }
    fn enqueue(&mut self, id: u64, color: Pixel) -> Result<(), &'static str> {
        if let Some(old) = self.requests.get(&id) {
            return if *old == color {
                self.rejected.get(&id).copied().map_or(Ok(()), Err)
            } else {
                Err("key reused")
            };
        }
        if self.modal.is_some() {
            return Err("busy");
        }
        self.requests.insert(id, color);
        self.entries.push_back(Entry::Stroke(id));
        Ok(())
    }
    fn external(&mut self, id: u64, expected: u64, color: Pixel) -> Result<(), &'static str> {
        if self.requests.contains_key(&id) {
            return self.enqueue(id, color);
        }
        if !self.entries.is_empty() || self.modal.is_some() {
            return Err("busy");
        }
        if expected != self.revision {
            return Err("conflict");
        }
        self.enqueue(id, color)
    }
    // A speculative executor can compute against an obsolete base.
    fn compute(&self, id: u64) -> (Ticket, Pixel) {
        let prev = self.root();
        let color = self.requests[&id];
        let p = std::array::from_fn(|k| ((prev.pixel[k] as u16 + color[k] as u16) / 2) as u8);
        (
            Ticket {
                epoch: self.epoch,
                device: self.device,
                op: id,
                based_on: prev.rev,
            },
            p,
        )
    }
    fn save(&mut self, id: u64) {
        self.entries.push_back(Entry::Save(id));
        self.flush_saves()
    }
    fn flush_saves(&mut self) {
        while let Some(Entry::Save(id)) = self.entries.front().copied() {
            self.snapshots.entry(id).or_insert(Ok(Root {
                rev: self.revision,
                pixel: self.history.last().copied().unwrap_or(WHITE),
            }));
            self.entries.pop_front();
        }
    }
    fn invalidate_saves(&mut self) {
        for e in &self.entries {
            if let Entry::Save(id) = e {
                self.snapshots.insert(*id, Err("prior stroke failed"));
            }
        }
    }
    fn complete(&mut self, t: Ticket, result: Option<Pixel>) -> Reply {
        if t.epoch != self.epoch
            || t.device != self.device
            || !self
                .entries
                .iter()
                .any(|e| matches!(e,Entry::Stroke(i) if *i==t.op))
        {
            return Reply::Stale;
        }
        if t.based_on != self.revision
            || !matches!(self.entries.front(),Some(Entry::Stroke(i)) if *i==t.op)
        {
            return Reply::Recompute;
        }
        self.entries.pop_front();
        if let Some(p) = result {
            self.history.push(p);
            self.redo.clear();
            self.revision += 1;
            self.flush_saves();
            Reply::Published
        } else {
            self.rejected.insert(t.op, "failed");
            self.invalidate_saves();
            self.flush_saves();
            Reply::Failed
        }
    }
    fn undo(&mut self) {
        if let Some(i) = self
            .entries
            .iter()
            .rposition(|e| matches!(e, Entry::Stroke(_)))
        {
            if let Some(Entry::Stroke(id)) = self.entries.remove(i) {
                self.rejected.insert(id, "cancelled");
            }
            for e in self.entries.iter().skip(i) {
                if let Entry::Save(k) = e {
                    self.snapshots.insert(*k, Err("cancelled"));
                }
            }
            self.flush_saves();
        } else if let Some(p) = self.history.pop() {
            self.redo.push(p);
            self.revision += 1
        }
    }
    fn redo(&mut self) {
        assert!(self.entries.is_empty());
        if let Some(p) = self.redo.pop() {
            self.history.push(p);
            self.revision += 1
        }
    }
    fn publish(&mut self, id: u64) {
        let (t, p) = self.compute(id);
        assert_eq!(self.complete(t, Some(p)), Reply::Published);
    }
}

fn pair() -> Queue {
    let mut q = Queue {
        revision: 40,
        ..Queue::default()
    };
    q.enqueue(1, RED).unwrap();
    q.enqueue(2, BLUE).unwrap();
    q
}

#[test]
fn reverse_and_reuse_of_old_base() {
    let mut q = pair();
    let (b, p) = q.compute(2);
    assert_eq!(q.complete(b, Some(p)), Reply::Recompute);
    assert_eq!(
        q.root(),
        Root {
            rev: 40,
            pixel: WHITE
        }
    );
    q.publish(1);
    assert_eq!(q.complete(b, Some(p)), Reply::Recompute);
    q.publish(2);
    assert_eq!(q.history, vec![[255, 127, 127], [127, 63, 191]]);
    assert_eq!(q.complete(b, Some(p)), Reply::Stale);
}
#[test]
fn undo_pending_then_late_result() {
    let mut q = pair();
    q.publish(1);
    let (t, p) = q.compute(2);
    q.undo();
    assert_eq!(q.complete(t, Some(p)), Reply::Stale);
    assert_eq!(
        q.root(),
        Root {
            rev: 41,
            pixel: [255, 127, 127]
        }
    );
    assert_eq!(q.history.len(), 1);
    assert!(q.entries.is_empty())
}
#[test]
fn branch_and_monotonic_revision() {
    let mut q = pair();
    q.publish(1);
    q.publish(2);
    q.undo();
    assert_eq!(
        q.root(),
        Root {
            rev: 43,
            pixel: [255, 127, 127]
        }
    );
    q.redo();
    assert_eq!(
        q.root(),
        Root {
            rev: 44,
            pixel: [127, 63, 191]
        }
    );
    q.undo();
    q.enqueue(3, WHITE).unwrap();
    q.publish(3);
    q.redo();
    assert_eq!(
        q.root(),
        Root {
            rev: 46,
            pixel: [255, 191, 191]
        }
    );
    assert!(q.redo.is_empty())
}
#[test]
fn failed_front_does_not_report_saved() {
    let mut q = pair();
    q.save(10);
    assert_eq!(q.complete(q.compute(1).0, None), Reply::Failed);
    assert!(q.history.is_empty());
    q.publish(2);
    assert_eq!(
        q.root(),
        Root {
            rev: 41,
            pixel: [127, 127, 255]
        }
    );
    assert!(q.snapshots[&10].is_err())
}
#[test]
fn snapshot_between_strokes() {
    let mut q = Queue::default();
    q.enqueue(1, RED).unwrap();
    q.save(7);
    q.enqueue(2, BLUE).unwrap();
    assert!(q.snapshots.is_empty());
    q.publish(1);
    q.publish(2);
    assert_eq!(
        q.snapshots[&7],
        Ok(Root {
            rev: 1,
            pixel: [255, 127, 127]
        })
    );
    assert_ne!(q.snapshots[&7], Ok(q.root()))
}
#[test]
fn old_device_and_reopened_document() {
    let mut q = pair();
    let old = q.compute(1);
    q.device += 1;
    assert_eq!(q.complete(old.0, Some(old.1)), Reply::Stale);
    let lost = q.compute(1);
    q = Queue {
        epoch: 1,
        device: 1,
        revision: 40,
        ..Queue::default()
    };
    q.enqueue(1, BLUE).unwrap();
    assert_eq!(q.complete(lost.0, Some(lost.1)), Reply::Stale);
    q.publish(1);
    assert_eq!(q.root().pixel, [127, 127, 255])
}
#[test]
fn duplicate_external_and_modal_cancel() {
    let mut q = Queue::default();
    q.external(1, 0, RED).unwrap();
    assert_eq!(q.external(2, 0, BLUE), Err("busy"));
    q.publish(1);
    q.external(1, 0, RED).unwrap();
    assert_eq!(q.external(1, 0, BLUE), Err("key reused"));
    assert_eq!(q.external(3, 0, BLUE), Err("conflict"));
    let before = q.root();
    q.modal = Some(BLUE);
    assert_eq!(q.external(2, 1, BLUE), Err("busy"));
    q.modal = None;
    assert_eq!(before, q.root());
    assert!(q.entries.is_empty());
    assert_eq!(q.history.len(), 1)
}
#[test]
fn every_completion_permutation_matches_serial_reference() {
    // All 5! schedules. Compare every committed prefix, not just the final pixel.
    for mut rank in 0..120 {
        let mut q = Queue::default();
        let colors = [RED, BLUE, WHITE, RED, BLUE];
        let mut ids = vec![0, 1, 2, 3, 4];
        for &i in &ids {
            q.enqueue(i, colors[i as usize]).unwrap()
        }
        let mut inputs = vec![];
        while !ids.is_empty() {
            let k = rank % ids.len();
            rank /= ids.len();
            inputs.push(q.compute(ids.remove(k)))
        }
        for (t, p) in inputs {
            q.complete(t, Some(p));
        }
        for id in q.history.len()..5 {
            q.publish(id as u64)
        }
        assert_eq!(
            q.history,
            vec![
                [255, 127, 127],
                [127, 63, 191],
                [191, 159, 223],
                [223, 79, 111],
                [111, 39, 183]
            ]
        );
        assert_eq!(q.revision, 5);
    }
}

#[test]
fn retries_preserve_abort_and_cancellation() {
    let mut q = pair();
    q.undo();
    assert_eq!(q.external(2, 40, BLUE), Err("cancelled"));
    assert_eq!(q.complete(q.compute(1).0, None), Reply::Failed);
    assert_eq!(q.external(1, 40, RED), Err("failed"));
    assert!(q.entries.is_empty());
    assert_eq!(
        q.root(),
        Root {
            rev: 40,
            pixel: WHITE
        }
    )
}
