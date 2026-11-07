const fs=require("fs");const j=JSON.parse(fs.readFileSync(process.argv[2],"utf8"));const s=j.samples.find(s=>s.icm&&s.icm["owner.floor"]!==undefined);
console.log("floor sample start",s.start.toFixed(1),"ready",s.ready.toFixed(1),"wall",Math.round(s.wall));
for(const [n,a,ms] of (s.timeline??[]).sort((x,y)=>x[1]-y[1]))console.log("TL",String(a).padStart(6),String(ms).padStart(6),n);
const lines=fs.readFileSync(process.argv[3],"utf8").split(/\r?\n/).filter(l=>l.includes("A4DIAG"));
for(const l of lines){const m=l.match(/A4DIAG (\S+) ([\d.]+) (.*)/);if(!m)continue;const t=+m[2];if(t<s.start-50||t>s.ready+50)continue;
 const frames=m[3].split(" | ").filter(x=>/at /.test(x)).map(x=>x.trim().replace(/\(?file:.*?server\.js:(\d+):\d+\)?/,"@$1").replace(/\(?[A-Z]:\\.*?([^\\]+\.ts):(\d+):\d+\)?/,"@$1:$2")).slice(0,14);
 console.log(`DIAG ${m[1]} +${Math.round(t-s.start)}\n   ${frames.join("\n   ")}`)}
