const fs=require("fs");const f=process.argv[2];const L=fs.readFileSync(f,"utf8").split("\n");
const diag=(tag)=>`console.error("A4DIAG ${tag}", performance.now().toFixed(1), String(new Error().stack).replace(/\\n/g," | ").slice(0,1500));`;
// insert before line numbers (1-based) in descending order
const ins=[[54437,diag("withholding.runOnce.read")],[53778,diag("derive.recordBranch")],[45758,diag("owner.preRender.start")]];
for(const [n,t] of ins.sort((a,b)=>b[0]-a[0])) L.splice(n-1,0,t);
fs.writeFileSync(f,L.join("\n"));
