// Author: Partner-Opus 2026-11-06T06:56-06:00 — R-88 perturbation: raise enrolled_seq to head on a DB COPY (simulated return keeping records). Test-only.
import { Database } from "bun:sqlite"
const db = new Database(process.argv[2])
const s = db.query(`select session_id, enrolled_seq, revision from _acf_context_session`).get() as any
const max = db.query(`select max(seq) m from session_message where session_id = ?`).get(s.session_id) as any
const readings = db.query(`select count(*) n from _acf_context_reading where session_id = ?`).get(s.session_id) as any
db.query(`update _acf_context_session set enrolled_seq = ? where session_id = ?`).run(max.m, s.session_id)
console.log(JSON.stringify({ session: s.session_id, before: s.enrolled_seq, after: max.m, readings: readings.n }))
db.close()
