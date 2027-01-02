//! Natural cubic curves used by the original Sutu image adjustment. The
//! graph and 8-bit transfer LUT share this evaluator; do not clamp segment
//! overshoot until sampling output, or substitute monotone interpolation.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum CurveEndpoints {
    ImplicitCorners,
    ControlPoints,
}

#[derive(Clone, Debug)]
pub struct NaturalCurve {
    nodes: Vec<[u8; 2]>,
    second: Vec<f64>,
}
impl NaturalCurve {
    pub fn new(points: &[[u8; 2]], mode: CurveEndpoints) -> Self {
        let mut values = [None; 256];
        for &[x, y] in points {
            values[x as usize] = Some(y);
        }
        if mode == CurveEndpoints::ImplicitCorners {
            values[0].get_or_insert(0);
            values[255].get_or_insert(255);
        }
        let mut nodes: Vec<_> = values
            .iter()
            .enumerate()
            .filter_map(|(x, y)| y.map(|y| [x as u8, y]))
            .collect();
        if nodes.len() < 2 {
            nodes = vec![[0, 0], [255, 255]];
        }
        let n = nodes.len();
        let mut second = vec![0.; n];
        let mut work = vec![0.; n];
        for i in 1..n - 1 {
            let [px, py] = nodes[i - 1].map(f64::from);
            let [x, y] = nodes[i].map(f64::from);
            let [nx, ny] = nodes[i + 1].map(f64::from);
            let denominator = nx - px;
            let sig = (x - px) / denominator;
            let p = sig * second[i - 1] + 2.;
            second[i] = (sig - 1.) / p;
            let slope_next = (ny - y) / (nx - x);
            let slope_prev = (y - py) / (x - px);
            let rhs = (6. * (slope_next - slope_prev)) / denominator;
            work[i] = (rhs - sig * work[i - 1]) / p;
        }
        for k in (0..n - 1).rev() {
            second[k] = second[k] * second[k + 1] + work[k];
        }
        Self { nodes, second }
    }
    pub fn evaluate(&self, input: f64) -> f64 {
        if input.is_nan() {
            return f64::from(self.nodes[0][1]);
        }
        let x = input.clamp(0., 255.);
        let first = self.nodes[0];
        let last = self.nodes[self.nodes.len() - 1];
        if x <= f64::from(first[0]) {
            return f64::from(first[1]);
        }
        if x >= f64::from(last[0]) {
            return f64::from(last[1]);
        }
        let high = self.nodes.partition_point(|v| f64::from(v[0]) <= x);
        let low = high - 1;
        let [lx, ly] = self.nodes[low].map(f64::from);
        let [rx, ry] = self.nodes[high].map(f64::from);
        let width = rx - lx;
        let a = (rx - x) / width;
        let b = (x - lx) / width;
        a * ly
            + b * ry
            + (((a * a * a - a) * self.second[low] + (b * b * b - b) * self.second[high])
                * width
                * width)
                / 6.
    }
    pub fn lut(&self) -> [u8; 256] {
        std::array::from_fn(|x| self.evaluate(x as f64).round().clamp(0., 255.) as u8)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CurvesLuts {
    channels: [[u8; 256]; 4],
}
impl Default for CurvesLuts {
    fn default() -> Self {
        Self {
            channels: [std::array::from_fn(|i| i as u8); 4],
        }
    }
}
impl CurvesLuts {
    pub fn channels(&self) -> &[[u8; 256]; 4] {
        &self.channels
    }
    pub fn set(&mut self, channel: usize, lut: [u8; 256]) -> bool {
        if let Some(current) = self.channels.get_mut(channel) {
            *current = lut;
            true
        } else {
            false
        }
    }
    pub fn identity_channels(&self) -> u32 {
        let mut flags = 0;
        for channel in 0..3 {
            if (0..256).all(|i| self.channels[0][self.channels[channel + 1][i] as usize] == i as u8)
            {
                flags |= 1 << channel;
            }
        }
        flags
    }
    pub fn is_identity(&self) -> bool {
        self.identity_channels() == 7
    }
    /// Individual channel first, then master RGB.
    pub fn map(&self, rgb: [u8; 3]) -> [u8; 3] {
        std::array::from_fn(|i| self.channels[0][self.channels[i + 1][rgb[i] as usize] as usize])
    }
}
