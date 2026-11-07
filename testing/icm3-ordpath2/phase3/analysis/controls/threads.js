let keep = []
function churn() { const a = []; for (let i = 0; i < 200000; i++) a.push({ i, s: "v" + i }); keep.push(a); if (keep.length > 8) keep.shift() }
const t = setInterval(churn, 5)
setTimeout(() => { clearInterval(t); console.log("end") }, 12000)
