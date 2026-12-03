/**
 * FLOW LAB — browser drawing and interaction, with all traffic physics in Rust.
 *
 * Map of this file:
 *   1. State and WebAssembly boot
 *   2. Network editing (plain, serializable data)
 *   3. Canvas drawing (views of the Rust density field)
 *   4. Metrics and teaching copy
 *   5. Controls and the animation clock
 *
 * A road's density buffer belongs to Rust. Never write into it from JavaScript.
 */
const $ = id => document.getElementById(id);
const JAM = 140;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches;
const state = {
  mode: 'network', running: !reducedMotion, timeScale: 15, tool: 'select',
  selected: 2, probe: 0.5, selectedNode: null, connectFrom: null,
  chart: 'flow', scenario: 0, singleSpeed: 90, left: 0.35, right: 0.9,
  histories: {network: [], single: []}, sparks: [], lastSample: -Infinity,
  network: null, demand: 2200,
};
let science, simulationAccumulator = 0;
let rust, cellCount, lastFrame, lastUi = 0, dragging = null, toastTimer;
let roadView = [], singleView = [], selectedValues = null;

const presets = {
  merge: {
    nodes: [{x:.1,y:.24},{x:.1,y:.76},{x:.39,y:.5},{x:.66,y:.5},{x:.91,y:.23},{x:.91,y:.77}],
    roads: [
      {from:0,to:2,length:1.8,speed:90,initial:.22},
      {from:1,to:2,length:1.8,speed:90,initial:.22},
      {from:2,to:3,length:1.5,speed:45,initial:.60},
      {from:3,to:4,length:1.5,speed:90,initial:.10},
      {from:3,to:5,length:1.5,speed:90,initial:.10},
    ],
  },
  diamond: {
    nodes:[{x:.08,y:.5},{x:.32,y:.5},{x:.54,y:.18},{x:.54,y:.82},{x:.77,y:.5},{x:.94,y:.5}],
    roads:[
      {from:0,to:1,length:1.2,speed:90,initial:.25},
      {from:1,to:2,length:1.8,speed:90,initial:.15},
      {from:1,to:3,length:1.8,speed:35,initial:.55},
      {from:2,to:4,length:1.8,speed:90,initial:.15},
      {from:3,to:4,length:1.8,speed:90,initial:.15},
      {from:4,to:5,length:1.2,speed:90,initial:.2},
    ],
  },
  blank: {nodes:[],roads:[]},
};
const clone = value => JSON.parse(JSON.stringify(value));
const label = n => String.fromCharCode(65+n);
const fmt = (v,d=0) => Number.isFinite(v) ? v.toLocaleString('en-US',{maximumFractionDigits:d,minimumFractionDigits:d}) : '—';
const time = seconds => `${String(Math.floor(seconds/60)).padStart(2,'0')}:${String(Math.floor(seconds%60)).padStart(2,'0')}`;
function toast(message) { $('toast').textContent=message; $('toast').hidden=false; clearTimeout(toastTimer); toastTimer=setTimeout(()=>$('toast').hidden=true,4200); }

// 1. Load the actual Rust engine. A broken engine is shown as an error, not faked.
async function boot() {
  try {
    const response = await fetch('flow_lab.wasm');
    if(!response.ok) throw new Error('WebAssembly file could not be loaded');
    const {instance} = await WebAssembly.instantiate(await response.arrayBuffer());
    rust = instance.exports;
    cellCount = rust.cell_count();
    let restored;
    try { const raw=localStorage.getItem('flowlab-network-v1'); if(raw) restored=validateNetwork(JSON.parse(raw)); } catch { /* A stale save should never prevent boot. */ }
    state.network=restored || clone(presets.merge);
    if(restored && JSON.stringify(restored)!==JSON.stringify(presets.merge)) markCustom();
    state.selected=Math.min(2,state.network.roads.length-1);
    rebuildNetwork(); resetSingle(); refreshViews();
    $('engine-state').textContent='RUST + WASM'; $('loading').hidden=true; $('app').hidden=false;
    attachControls(); syncMode(); syncInspector(); updateUi();
    science = (await import('./science.js')).setupScience({state, getRust:()=>rust, currentRoad, elapsed, refreshViews, updateUi, drawAll, setRunning, canvasContext, text, line, fmt});
    new ResizeObserver(drawAll).observe($('app'));
    requestAnimationFrame(frame);
  } catch (error) {
    $('loading').textContent=`The Rust engine could not start: ${error.message}. Serve this folder over HTTP (cargo run), rather than opening the HTML file directly.`;
    $('engine-state').textContent='ENGINE ERROR'; console.error(error);
  }
}

// 2. The editable topology is kept separate from evolving traffic state.
function validateNetwork(data) {
  if(data.network) data=data.network;
  if(!data || !Array.isArray(data.nodes) || !Array.isArray(data.roads) || data.nodes.length>24 || data.roads.length>36) throw new Error('Use a Flow Lab network with at most 24 junctions and 36 roads.');
  const nodes=data.nodes.map(n=>{
    if(!Number.isFinite(n.x)||!Number.isFinite(n.y)||n.x<0||n.x>1||n.y<0||n.y>1) throw new Error('Junction positions must be between 0 and 1.');
    return {x:n.x,y:n.y};
  });
  const seen=new Set();
  const roads=data.roads.map(r=>{
    const key=`${r.from}:${r.to}`;
    if(!Number.isInteger(r.from)||!Number.isInteger(r.to)||r.from<0||r.to<0||r.from>=nodes.length||r.to>=nodes.length||r.from===r.to||seen.has(key)) throw new Error('Each road needs two different, valid junctions; duplicate directions are not supported.');
    if(!Number.isFinite(r.length)||r.length<.2||r.length>20||!Number.isFinite(r.speed)||r.speed<15||r.speed>120||!Number.isFinite(r.initial)||r.initial<0||r.initial>1) throw new Error('Road limits: 0.2–20 km, 15–120 km/h, initial density 0–1.');
    seen.add(key); return {from:r.from,to:r.to,length:r.length,speed:r.speed,initial:r.initial};
  });
  return {nodes,roads};
}
function persist() { try {localStorage.setItem('flowlab-network-v1',JSON.stringify(state.network));} catch { /* File export still works without local storage. */ } }
function clearHistory(mode=state.mode) {simulationAccumulator=0;science?.reset(mode);state.histories[mode]=[];state.lastSample=-Infinity;state.sparks=[];}
function rebuildNetwork() {
  rust.network_clear();
  for(const n of state.network.nodes) rust.node_add(n.x,n.y);
  for(const r of state.network.roads) {
    if(rust.road_add(r.from,r.to,r.length,r.speed,r.initial)<0) throw new Error('The Rust engine rejected a road.');
  }
  rust.source_demand(state.demand);clearHistory('network');persist();refreshViews();
}
function usePreset(name) {
  state.network=clone(presets[name]);state.selected=Math.min(name==='diamond'?2:2,state.network.roads.length-1);
  state.probe=.5;state.selectedNode=null;state.connectFrom=null;
  rebuildNetwork();syncInspector();setTool(name==='blank'?'node':'select');
  document.querySelectorAll('[data-preset]').forEach(b=>b.classList.toggle('active',b.dataset.preset===name));
  updateUi();drawAll();
}
function markCustom() {document.querySelectorAll('[data-preset]').forEach(b=>b.classList.remove('active'));}
function resetSingle() {rust.single_reset(state.scenario,state.singleSpeed,state.left,state.right);clearHistory('single');refreshViews();}
function singlePreset(id) {
  state.scenario=id;
  [state.left,state.right]=[[.35,.90],[.95,.05],[.10,.78],[.3,.3]][id];
  $('left-density').value=Math.round(state.left*100);$('right-density').value=Math.round(state.right*100);
  document.querySelectorAll('[data-scenario]').forEach(b=>b.classList.toggle('active',+b.dataset.scenario===id));
  syncSingleLabels();resetSingle();updateUi();drawAll();
}
function syncSingleLabels() {
  $('single-speed-value').textContent=`${state.singleSpeed} km/h`;
  $('left-density-value').textContent=`${Math.round(state.left*100)}%`;
  $('right-density-value').textContent=`${Math.round(state.right*100)}%`;
  $('left-label').textContent=state.scenario===2?'Background density':'Density on the left';
  $('right-label').textContent=state.scenario===2?'Pulse peak density':'Density on the right';
  $('boundary-note').textContent=state.scenario===2?'Periodic boundaries: the end connects to the start. No cars enter or leave.':'Open boundaries hold the starting left and right densities. Changing a slider restarts time.';
}
function setTool(tool) {
  state.tool=tool;state.connectFrom=null;
  document.querySelectorAll('[data-tool]').forEach(b=>{b.classList.toggle('active',b.dataset.tool===tool);b.setAttribute('aria-pressed',String(b.dataset.tool===tool));});
  if(tool!=='select') setRunning(false);
  $('canvas-tip').textContent={select:'Click a road to inspect traffic. Drag a junction to reshape the map (layout only).',node:'Click empty space to place a junction. Entries and exits are detected from road direction.',connect:'Click the starting junction, then the destination. Roads carry traffic in one direction.'}[tool];
  $('road-canvas').style.cursor=tool==='node'?'crosshair':'pointer'; drawRoad();
}
function syncInspector() {
  const r=state.network.roads[state.selected], disabled=!r;
  for(const id of ['road-speed','road-initial','road-length','road-picker','delete-road']) $(id).disabled=disabled;
  $('road-title').textContent=r?`${label(r.from)} to ${label(r.to)}`:'No road selected';
  $('road-index').textContent=r?`R${state.selected+1}`:'—';
  $('road-picker').replaceChildren(...state.network.roads.map((road,i)=>{const option=document.createElement('option');option.value=i;option.textContent=`${label(road.from)} to ${label(road.to)} · R${i+1}`;option.selected=i===state.selected;return option;}));
  $('road-meta').textContent=r?`${fmt(r.length,1)} km · 1 lane · ${label(r.from)} is the start`:'Add two junctions, then connect them.';
  if(r) {$('road-length').value=r.length;$('road-speed').value=r.speed;$('road-speed-value').innerHTML=`${r.speed} <small>km/h</small>`;$('road-initial').value=Math.round(r.initial*100);$('road-initial-value').textContent=`${Math.round(r.initial*100)}%`;}
  $('network-count').textContent=`${state.network.nodes.length} junctions · ${state.network.roads.length} roads`;
  $('delete-node').disabled=state.selectedNode===null;
  $('canvas-empty').hidden=state.mode!=='network'||state.network.nodes.length>0;
}
function selectRoad(index, fraction=.5) {
  state.selected=index;state.probe=Math.max(0,Math.min(.999,fraction));state.selectedNode=null;state.sparks=[];
  syncInspector();updateUi();drawAll();
}
function deleteNode() {
  const index=state.selectedNode;if(index===null)return;
  state.network.nodes.splice(index,1);
  state.network.roads=state.network.roads.filter(r=>r.from!==index&&r.to!==index).map(r=>({...r,from:r.from>index?r.from-1:r.from,to:r.to>index?r.to-1:r.to}));
  state.selectedNode=null;state.selected=Math.min(state.selected,state.network.roads.length-1);
  markCustom();rebuildNetwork();syncInspector();updateUi();drawAll();toast('Junction and attached roads removed. Experiment restarted.');
}

// 3. All drawings read the current density field from WebAssembly.
function refreshViews() {
  if(!rust)return;
  // Recreate views: adding roads may have grown WebAssembly memory.
  roadView=state.network.roads.map((_,i)=>new Float64Array(rust.memory.buffer,rust.road_density_ptr(i),cellCount));
  singleView=new Float64Array(rust.memory.buffer,rust.single_density_ptr(),cellCount);
}
function canvasColor(color) {
  if(document.documentElement.dataset.theme!=='dark')return color;
  const map={'#fff':'#1d2d3c','#ffffffed':'#1d2d3cf5','#ffefe8':'#563429','#e3e9ed':'#344b5d','#e5eaee':'#3a5060','#e8edf1':'#344758','#f3f6f8':'#162330','#fff3ec':'#392c2a','#f2f0fa':'#302b40','#445b6b':'#d4e3ef','#536775':'#91acbf','#ca765c':'#f2ad8e'};
  return map[color]||color;
}
function canvasContext(id) {
  const canvas=$(id),rect=canvas.getBoundingClientRect();
  const w=rect.width,h=rect.height,ratio=Math.min(window.devicePixelRatio||1,2);
  if(!w||!h)return null;
  if(canvas.width!==Math.round(w*ratio)||canvas.height!==Math.round(h*ratio)){canvas.width=Math.round(w*ratio);canvas.height=Math.round(h*ratio);}
  const ctx=canvas.getContext('2d');ctx.setTransform(ratio,0,0,ratio,0,0);ctx.clearRect(0,0,w,h);
  return {ctx,w,h};
}
const palette=[[44,171,157],[228,190,98],[239,101,87]];
function densityColor(k,alpha=1) {
  const f=Math.max(0,Math.min(1,k/JAM))*2,i=Math.min(1,Math.floor(f)),t=f-i;
  const a=palette[i],b=palette[i+1];return `rgba(${a.map((v,j)=>Math.round(v+(b[j]-v)*t)).join(',')},${alpha})`;
}
function nodePoint(n,w,h) {return {x:30+n.x*(w-60),y:22+n.y*(h-65)};}
function geometry(road,w,h) {
  let a=nodePoint(state.network.nodes[road.from],w,h),b=nodePoint(state.network.nodes[road.to],w,h);
  const d=Math.hypot(b.x-a.x,b.y-a.y)||1,ux=(b.x-a.x)/d,uy=(b.y-a.y)/d;
  const reverse=state.network.roads.some(r=>r.from===road.to&&r.to===road.from),offset=reverse?12:0;
  a={x:a.x-uy*offset+ux*18,y:a.y+ux*offset+uy*18};b={x:b.x-uy*offset-ux*18,y:b.y+ux*offset-uy*18};
  return {a,b,ux,uy,d:Math.hypot(b.x-a.x,b.y-a.y)};
}
function line(ctx,a,b,color,width) {ctx.beginPath();ctx.moveTo(a.x,a.y);ctx.lineTo(b.x,b.y);ctx.strokeStyle=canvasColor(color);ctx.lineWidth=width;ctx.stroke();}
function roundRect(ctx,x,y,w,h,r,fill,stroke) {ctx.beginPath();ctx.roundRect(x,y,w,h,r);if(fill){ctx.fillStyle=canvasColor(fill);ctx.fill();}if(stroke){ctx.strokeStyle=canvasColor(stroke);ctx.lineWidth=1;ctx.stroke();}}
function text(ctx,value,x,y,size=11,color='#8795a0',align='left',weight=500) {ctx.font=`${weight} ${size}px "DM Sans", system-ui, sans-serif`;ctx.fillStyle=document.documentElement.dataset.theme==='dark'&&color!=='#f76038'?canvasColor(color):color;ctx.textAlign=align;ctx.textBaseline='middle';ctx.fillText(value,x,y);}
function drawRoad() {
  if(!rust||$('app').hidden)return;
  const context=canvasContext('road-canvas');if(!context)return;
  const {ctx,w,h}=context;
  if(state.mode==='single'){drawSingle(ctx,w,h);return;}
  const n=state.network;
  n.roads.forEach((r,index)=>{
    const {a,b,ux,uy,d}=geometry(r,w,h),data=roadView[index];
    if(index===state.selected) {ctx.lineCap='round';line(ctx,a,b,'#f8b49e',32);}
    ctx.lineCap='round';line(ctx,a,b,'#e3e9ed',26);line(ctx,a,b,'#fff',23);
    ctx.lineCap='butt';
    for(let i=0;i<cellCount;i++){
      const p=i/cellCount,q=(i+1.03)/cellCount;
      line(ctx,{x:a.x+(b.x-a.x)*p,y:a.y+(b.y-a.y)*p},{x:a.x+(b.x-a.x)*q,y:a.y+(b.y-a.y)*q},densityColor(data[i],.84),17);
    }
    // These tracers convey the local velocity field; they are not counted cars.
    const seconds=rust.network_metric(0),tracers=Math.max(4,Math.floor(d/21));
    for(let i=0;i<tracers;i++){
      let p=(i+.43)/tracers;
      // Integrate persistent visual tracers using local Rust speed below.
      const key=`${index}:${i}`;
      if(!tracerPositions.has(key))tracerPositions.set(key,p);
      p=tracerPositions.get(key);
      const x=a.x+(b.x-a.x)*p,y=a.y+(b.y-a.y)*p;
      ctx.save();ctx.translate(x,y);ctx.rotate(Math.atan2(uy,ux));
      roundRect(ctx,-3.2,-1.5,6.4,3,1,'#ffffffd9');ctx.restore();
    }
    // A fixed direction chevron avoids confusing tracer direction with wave motion.
    const px=a.x+(b.x-a.x)*.58,py=a.y+(b.y-a.y)*.58;
    ctx.save();ctx.translate(px,py);ctx.rotate(Math.atan2(uy,ux));ctx.beginPath();ctx.moveTo(-3,-4);ctx.lineTo(2,0);ctx.lineTo(-3,4);ctx.strokeStyle='#ffffffba';ctx.lineWidth=1.5;ctx.stroke();ctx.restore();
    const mid={x:(a.x+b.x)/2-uy*29,y:(a.y+b.y)/2+ux*29};
    roundRect(ctx,mid.x-36,mid.y-11,72,22,5,'#ffffffed','#e5eaee');
    text(ctx,`limit ${r.speed}`,mid.x,mid.y,11,index===state.selected?'#ca765c':'#81919d','center',600);
    if(index===state.selected){
      const x=a.x+(b.x-a.x)*state.probe,y=a.y+(b.y-a.y)*state.probe;
      ctx.beginPath();ctx.arc(x,y,5.5,0,Math.PI*2);ctx.fillStyle='#fff';ctx.fill();ctx.strokeStyle='#ef6c41';ctx.lineWidth=2.5;ctx.stroke();
    }
  });
  n.nodes.forEach((node,index)=>{
    const p=nodePoint(node,w,h),incoming=n.roads.filter(r=>r.to===index).length,outgoing=n.roads.filter(r=>r.from===index).length;
    const selected=state.selectedNode===index||state.connectFrom===index;
    ctx.beginPath();ctx.arc(p.x,p.y,16,0,Math.PI*2);ctx.fillStyle=canvasColor(selected?'#ffefe8':'#fff');ctx.fill();ctx.strokeStyle=canvasColor(selected?'#f76038':'#536775');ctx.lineWidth=selected?2:1.6;ctx.stroke();
    text(ctx,label(index),p.x,p.y+.5,12,selected?'#e3673f':'#445b6b','center',700);
    const kind=!incoming&&outgoing?'ENTRY':incoming&&!outgoing?'EXIT':!incoming&&!outgoing?'ISOLATED':incoming>1?'MERGE':outgoing>1?'SPLIT':'JUNCTION';
    text(ctx,kind,p.x,p.y-29,8,'#8d9ca8','center',600);
  });
}
const tracerPositions=new Map();
function advanceTracers(seconds) {
  state.network.roads.forEach((r,index)=>{
    const canvas=$('road-canvas'),g=geometry(r,canvas.clientWidth,canvas.clientHeight);
    const count=Math.max(4,Math.floor(g.d/21));
    for(let i=0;i<count;i++){
      const key=`${index}:${i}`;let p=tracerPositions.get(key)??(i+.43)/count;
      const k=roadView[index][Math.min(cellCount-1,Math.floor(p*cellCount))];
      p=(p+rust.speed_at(k,r.speed)*seconds/3600/r.length)%1;tracerPositions.set(key,p);
    }
  });
}
let singleTracers=Array.from({length:50},(_,i)=>(i+.5)/50);
function drawSingle(ctx,w,h) {
  const left=35,right=w-35,top=h*.35,roadHeight=68,bottom=top+roadHeight;
  text(ctx,'5 KM · ONE LANE · TRAFFIC MOVES RIGHT',left,top-47,10,'#8a9aa6');
  roundRect(ctx,left-8,top-10,right-left+16,roadHeight+20,11,'#e3e9ed');
  ctx.fillStyle='#253440';ctx.fillRect(left,top,right-left,roadHeight);
  for(let i=0;i<cellCount;i++){
    ctx.fillStyle=densityColor(singleView[i],.62);ctx.fillRect(left+i/cellCount*(right-left),top,(right-left)/cellCount+1,roadHeight);
  }
  ctx.setLineDash([9,13]);line(ctx,{x:left,y:top+7},{x:right,y:top+7},'#ffffff66',1);line(ctx,{x:left,y:bottom-7},{x:right,y:bottom-7},'#ffffff66',1);ctx.setLineDash([]);
  singleTracers.forEach((p,i)=>{
    const x=left+p*(right-left),y=top+roadHeight/2;
    ctx.save();ctx.translate(x,y);
    roundRect(ctx,-5.5,-3,11,6,2,i%4===0?'#d9ebff':'#fff');roundRect(ctx,0,-2,2.5,4,.5,'#596f7d');ctx.restore();
  });
  const probeX=left+state.probe*(right-left);
  ctx.setLineDash([3,3]);line(ctx,{x:probeX,y:top-20},{x:probeX,y:bottom+49},'#ee714c',1.3);ctx.setLineDash([]);
  ctx.beginPath();ctx.arc(probeX,top-22,5,0,Math.PI*2);ctx.fillStyle='#f76038';ctx.fill();
  text(ctx,'PROBE',probeX,top-35,9,'#dd7a5c','center',650);
  for(let i=0;i<=5;i++){const x=left+i/5*(right-left);line(ctx,{x,y:bottom+17},{x,y:bottom+23},'#c1cbd3',1);text(ctx,`${i} km`,x,bottom+36,10,'#91a1ad','center');}
  // The density profile underneath makes a sharp front or expanding fan visible.
  const base=h-51,height=Math.min(46,h*.12);ctx.beginPath();
  singleView.forEach((k,i)=>{const x=left+(i+.5)/cellCount*(right-left),y=base-height*k/JAM;if(i===0)ctx.moveTo(x,y);else ctx.lineTo(x,y);});
  ctx.strokeStyle='#819aaa';ctx.lineWidth=1.6;ctx.stroke();
  text(ctx,'DENSITY PROFILE',left,base+17,8,'#a0adb6');
  if(state.scenario===2)text(ctx,'PERIODIC: END REJOINS START',right,top-47,8,'#9ba9b3','right');
}
function currentRoad() {
  if(state.mode==='single')return {speed:state.singleSpeed,length:5,data:singleView,name:'SINGLE ROAD'};
  const r=state.network.roads[state.selected];return r?{...r,data:roadView[state.selected],name:`ROAD ${label(r.from)}–${label(r.to)}`} : null;
}
function drawFundamental() {
  const context=canvasContext('fundamental-chart');if(!context)return;const {ctx,w,h}=context;
  const road=currentRoad(),speed=road?.speed??90,l=48,r=w-24,t=17,b=h-34;
  const kind=state.chart,maxY=kind==='flow'?speed*JAM/4:kind==='speed'?speed:speed,minY=kind==='wave'?-speed:0;
  const x=k=>l+k/JAM*(r-l),y=v=>b-(v-minY)/(maxY-minY)*(b-t);
  const value=k=>kind==='flow'?rust.flow_at(k,speed):kind==='speed'?rust.speed_at(k,speed):rust.wave_at(k,speed);
  ctx.setLineDash([3,4]);
  for(let i=0;i<=4;i++){const v=minY+(maxY-minY)*i/4;line(ctx,{x:l,y:y(v)},{x:r,y:y(v)},'#e8edf1',1);text(ctx,fmt(v),l-9,y(v),9,'#a3afb8','right');}
  line(ctx,{x:x(70),y:t},{x:x(70),y:b},'#dcc1a3',1);ctx.setLineDash([]);
  for(const k of [0,35,70,105,140])text(ctx,String(k),x(k),b+14,9,'#a3afb8','center');
  text(ctx,'Density ρ (veh/km)',r,b+29,8,'#9eabb5','right');
  text(ctx,kind==='flow'?'Flow q (veh/h)':kind==='speed'?'Speed v (km/h)':'Wave c (km/h)',l,t-7,8,'#9eabb5');
  // Area and curve are sampled through the Rust relationship, not reimplemented.
  ctx.beginPath();ctx.moveTo(x(0),y(0));for(let k=0;k<=140;k++)ctx.lineTo(x(k),y(value(k)));ctx.lineTo(x(140),y(0));ctx.closePath();ctx.fillStyle=canvasColor(kind==='wave'?'#f2f0fa':'#fff3ec');ctx.fill();
  ctx.beginPath();for(let k=0;k<=140;k++){if(k===0)ctx.moveTo(x(k),y(value(k)));else ctx.lineTo(x(k),y(value(k)));}ctx.strokeStyle='#ec9774';ctx.lineWidth=2;ctx.stroke();
  if(road){const k=road.data[Math.min(cellCount-1,Math.floor(state.probe*cellCount))],px=x(k),py=y(value(k));ctx.setLineDash([3,3]);line(ctx,{x:px,y:py},{x:px,y:b},'#ecb8a2',1);ctx.setLineDash([]);ctx.beginPath();ctx.arc(px,py,5,0,Math.PI*2);ctx.fillStyle='#f76038';ctx.fill();ctx.strokeStyle='#fff';ctx.lineWidth=2;ctx.stroke();}
  text(ctx,'critical density',x(70),t+11,8,'#b19d84','center');
}
function sampleHistory() {
  const seconds=elapsed();if(seconds-state.lastSample<2)return;state.lastSample=seconds;
  const data=state.mode==='network'?roadView.map(v=>Float64Array.from(v)):[Float64Array.from(singleView)];
  const history=state.histories[state.mode];history.push({t:seconds,data});while(history.length>240||history.length>1&&seconds-history[0].t>480)history.shift();
}
function drawHistory() {
  const context=canvasContext('history-chart');if(!context)return;const {ctx,w,h}=context;
  const road=currentRoad(),l=48,r=w-22,t=12,b=h-30;
  const history=state.histories[state.mode],index=state.mode==='network'?state.selected:0;
  const now=elapsed(),span=Math.min(480,Math.max(60,now)),y=seconds=>t+(now-seconds)/span*(b-t);
  roundRect(ctx,l,t,r-l,b-t,2,'#f3f6f8');
  for(let j=0;j<history.length;j++){
    const sample=history[j],data=sample.data[index];if(!data)continue;
    const newer=j+1<history.length?history[j+1].t:now;
    const yt=Math.max(t,y(newer)),yb=Math.min(b,y(sample.t));if(yb<yt)continue;
    for(let i=0;i<cellCount;i++){ctx.fillStyle=densityColor(data[i],.85);ctx.fillRect(l+i/cellCount*(r-l),yt,(r-l)/cellCount+.5,Math.max(1,yb-yt));}
  }
  const length=road?.length??5;
  for(let i=0;i<=4;i++)text(ctx,fmt(length*i/4,1),l+i/4*(r-l),b+14,9,'#a1afb9','center');
  text(ctx,'Position along road (km)',r,b+27,8,'#9eabb5','right');
  for(let i=0;i<=3;i++)text(ctx,`${Math.round(Math.max(0,now-span*i/3))}s`,l-8,t+i/3*(b-t),9,'#a1afb9','right');
  if(now<2)text(ctx,'Press Play to start drawing the story',l+(r-l)/2,(t+b)/2,11,'#9baab5','center');
  $('history-caption').textContent=`Newest traffic at the top · ${Math.round(span)}-second window · ${state.mode==='network'?'selected road':'5 km road'}`;
}
function drawAll() {science?.draw();if(rust&&!$('app').hidden){refreshViews();drawRoad();drawFundamental();drawHistory();}}

// 4. Small translations alongside the numbers keep the math connected to the map.
function elapsed(){return state.mode==='network'?rust.network_metric(0):rust.single_metric(0);}
function setText(id,value){const e=$(id);if(e.textContent!==value)e.textContent=value;}
function spark(id,values,color){const points=values.map((v,i)=>`${i/(values.length-1||1)*70},${18-v*15}`).join(' ');$(id).innerHTML=`<polyline points="${points}" stroke="${color}" fill="none"/>`;}
function updateUi() {
  const road=currentRoad(),k=road?.data[Math.min(cellCount-1,Math.floor(state.probe*cellCount))]??NaN;
  const speed=road?rust.speed_at(k,road.speed):NaN,flow=road?rust.flow_at(k,road.speed):NaN,wave=road?rust.wave_at(k,road.speed):NaN;
  selectedValues={k,speed,flow,wave};
  setText('density-value',fmt(k,1));setText('speed-value',fmt(speed,1));setText('flow-value',fmt(flow));
  $('density-bar').style.width=`${Number.isFinite(k)?k/JAM*100:0}%`;
  setText('scope-road',road?.name??'NO ROAD SELECTED');setText('probe-label',`Probe at ${Math.round(state.probe*100)}% of road`);
  setText('wave-value',`${fmt(wave,1)} km/h`);setText('wave-description',!road?'Select a road to inspect its traffic.':wave<-.1?'A small disturbance moves upstream.':wave>.1?'A small disturbance moves downstream.':'At capacity, small disturbances stand still.');
  setText('spacing-value',k>1e-6?`${fmt(1000/k,1)} m`:'∞ · empty road');
  setText('headway-value',flow>1e-6?`${fmt(3600/flow,1)} s`:'∞ · no flow');
  const shock=state.mode==='single'?rust.single_metric(11):NaN;
  setText('fourth-label',Number.isFinite(shock)?'Shock-front speed s':'Jam-density fraction');
  setText('fourth-value',Number.isFinite(shock)?`${fmt(shock,1)} km/h`:`${fmt(k/JAM*100)}%`);
  setText('fourth-description',Number.isFinite(shock)?'Exact speed for the starting left/right shock states.':'Density relative to jam density; not detector occupancy.');
  $('density-description').textContent=!road?'Select or add a road':k>70?'Congested: above critical density':'Below maximum-flow density';
  $('speed-description').textContent=road?`${fmt(speed/(road.speed||1)*100)}% of free-flow speed`:'Average car speed at the probe';
  $('flow-description').textContent=road?`${fmt(flow/(road.speed*JAM/4)*100)}% of this road’s capacity`:'Cars passing a point per hour';
  setText('road-capacity',road?`${fmt(road.speed*JAM/4)} veh/h`:'—');
  const seconds=elapsed();setText('clock',time(seconds));
  let cars,error,congested;
  if(state.mode==='network'){cars=rust.network_metric(1);error=rust.network_metric(7);congested=rust.network_metric(4);setText('cfl-display',`CFL ${fmt(rust.network_metric(9),2)} ≤ 0.85 · Δt ${fmt(rust.network_metric(8),2)} s`);}
  else{cars=rust.single_metric(1);error=rust.single_metric(7);congested=singleView.filter(v=>v>70).length/cellCount*5;setText('cfl-display','CFL ≤ 0.85 · adaptive time step');}
  setText('total-cars',fmt(cars));setText('congested-length',fmt(congested,2));
  setText('mass-check',Math.abs(error)<1e-5?'Conserved':`${fmt(error,6)} veh error`);
  setText('balance-display',`Mass error: ${fmt(Math.abs(error),6)} veh`);
  const metric=id=>state.mode==='network'?rust.network_metric(id):rust.single_metric(id);
  setText('entered-value',state.mode==='single'&&state.scenario===2?'Closed ring':`${fmt(metric(5),1)} vehicles`);
  setText('exited-value',state.mode==='single'&&state.scenario===2?'Closed ring':`${fmt(metric(6),1)} vehicles`);
  const meanSpeed=state.mode==='network'?rust.network_metric(3):singleView.reduce((sum,k)=>sum+k*rust.speed_at(k,state.singleSpeed),0)/Math.max(1e-12,singleView.reduce((sum,k)=>sum+k,0));
  setText('mean-speed-value',`${fmt(meanSpeed,1)} km/h`);setText('total-length-value',`${fmt(state.mode==='network'?rust.network_metric(10):5,1)} km`);
  if(road){state.sparks.push({speed:speed/road.speed,flow:flow/(road.speed*JAM/4)});if(state.sparks.length>24)state.sparks.shift();spark('speed-spark',state.sparks.map(v=>v.speed),'#78a1d6');spark('flow-spark',state.sparks.map(v=>v.flow),'#a58bcf');}
  updateInsight(road,k,wave);updateJams();
}
function updateInsight(road,k,wave){
  if(state.mode==='network'){
    const isolated=state.network.nodes.filter((_,i)=>!state.network.roads.some(r=>r.from===i||r.to===i)).length;
    if(!state.network.roads.length){setText('insight-title','Give traffic somewhere to go.');setText('insight-copy','Place at least two junctions, choose Connect roads, then click the start and destination. The direction matters.');}
    else if(isolated){setText('insight-title',`${isolated} junction${isolated===1?' is':'s are'} waiting for a road.`);setText('insight-copy','Connect the isolated circles to your network. Nodes with only outgoing roads become entries; nodes with only incoming roads become exits.');}
    else if(k>70){setText('insight-title','The queue is sending information upstream.');setText('insight-copy',`At your probe, cars still move at ${fmt(selectedValues.speed,1)} km/h, while small disturbances move at ${fmt(wave,1)} km/h. Watch for congestion spilling back toward the previous junction.`);}
    else{setText('insight-title','Follow the red. Find the constraint.');setText('insight-copy','Click a congested road in the jam tracker, or raise entry demand. A downstream road’s receiving capacity can force an upstream road to queue.');}
  }else{
    const names=['A jam is a wave.','Room to move spreads through the queue.','A pulse changes shape as it travels.','Uniform traffic stays uniform.'];
    const copies=['Cars move forward into a queue, but braking information can travel backward. Compare car speed v, disturbance speed c, and shock speed s.','Drivers at the front move first, then the ones behind them. The sharp density jump spreads into a rarefaction fan.','The two sides of a density hump travel at different characteristic speeds. One side sharpens while the other spreads. This road is a closed ring.','At equal left and right densities, inflow equals outflow. Try changing both densities together: the highest flow occurs at 50% of jam density.'];
    setText('insight-title',names[state.scenario]);setText('insight-copy',copies[state.scenario]);setText('wave-title',names[state.scenario]);setText('wave-copy',copies[state.scenario]);
    if(state.scenario!==2&&state.left<state.right)setText('insight-title','A denser region ahead creates a shock.');
    else if(state.scenario!==2&&state.left>state.right)setText('insight-title','Dense traffic opening into sparse traffic creates a fan.');
  }
}
function jamRuns(data){const runs=[];let start=-1;for(let i=0;i<=data.length;i++){if(i<data.length&&data[i]>70){if(start<0)start=i;}else if(start>=0){runs.push([start,i]);start=-1;}}return runs;}
function updateJams(){
  const list=$('jam-list');const jams=[];
  const roads=state.mode==='network'?state.network.roads:[{from:0,to:1,length:5,speed:state.singleSpeed}];
  const data=state.mode==='network'?roadView:[singleView];
  roads.forEach((r,index)=>{
    const runs=jamRuns(data[index]);for(const [start,end]of runs){
      const minSpeed=Math.min(...data[index].slice(start,end).map(k=>rust.speed_at(k,r.speed)));
      jams.push({index,start,end,length:(end-start)/cellCount*r.length,minSpeed,r});
    }
  });
  setText('jam-count',`${jams.length} CONGESTED REGION${jams.length===1?'':'S'}`);
  const signature=jams.map(j=>`${j.index}:${j.start}:${j.end}:${Math.round(j.minSpeed)}`).join('|');
  if(list.dataset.signature===signature)return;list.dataset.signature=signature;
  list.replaceChildren();
  if(!jams.length){const p=document.createElement('p');p.className='jam-empty';p.textContent='Clear for now. Raise demand or lower a road’s speed to see a queue develop.';list.append(p);return;}
  jams.sort((a,b)=>b.length-a.length).forEach(j=>{
    const row=document.createElement('button');row.className='jam-row';row.style.width='100%';row.style.textAlign='left';
    row.innerHTML=`<strong>${state.mode==='network'?`${label(j.r.from)}–${label(j.r.to)}`:'Road'}</strong><div><div class="jam-track"><i style="left:${j.start/cellCount*100}%;width:${(j.end-j.start)/cellCount*100}%"></i></div><span>${fmt(j.start/cellCount*j.r.length,2)}–${fmt(j.end/cellCount*j.r.length,2)} km · ${fmt(j.length,2)} km long</span></div><span>Min ${fmt(j.minSpeed,1)} km/h</span><span class="jam-severity">${j.minSpeed<10?'Heavy queue':'Congestion'}</span>`;
    row.addEventListener('click',()=>{if(state.mode==='network')selectRoad(j.index,(j.start+j.end)/2/cellCount);else{state.probe=(j.start+j.end)/2/cellCount;updateUi();drawAll();}$('road-canvas').scrollIntoView({behavior:reducedMotion?'instant':'smooth',block:'center'});});list.append(row);
  });
}

// 5. Controls. Structural changes restart the clock so the mass budget stays clear.
function setRunning(running) {
  state.running=running;lastFrame=undefined;simulationAccumulator=0;
  $('play').innerHTML=`<svg><use href="#i-${running?'pause':'play'}"/></svg><span>${running?'Pause':'Play'}</span>`;
  $('live-indicator').classList.toggle('paused',!running);$('play').setAttribute('aria-label',running?'Pause simulation':'Play simulation');
}
function syncMode(){
  science?.modeChanged();
  const network=state.mode==='network';
  $('network-controls').hidden=!network;$('single-controls').hidden=network;$('network-toolbar').hidden=!network;
  $('network-mode').classList.toggle('active',network);$('single-mode').classList.toggle('active',!network);
  $('network-mode').setAttribute('aria-pressed',String(network));$('single-mode').setAttribute('aria-pressed',String(!network));
  $('canvas-title').textContent=network?'Your traffic network':'Watch the road, not just the equation';
  $('canvas-subtitle').textContent=network?'A living map of where traffic slows down.':'Click the road to move the orange probe.';
  $('page-description').textContent=network?'Build a network. Find the bottleneck. Follow the wave.':'One road, three numbers, and the waves that connect them.';
  $('canvas-tip').textContent=network?'Click a road to inspect traffic. Drag junctions to reshape the map.':'Click anywhere along the road to inspect the local density, speed, and flow.';
  $('canvas-empty').hidden=!network||state.network.nodes.length>0;
  state.lastSample=-Infinity;state.sparks=[];setRunning(state.running);refreshViews();syncSingleLabels();
}
function changeMode(mode){state.mode=mode;syncMode();updateUi();drawAll();}
function download(name,text,type='text/plain'){const url=URL.createObjectURL(new Blob([text],{type}));const a=document.createElement('a');a.href=url;a.download=name;a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
function exportCsv(){const lines=['mode,time_s,road,from,to,position_km,density_veh_per_km,speed_km_per_h,flow_veh_per_h,wave_speed_km_per_h'];
  const roads=state.mode==='network'?state.network.roads:[{from:0,to:1,length:5,speed:state.singleSpeed}],data=state.mode==='network'?roadView:[singleView];
  roads.forEach((r,j)=>data[j].forEach((k,i)=>lines.push([state.mode,elapsed().toFixed(3),j+1,label(r.from),label(r.to),((i+.5)/cellCount*r.length).toFixed(5),k.toFixed(6),rust.speed_at(k,r.speed).toFixed(6),rust.flow_at(k,r.speed).toFixed(6),rust.wave_at(k,r.speed).toFixed(6)].join(','))));
  download('flow-lab-snapshot.csv',lines.join('\n'),'text/csv');toast('Exported a snapshot of every road cell.');
}
function showLearn(section){$('learn-dialog').showModal();if(section){const el=$(section);el.open=true;setTimeout(()=>el.scrollIntoView({block:'start'}),50);}}
function attachControls(){
  $('settings-toggle').onclick=()=>{const open=$('experiment-settings').classList.toggle('settings-open');$('settings-toggle').setAttribute('aria-expanded',String(open));$('settings-toggle').querySelector('b').textContent=open?'Hide':'Show';};
  $('network-mode').onclick=()=>changeMode('network');$('single-mode').onclick=()=>changeMode('single');
  document.querySelectorAll('[data-preset]').forEach(b=>b.onclick=()=>usePreset(b.dataset.preset));
  document.querySelectorAll('[data-scenario]').forEach(b=>b.onclick=()=>singlePreset(+b.dataset.scenario));
  document.querySelectorAll('[data-tool]').forEach(b=>b.onclick=()=>setTool(b.dataset.tool));
  $('demand').oninput=e=>{state.demand=+e.target.value;rust.source_demand(state.demand);$('demand-value').innerHTML=`${fmt(state.demand)} <small>veh/h</small>`;};
  $('road-speed').oninput=e=>{$('road-speed-value').innerHTML=`${e.target.value} <small>km/h</small>`;};
  $('road-speed').onchange=e=>{const r=state.network.roads[state.selected];if(r){r.speed=+e.target.value;markCustom();rebuildNetwork();updateUi();drawAll();}};
  $('road-initial').oninput=e=>$('road-initial-value').textContent=`${e.target.value}%`;
  $('road-initial').onchange=e=>{const r=state.network.roads[state.selected];if(r){r.initial=+e.target.value/100;markCustom();rebuildNetwork();updateUi();drawAll();}};
  $('delete-road').onclick=()=>{if(state.selected<0)return;state.network.roads.splice(state.selected,1);state.selected=Math.min(state.selected,state.network.roads.length-1);markCustom();rebuildNetwork();syncInspector();updateUi();drawAll();toast('Road removed. Experiment restarted.');};
  $('delete-node').onclick=deleteNode;
  $('road-picker').onchange=e=>selectRoad(+e.target.value);
  $('road-length').onchange=e=>{const value=+e.target.value,r=state.network.roads[state.selected];if(!r)return;if(!Number.isFinite(value)||value<.2||value>20){e.target.value=r.length;toast('Choose a road length from 0.2 to 20 km.');return;}r.length=value;markCustom();rebuildNetwork();syncInspector();updateUi();drawAll();};
  $('save-network').onclick=()=>download('my-flow-network.json',JSON.stringify({version:1,description:'Flow Lab directed network. Length in km; speed in km/h; initial is density / 140.',network:state.network},null,2),'application/json');
  $('load-network').onclick=()=>$('network-file').click();
  $('network-file').onchange=async e=>{const file=e.target.files[0];if(!file)return;try{if(file.size>100000)throw new Error('Network file is too large.');const n=validateNetwork(JSON.parse(await file.text()));state.network=n;state.selected=Math.min(0,n.roads.length-1);state.selectedNode=null;state.connectFrom=null;markCustom();rebuildNetwork();syncInspector();updateUi();drawAll();toast('Network loaded. Experiment restarted.');}catch(error){toast(error.message);}e.target.value='';};
  for(const id of ['single-speed','left-density','right-density'])$(id).oninput=()=>{
    state.singleSpeed=+$('single-speed').value;state.left=+$('left-density').value/100;state.right=+$('right-density').value/100;
    syncSingleLabels();resetSingle();updateUi();drawAll();
  };
  $('play').onclick=()=>setRunning(!state.running);
  $('restart').onclick=()=>{if(state.mode==='network')rebuildNetwork();else resetSingle();tracerPositions.clear();singleTracers=Array.from({length:50},(_,i)=>(i+.5)/50);updateUi();drawAll();};
  $('time-speed').onchange=e=>state.timeScale=+e.target.value;
  document.querySelectorAll('[data-chart]').forEach(b=>b.onclick=()=>{state.chart=b.dataset.chart;document.querySelectorAll('[data-chart]').forEach(x=>x.classList.toggle('active',x===b));$('fundamental-caption').textContent={flow:'More cars help flow… until they start getting in each other’s way.',speed:'More crowded road, slower cars. That linear assumption is called Greenshields.',wave:'A negative wave speed means disturbances move upstream, while cars still move forward.'}[state.chart];drawFundamental();});
  $('export-csv').onclick=exportCsv;
  for(const id of ['learn-open','guided-open','insight-learn'])$(id).onclick=()=>showLearn();
  $('math-open').onclick=()=>showLearn('math-details');$('assumptions-open').onclick=()=>showLearn('assumptions-details');
  $('learn-close').onclick=()=>$('learn-dialog').close();$('code-close').onclick=()=>$('code-dialog').close();
  $('code-open').onclick=async()=>{$('code-dialog').showModal();if($('source-code').dataset.loaded)return;try{const response=await fetch('source/lib.rs');if(!response.ok)throw new Error('Source could not load');$('source-code').textContent=await response.text();$('source-code').dataset.loaded='true';}catch(e){$('source-code').textContent=e.message;}};
  for(const dialog of [$('learn-dialog'),$('code-dialog')])dialog.addEventListener('click',e=>{if(e.target===dialog){const r=dialog.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)dialog.close();}});
  document.querySelectorAll('[data-lesson]').forEach(b=>b.onclick=()=>{$('learn-dialog').close();const lesson=b.dataset.lesson;if(lesson==='network'){changeMode('network');usePreset('merge');}else{changeMode('single');singlePreset({steady:3,shock:0,green:1}[lesson]);}setRunning(true);$('road-canvas').scrollIntoView({behavior:reducedMotion?'instant':'smooth',block:'center'});});
  document.addEventListener('keydown',e=>{if(e.code==='Space'&&!['INPUT','SELECT','BUTTON','SUMMARY','TEXTAREA'].includes(document.activeElement.tagName)&&!document.querySelector('dialog[open]')){e.preventDefault();setRunning(!state.running);}if(e.code==='Escape'){state.connectFrom=null;state.selectedNode=null;dragging=null;syncInspector();drawRoad();}});
  document.addEventListener('visibilitychange',()=>{lastFrame=undefined;});
  attachCanvas();
}
function pointerPosition(e){const rect=$('road-canvas').getBoundingClientRect();return{x:e.clientX-rect.left,y:e.clientY-rect.top,w:rect.width,h:rect.height};}
function hitNode(p){return state.network.nodes.findIndex(n=>{const point=nodePoint(n,p.w,p.h);return Math.hypot(point.x-p.x,point.y-p.y)<23;});}
function hitRoad(p){let best=null;state.network.roads.forEach((r,index)=>{const {a,b}=geometry(r,p.w,p.h),vx=b.x-a.x,vy=b.y-a.y;const fraction=Math.max(0,Math.min(1,((p.x-a.x)*vx+(p.y-a.y)*vy)/(vx*vx+vy*vy||1)));const distance=Math.hypot(p.x-a.x-vx*fraction,p.y-a.y-vy*fraction);if(distance<20&&(!best||distance<best.distance))best={index,fraction,distance};});return best;}
function placeNode(p){if(state.network.nodes.length>=24){toast('This learning lab supports up to 24 junctions.');return;}if(hitNode(p)>=0){toast('Place your junction in empty space.');return;}state.network.nodes.push({x:Math.max(.02,Math.min(.98,(p.x-30)/(p.w-60))),y:Math.max(.03,Math.min(.97,(p.y-22)/(p.h-65)))});markCustom();rebuildNetwork();syncInspector();updateUi();drawAll();}
function connectNode(index){
  if(index<0){toast('Choose a junction circle as the road endpoint.');return;}
  if(state.connectFrom===null){state.connectFrom=index;$('canvas-tip').textContent=`Starting at ${label(index)}. Now choose the destination junction.`;drawRoad();return;}
  if(index===state.connectFrom){toast('Choose a different destination junction.');return;}
  if(state.network.roads.length>=36){toast('This learning lab supports up to 36 roads.');return;}
  const from=state.connectFrom;
  if(state.network.roads.some(r=>r.from===from&&r.to===index)){toast('That directed road already exists.');return;}
  const a=state.network.nodes[from],b=state.network.nodes[index];
  state.network.roads.push({from,to:index,length:Math.max(.35,Math.round(Math.hypot((b.x-a.x)*5,(b.y-a.y)*3)*10)/10),speed:90,initial:.15});
  state.selected=state.network.roads.length-1;state.connectFrom=null;markCustom();rebuildNetwork();syncInspector();updateUi();drawAll();
  $('canvas-tip').textContent='Road added. Choose the start and destination for another, or switch to Inspect.';toast(`Connected ${label(from)} to ${label(index)}. Press Play to send traffic through.`);
}
function attachCanvas(){const canvas=$('road-canvas');
  canvas.addEventListener('pointerdown',e=>{
    const p=pointerPosition(e);canvas.focus({preventScroll:true});
    if(state.mode==='single'){state.probe=Math.max(0,Math.min(.999,(p.x-35)/(p.w-70)));state.sparks=[];updateUi();drawAll();return;}
    if(state.tool==='node'){placeNode(p);return;}
    const node=hitNode(p);
    if(state.tool==='connect'){connectNode(node);return;}
    if(node>=0){state.selectedNode=node;dragging=node;canvas.setPointerCapture(e.pointerId);syncInspector();drawRoad();return;}
    const road=hitRoad(p);if(road)selectRoad(road.index,road.fraction);else{state.selectedNode=null;syncInspector();drawRoad();}
  });
  canvas.addEventListener('pointermove',e=>{if(dragging===null)return;const p=pointerPosition(e);state.network.nodes[dragging]={x:Math.max(.02,Math.min(.98,(p.x-30)/(p.w-60))),y:Math.max(.03,Math.min(.97,(p.y-22)/(p.h-65)))};drawRoad();});
  const stopDrag=()=>{if(dragging!==null){dragging=null;persist();}};canvas.addEventListener('pointerup',stopDrag);canvas.addEventListener('pointercancel',stopDrag);
  // A keyboard path for creating nodes and directed roads: Enter places a node
  // at the centre; arrows cycle junctions; Enter selects endpoints in Connect.
  canvas.addEventListener('keydown',e=>{
    if(state.mode!=='network')return;
    if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key)&&state.network.nodes.length){e.preventDefault();const step=e.key==='ArrowLeft'||e.key==='ArrowUp'?-1:1;state.selectedNode=((state.selectedNode??-1)+step+state.network.nodes.length)%state.network.nodes.length;syncInspector();drawRoad();}
    if(e.key==='Enter'){e.preventDefault();if(state.tool==='node'){const w=canvas.clientWidth,h=canvas.clientHeight,i=state.network.nodes.length;placeNode({x:40+((i*137)%(Math.max(50,w-100))),y:50+((i*79)%Math.max(50,h-130)),w,h});}else if(state.tool==='connect')connectNode(state.selectedNode??-1);}
    if(e.key==='Delete'&&state.selectedNode!==null){e.preventDefault();deleteNode();}
  });
}
function frame(timestamp){
  if(lastFrame===undefined)lastFrame=timestamp;
  const delta=Math.min((timestamp-lastFrame)/1000,.1);lastFrame=timestamp;
  if(state.running&&!document.hidden){
    simulationAccumulator += delta*state.timeScale;
    // Fixed 0.5 simulated-second advances make results independent of render FPS.
    // The Rust solver subdivides each advance further when CFL requires it.
    while(simulationAccumulator >= 0.5) {
      const seconds=0.5, started=performance.now();
      if(state.mode==='network')rust.network_advance(seconds);else rust.single_advance(seconds);
      science?.record(performance.now()-started);
      simulationAccumulator-=seconds;
    }
    refreshViews();
    if(state.mode==='network')advanceTracers(delta*state.timeScale);
    else singleTracers=singleTracers.map(p=>(p+rust.speed_at(singleView[Math.min(cellCount-1,Math.floor(p*cellCount))],state.singleSpeed)*delta*state.timeScale/3600/5)%1);
    sampleHistory();drawRoad();
  }
  if(timestamp-lastUi>150){updateUi();drawFundamental();drawHistory();science?.draw();lastUi=timestamp;}
  requestAnimationFrame(frame);
}
boot();
