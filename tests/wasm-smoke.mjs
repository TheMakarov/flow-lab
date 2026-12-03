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
