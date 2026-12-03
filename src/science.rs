//! Scientific instrumentation; density is never altered to hide a failed check.
//! The exact benchmark is an infinite-road Riemann problem. At t ≤ 90 seconds,
//! its waves remain inside this 5 km domain with vf = 90 km/h.
use super::*;

fn cell_value(road: &Road, cell: usize, field: u32) -> f64 {
    let i = cell.min(CELLS - 1);
    let dx = road.length / CELLS as f64;
    match field {
        0 => road.previous[i],
        1 => road.density[i],
        2 => road.flux[i],
        3 => road.flux[i + 1],
        4 => road.model.demand(road.previous[i]),
        5 => road.model.supply(road.previous[i]),
        6 => {
            if i > 0 {
                road.model.demand(road.previous[i - 1])
            } else {
                f64::NAN
            }
        }
        7 => {
            if i + 1 < CELLS {
                road.model.supply(road.previous[i + 1])
            } else {
                f64::NAN
            }
        }
        8 => dx,
        9 => road.last_hours * 3600.0,
        10 => road.model.free_speed * road.last_hours / dx,
        11 => {
            road.density[i]
                - road.previous[i]
                - road.last_hours / dx * (road.flux[i] - road.flux[i + 1])
        }
        12 => road.model.flow(road.previous[i]),
        _ => f64::NAN,
    }
}
/// Fields: before, after, Fin, Fout, own demand/supply, neighbor demand/supply,
/// dx, dt(seconds), conservative CFL bound, update residual, equilibrium q(before).
#[unsafe(no_mangle)]
pub extern "C" fn inspect_cell(mode: u32, road: u32, cell: u32, field: u32) -> f64 {
    if mode == 0 {
        NETWORK.with(|n| {
            n.borrow()
                .roads
                .get(road as usize)
                .map_or(f64::NAN, |r| cell_value(r, cell as usize, field))
        })
    } else {
        SINGLE.with(|s| cell_value(&s.borrow().road, cell as usize, field))
    }
}
/// Exactly one global CFL-limited finite-volume update, for a paused experiment.
#[unsafe(no_mangle)]
pub extern "C" fn inspect_step(mode: u32) {
    if mode == 0 {
        NETWORK.with(|n| {
            let mut n = n.borrow_mut();
            let dt = n
                .roads
                .iter()
                .map(|r| CFL_LIMIT * r.length / CELLS as f64 / r.model.free_speed)
                .fold(f64::INFINITY, f64::min);
            if dt.is_finite() {
                n.advance(dt * 3600.0);
            }
        });
    } else {
        SINGLE.with(|s| {
            let mut s = s.borrow_mut();
            let dt = CFL_LIMIT * s.road.length / CELLS as f64 / s.road.model.free_speed;
            s.advance(dt * 3600.0);
        });
    }
}
/// Final road boundary fluxes from the most recent solver substep (veh/h).
#[unsafe(no_mangle)]
pub extern "C" fn road_boundary(road: u32, end: u32) -> f64 {
    NETWORK.with(|n| {
        n.borrow()
            .roads
            .get(road as usize)
            .map_or(f64::NAN, |r| r.flux[if end == 0 { 0 } else { CELLS }])
    })
}

#[derive(Default)]
struct Benchmark {
    numerical: Vec<f64>,
    exact: Vec<f64>,
    metrics: [f64; 9],
}
thread_local! { static BENCHMARK:RefCell<Benchmark>=RefCell::new(Benchmark::default()); }

/// Exact integral of density over [a,b], not a point sample at the cell centre.
fn exact_integral(a: f64, b: f64, hours: f64, left: f64, right: f64, m: FundamentalDiagram) -> f64 {
    let center = 2.5;
    if hours == 0.0 || left < right {
        let shock = if hours == 0.0 {
            center
        } else {
            center + (m.flow(right) - m.flow(left)) / (right - left) * hours
        };
        return left * (b.min(shock) - a).clamp(0.0, b - a)
            + right * (b - a.max(shock)).clamp(0.0, b - a);
    }
    let xl = center + m.wave_speed(left) * hours;
    let xr = center + m.wave_speed(right) * hours;
    let mut result =
        left * (b.min(xl) - a).clamp(0.0, b - a) + right * (b - a.max(xr)).clamp(0.0, b - a);
    let lo = a.max(xl);
    let hi = b.min(xr);
    if hi > lo {
        result += m.jam_density / 2.0 * (hi - lo)
            - m.jam_density / (4.0 * m.free_speed * hours)
                * ((hi - center).powi(2) - (lo - center).powi(2));
    }
    result
}
fn benchmark(cells: usize, scenario: u32, seconds: f64) -> Benchmark {
    let m = FundamentalDiagram {
        free_speed: 90.0,
        jam_density: JAM_DENSITY,
    };
    let (left, right) = if scenario == 0 {
        (0.35 * JAM_DENSITY, 0.9 * JAM_DENSITY)
    } else {
        (0.95 * JAM_DENSITY, 0.05 * JAM_DENSITY)
    };
    let dx = 5.0 / cells as f64;
    let mut density: Vec<f64> = (0..cells)
        .map(|i| exact_integral(i as f64 * dx, (i + 1) as f64 * dx, 0.0, left, right, m) / dx)
        .collect();
    let initial = density.iter().sum::<f64>() * dx;
    let mut flux = vec![0.0; cells + 1];
    let (mut t, mut entered, mut exited, mut peak, mut steps) = (0.0, 0.0, 0.0, 0.0_f64, 0);
    let target = seconds / 3600.0;
    while target - t > 1e-12 {
        let dt = (CFL_LIMIT * dx / m.free_speed).min(target - t);
        flux[0] = m.godunov(left, density[0]);
        flux[cells] = m.godunov(density[cells - 1], right);
        for i in 1..cells {
            flux[i] = m.godunov(density[i - 1], density[i]);
        }
        conservative_update(&mut density, &flux, dt / dx);
        entered += flux[0] * dt;
        exited += flux[cells] * dt;
        t += dt;
        steps += 1;
        peak = peak.max(m.free_speed * dt / dx);
    }
    let exact: Vec<f64> = (0..cells)
        .map(|i| exact_integral(i as f64 * dx, (i + 1) as f64 * dx, t, left, right, m) / dx)
        .collect();
    let mean_error = density
        .iter()
        .zip(&exact)
        .map(|(a, b)| (a - b).abs())
        .sum::<f64>()
        / cells as f64;
    let residual = density.iter().sum::<f64>() * dx - (initial + entered - exited);
    let min = density.iter().copied().fold(f64::INFINITY, f64::min);
    let max = density.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    Benchmark {
        numerical: density,
        exact,
        metrics: [
            mean_error,
            mean_error / JAM_DENSITY,
            residual,
            min,
            max,
            peak,
            steps as f64,
            dx,
            t * 3600.0,
        ],
    }
}
/// Independent benchmark state: running a validation never resets the live network.
#[unsafe(no_mangle)]
pub extern "C" fn validation_run(cells: u32, scenario: u32, seconds: f64) -> u32 {
    if ![40, 80, 160, 320].contains(&cells)
        || !seconds.is_finite()
        || !(0.0..=90.0).contains(&seconds)
    {
        return 0;
    }
    BENCHMARK.with(|b| *b.borrow_mut() = benchmark(cells as usize, scenario.min(1), seconds));
    cells
}
#[unsafe(no_mangle)]
pub extern "C" fn validation_value(cell: u32, exact: u32) -> f64 {
    BENCHMARK.with(|b| {
        let b = b.borrow();
        (if exact == 0 { &b.numerical } else { &b.exact })
            .get(cell as usize)
            .copied()
            .unwrap_or(f64::NAN)
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn validation_metric(field: u32) -> f64 {
    BENCHMARK.with(|b| {
        b.borrow()
            .metrics
            .get(field as usize)
            .copied()
            .unwrap_or(f64::NAN)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn exact_cell_average_resolves_a_shock_inside_a_cell() {
        let m = FundamentalDiagram {
            free_speed: 90.0,
            jam_density: 140.0,
        };
        assert!((exact_integral(2.4, 2.6, 0.0, 49.0, 126.0, m) / 0.2 - 87.5).abs() < 1e-10);
    }
    #[test]
    fn refinement_reduces_error_and_keeps_physical_bounds() {
        for s in [0, 1] {
            let mut previous = f64::INFINITY;
            for n in [40, 80, 160, 320] {
                let b = benchmark(n, s, 60.0);
                assert!(b.metrics[0] < previous);
                previous = b.metrics[0];
                assert!(b.metrics[2].abs() < 1e-8);
                assert!(b.metrics[3] >= 0.0 && b.metrics[4] <= 140.0);
                assert!(b.metrics[5] <= CFL_LIMIT + 1e-12);
            }
        }
    }
    #[test]
    fn recorded_update_closes_cell_balance() {
        let mut s = SingleRoad::default();
        s.advance(1.0);
        for i in 0..CELLS {
            assert!(cell_value(&s.road, i, 11).abs() < 1e-12);
        }
    }
}

/// Cumulative boundary crossings since reset. Their difference equals the change
/// in stored vehicles, even when initial vehicles were already on this road.
#[unsafe(no_mangle)]
pub extern "C" fn road_cumulative(mode: u32, road: u32, end: u32) -> f64 {
    let value = |r: &Road| {
        if end == 0 {
            r.cumulative_in
        } else {
            r.cumulative_out
        }
    };
    if mode == 0 {
        NETWORK.with(|n| n.borrow().roads.get(road as usize).map_or(f64::NAN, value))
    } else {
        SINGLE.with(|s| value(&s.borrow().road))
    }
}
