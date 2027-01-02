//! Local gradient UI draft, shared by live panel and isolated Dev gallery.
use super::*;
use crate::{GradientMarker, GradientView};
use slint::{Image, ModelRc, Rgba8Pixel, SharedPixelBuffer, VecModel};
use sutu_core_color::gradient::{ColorSource, ColorStop, GradientRamp as Ramp, OpacityStop};
use sutu_native_protocol::{
    GradientColorStop, GradientOpacityStop, GradientSettings, GradientShape, GradientSource,
    GradientState, MAX_GRADIENT_STOPS,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Target {
    Alpha(usize),
    Color(usize),
    AlphaMid(usize),
    ColorMid(usize),
}
impl Target {
    fn top(self) -> bool {
        matches!(self, Self::Alpha(_) | Self::AlphaMid(_))
    }
    fn mid(self) -> bool {
        matches!(self, Self::AlphaMid(_) | Self::ColorMid(_))
    }
}
fn pack(rgb: [u8; 3]) -> i32 {
    i32::from(rgb[0]) * 65536 + i32::from(rgb[1]) * 256 + i32::from(rgb[2])
}
fn unpack(v: i32) -> [u8; 3] {
    [
        ((v >> 16) & 255) as u8,
        ((v >> 8) & 255) as u8,
        (v & 255) as u8,
    ]
}
fn percent(v: u16) -> i32 {
    (i32::from(v) + 50) / 100
}
fn basis(v: f32) -> u16 {
    (v.clamp(0., 100.) * 100.).round() as u16
}
fn x_basis(x: f32) -> u16 {
    ((x - 18.) / 236. * 10000.).round().clamp(0., 10000.) as u16
}
fn normalized(v: u16) -> f64 {
    f64::from(v) / 10000.
}
fn source_index(v: GradientSource) -> i32 {
    match v {
        GradientSource::Fixed => 0,
        GradientSource::Foreground => 1,
        GradientSource::Background => 2,
    }
}
fn shape_index(v: GradientShape) -> i32 {
    match v {
        GradientShape::Linear => 0,
        GradientShape::Radial => 1,
        GradientShape::Angle => 2,
        GradientShape::Reflected => 3,
        GradientShape::Diamond => 4,
    }
}

#[derive(Clone)]
struct Drag {
    prior: GradientSettings,
    origin_x: f32,
    origin_y: f32,
    offset: f32,
    moved: bool,
}
#[derive(Default)]
pub(super) struct Draft {
    active: bool,
    token: String,
    settings: GradientSettings,
    fg: [u8; 3],
    bg: [u8; 3],
    selected: Option<Target>,
    drag: Option<Drag>,
    rejected: bool,
}
impl Draft {
    pub(super) fn sync(&mut self, state: Option<&HostState>, pending: bool) {
        let Some((s, g)) = state.and_then(|s| s.gradient.as_ref().map(|g| (s, g))) else {
            self.active = false;
            self.drag = None;
            self.selected = None;
            self.token.clear();
            return;
        };
        let token = format!("{}:{}:{}", s.panel_lease, s.document, s.config_revision);
        let replaced = self.token != token;
        if replaced || (!pending && self.drag.is_none()) {
            self.sync_settings(g);
            if replaced {
                self.drag = None;
            }
        }
        self.token = token;
        self.active = true;
    }
    fn sync_settings(&mut self, g: &GradientState) {
        self.settings = g.settings.clone();
        self.fg = g.foreground;
        self.bg = g.background;
        self.rejected = g.budget_rejected;
        if self.selected.is_some_and(|t| !self.target_valid(t)) {
            self.selected = None;
        }
    }
    fn target_valid(&self, t: Target) -> bool {
        match t {
            Target::Alpha(i) | Target::AlphaMid(i) => i < self.settings.alphas.len(),
            Target::Color(i) | Target::ColorMid(i) => i < self.settings.colors.len(),
        }
    }
    fn rgb(&self, s: GradientColorStop) -> [u8; 3] {
        match s.2 {
            GradientSource::Fixed => s.3,
            GradientSource::Foreground => self.fg,
            GradientSource::Background => self.bg,
        }
    }
    fn ramp(&self) -> Ramp {
        let color = self
            .settings
            .colors
            .iter()
            .map(|s| ColorStop {
                position: normalized(s.0),
                midpoint: normalized(s.1),
                source: match s.2 {
                    GradientSource::Fixed => ColorSource::Fixed,
                    GradientSource::Foreground => ColorSource::Foreground,
                    GradientSource::Background => ColorSource::Background,
                },
                rgb: s.3,
            })
            .collect::<Vec<_>>();
        let alpha = self
            .settings
            .alphas
            .iter()
            .map(|s| OpacityStop {
                position: normalized(s.0),
                midpoint: normalized(s.1),
                opacity: normalized(s.2),
            })
            .collect::<Vec<_>>();
        // The rails always edit the unreversed source preset; application toggles
        // are separate, keeping marker positions and hit testing stable.
        Ramp::new(&color, &alpha, self.fg, self.bg, false, true)
            .expect("bounded authoritative ramp")
    }
    fn ordered(&self, top: bool) -> Vec<usize> {
        let count = if top {
            self.settings.alphas.len()
        } else {
            self.settings.colors.len()
        };
        let mut ids = (0..count).collect::<Vec<_>>();
        ids.sort_by_key(|&i| {
            self.position(if top {
                Target::Alpha(i)
            } else {
                Target::Color(i)
            })
        });
        ids
    }
    fn position(&self, t: Target) -> u16 {
        match t {
            Target::Alpha(i) | Target::AlphaMid(i) => self.settings.alphas[i].0,
            Target::Color(i) | Target::ColorMid(i) => self.settings.colors[i].0,
        }
    }
    fn midpoint(&self, t: Target) -> u16 {
        match t {
            Target::Alpha(i) | Target::AlphaMid(i) => self.settings.alphas[i].1,
            Target::Color(i) | Target::ColorMid(i) => self.settings.colors[i].1,
        }
    }
    fn markers(&self) -> Vec<(Target, u16, i32)> {
        let mut result = Vec::new();
        for top in [true, false] {
            let ordered = self.ordered(top);
            for &i in &ordered {
                let t = if top {
                    Target::Alpha(i)
                } else {
                    Target::Color(i)
                };
                let rgb = if top {
                    let g = ((10000 - u32::from(self.settings.alphas[i].2)) * 255 / 10000) as u8;
                    pack([g; 3])
                } else {
                    pack(self.rgb(self.settings.colors[i]))
                };
                result.push((t, self.position(t), rgb));
            }
            for pair in ordered.windows(2) {
                let l = if top {
                    Target::Alpha(pair[0])
                } else {
                    Target::Color(pair[0])
                };
                let r = if top {
                    Target::AlphaMid(pair[1])
                } else {
                    Target::ColorMid(pair[1])
                };
                let a = self.position(l);
                let b = self.position(r);
                if b > a {
                    let x = u32::from(a) + u32::from(b - a) * u32::from(self.midpoint(r)) / 10000;
                    result.push((r, x as u16, 0));
                }
            }
        }
        result
    }
    fn can_delete(&self, t: Target) -> bool {
        match t {
            Target::Alpha(_) => self.settings.alphas.len() > 2,
            Target::Color(_) => self.settings.colors.len() > 2,
            _ => false,
        }
    }
    fn delete(&mut self, t: Target) {
        if self.can_delete(t) {
            match t {
                Target::Alpha(i) => {
                    self.settings.alphas.remove(i);
                }
                Target::Color(i) => {
                    self.settings.colors.remove(i);
                }
                _ => {}
            }
            self.selected = None;
        }
    }
    fn down(&mut self, x: f32, y: f32) {
        if !(6. ..=266.).contains(&x) || !(0. ..=142.).contains(&y) {
            return;
        }
        let hit = self
            .markers()
            .into_iter()
            .map(|(t, p, _)| {
                let mx = 18. + 236. * p as f32 / 10000.;
                let my = match (t.top(), t.mid()) {
                    (true, true) => 39.,
                    (false, true) => 99.,
                    (true, false) => 16.,
                    (false, false) => 114.,
                };
                (t, (mx - x).powi(2) + (my - y).powi(2))
            })
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .filter(|a| a.1 <= 121.)
            .map(|a| a.0);
        let prior = self.settings.clone();
        let offset = hit
            .and_then(|t| {
                self.markers()
                    .into_iter()
                    .find(|v| v.0 == t)
                    .map(|v| x - (18. + 236. * f32::from(v.1) / 10000.))
            })
            .unwrap_or(0.);
        if let Some(hit) = hit {
            self.selected = Some(hit);
        } else if y < 50. && self.settings.alphas.len() < MAX_GRADIENT_STOPS {
            let pos = x_basis(x);
            let a = (self.ramp().sample(normalized(pos))[3] * 10000.).round() as u16;
            self.selected = Some(Target::Alpha(self.settings.alphas.len()));
            self.settings.alphas.push(GradientOpacityStop(pos, 5000, a));
        } else if y > 88. && self.settings.colors.len() < MAX_GRADIENT_STOPS {
            let pos = x_basis(x);
            let c = self.ramp().sample(normalized(pos));
            let rgb = std::array::from_fn(|i| (255. * c[i]).round() as u8);
            self.selected = Some(Target::Color(self.settings.colors.len()));
            self.settings
                .colors
                .push(GradientColorStop(pos, 5000, GradientSource::Fixed, rgb));
        } else {
            return;
        }
        self.drag = Some(Drag {
            prior,
            origin_x: x,
            origin_y: y,
            offset,
            moved: false,
        });
    }
    fn move_to(&mut self, x: f32, y: f32) {
        let Some(d) = self.drag.as_mut() else {
            return;
        };
        if !d.moved && (x - d.origin_x).hypot(y - d.origin_y) < 3. {
            return;
        }
        d.moved = true;
        let p = x_basis(x - d.offset);
        let Some(t) = self.selected else {
            return;
        };
        match t {
            Target::Alpha(i) => self.settings.alphas[i].0 = p,
            Target::Color(i) => self.settings.colors[i].0 = p,
            Target::AlphaMid(i) | Target::ColorMid(i) => {
                let order = self.ordered(t.top());
                let Some(previous) = order
                    .iter()
                    .position(|v| *v == i)
                    .and_then(|j| j.checked_sub(1))
                    .map(|j| order[j])
                else {
                    return;
                };
                let a = self.position(if t.top() {
                    Target::Alpha(previous)
                } else {
                    Target::Color(previous)
                });
                let b = self.position(t);
                if b > a {
                    let m = ((f32::from(p) - f32::from(a)) / f32::from(b - a) * 10000.)
                        .round()
                        .clamp(500., 9500.) as u16;
                    if t.top() {
                        self.settings.alphas[i].1 = m;
                    } else {
                        self.settings.colors[i].1 = m;
                    }
                }
            }
        }
    }
    fn event(&mut self, k: &str, x: f32, y: f32) -> bool {
        if !self.active || !x.is_finite() || !y.is_finite() {
            return false;
        }
        let prior = self.settings.clone();
        match k {
            "down" => {
                self.down(x, y);
                return false;
            }
            "move" => {
                // A stop leaving the entire editor is deleted immediately and
                // the drag is retired. A late move/up cannot recreate it.
                if (x < 0. || x > 272. || y < -110. || y > 276.)
                    && self.selected.is_some_and(|t| !t.mid())
                {
                    if let Some(d) = self.drag.take() {
                        if let Some(t) = self.selected.filter(|t| self.can_delete(*t)) {
                            self.delete(t);
                        } else {
                            self.settings = d.prior.clone();
                            if self.selected.is_some_and(|t| !self.target_valid(t)) {
                                self.selected = None;
                            }
                        }
                        return self.settings != d.prior;
                    }
                }
                self.move_to(x, y);
                return false;
            }
            "cancel" => {
                if let Some(d) = self.drag.take() {
                    self.settings = d.prior;
                }
                if self.selected.is_some_and(|t| !self.target_valid(t)) {
                    self.selected = None;
                }
                return false;
            }
            "up" => {
                self.move_to(x, y);
                let Some(d) = self.drag.take() else {
                    return false;
                };
                // Ramp is 110px inside the 386px editor, so deletion requires
                // leaving the entire editor block rather than merely the bar.
                if x < 0. || x > 272. || y < -110. || y > 276. {
                    if let Some(t) = self.selected.filter(|t| self.can_delete(*t)) {
                        self.delete(t);
                    } else {
                        self.settings = d.prior.clone();
                        if self.selected.is_some_and(|t| !self.target_valid(t)) {
                            self.selected = None;
                        }
                    }
                }
                return d.prior != self.settings;
            }
            "shape" => {
                if let Some(v) = [
                    GradientShape::Linear,
                    GradientShape::Radial,
                    GradientShape::Angle,
                    GradientShape::Reflected,
                    GradientShape::Diamond,
                ]
                .get(x as usize)
                {
                    self.settings.shape = *v;
                }
            }
            "blend" => {
                if let Some(v) = PanelBlendMode::from_ui_index(x as i32) {
                    self.settings.blend = v;
                }
            }
            "opacity" => self.settings.opacity = x.clamp(0., 100.) as u8,
            "reverse" => self.settings.reverse = !self.settings.reverse,
            "dither" => self.settings.dither = !self.settings.dither,
            "transparency" => self.settings.transparency = !self.settings.transparency,
            "delete" => {
                if let Some(t) = self.selected {
                    self.delete(t);
                }
            }
            "location" => match self.selected {
                Some(Target::Alpha(i)) => self.settings.alphas[i].0 = basis(x),
                Some(Target::Color(i)) => self.settings.colors[i].0 = basis(x),
                _ => {}
            },
            "value" => match self.selected {
                Some(Target::Alpha(i)) => self.settings.alphas[i].2 = basis(x),
                Some(Target::AlphaMid(i)) => self.settings.alphas[i].1 = basis(x).clamp(500, 9500),
                Some(Target::ColorMid(i)) => self.settings.colors[i].1 = basis(x).clamp(500, 9500),
                _ => {}
            },
            "source" => {
                if let Some(Target::Color(i)) = self.selected {
                    if let Some(s) = [
                        GradientSource::Fixed,
                        GradientSource::Foreground,
                        GradientSource::Background,
                    ]
                    .get(x as usize)
                    {
                        if *s == GradientSource::Fixed {
                            self.settings.colors[i].3 = self.rgb(self.settings.colors[i]);
                        }
                        self.settings.colors[i].2 = *s;
                    }
                }
            }
            "color" => {
                if let Some(Target::Color(i)) = self.selected {
                    self.settings.colors[i].2 = GradientSource::Fixed;
                    self.settings.colors[i].3 = unpack(x as i32);
                }
            }
            _ => {}
        }
        prior != self.settings
    }
    fn view(&self) -> GradientView {
        let ramp = self.ramp();
        let mut pixels = SharedPixelBuffer::<Rgba8Pixel>::new(236, 1);
        for (i, p) in pixels.make_mut_bytes().as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let c = ramp.sample(i as f64 / 235.);
            for j in 0..4 {
                p[j] = (c[j].clamp(0., 1.) * 255.).round() as u8;
            }
        }
        let markers = self
            .markers()
            .into_iter()
            .map(|(t, p, rgb)| GradientMarker {
                position: p as f32 / 10000.,
                top: t.top(),
                midpoint: t.mid(),
                rgb,
                selected: self.selected == Some(t),
            })
            .collect::<Vec<_>>();
        let (location, value, source, rgb) = match self.selected {
            Some(t @ Target::Alpha(i)) => (
                percent(self.position(t)),
                percent(self.settings.alphas[i].2),
                0,
                0,
            ),
            Some(t @ Target::Color(i)) => (
                percent(self.position(t)),
                0,
                source_index(self.settings.colors[i].2),
                pack(self.rgb(self.settings.colors[i])),
            ),
            Some(t) => (0, percent(self.midpoint(t)), 0, 0),
            None => (0, 0, 0, 0),
        };
        GradientView {
            token: format!("{}:{:?}", self.token, self.selected).into(),
            shape: shape_index(self.settings.shape),
            blend: self.settings.blend.ui_index(),
            opacity: self.settings.opacity.into(),
            reverse: self.settings.reverse,
            dither: self.settings.dither,
            transparency: self.settings.transparency,
            ramp: Image::from_rgba8(pixels),
            markers: ModelRc::new(VecModel::from(markers)),
            selected: self.selected.is_some(),
            selected_midpoint: self.selected.is_some_and(Target::mid),
            selected_opacity: self.selected.is_some_and(Target::top),
            location,
            value,
            source,
            rgb,
            can_delete: self.selected.is_some_and(|t| self.can_delete(t)),
            budget_rejected: self.rejected,
        }
    }
    pub(super) fn show(&self, panel: &Panel) {
        if self.active {
            panel.set_gradient_view(self.view());
        }
    }
}
pub(super) fn wire(panel: &Panel, model: Arc<Mutex<Client>>, tx: SyncSender<PanelRequest>) {
    let weak = panel.as_weak();
    panel.on_gradient_event(move |kind, x, y| {
        let Some(panel) = weak.upgrade() else {
            return;
        };
        let Ok(mut m) = model.lock() else {
            return;
        };
        if m.pending.is_some()
            || !m.accepting
            || m.state
                .as_ref()
                .is_none_or(|s| s.drawing || s.gradient.is_none())
        {
            return;
        }
        let changed = m.gradient_draft.event(kind.as_str(), x, y);
        if changed {
            let settings = m.gradient_draft.settings.clone();
            let rev = m.state.as_ref().unwrap().config_revision;
            m.submit(
                &panel,
                &tx,
                PanelAction::SetGradient {
                    expected_config_revision: rev,
                    settings,
                },
            );
        } else {
            m.gradient_draft.show(&panel);
        }
    });
}
#[cfg(feature = "native-window")]
pub(super) fn wire_gallery(g: &crate::ElementGallery) {
    let draft = Rc::new(RefCell::new(Draft {
        active: true,
        token: "gallery-gradient".into(),
        fg: [240, 75, 27],
        bg: [60, 55, 50],
        ..Default::default()
    }));
    g.set_gradient_view(draft.borrow().view());
    let weak = g.as_weak();
    g.on_gradient_sample(move |k, x, y| {
        if let Some(g) = weak.upgrade() {
            let mut d = draft.borrow_mut();
            d.event(k.as_str(), x, y);
            g.set_gradient_view(d.view());
        }
    });
}
