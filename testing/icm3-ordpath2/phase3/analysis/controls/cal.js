const kept = []
function garbageMaker(n) { let s = 0; for (let i = 0; i < n; i++) { const o = { a: i, b: [i, i + 1, i + 2], c: "x" + i }; s += o.b.length } return s }
function retainer(n) { for (let i = 0; i < n; i++) kept.push({ a: i, b: [i, i + 1, i + 2], c: "y" + i }) }
let t = 0
for (let r = 0; r < 40; r++) t += garbageMaker(200000)
retainer(200000)
console.log("done", t, kept.length)
