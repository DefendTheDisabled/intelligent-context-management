const fs=require("fs");
const [file,server,top]=process.argv.slice(2);
const src=fs.readFileSync(server,"utf8").split("\n");
const mod=(n)=>{for(let i=n-1;i>=0;i--){const m=/^\/\/ (.*lib\/.*\.ts)$/.exec(src[i]); if(m) return m[1].replace(/^.*lib\//,"lib/");} return "?"};
const label=(frame)=>{const m=/@server\.js:(\d+)$/.exec(frame); if(!m) return frame; const n=+m[1]; return `${frame.split("@")[0]} ${mod(n)}:${n} ${src[n-1]?.trim().slice(0,80)}`};
const j=JSON.parse(fs.readFileSync(file,"utf8"));
for (const w of j.profileWindows) {
  console.log(`--- window ${w.startS}s: sampled ${w.sampledMs} icm ${w.icmMs}`);
  for (const [k,v] of (w.icmInclusive??[]).slice(0,+top)) console.log(`${String(v).padStart(7)}  ${label(k)}`);
  console.log("  self all:", (w.selfAll??[]).slice(0,8).map(([k,v])=>`${v} ${k.split("@")[0]}`).join(", "));
}
