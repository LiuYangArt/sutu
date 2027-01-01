//! Single-owner queue. Only the capture thread touches this state.
use crate::macnative_adapter::{MacNativeEventKind as Kind, MacNativeRawSample};

#[derive(Clone, Copy)]
pub struct Point {
    pub seq: u64,
    pub width: f32,
    pub height: f32,
    pub raw: MacNativeRawSample,
}
use std::collections::VecDeque;

#[derive(Debug, PartialEq)]
pub enum Push {
    Wake,
    Buffered,
    Abort,
}

pub struct Ring<const N: usize> {
    points: VecDeque<Point>,
    pub coalesced: u64,
}
impl<const N: usize> Default for Ring<N> {
    fn default() -> Self {
        Self {
            points: VecDeque::with_capacity(N),
            coalesced: 0,
        }
    }
}
impl<const N: usize> Ring<N> {
    pub fn push(&mut self, point: Point) -> Push {
        if self.points.len() == N {
            if let Some(last) = self.points.back_mut() {
                // Never coalesce TabletPoint: pressure may encode either edge.
                if last.raw.kind == Kind::MouseDragged
                    && point.raw.kind == Kind::MouseDragged
                    && last.raw.pointer_id == point.raw.pointer_id
                    && last.width == point.width
                    && last.height == point.height
                {
                    *last = point;
                    self.coalesced += 1;
                    return Push::Buffered;
                }
            }
            self.points.clear();
            return Push::Abort;
        }
        let wake = self.points.is_empty();
        self.points.push_back(point);
        if wake {
            Push::Wake
        } else {
            Push::Buffered
        }
    }
    pub fn pop(&mut self) -> Option<Point> {
        self.points.pop_front()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn point(kind: Kind, seq: u64) -> Point {
        Point {
            seq,
            width: 1.,
            height: 1.,
            raw: MacNativeRawSample {
                pointer_id: 1,
                kind,
                in_proximity: true,
                x_window_px: 0.,
                y_window_px: 0.,
                pressure_0_1: 0.,
                tilt_x_deg: 0.,
                tilt_y_deg: 0.,
                rotation_deg: 0.,
                host_time_us: seq,
                device_time_us: None,
            },
        }
    }
    #[test]
    fn edge_and_overload() {
        let mut ring = Ring::<2>::default();
        assert_eq!(ring.push(point(Kind::MouseDown, 1)), Push::Wake);
        assert_eq!(ring.push(point(Kind::MouseDragged, 2)), Push::Buffered);
        assert_eq!(ring.push(point(Kind::MouseDragged, 3)), Push::Buffered);
        assert_eq!(ring.coalesced, 1);
        assert_eq!(ring.pop().map(|p| p.seq), Some(1));
        assert_eq!(ring.pop().map(|p| p.seq), Some(3));
        assert_eq!(ring.push(point(Kind::MouseUp, 4)), Push::Wake);
        assert_eq!(ring.push(point(Kind::MouseDown, 5)), Push::Buffered);
        assert_eq!(ring.push(point(Kind::MouseUp, 6)), Push::Abort);
        assert!(ring.pop().is_none());
    }
}
