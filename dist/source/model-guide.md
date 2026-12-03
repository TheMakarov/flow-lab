# Flow Lab: equation to implementation

## Scope and units

This is an educational implementation of LWR with Greenshields closure. It is not calibrated to a measured road network. Internal units are kilometres, hours and vehicles. The browser clock uses seconds. Density is a cell average in vehicles/km; flux is vehicles/hour. Every directed road has one lane, jam density 140 vehicles/km, and 80 cells in the live simulation.

## 1. Conservation comes first

The PDE is ∂ρ/∂t + ∂q/∂x = 0. Integrate over one cell and one time step to obtain:

ρ_i^(n+1) = ρ_i^n + (Δt/Δx)(F_(i−1/2) − F_(i+1/2)).

`Road::update` records the previous density and time step, then calls `conservative_update`. The benchmark calls the same update kernel. Δt/Δx has units hours/km, so multiplying by the flux difference produces vehicles/km. Multiplication by Δx converts density change to vehicle-count change.

The cell inspector displays the last actual update. Its residual is new − old − (Δt/Δx)(Fin − Fout). Density is not clipped after the update to conceal violations. The model speed function is bounded for physical densities; instrumentation independently checks density bounds.

Verification: `recorded_update_closes_cell_balance`; periodic conservation; network mass balance.

## 2. The closure is an assumption

`FundamentalDiagram::speed`: v(ρ) = vf(1 − ρ/ρjam).

`flow`: q(ρ) = ρv(ρ). `critical_density`: ρjam/2. `capacity`: vf ρjam/4. `wave_speed`: q′(ρ) = vf(1 − 2ρ/ρjam).

The vehicle speed v and characteristic speed c=q′ are different. A negative c describes upstream information, not reversing cars. LWR does not uniquely require Greenshields; its parameters are not asserted to be realistic without calibration.

Verification: `fundamental_diagram_has_correct_limits`.

## 3. Actual transfer is a Godunov flux

For this concave flux, define sending demand D(ρ) = q(ρ) below critical density and capacity above it; receiving supply S(ρ) = capacity below critical density and q(ρ) above it. Then F(left,right) = min(D(left), S(right)).

`Road::internal_fluxes` calculates all internal transfers from the old state before any cell is updated. The equilibrium q at a cell is not interchangeable with the interface flux. A congested upstream cell may send capacity into empty downstream space, which is the transonic rarefaction case.

Verification: `godunov_handles_transonic_rarefaction`.

## 4. Network coupling is a separate modeling choice

`Network::junction_fluxes` uses equal outgoing shares, demand-proportional incoming allocation, zero node storage and full FIFO. The total permitted junction transfer is the lesser of incoming demand and m times the smallest outgoing supply, where m is the number of outgoing roads. The total divides equally across outgoing roads and proportionally across incoming demands.

It conserves vehicles and respects road demand and supply constraints. These properties alone do not establish compliance with every condition of a published generic node-model framework. Full FIFO can underuse an unconstrained branch when another turn is blocked. No route-choice dynamics, traffic-signal timing, explicit merge priorities or external entry-queue storage are implemented.

Nodes without incoming roads are entries; without outgoing roads they are exits. Junction diagnostics show boundary fluxes from the last substep. The difference between internal incoming and outgoing flow should be zero to floating-point tolerance. Entry/exit exchanges are external, not mass errors.

Verification: `merge_conserves_vehicles_and_respects_bounds`, `diverge_has_equal_turns_and_conserves_flux`.

## 5. Time stepping and rendering

For physical Greenshields states, max |q′| ≤ vf. `Network::advance` chooses Δt ≤ 0.85 min_roads(Δx/vf), then shortens the final substep to reach the requested time. All roads advance together. The single-road experiment applies the same bound.

The browser advances in fixed 0.5 simulated-second chunks, independently of frame duration; Rust subdivides these chunks to satisfy CFL. Paused manual stepping uses one global CFL-limited update. Runtime timing covers WebAssembly calls, not rendering. Peak observed CFL aggregates the maximum over substeps, not only a short final substep. Browser tabs pause simulated progress when hidden.

Verification: physical density bounds, CFL bounds, uniform-state preservation.

## 6. Numerical validation uses cell averages

`science.rs::exact_integral` analytically integrates the entropy solution of a two-state Riemann problem over each cell. An increasing density step creates a shock at x = x0 + s t, with s = (qR − qL)/(ρR − ρL). A decreasing step creates a rarefaction whose fan satisfies ρ = (ρjam/2)(1 − (x−x0)/(vf t)). Outside the fan, density equals the corresponding constant state.

The refinement study uses 40, 80, 160 and 320 cells, a 5 km road, vf=90 km/h, and times 30, 60 or 90 seconds. The waves remain inside the domain, so comparison with the infinite-road solution is valid. The numerical solver uses Godunov flux and the shared conservative update; the analytical reference is independent.

L1 = Σ |ρnumerical − ρexact cell average| Δx, in vehicles. Mean absolute density error = L1 / road length, in vehicles/km. Relative L1 = L1/(ρjam × road length), dimensionless. Reported observed rate = log2(error_coarse/error_fine) for refinement by a factor of two. It is experiment-specific, not a universal formal-order claim. First-order methods spread discontinuities over several cells.

Verification: `exact_cell_average_resolves_a_shock_inside_a_cell`, `refinement_reduces_error_and_keeps_physical_bounds`.

## 7. Cumulative counts and reproducibility

Each road accumulates Fin Δt and Fout Δt inside Rust, on every substep. Their difference equals the change in vehicles stored on that road, not its total vehicle count if it was initially occupied. Browser curves sample those exact cumulative values. Their horizontal separation is not labeled as travel time because initial vehicle labels and consistent FIFO count references have not been established.

The experiment JSON export records the model, units, discretization, live network parameters and diagnostic counters. It is an experiment description, not a full simulation checkpoint. Network JSON save/load remains a separate topology-and-initial-condition workflow.

## Build, test and read the Rust documentation

```sh
cargo test --offline
cargo doc --offline --no-deps --open
bash scripts/build.sh
node tests/wasm-smoke.mjs
cargo run --offline
```

## Primary teaching references

- Clawpack, *Traffic flow: the Lighthill–Whitham–Richards model*: https://www.clawpack.org/riemann_book/html/Traffic_flow.html
- Clawpack, *Approximate Riemann Solvers*: https://www.clawpack.org/riemann_book/html/Approximate_solvers.html
- Daganzo (1994), *The Cell Transmission Model: Network Traffic*, UCB-ITS-PWP-94-12: https://its.berkeley.edu/node/2251

Mathematical verification and numerical convergence are distinct from empirical validation against traffic observations. This project provides the first two for specified test problems, not the third.
