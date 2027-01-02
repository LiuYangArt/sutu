//! Same-thread WndProc -> document-owner event handoff. Only level-triggered
//! notifications may collapse; ordered capture/control events are never merged.
use super::Event;
use std::{
    cell::Cell,
    sync::mpsc::{Receiver, SyncSender},
};

#[repr(u8)]
pub(super) enum Overflow {
    Epoch = 1,
    OwnerPost,
    WinTabPost,
    Wake,
    PanelWake,
    WinTabWake,
    Redraw,
    Pen,
    Fence,
    Geometry,
    CursorLeave,
    Other,
}
impl Overflow {
    pub(super) fn label(raw: u8) -> Option<&'static str> {
        Some(match raw {
            0 => return None,
            1 => "capture epoch exhausted",
            2 => "owner wake PostMessage",
            3 => "WinTab wake PostMessage",
            4 => "GPU/recovery wake",
            5 => "panel wake",
            6 => "WinTab wake",
            7 => "redraw",
            8 => "pointer batch",
            9 => "capture fence",
            10 => "geometry",
            11 => "cursor leave",
            _ => "ordered command",
        })
    }
    fn event(event: &Event) -> Self {
        match event {
            Event::Wake => Self::Wake,
            Event::PanelWake => Self::PanelWake,
            Event::WinTabWake => Self::WinTabWake,
            Event::Redraw => Self::Redraw,
            Event::Pen(..) => Self::Pen,
            Event::Fence(..) => Self::Fence,
            Event::Geometry(..) => Self::Geometry,
            Event::CursorLeave(..) => Self::CursorLeave,
            _ => Self::Other,
        }
    }
}
fn bit(event: &Event) -> u8 {
    match event {
        Event::Wake => 1,
        Event::PanelWake => 2,
        Event::WinTabWake => 4,
        Event::Redraw => 8,
        _ => 0,
    }
}
pub(super) struct EventQueue {
    pending: Cell<u8>,
    tx: SyncSender<Event>,
}
impl EventQueue {
    pub(super) fn new(tx: SyncSender<Event>) -> Self {
        Self {
            pending: Cell::new(0),
            tx,
        }
    }
    pub(super) fn send(&self, event: Event) -> Result<(), Overflow> {
        let flag = bit(&event);
        if self.pending.get() & flag != 0 {
            return Ok(());
        }
        let source = Overflow::event(&event);
        self.tx.try_send(event).map_err(|_| source)?;
        self.pending.set(self.pending.get() | flag);
        Ok(())
    }
    pub(super) fn recv(&self, rx: &Receiver<Event>) -> Option<Event> {
        let event = rx.try_recv().ok()?;
        self.pending.set(self.pending.get() & !bit(&event));
        Some(event)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;
    #[test]
    fn wake_storm_keeps_ordered_edges_and_rearms_after_consumption() {
        let (tx, rx) = mpsc::sync_channel(8);
        let q = EventQueue::new(tx);
        assert!(q.send(Event::Fence(1)).is_ok());
        for _ in 0..10_000 {
            for event in [
                Event::Wake,
                Event::PanelWake,
                Event::WinTabWake,
                Event::Redraw,
            ] {
                assert!(q.send(event).is_ok());
            }
        }
        assert!(q.send(Event::Fence(2)).is_ok());
        assert!(matches!(q.recv(&rx), Some(Event::Fence(1))));
        assert!(matches!(q.recv(&rx), Some(Event::Wake)));
        assert!(q.send(Event::Wake).is_ok());
        assert!(matches!(q.recv(&rx), Some(Event::PanelWake)));
        assert!(matches!(q.recv(&rx), Some(Event::WinTabWake)));
        assert!(matches!(q.recv(&rx), Some(Event::Redraw)));
        assert!(matches!(q.recv(&rx), Some(Event::Fence(2))));
        assert!(matches!(q.recv(&rx), Some(Event::Wake)));
        assert!(q.recv(&rx).is_none());
    }
    #[test]
    fn ordered_overflow_is_not_coalesced_or_silent() {
        let (tx, rx) = mpsc::sync_channel(2);
        let q = EventQueue::new(tx);
        assert!(q.send(Event::Fence(1)).is_ok());
        assert!(q.send(Event::Fence(2)).is_ok());
        assert!(matches!(q.send(Event::Fence(3)), Err(Overflow::Fence)));
        assert!(matches!(q.recv(&rx), Some(Event::Fence(1))));
        assert!(matches!(q.recv(&rx), Some(Event::Fence(2))));
    }
}
