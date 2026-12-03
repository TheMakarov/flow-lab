# Flow Lab

An interactive Lighthill–Whitham–Richards traffic playground. Draw a network, watch congestion form, and click a road to understand what the numbers mean.

The traffic engine is Rust, compiled to WebAssembly. The browser interface uses plain HTML, CSS, and JavaScript to draw the results. There are no third-party Rust crates, JavaScript packages, accounts, or API keys to configure.

## Run it

The compiled WebAssembly is included. With Rust installed:

```sh
cargo run --offline
```

Open http://127.0.0.1:8787 in your browser. To use a different port:

```sh
FLOW_LAB_PORT=9000 cargo run --offline
```

To change the physics and rebuild the browser engine:

```sh
rustup target add wasm32-unknown-unknown
bash scripts/build.sh
cargo run --offline
```

Do not open `index.html` directly from the filesystem: browsers need HTTP to load WebAssembly. The included local server binds only to your own computer.

## Your first experiment

1. Start with **The bottleneck**. Two fast roads feed a slower road. The colored cells show the current density; white dots illustrate forward vehicle motion.
2. Watch orange and red extend upstream from the merge. Click a road to move the orange probe. Density, speed, flow, the fundamental diagram, and the space–time map follow the same point and road.
3. Open the **Jam tracker** below the charts. Each row gives the road, the congested interval in kilometres from its start, its length, and the slowest local speed. Click a row to inspect that region.
4. Increase entry demand. Then lower it. Queues need time to grow and clear; conservation is always checked.
5. In **Single road lab**, compare the shock experiment with **The light turns green**. Open the book icon for the guide and translated equations.

On narrow screens, **Experiment settings** opens presets, entry demand, and road properties.

## Build your own network

- Choose **Blank canvas**, then **Add junction** and click to place nodes.
- Choose **Connect roads**. Click a starting node, then a destination. Every road is directed; add a separate reverse road for the opposite direction.
- Choose **Inspect** to click roads or drag junctions. Dragging changes the drawing, not physical road length.
- Use the road picker or click a road to change its free-flow speed, initial density, or physical length. These changes restart the simulation.
- A node with outgoing roads but no incoming roads is an entry. It receives the demand shown in the slider, limited by available supply. A node with incoming roads but no outgoing roads is an unconstrained exit. Unconnected nodes carry no traffic.
- **Save network** and **Load network** use readable JSON. Layouts also save in this browser's local storage, independently for each origin. File saves contain topology and initial conditions, not simulation checkpoints.
- **Export data** downloads a CSV snapshot of every cell on every active road.
- Up to 24 nodes and 36 roads. Road length: 0.2–20 km. Free-flow speed: 15–120 km/h. One lane per directed road.

Keyboard: Space pauses/resumes when focus is outside a control. On the canvas, Enter places a node in Add junction mode. Arrow keys cycle nodes; Enter selects start/end in Connect roads mode. Delete removes the selected junction and its attached roads. The road picker provides keyboard road inspection.

## The model, without the fog

**Density** ρ means vehicles per kilometre. **Speed** v means kilometres per hour. **Flow** q = ρv means vehicles per hour passing a point. A packed road can have high density and almost no flow.

The conservation law is ∂ρ/∂t + ∂q/∂x = 0: traffic accumulates when more cars arrive than depart.

This lab chooses the Greenshields relationship v(ρ) = vf × (1 − ρ/ρjam). Jam density is fixed at 140 vehicles/km. Maximum flow occurs at 70 vehicles/km, with capacity vf × 140 / 4. Greenshields is one closure within LWR; the relationship is a teaching assumption, not a universal measured law.

Disturbance speed c = dq/dρ differs from vehicle speed. Above critical density, c is negative. For an initial step from a lower density to a higher density, the shock speed is s = (qR − qL)/(ρR − ρL). A descending step produces a rarefaction fan, with no single shock speed.

The exact shock speed displayed in the single-road lab describes the initial two-state problem. Once waves reach fixed boundaries, the finite-road behavior is governed by those boundaries. The density-pulse experiment uses periodic boundaries and conserves its total vehicle count.

## How junctions work

LWR on individual roads does not uniquely specify a network junction rule. This lab explicitly chooses:

- Equal shares across all outgoing roads, for each incoming stream.
- Proportional merge priorities based on incoming demands.
- Full FIFO: the tightest outgoing supply restriction scales all incoming flows together.
- Zero storage at nodes. Total incoming junction flow exactly equals total outgoing junction flow.

Demand D(ρ) is q(ρ) below critical density and capacity above it. Supply S(ρ) is capacity below critical density and q(ρ) above it. For an ordinary cell interface, Godunov flux is min(Dleft, Sright).

At a junction with m outgoing roads, total allowed flow is the smaller of total demand and m times the smallest downstream supply. That total is split equally. Incoming streams share the restriction proportionally. This conservative, deliberately simple coupling can underuse other branches when one branch is blocked; that is the stated full-FIFO assumption.

External queues, route choice, signals, reaction times, lane changes, and individual acceleration are not modeled. A uniform LWR solution cannot spontaneously generate phantom stop-and-go traffic.

## Read the code in this order

| File / section | What it explains |
| --- | --- |
| `src/lib.rs` → `FundamentalDiagram` | Density becomes speed, flow, demand, and supply. |
| `src/lib.rs` → `Road::update` | The conservation update: new = old + arrivals − departures. |
| `src/lib.rs` → `Network::junction_fluxes` | Conservative merges, splits, entries, and exits. |
| `src/lib.rs` → `Network::advance` | CFL-limited time steps shared across the network. |
| `src/lib.rs` → `SingleRoad` | Shock, rarefaction, uniform, and periodic-pulse experiments. |
| `dist/app.js` | Browser controls, network JSON, probe, charts, and illustrative tracers. |
| `dist/style.css` | Responsive layout and visual language. |
| `src/main.rs` | Dependency-free local HTTP server. |

All solver units are kilometres, hours, and vehicles. The API clock converts to seconds. The solver uses 80 finite-volume cells per road and a time step satisfying CFL ≤ 0.85. First-order Godunov is robust but smooths fronts over a few cells.

The vehicle count is the integral of density. The displayed mean speed is vehicle-weighted across the road field. A congested region has density above the maximum-flow density, not necessarily stationary traffic. The jam-density fraction is not detector occupancy. Spacing includes vehicle length; headway is 3600/q where q is nonzero. Dots are visual tracers, not counted cars.

## Verify it

```sh
cargo test --offline
bash scripts/build.sh
node tests/wasm-smoke.mjs
```

Rust tests cover physical limits, transonic Godunov flux, preservation of uniform flow, periodic mass conservation, agreement with exact shock/rarefaction solutions, conservative merge congestion, density bounds, CFL, and equal-turn diverge conservation. The Node check exercises the compiled browser API and a real queue on a network.

The browser UI was also exercised by creating two nodes and connecting a new road, running traffic, switching experiments, checking the guide and source viewer, and inspecting console diagnostics.

For the underlying single-road theory, see [Clawpack's LWR chapter](https://www.clawpack.org/riemann_book/html/Traffic_flow.html).

## Science lab and dark mode

Use **Science lab** beside Export data to pause the live experiment and open:

- **Inspect a step:** select a cell and advance exactly one global CFL-limited solver update. See the actual before/after densities, interface fluxes, sending/receiving constraints, numerical time step, and conservation residual.
- **Validation:** run exact shock and rarefaction comparisons on 40, 80, 160 and 320 cells. The reference is analytically integrated over each cell. Export the error table as CSV.
- **Equation to code:** read live excerpts from the Rust source next to the corresponding equation, assumptions, units and test names. Download the full [model and code guide](docs/model-guide.md).
- **Telemetry:** inspect mass error, density bounds, peak observed CFL, Rust substep count and browser solver-call timings. Export experiment parameters and diagnostics as JSON.
- **Junctions:** examine the actual incoming and outgoing fluxes and the internal node balance.
- **Cumulative curves:** compare exact per-road boundary crossing counts accumulated inside Rust. Their difference is storage change, not total storage when the road starts occupied.

The theme button in the header switches light/dark mode, including canvas backgrounds and chart surfaces. Your preference is saved in this browser; without a saved preference, the app follows the system theme at launch.

Browser animation now uses fixed 0.5 simulated-second advances. Rust subdivides them as necessary for CFL; changing display frame rate does not choose the numerical advance size. Manual stepping intentionally uses one full admissible solver step instead.

Numerical verification does not imply calibration or validation against measured traffic. The guide distinguishes these claims and documents the simple network coupling and lack of external entry-queue storage.
