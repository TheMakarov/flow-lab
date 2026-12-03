// Exercise the *compiled browser artifact*, not another implementation of LWR.
import {readFile} from 'node:fs/promises';
import assert from 'node:assert/strict';
const {instance}=await WebAssembly.instantiate(await readFile(new URL('../dist/flow_lab.wasm',import.meta.url)));
const r=instance.exports;
r.network_clear();
for(let i=0;i<4;i++)assert.equal(r.node_add(i/4,.5),i);
assert.equal(r.road_add(0,2,1.8,90,.22),0);
assert.equal(r.road_add(1,2,1.8,90,.22),1);
assert.equal(r.road_add(2,3,1.5,45,.6),2);
r.source_demand(2200);
for(let i=0;i<10;i++)r.network_advance(60);
assert.ok(r.network_metric(0)>599.99,'clock advances in seconds');
assert.ok(Math.abs(r.network_metric(7))<1e-7,'external in/out matches the network mass budget');
assert.ok(r.network_metric(9)<=.85+1e-10,'shared step respects CFL');
const density=new Float64Array(r.memory.buffer,r.road_density_ptr(0),r.cell_count());
assert.ok(density[density.length-1]>70,'a queue spills into an incoming road');
for(let i=0;i<3;i++){
  const field=new Float64Array(r.memory.buffer,r.road_density_ptr(i),r.cell_count());
  assert.ok(field.every(k=>k>=-1e-8&&k<=140+1e-8),'density remains physical');
}
r.single_reset(0,90,.35,.9);
assert.ok(Math.abs(r.single_metric(11)+22.5)<1e-10,'backward shock speed is exported');
r.single_reset(2,90,.1,.78);const initial=r.single_metric(1);
for(let i=0;i<20;i++)r.single_advance(60);
assert.ok(Math.abs(initial-r.single_metric(1))<1e-7,'periodic road conserves cars');
assert.ok(Math.abs(r.single_metric(7))<1e-7,'periodic budget closes');
assert.equal(r.road_add(0,0,1,90,.1),-1,'invalid self-road is rejected');
console.log('WASM checks passed: exports, network spillback, conservation, CFL, physical bounds, shock, periodic pulse.');
// Instrumentation reads exactly the state updated by the compiled solver.
r.single_reset(0,90,.35,.9);
const beforeSteps=r.single_metric(17);
r.inspect_step(1);
assert.equal(r.single_metric(17),beforeSteps+1,'manual step performs one finite-volume update');
for(let cell=0;cell<r.cell_count();cell++)assert.ok(Math.abs(r.inspect_cell(1,0,cell,11))<1e-10,'cell update closes');
const singleBeforeBenchmark=r.single_metric(1),timeBeforeBenchmark=r.single_metric(0);
for(const scenario of [0,1]){
  let previous=Infinity;
  for(const cells of [40,80,160,320]){
    assert.equal(r.validation_run(cells,scenario,60),cells);
    const error=r.validation_metric(0);
    assert.ok(error<previous,'refinement improves mean error');previous=error;
    assert.ok(Math.abs(r.validation_metric(2))<1e-8,'benchmark mass budget closes');
    assert.ok(r.validation_metric(5)<=.85+1e-10,'benchmark respects CFL');
  }
}
assert.equal(r.single_metric(1),singleBeforeBenchmark,'validation cannot change the live density');
assert.equal(r.single_metric(0),timeBeforeBenchmark,'validation cannot advance the live clock');
assert.equal(r.validation_run(17,0,60),0,'unsupported grids are rejected');
assert.equal(r.validation_run(80,0,120),0,'boundary-interaction times are rejected');
const net=r.network_metric(1);
r.network_advance(20);
for(let road=0;road<3;road++){
  const field=new Float64Array(r.memory.buffer,r.road_density_ptr(road),r.cell_count());
  const initial=[.22*140*1.8,.22*140*1.8,.6*140*1.5][road];
  const cars=field.reduce((a,b)=>a+b,0)*[1.8,1.8,1.5][road]/r.cell_count();
  assert.ok(Math.abs(cars-initial-r.road_cumulative(0,road,0)+r.road_cumulative(0,road,1))<1e-8,'per-road cumulative balance closes');
}
console.log('Scientific WASM checks passed: single-step traces, cell balance, convergence, isolation, cumulative counts.');
