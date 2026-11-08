const fs=require("fs");
for (const f of process.argv.slice(2)) {
  const j=JSON.parse(fs.readFileSync(f,"utf8")); const first=new Map();
  for (const s of j.samples) if (s.step===0 && s.turn===0) first.set(s.session,s);
  const rows=[...first.values()].map(s=>({sid:s.session,idx:s.index,kind:s.kind,due:s.due,ready:s.ready,lat:(s.ready??NaN)-s.due,
    pre:s.own?.preRender??s.icm?.["owner.preRender"],ctx:s.own?.["session.context"],load:s.phases?.loadInclusive,prep:s.phases?.preparationInclusive}));
  rows.sort((a,b)=>a.lat-b.lat);
  const q=(arr,p)=>arr[Math.min(arr.length-1,Math.floor(p*arr.length))];
  const by=k=>rows.filter(r=>r.kind===k).map(r=>r.lat/1000).sort((a,b)=>a-b);
  const big=by("p20k"),sm=by("p4k");
  console.log(f.split("\\").pop().slice(12,40), "n",rows.length,"4K p50/p95/max",q(sm,.5)?.toFixed(1),q(sm,.95)?.toFixed(1),sm.at(-1)?.toFixed(1),"20K",big.map(x=>x.toFixed(1)).join("/"));
  // the last 8 to finish
  console.log("  last8:",rows.slice(-8).map(r=>`${r.kind}#${r.idx} lat ${(r.lat/1000).toFixed(1)} pre ${(r.pre??0).toFixed(0)} ctx ${(r.ctx??0).toFixed(0)} load ${(r.load??0).toFixed(0)}`).join(" | "));
  const m=j.memory; if (m?.series) { const peak=m.series.reduce((a,r)=>Math.max(a,r.heap??r.rss??0),0); console.log("  memory peaks",JSON.stringify(m.peaks)?.slice(0,200)); }
  console.log("  loop", JSON.stringify(j.eventLoop)?.slice(0,200));
}
