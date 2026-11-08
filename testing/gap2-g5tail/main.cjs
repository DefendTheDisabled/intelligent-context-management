const fs=require("fs");
for (const f of process.argv.slice(2)) {
  const j=JSON.parse(fs.readFileSync(f,"utf8")); const s=j.memory?.series??[];
  const at=(t)=>{let best=s[0];for(const r of s) if(r.at<=t*1000) best=r; return best};
  const line=[20,30,40,50,60,90,120,180].map(t=>{const r=at(t);return `${t}s main${(r.main/1000).toFixed(1)} cpu${(r.cpu/1000).toFixed(1)}`});
  const firsts=j.samples.filter(x=>x.step===0&&x.turn===0); const done=t=>firsts.filter(x=>x.ready!==undefined && x.ready<=t*1000+ (j.window?.absStart??0)).length;
  console.log(f.split("\\").pop().slice(12,30),line.join(" | "));
  console.log("   requests completed by t:", [20,30,40,50,60].map(t=>`${t}s ${j.samples.filter(x=>x.ready!==undefined && x.ready<=t*1000+(j.window?.absStart??0)).length}`).join(" "), "firsts", [20,30,40,50,60].map(t=>done(t)).join("/"));
}
