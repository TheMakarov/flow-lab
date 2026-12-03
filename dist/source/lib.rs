//! FLOW LAB — the physics lives here, in Rust.
//!
//! Read in this order: FundamentalDiagram → Road → Network::advance.
//! Units: kilometres, hours, vehicles. Only the browser-facing clock uses seconds.
//! LWR treats traffic like a continuous fluid; the drawn cars are visual tracers.

use std::cell::RefCell;
mod science;

pub const CELLS: usize = 80;
pub const JAM_DENSITY: f64 = 140.0; // vehicles / km / lane; every road has one lane
pub const CFL_LIMIT: f64 = 0.85;

/// Greenshields is ONE choice of speed–density relationship within LWR.
///
/// ```
/// use flow_lab::FundamentalDiagram;
/// let road = FundamentalDiagram { free_speed: 90.0, jam_density: 140.0 };
/// assert_eq!(road.flow(70.0), road.capacity());
/// assert_eq!(road.wave_speed(70.0), 0.0);
/// ```
#[derive(Clone, Copy, Debug)]
pub struct FundamentalDiagram {
    pub free_speed: f64,
    pub jam_density: f64,
}

impl FundamentalDiagram {
    pub fn speed(self, density: f64) -> f64 {
        self.free_speed * (1.0 - density / self.jam_density).clamp(0.0, 1.0)
    }
    pub fn flow(self, density: f64) -> f64 {
        density * self.speed(density)
    }
    pub fn critical_density(self) -> f64 {
        self.jam_density / 2.0
    }
    pub fn capacity(self) -> f64 {
        self.free_speed * self.jam_density / 4.0
    }
    /// Information can travel upstream even though vehicles move downstream.
    pub fn wave_speed(self, density: f64) -> f64 {
        self.free_speed * (1.0 - 2.0 * density / self.jam_density)
    }
    pub fn demand(self, density: f64) -> f64 {
        if density <= self.critical_density() {
            self.flow(density)
        } else {
            self.capacity()
        }
    }
    pub fn supply(self, density: f64) -> f64 {
        if density <= self.critical_density() {
            self.capacity()
        } else {
            self.flow(density)
        }
    }
    /// Exact Godunov interface flux for a concave traffic fundamental diagram.
    pub fn godunov(self, left: f64, right: f64) -> f64 {
        self.demand(left).min(self.supply(right))
    }
}

#[derive(Clone, Debug)]
pub struct Node {
    pub x: f64,
    pub y: f64,
}

#[derive(Clone, Debug)]
pub struct Road {
    pub from: usize,
    pub to: usize,
    pub length: f64,
    pub model: FundamentalDiagram,
    pub initial_fraction: f64,
    pub density: [f64; CELLS],
    // One interface more than cells: the first/last are the road boundaries.
    flux: [f64; CELLS + 1],
    previous: [f64; CELLS],
    last_hours: f64,
    cumulative_in: f64,
    cumulative_out: f64,
}

impl Road {
    pub fn new(from: usize, to: usize, length: f64, speed: f64, fraction: f64) -> Self {
        Self {
            from,
            to,
            length,
            model: FundamentalDiagram {
                free_speed: speed,
                jam_density: JAM_DENSITY,
            },
            initial_fraction: fraction,
            density: [fraction * JAM_DENSITY; CELLS],
            flux: [0.0; CELLS + 1],
            previous: [fraction * JAM_DENSITY; CELLS],
            last_hours: 0.0,
            cumulative_in: 0.0,
            cumulative_out: 0.0,
        }
    }
    pub fn vehicle_count(&self) -> f64 {
        self.density.iter().sum::<f64>() * self.length / CELLS as f64
    }
    fn internal_fluxes(&mut self) {
        for i in 1..CELLS {
            self.flux[i] = self.model.godunov(self.density[i - 1], self.density[i]);
        }
    }
    fn update(&mut self, hours: f64) {
        let dt_over_dx = hours / (self.length / CELLS as f64);
        self.previous = self.density;
        self.last_hours = hours;
        self.cumulative_in += self.flux[0] * hours;
        self.cumulative_out += self.flux[CELLS] * hours;
        conservative_update(&mut self.density, &self.flux, dt_over_dx);
    }
}

/// Update cell averages. The ratio uses hours/km, flux uses vehicles/hour.
/// Both the live app and the grid-refinement experiment use this same kernel.
fn conservative_update(density: &mut [f64], flux: &[f64], dt_over_dx: f64) {
    for i in 0..density.len() {
        density[i] += dt_over_dx * (flux[i] - flux[i + 1]);
    }
}

#[derive(Debug)]
pub struct Network {
    pub nodes: Vec<Node>,
    pub roads: Vec<Road>,
    pub source_demand: f64,
    pub seconds: f64,
    pub entered: f64,
    pub exited: f64,
    pub initial_cars: f64,
    pub total_steps: u64,
    pub peak_cfl: f64,
    pub last_dt: f64,
    pub last_cfl: f64,
}

impl Default for Network {
    fn default() -> Self {
        Self {
            nodes: vec![],
            roads: vec![],
            source_demand: 2200.0,
            seconds: 0.0,
            entered: 0.0,
            exited: 0.0,
            initial_cars: 0.0,
            total_steps: 0,
            peak_cfl: 0.0,
            last_dt: 0.0,
            last_cfl: 0.0,
        }
    }
}

impl Network {
    pub fn reset_clock(&mut self) {
        self.seconds = 0.0;
        self.total_steps = 0;
        self.peak_cfl = 0.0;
        self.entered = 0.0;
        self.exited = 0.0;
        self.initial_cars = self.roads.iter().map(Road::vehicle_count).sum();
        self.last_dt = 0.0;
        self.last_cfl = 0.0;
    }
    /// Junction rule: equal turns, proportional merge priority, full FIFO.
    ///
    /// Every incoming road wants to send its demand. We scale all those demands
    /// by the tightest downstream supply constraint. Thus no road sends more
    /// than it can, no road receives more than it can, and nothing disappears.
    /// This is an explicit teaching assumption, not a uniquely prescribed LWR rule.
    fn junction_fluxes(&mut self) -> (f64, f64) {
        let mut external_in = 0.0;
        let mut external_out = 0.0;
        for n in 0..self.nodes.len() {
            let incoming: Vec<usize> = (0..self.roads.len())
                .filter(|&i| self.roads[i].to == n)
                .collect();
            let outgoing: Vec<usize> = (0..self.roads.len())
                .filter(|&i| self.roads[i].from == n)
                .collect();
            let demand: f64 = incoming
                .iter()
                .map(|&i| {
                    let r = &self.roads[i];
                    r.model.demand(r.density[CELLS - 1])
                })
                .sum();
            if outgoing.is_empty() {
                // A node with no outgoing roads is an unconstrained exit.
                for &i in &incoming {
                    let r = &mut self.roads[i];
                    r.flux[CELLS] = r.model.demand(r.density[CELLS - 1]);
                    external_out += r.flux[CELLS];
                }
                continue;
            }
            let wanted = if incoming.is_empty() {
                self.source_demand
            } else {
                demand
            };
            let turn = 1.0 / outgoing.len() as f64;
            let mut allowed = wanted;
            for &i in &outgoing {
                let r = &self.roads[i];
                allowed = allowed.min(r.model.supply(r.density[0]) / turn);
            }
            for &i in &outgoing {
                self.roads[i].flux[0] = allowed * turn;
            }
            if incoming.is_empty() {
                external_in += allowed;
            } else {
                let scale = if demand > 0.0 { allowed / demand } else { 0.0 };
                for &i in &incoming {
                    let r = &mut self.roads[i];
                    r.flux[CELLS] = scale * r.model.demand(r.density[CELLS - 1]);
                }
            }
        }
        (external_in, external_out)
    }
    pub fn advance(&mut self, seconds: f64) {
        if self.roads.is_empty() || !seconds.is_finite() || seconds <= 0.0 {
            return;
        }
        self.peak_cfl = 0.0;
        let safe_hours = self
            .roads
            .iter()
            .map(|r| CFL_LIMIT * r.length / CELLS as f64 / r.model.free_speed)
            .fold(f64::INFINITY, f64::min);
        let mut remaining = seconds.min(120.0) / 3600.0;
        while remaining > 1e-12 {
            let dt = safe_hours.min(remaining);
            for road in &mut self.roads {
                road.internal_fluxes();
            }
            let (arrivals, departures) = self.junction_fluxes();
            for road in &mut self.roads {
                road.update(dt);
            }
            self.entered += arrivals * dt;
            self.exited += departures * dt;
            self.seconds += dt * 3600.0;
            self.last_dt = dt * 3600.0;
            self.last_cfl = self
                .roads
                .iter()
                .map(|r| r.model.free_speed * dt / (r.length / CELLS as f64))
                .fold(0.0, f64::max);
            self.total_steps += 1;
            self.peak_cfl = self.peak_cfl.max(self.last_cfl);
            remaining -= dt;
        }
    }
    pub fn metric(&self, id: u32) -> f64 {
        let cars: f64 = self.roads.iter().map(Road::vehicle_count).sum();
        let length: f64 = self.roads.iter().map(|r| r.length).sum();
        match id {
            0 => self.seconds,
            1 => cars,
            2 => {
                if length > 0.0 {
                    cars / length
                } else {
                    0.0
                }
            }
            3 => {
                self.roads
                    .iter()
                    .map(|r| {
                        r.density.iter().map(|&k| k * r.model.speed(k)).sum::<f64>() * r.length
                            / CELLS as f64
                    })
                    .sum::<f64>()
                    / cars.max(1e-12)
            }
            4 => self
                .roads
                .iter()
                .map(|r| {
                    r.density
                        .iter()
                        .filter(|&&k| k > r.model.critical_density())
                        .count() as f64
                        * r.length
                        / CELLS as f64
                })
                .sum(),
            5 => self.entered,
            6 => self.exited,
            7 => cars - (self.initial_cars + self.entered - self.exited),
            8 => self.last_dt,
            9 => self.last_cfl,
            10 => length,
            17 => self.total_steps as f64,
            18 => self.peak_cfl,
            _ => f64::NAN,
        }
    }
}

/// A single-road Riemann experiment uses exactly the same finite-volume update.
pub struct SingleRoad {
    pub road: Road,
    pub left: f64,
    pub right: f64,
    pub scenario: u32,
    pub seconds: f64,
    pub entered: f64,
    pub exited: f64,
    pub initial: f64,
    pub total_steps: u64,
    pub peak_cfl: f64,
}
impl Default for SingleRoad {
    fn default() -> Self {
        Self::new(0, 90.0, 0.35, 0.90)
    }
}
impl SingleRoad {
    pub fn new(scenario: u32, speed: f64, left: f64, right: f64) -> Self {
        let mut road = Road::new(0, 1, 5.0, speed, left);
        for (i, k) in road.density.iter_mut().enumerate() {
            let x = (i as f64 + 0.5) / CELLS as f64;
            *k = JAM_DENSITY
                * match scenario {
                    2 => left + (right - left) * (-((x - 0.35) / 0.11).powi(2)).exp(),
                    _ => {
                        if x < 0.5 {
                            left
                        } else {
                            right
                        }
                    }
                };
        }
        road.previous = road.density;
        let initial = road.vehicle_count();
        Self {
            road,
            left: left * JAM_DENSITY,
            right: right * JAM_DENSITY,
            scenario,
            seconds: 0.0,
            entered: 0.0,
            exited: 0.0,
            initial,
            total_steps: 0,
            peak_cfl: 0.0,
        }
    }
    pub fn advance(&mut self, seconds: f64) {
        if !seconds.is_finite() || seconds <= 0.0 {
            return;
        }
        self.peak_cfl = 0.0;
        let safe = CFL_LIMIT * self.road.length / CELLS as f64 / self.road.model.free_speed;
        let mut remaining = seconds.min(120.0) / 3600.0;
        while remaining > 1e-12 {
            let dt = safe.min(remaining);
            self.road.internal_fluxes();
            if self.scenario == 2 {
                let f = self
                    .road
                    .model
                    .godunov(self.road.density[CELLS - 1], self.road.density[0]);
                self.road.flux[0] = f;
                self.road.flux[CELLS] = f;
            } else {
                self.road.flux[0] = self.road.model.godunov(self.left, self.road.density[0]);
                self.road.flux[CELLS] = self
                    .road
                    .model
                    .godunov(self.road.density[CELLS - 1], self.right);
            }
            self.entered += self.road.flux[0] * dt;
            self.exited += self.road.flux[CELLS] * dt;
            self.road.update(dt);
            self.seconds += dt * 3600.0;
            self.total_steps += 1;
            self.peak_cfl = self
                .peak_cfl
                .max(self.road.model.free_speed * dt / (self.road.length / CELLS as f64));
            remaining -= dt;
        }
    }
    pub fn shock_speed(&self) -> f64 {
        if self.scenario == 2 || self.right <= self.left {
            return f64::NAN;
        }
        (self.road.model.flow(self.right) - self.road.model.flow(self.left))
            / (self.right - self.left)
    }
}

thread_local! {
    static NETWORK: RefCell<Network> = RefCell::new(Network::default());
    static SINGLE: RefCell<SingleRoad> = RefCell::new(SingleRoad::default());
}

// Small, explicit browser API. No generated bindings, JavaScript physics, or crates.
#[unsafe(no_mangle)]
pub extern "C" fn network_clear() {
    NETWORK.with(|n| *n.borrow_mut() = Network::default());
}
#[unsafe(no_mangle)]
pub extern "C" fn node_add(x: f64, y: f64) -> i32 {
    NETWORK.with(|n| {
        let mut n = n.borrow_mut();
        if n.nodes.len() >= 24 {
            return -1;
        }
        let i = n.nodes.len();
        n.nodes.push(Node { x, y });
        i as i32
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn road_add(from: u32, to: u32, length: f64, speed: f64, fraction: f64) -> i32 {
    NETWORK.with(|n| {
        let mut n = n.borrow_mut();
        if n.roads.len() >= 36
            || from == to
            || from as usize >= n.nodes.len()
            || to as usize >= n.nodes.len()
            || !length.is_finite()
            || length < 0.2
            || !(10.0..=130.0).contains(&speed)
            || !(0.0..=1.0).contains(&fraction)
        {
            return -1;
        }
        let i = n.roads.len();
        n.roads.push(Road::new(
            from as usize,
            to as usize,
            length,
            speed,
            fraction,
        ));
        n.reset_clock();
        i as i32
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn source_demand(value: f64) {
    NETWORK.with(|n| n.borrow_mut().source_demand = value.clamp(0.0, 6000.0));
}
#[unsafe(no_mangle)]
pub extern "C" fn network_advance(seconds: f64) {
    NETWORK.with(|n| n.borrow_mut().advance(seconds));
}
#[unsafe(no_mangle)]
pub extern "C" fn network_metric(id: u32) -> f64 {
    NETWORK.with(|n| n.borrow().metric(id))
}
#[unsafe(no_mangle)]
pub extern "C" fn road_density_ptr(index: u32) -> *const f64 {
    NETWORK.with(|n| {
        n.borrow()
            .roads
            .get(index as usize)
            .map_or(std::ptr::null(), |r| r.density.as_ptr())
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn cell_count() -> u32 {
    CELLS as u32
}
#[unsafe(no_mangle)]
pub extern "C" fn single_reset(scenario: u32, speed: f64, left: f64, right: f64) {
    SINGLE.with(|s| {
        *s.borrow_mut() = SingleRoad::new(
            scenario.min(3),
            speed.clamp(10.0, 130.0),
            left.clamp(0.0, 1.0),
            right.clamp(0.0, 1.0),
        )
    });
}
#[unsafe(no_mangle)]
pub extern "C" fn single_advance(seconds: f64) {
    SINGLE.with(|s| s.borrow_mut().advance(seconds));
}
#[unsafe(no_mangle)]
pub extern "C" fn single_density_ptr() -> *const f64 {
    SINGLE.with(|s| s.borrow().road.density.as_ptr())
}
#[unsafe(no_mangle)]
pub extern "C" fn single_metric(id: u32) -> f64 {
    SINGLE.with(|s| {
        let s = s.borrow();
        match id {
            0 => s.seconds,
            1 => s.road.vehicle_count(),
            5 => s.entered,
            6 => s.exited,
            7 => s.road.vehicle_count() - (s.initial + s.entered - s.exited),
            11 => s.shock_speed(),
            17 => s.total_steps as f64,
            18 => s.peak_cfl,
            _ => f64::NAN,
        }
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn speed_at(k: f64, v: f64) -> f64 {
    FundamentalDiagram {
        free_speed: v,
        jam_density: JAM_DENSITY,
    }
    .speed(k)
}
#[unsafe(no_mangle)]
pub extern "C" fn flow_at(k: f64, v: f64) -> f64 {
    FundamentalDiagram {
        free_speed: v,
        jam_density: JAM_DENSITY,
    }
    .flow(k)
}
#[unsafe(no_mangle)]
pub extern "C" fn wave_at(k: f64, v: f64) -> f64 {
    FundamentalDiagram {
        free_speed: v,
        jam_density: JAM_DENSITY,
    }
    .wave_speed(k)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn diagram() -> FundamentalDiagram {
        FundamentalDiagram {
            free_speed: 90.0,
            jam_density: 140.0,
        }
    }
    #[test]
    fn fundamental_diagram_has_correct_limits() {
        let m = diagram();
        assert_eq!(m.speed(0.0), 90.0);
        assert_eq!(m.speed(140.0), 0.0);
        assert_eq!(m.flow(0.0), 0.0);
        assert_eq!(m.flow(140.0), 0.0);
        assert_eq!(m.flow(70.0), 3150.0);
        assert_eq!(m.wave_speed(70.0), 0.0);
    }
    #[test]
    fn godunov_handles_transonic_rarefaction() {
        let m = diagram();
        assert_eq!(m.godunov(140.0, 0.0), 3150.0);
        assert_eq!(m.godunov(0.0, 140.0), 0.0);
    }
    #[test]
    fn uniform_state_stays_uniform() {
        let mut s = SingleRoad::new(3, 90.0, 0.3, 0.3);
        s.advance(100.0);
        assert!(s.road.density.iter().all(|&k| (k - 42.0).abs() < 1e-10));
    }
    #[test]
    fn closed_pulse_conserves_mass() {
        let mut s = SingleRoad::new(2, 90.0, 0.1, 0.75);
        for _ in 0..20 {
            s.advance(100.0);
        }
        assert!((s.road.vehicle_count() - s.initial).abs() < 1e-8);
    }
    #[test]
    fn shock_and_rarefaction_match_exact_solution() {
        for (l, r) in [(0.35, 0.9), (0.9, 0.05)] {
            let mut s = SingleRoad::new(0, 90.0, l, r);
            s.advance(60.0);
            let mut error = 0.0;
            for (i, &k) in s.road.density.iter().enumerate() {
                let x = (i as f64 + 0.5) * 5.0 / CELLS as f64;
                let xi = (x - 2.5) / (60.0 / 3600.0);
                let exact = if l < r {
                    if xi < 90.0 * (1.0 - l - r) { l } else { r }
                } else if xi < 90.0 * (1.0 - 2.0 * l) {
                    l
                } else if xi > 90.0 * (1.0 - 2.0 * r) {
                    r
                } else {
                    0.5 * (1.0 - xi / 90.0)
                };
                error += (k / 140.0 - exact).abs() / CELLS as f64;
            }
            assert!(error < 0.035, "mean density error {error}");
        }
    }
    #[test]
    fn merge_conserves_vehicles_and_respects_bounds() {
        let mut n = Network::default();
        n.nodes = (0..4).map(|_| Node { x: 0.0, y: 0.0 }).collect();
        n.roads = vec![
            Road::new(0, 2, 1.0, 90.0, 0.25),
            Road::new(1, 2, 1.0, 90.0, 0.25),
            Road::new(2, 3, 1.0, 35.0, 0.6),
        ];
        n.reset_clock();
        for _ in 0..50 {
            n.advance(30.0);
        }
        assert!(n.metric(7).abs() < 1e-8);
        assert!(n.last_cfl <= CFL_LIMIT + 1e-10);
        assert!(n.roads.iter().all(|r| {
            r.density
                .iter()
                .all(|&k| (-1e-9..=140.0 + 1e-9).contains(&k))
        }));
        assert!(n.roads[0].density[CELLS - 1] > 70.0, "merge should queue");
    }
    #[test]
    fn diverge_has_equal_turns_and_conserves_flux() {
        let mut n = Network::default();
        n.nodes = (0..4).map(|_| Node { x: 0.0, y: 0.0 }).collect();
        n.roads = vec![
            Road::new(0, 1, 1.0, 90.0, 0.4),
            Road::new(1, 2, 1.0, 90.0, 0.1),
            Road::new(1, 3, 1.0, 30.0, 0.9),
        ];
        n.junction_fluxes();
        assert!((n.roads[0].flux[CELLS] - n.roads[1].flux[0] - n.roads[2].flux[0]).abs() < 1e-10);
        assert_eq!(n.roads[1].flux[0], n.roads[2].flux[0]);
    }
}
