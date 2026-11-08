const fs=require("fs");
const [fon,foff,server]=process.argv.slice(2);
const src=fs.readFileSync(server,"utf8").split("\n");
// map bundle line -> nearest preceding module comment and the line text
const mod=(n)=>{for(let i=n-1;i>=0;i--){const m=/^\/\/ (\.\.\/.*\/lib\/.*\.ts|lib\/.*\.ts)$/.exec(src[i]); if(m) return m[1].replace(/^.*lib\//,"lib/");} return "?"};
const label=(frame)=>{const m=/@server\.js:(\d+)$/.exec(frame); if(!m) return frame; const n=+m[1]; return `${frame.split("@")[0]} ${mod(n)}:${n} ${src[n-1]?.trim().slice(0,70)}`};
const agg=(f)=>{const j=JSON.parse(fs.readFileSync(f,"utf8")); const out={sampled:0,icm:0,inc:new Map(),inn:new Map(),self:new Map()};
 for(const w of j.profileWindows){out.sampled+=w.sampledMs;out.icm+=w.icmMs;
  for(const [k,v] of w.icmInclusive??[]) out.inc.set(k,(out.inc.get(k)??0)+v);
  for(const [k,v] of w.icmInnermost??[]) out.inn.set(k,(out.inn.get(k)??0)+v);
  for(const [k,v] of (w.selfAll??w.nonIcmNearLeaf??[])) out.self.set(k,(out.self.get(k)??0)+v);}
 return out};
const a=agg(fon),b=agg(foff);
console.log(`G5 on: sampled ${a.sampled} icm ${a.icm} (${(100*a.icm/a.sampled).toFixed(0)}%)  | G5 off: sampled ${b.sampled} icm ${b.icm} (${(100*b.icm/b.sampled).toFixed(0)}%)`);
const keys=new Set([...a.inc.keys(),...b.inc.keys()]);
const rows=[...keys].map(k=>[k,a.inc.get(k)??0,b.inc.get(k)??0]).sort((x,y)=>Math.abs(y[1]-y[2])-Math.abs(x[1]-x[2])).slice(0,30);
console.log("ICM inclusive, ms: on / off / diff");
for(const [k,x,y] of rows) console.log(`${x.toFixed(0).padStart(6)} ${y.toFixed(0).padStart(6)} ${(x-y).toFixed(0).padStart(6)}  ${label(k)}`);
console.log("self (all frames) on:"); console.log([...a.self].sort((x,y)=>y[1]-x[1]).slice(0,12).map(([k,v])=>`${v.toFixed(0)} ${k}`).join("\n"));
console.log("self (all frames) off:"); console.log([...b.self].sort((x,y)=>y[1]-x[1]).slice(0,12).map(([k,v])=>`${v.toFixed(0)} ${k}`).join("\n"));
