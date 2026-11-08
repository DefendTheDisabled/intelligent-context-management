const fs=require("fs");
const q=(a,p)=>{a=a.filter(x=>Number.isFinite(x)).sort((x,y)=>x-y);return a.length?a[Math.min(a.length-1,Math.floor(p*a.length))]:NaN};
for (const f of process.argv.slice(2)) {
  const j=JSON.parse(fs.readFileSync(f,"utf8")); const w0=j.window.start;
  const late=j.samples.filter(s=>s.due-w0>70000 && s.ready!==undefined);
  const sum=k=>late.map(s=>s.own?.[k]);
  const lat=late.map(s=>s.ready-s.due);
  const own=late.map(s=>Object.values(s.own??{}).reduce((a,b)=>a+b,0));
  const load=late.map(s=>s.phases?.loadInclusive), prep=late.map(s=>s.phases?.preparationInclusive);
  console.log(f.split("\\").pop().slice(12,40),"late n",late.length,"lat p50/p95",q(lat,.5).toFixed(0),q(lat,.95).toFixed(0),
   "ownSum p50/p95",q(own,.5).toFixed(1),q(own,.95).toFixed(1),"preRender",q(sum("preRender"),.5).toFixed(1),"project",q(sum("project"),.5).toFixed(1),"ctx",q(sum("session.context"),.5).toFixed(1),
   "load p50/p95",q(load,.5).toFixed(0),q(load,.95).toFixed(0),"prep",q(prep,.5).toFixed(0));
  const s=j.memory.series.filter(r=>r.at-w0>70000); const mainRate=(s.at(-1).main-s[0].main)/(s.at(-1).at-s[0].at); const cpuRate=(s.at(-1).cpu-s[0].cpu)/(s.at(-1).at-s[0].at);
  console.log("   steady main busy",mainRate.toFixed(2),"cpu/s",cpuRate.toFixed(2),"heap p50 MiB",(q(s.map(r=>r.heap),.5)/2**20).toFixed(0),"completed late",late.length, "per-request main ms", (mainRate*(s.at(-1).at-s[0].at)/late.length).toFixed(0));
}
