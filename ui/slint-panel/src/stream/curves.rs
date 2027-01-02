//! Panel-local curve control state; only versioned point payloads cross to
//! the sole document owner. Latest edits coalesce while one reply is pending.
use super::*;
use crate::CurveAnchor;
use slint::{ModelRc, VecModel};
use std::{fmt::Write, rc::Rc};
use sutu_core_color::curves::{CurveEndpoints, NaturalCurve};
use sutu_native_protocol::{CurvePoints, CurvesState, PressureCurveState, MAX_CURVE_POINTS};

fn defaults() -> CurvePoints {
    std::array::from_fn(|_| vec![[0, 0], [255, 255]])
}
pub(super) struct Draft {
    session: Option<u64>,
    pressure: bool,
    points: CurvePoints,
    channel: usize,
    selected: Option<usize>,
    dragging: bool,
    before: Option<CurvePoints>,
    undo: Vec<CurvePoints>,
    redo: Vec<CurvePoints>,
    preview: bool,
    dirty: bool,
    sent: Option<u64>,
    invalid: bool,
    path: slint::SharedString,
}
impl Default for Draft {
    fn default() -> Self {
        Self {
            session: None,
            pressure: false,
            points: defaults(),
            channel: 0,
            selected: None,
            dragging: false,
            before: None,
            undo: Vec::new(),
            redo: Vec::new(),
            preview: true,
            dirty: false,
            sent: None,
            invalid: false,
            path: Default::default(),
        }
    }
}
impl Draft {
    pub(super) fn sync(&mut self, state: Option<CurvesState>) {
        let id = state.map(|s| s.session);
        if self.session != id || self.pressure {
            *self = Self::default();
            self.session = id;
            self.rebuild();
        }
    }
    pub(super) fn sync_pressure(&mut self, state: &PressureCurveState) {
        if !self.pressure || self.session != Some(state.session) {
            *self = Self::default();
            self.pressure = true;
            self.session = Some(state.session);
            self.points[0] = state.points.clone();
            self.rebuild();
        }
    }
    fn pressure_preset(index: usize) -> Option<Vec<[u8; 2]>> {
        // Exact byte-normalized old settings presets.
        Some(match index {
            0 => vec![[0, 0], [255, 255]],
            1 => vec![[0, 0], [128, 184], [255, 255]],
            2 => vec![[0, 0], [128, 71], [255, 255]],
            3 => vec![[0, 0], [64, 41], [191, 214], [255, 255]],
            _ => return None,
        })
    }
    pub(super) fn ack(&mut self, id: u64, accepted: bool) {
        if self.sent == Some(id) {
            self.sent = None;
            self.invalid = !accepted;
        }
    }
    fn rebuild(&mut self) {
        let curve = NaturalCurve::new(&self.points[self.channel], CurveEndpoints::ControlPoints);
        let mut path = String::with_capacity(35000);
        let count = if self.pressure { 128 } else { 2048 };
        for i in 0..count {
            let x = 255. * f64::from(i) / f64::from(count - 1);
            let y = 255. - curve.evaluate(x).clamp(0., 255.);
            let _ = write!(
                path,
                "{} {:.4} {:.4} ",
                if i == 0 { "M" } else { "L" },
                x,
                y
            );
        }
        self.path = path.into();
    }
    fn commit_history(&mut self, prior: CurvePoints) {
        if prior == self.points {
            return;
        }
        if self.undo.len() >= 32 {
            self.undo.remove(0);
        }
        self.undo.push(prior);
        self.redo.clear();
    }
    fn changed(&mut self) {
        self.dirty = true;
        self.rebuild();
    }
    fn position(x: f32, y: f32) -> [u8; 2] {
        [
            x.round().clamp(0., 255.) as u8,
            (255. - y).round().clamp(0., 255.) as u8,
        ]
    }
    fn down(&mut self, x: f32, y: f32) {
        if !x.is_finite() || !y.is_finite() {
            return;
        }
        self.before = Some(self.points.clone());
        let nodes = &mut self.points[self.channel];
        let hit = nodes
            .iter()
            .enumerate()
            .map(|(i, p)| {
                (
                    i,
                    (f32::from(p[0]) - x).powi(2) + (255. - f32::from(p[1]) - y).powi(2),
                )
            })
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .filter(|p| p.1 <= if self.pressure { 144. } else { 64. })
            .map(|p| p.0);
        if let Some(i) = hit {
            self.selected = Some(i);
            self.dragging = true;
            return;
        }
        let p = Self::position(x, y);
        match nodes.binary_search_by_key(&p[0], |v| v[0]) {
            Ok(i) => {
                self.selected = Some(i);
                self.dragging = true;
            }
            Err(i) if nodes.len() < MAX_CURVE_POINTS => {
                nodes.insert(i, p);
                self.selected = Some(i);
                self.dragging = true;
                self.changed();
            }
            _ => {
                self.selected = None;
                self.dragging = false;
            }
        }
    }
    fn adjust(&mut self, p: [u8; 2]) {
        let Some(i) = self.selected else {
            return;
        };
        let nodes = &mut self.points[self.channel];
        let min = if i == 0 {
            0
        } else {
            nodes[i - 1][0].saturating_add(1)
        };
        let max = if i + 1 == nodes.len() {
            255
        } else {
            nodes[i + 1][0].saturating_sub(1)
        };
        let next = [p[0].clamp(min, max), p[1]];
        if nodes[i] != next {
            nodes[i] = next;
            self.changed();
        }
    }
    fn can_delete(&self) -> bool {
        self.selected
            .is_some_and(|i| i > 0 && i + 1 < self.points[self.channel].len())
    }
    fn delete(&mut self) {
        if self.can_delete() {
            self.points[self.channel].remove(self.selected.unwrap());
            self.selected = None;
            self.dragging = false;
            self.changed();
        }
    }
    fn moved(&mut self, x: f32, y: f32) {
        if !self.dragging || !x.is_finite() || !y.is_finite() {
            return;
        }
        if self.can_delete() && (!(-36.0..=291.0).contains(&x) || !(-36.0..=291.0).contains(&y)) {
            self.delete();
            return;
        }
        self.adjust(Self::position(x, y));
    }
    fn gesture(&mut self, kind: &str, x: f32, y: f32) {
        match kind {
            "down" => self.down(x, y),
            "move" => self.moved(x, y),
            "up" => {
                self.moved(x, y);
                self.dragging = false;
                if let Some(before) = self.before.take() {
                    self.commit_history(before);
                }
            }
            "cancel" => {
                self.dragging = false;
                if let Some(before) = self.before.take() {
                    if before != self.points {
                        self.points = before;
                        self.selected = None;
                        self.changed();
                    }
                }
            }
            "preset" if self.pressure => {
                if let Some(points) = Self::pressure_preset(x as usize) {
                    let before = self.points.clone();
                    self.points[0] = points;
                    self.selected = None;
                    self.dragging = false;
                    self.changed();
                    self.commit_history(before);
                }
            }
            "channel" if !self.pressure => {
                self.channel = (x as usize).min(3);
                self.selected = None;
                self.dragging = false;
                self.rebuild();
            }
            "preview" => {
                self.preview = !self.preview;
                self.dirty = true;
            }
            "input" | "output" => {
                if let Some(i) = self.selected {
                    let before = self.points.clone();
                    let mut p = self.points[self.channel][i];
                    let input = if self.pressure {
                        x.clamp(0., 100.) * 255. / 100.
                    } else {
                        x
                    };
                    p[usize::from(kind == "output")] = input.round().clamp(0., 255.) as u8;
                    self.adjust(p);
                    self.commit_history(before);
                }
            }
            "delete" => {
                let before = self.points.clone();
                self.delete();
                self.commit_history(before);
            }
            "reset" => {
                let before = self.points.clone();
                self.points = defaults();
                self.selected = None;
                self.changed();
                self.commit_history(before);
            }
            "undo" => {
                if let Some(prior) = self.undo.pop() {
                    self.redo.push(std::mem::replace(&mut self.points, prior));
                    self.selected = None;
                    self.changed();
                }
            }
            "redo" => {
                if let Some(next) = self.redo.pop() {
                    self.undo.push(std::mem::replace(&mut self.points, next));
                    self.selected = None;
                    self.changed();
                }
            }
            _ => {}
        }
    }
    pub(super) fn show(&self, panel: &Panel) {
        panel.set_curves_active(self.session.is_some());
        panel.set_curve_pressure_mode(self.pressure);
        if self.session.is_none() {
            return;
        }
        panel.set_curves_token(
            format!(
                "{}:{}:{:?}",
                self.session.unwrap(),
                self.channel,
                self.selected
            )
            .into(),
        );
        panel.set_curve_path(self.path.clone());
        let nodes = self.points[self.channel]
            .iter()
            .enumerate()
            .map(|(i, p)| CurveAnchor {
                x: i32::from(p[0]),
                y: i32::from(p[1]),
                selected: Some(i) == self.selected,
            })
            .collect::<Vec<_>>();
        panel.set_curve_anchors(ModelRc::from(Rc::new(VecModel::from(nodes))));
        panel.set_curve_channel(if self.pressure {
            (0..4)
                .find(|&i| Self::pressure_preset(i).is_some_and(|p| p == self.points[0]))
                .unwrap_or(4) as i32
        } else {
            self.channel as i32
        });
        panel.set_curve_preview(self.preview);
        panel.set_curve_selected(self.selected.is_some());
        panel.set_curve_can_delete(self.can_delete());
        let [x, y] = self
            .selected
            .map_or([0, 0], |i| self.points[self.channel][i]);
        let display = |v: u8| {
            if self.pressure {
                (i32::from(v) * 100 + 127) / 255
            } else {
                i32::from(v)
            }
        };
        panel.set_curve_input(display(x));
        panel.set_curve_output(display(y));
        panel.set_curve_can_undo(!self.undo.is_empty());
        panel.set_curve_can_redo(!self.redo.is_empty());
        panel.set_curve_can_apply(
            !self.invalid && (self.pressure || !self.dirty) && self.sent.is_none(),
        );
    }
}
impl Client {
    pub(super) fn flush_curve(&mut self, panel: &Panel) {
        if self.curve_draft.pressure
            || !self.curve_draft.dirty
            || self.pending.is_some()
            || !self.accepting
        {
            return;
        }
        let Some(s) = self.state.as_ref().and_then(|s| s.curves) else {
            return;
        };
        if self.curve_draft.session != Some(s.session) {
            return;
        }
        let Some(tx) = self.curve_tx.clone() else {
            return;
        };
        let action = PanelAction::UpdateCurves {
            session: s.session,
            expected_sequence: s.sequence,
            points: self.curve_draft.points.clone(),
            preview: self.curve_draft.preview,
        };
        self.submit(panel, &tx, action);
        if let Some(id) = self.pending {
            self.curve_draft.dirty = false;
            self.curve_draft.sent = Some(id);
        }
    }
}
pub(super) fn wire(panel: &Panel, model: Arc<Mutex<Client>>, tx: SyncSender<PanelRequest>) {
    if let Ok(mut m) = model.lock() {
        m.curve_tx = Some(tx.clone());
    }
    let weak = panel.as_weak();
    panel.on_curve_event(move |kind, x, y| {
        let Some(panel) = weak.upgrade() else {
            return;
        };
        let Ok(mut m) = model.lock() else {
            return;
        };
        if let Some(state) = m.state.as_ref().filter(|s| s.pressure_curve.is_some()) {
            let session = state.pressure_curve.as_ref().unwrap().session;
            if !m.curve_draft.pressure || m.curve_draft.session != Some(session) {
                return;
            }
            if matches!(kind.as_str(), "apply" | "cancel-session") {
                let action = PanelAction::FinishPressureCurve {
                    session,
                    expected_config_revision: state.config_revision,
                    points: (kind.as_str() == "apply").then(|| m.curve_draft.points[0].clone()),
                };
                m.submit(&panel, &tx, action);
            } else {
                m.curve_draft.gesture(kind.as_str(), x, y);
                m.display(&panel);
            }
            return;
        }
        let Some(state) = m.state.as_ref().and_then(|s| s.curves) else {
            return;
        };
        if m.curve_draft.session != Some(state.session) {
            return;
        }
        if matches!(kind.as_str(), "apply" | "cancel-session") {
            let apply = kind == "apply";
            if apply
                && (m.curve_draft.dirty || m.curve_draft.sent.is_some() || m.curve_draft.invalid)
            {
                return;
            }
            if !apply {
                m.curve_draft.dirty = false;
            }
            m.submit(
                &panel,
                &tx,
                PanelAction::FinishCurves {
                    session: state.session,
                    expected_sequence: state.sequence,
                    apply,
                },
            );
        } else {
            m.curve_draft.gesture(kind.as_str(), x, y);
            m.flush_curve(&panel);
            m.display(&panel);
        }
    });
}

/// The Dev gallery shares the same graph and editing model but has no host Tx.
#[cfg(feature = "native-window")]
pub(super) fn wire_gallery(gallery: &crate::ElementGallery) {
    use slint::ComponentHandle;
    use std::cell::RefCell;
    fn show(g: &crate::ElementGallery, d: &Draft) {
        g.set_curve_path(d.path.clone());
        let anchors = d.points[d.channel]
            .iter()
            .enumerate()
            .map(|(i, p)| CurveAnchor {
                x: i32::from(p[0]),
                y: i32::from(p[1]),
                selected: Some(i) == d.selected,
            })
            .collect::<Vec<_>>();
        g.set_curve_anchors(ModelRc::from(Rc::new(VecModel::from(anchors))));
    }
    let mut draft = Draft::default();
    draft.sync(Some(CurvesState {
        session: 1,
        sequence: 0,
        preview: true,
    }));
    draft.points[0].insert(1, [50, 172]);
    draft.selected = Some(1);
    draft.rebuild();
    show(gallery, &draft);
    let model = Rc::new(RefCell::new(draft));
    let weak = gallery.as_weak();
    gallery.on_curve_sample(move |kind, x, y| {
        if let Some(g) = weak.upgrade() {
            let mut d = model.borrow_mut();
            d.gesture(kind.as_str(), x, y);
            show(&g, &d);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn endpoints_cannot_be_deleted_even_when_dragged_out() {
        let mut draft = Draft::default();
        draft.sync(Some(CurvesState {
            session: 1,
            sequence: 0,
            preview: true,
        }));
        draft.gesture("down", 0., 255.);
        draft.gesture("move", -90., -90.);
        draft.gesture("up", -90., -90.);
        assert_eq!(draft.points[0], vec![[0, 255], [255, 255]]);
        assert!(!draft.can_delete());
        draft.gesture("delete", 0., 0.);
        assert_eq!(draft.points[0].len(), 2);
    }
}
