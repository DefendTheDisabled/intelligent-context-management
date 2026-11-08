const fs=require("fs");
for (const f of process.argv.slice(2)) {
  const j=JSON.parse(fs.readFileSync(f,"utf8")); const s=j.memory?.series??[];
  const pick=s.filter((_,i)=>i%Math.max(1,Math.floor(s.length/14))===0).map(r=>`${(r.at/1000).toFixed(0)}s h${((r.heap??r.heapSize??0)/2**20).toFixed(0)} rss${((r.rss??0)/2**20).toFixed(0)} pool${((r.pool??0)/2**20).toFixed(0)} cpu${(r.cpu??0).toFixed?.(2)}`);
  console.log(f.split("\\").pop().slice(12,30), Object.keys(s[0]??{}).join(","));
  console.log("  ",pick.join(" | "));
  console.log("  cpu",JSON.stringify(j.cpu)?.slice(0,160), "window",JSON.stringify(j.window)?.slice(0,200));
}
