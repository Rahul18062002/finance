// Processing: read once, batch, match with AI, validate, write, count. Retry-safe and resumable per batch.
import { db, now, tx, getSetting } from './db.js'
import { orgUser, UserError } from './viasocket.js'
import { buildPrompt } from './prompt.js'
import { readColumn, readGrid, batchUpdate, detectLayout, buildMaster, colToNum, numToCol, listTabs } from './sheets.js'
import { notifyOnce, mirrorTracker } from './notify.js'

export const NOT_FOUND = 'Not Found'
const AI_MESSAGE_LIMIT = 50000
const running = new Set()

export const settings = () => ({
  batchSize: getSetting('batchSize', 10),
  model: getSetting('model', 'gpt-5.6-luna'),
  service: getSetting('service', 'openai'),
  markerNotFound: getSetting('markerNotFound', ''),
  markerEmpty: getSetting('markerEmpty', ''),
  master: getSetting('master', null) // { spreadsheetId, gid, title, name, qCol, aCol, headerRow, url }
})

export const getAssessment = (id) => db.prepare('SELECT * FROM assessments WHERE id = ?').get(id)
const setStatus = (id, fields) => {
  const keys = Object.keys(fields)
  db.prepare(`UPDATE assessments SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => fields[k]), id)
}

/** Reads the master sheet and returns its entries (question rows only). */
export async function readMaster(master) {
  const tabs = await listTabs(master.spreadsheetId)
  const tab = tabs.find((t) => t.gid === String(master.gid))
  if (!tab) throw new UserError("We couldn't find the master sheet's tab. Pick the master sheet again in Settings.")
  const maxRow = Math.min(tab.rows, 5000)
  const grid = await readGrid(master.spreadsheetId, master.gid, [master.qCol, master.aCol], 1, maxRow)
  return buildMaster(grid, master)
}

/** Detects the layout of a tab: reads columns A.. (up to 26) for the first rows. */
export async function detectTab(spreadsheetId, gid, { companyNames } = {}) {
  const tabs = await listTabs(spreadsheetId)
  const tab = tabs.find((t) => t.gid === String(gid))
  if (!tab) throw new UserError("We couldn't find that tab in the spreadsheet.")
  const maxRow = Math.min(tab.rows, 1000)
  const cols = Array.from({ length: Math.min(tab.cols, 26) }, (_, i) => numToCol(i + 1))
  const grid = await readGrid(spreadsheetId, gid, cols, 1, maxRow)
  const used = cols.filter((c) => grid[c].size > 0)
  const lastUsed = used.length ? colToNum(used[used.length - 1]) : 1
  for (const c of cols) if (colToNum(c) > lastUsed + 1) delete grid[c]
  return { tab, layout: detectLayout(grid, { maxRow, companyNames }) }
}

/** Creates the question rows and batches for an assessment (once). */
export async function prepare(a) {
  const has = db.prepare('SELECT COUNT(*) n FROM questions WHERE assessment_id = ?').get(a.id).n
  if (has) return
  const [qMap, aMap] = await Promise.all([
    readColumn(a.spreadsheet_id, a.sheet_gid, a.q_col, a.start_row, a.end_row),
    readColumn(a.spreadsheet_id, a.sheet_gid, a.a_col, a.start_row, a.end_row)
  ])
  const rows = [...qMap.entries()].filter(([, t]) => t.trim()).sort((x, y) => x[0] - y[0])
  if (!rows.length) throw new UserError(`We found no questions in column ${a.q_col}, rows ${a.start_row}–${a.end_row}.`)
  const size = a.batch_size || 10
  tx(() => {
    const ins = db.prepare('INSERT INTO questions (assessment_id, cell, row, text, existing_answer, status, batch_no) VALUES (?, ?, ?, ?, ?, ?, ?)')
    let i = 0
    for (const [r, text] of rows) {
      const existing = (aMap.get(r) || '').trim()
      const skip = existing && a.existing_mode !== 'overwrite'
      const batch = skip ? null : Math.floor(i / size) + 1
      if (!skip) i++
      ins.run(a.id, `${a.q_col}${r}`, r, text.trim(), existing || null, skip ? 'skipped_existing' : 'pending', batch)
    }
    const nb = Math.ceil(i / size)
    const insB = db.prepare('INSERT OR IGNORE INTO batches (assessment_id, batch_no) VALUES (?, ?)')
    for (let b = 1; b <= nb; b++) insB.run(a.id, b)
    setStatus(a.id, { total: rows.length, batches_total: nb })
  })
}

/** Validates an AI answer. Returns { map, invalid } where invalid counts keys that had to become Not Found. */
export function validate(answer, batchKeys, masterKeys) {
  let obj = answer
  if (typeof obj === 'string') { try { obj = JSON.parse(obj) } catch { obj = null } }
  const map = {}
  let invalid = 0
  let shapeOk = obj && typeof obj === 'object' && !Array.isArray(obj)
  if (shapeOk) {
    const got = Object.keys(obj)
    if (got.length !== batchKeys.length || got.some((k) => !batchKeys.includes(k))) shapeOk = false
  }
  for (const k of batchKeys) {
    const v = obj && typeof obj === 'object' ? obj[k] : undefined
    if (v === NOT_FOUND) map[k] = NOT_FOUND
    else if (typeof v === 'string' && masterKeys.has(v)) map[k] = v
    else { map[k] = NOT_FOUND; invalid++ }
  }
  return { map, invalid, ok: !!shapeOk && invalid === 0 }
}

async function askAI(a, batchNo, attempt, clientQs, masterQs, masterLetter, s) {
  const message = buildPrompt(clientQs, masterQs, masterLetter)
  if (message.length > AI_MESSAGE_LIMIT) {
    throw new UserError(`The master sheet is too large to send to AI in one request (${message.length.toLocaleString()} characters; the limit is ${AI_MESSAGE_LIMIT.toLocaleString()}).`)
  }
  const keys = Object.keys(clientQs)
  const allowed = [...Object.keys(masterQs), NOT_FOUND]
  const jsonSchema = {
    name: 'question_matches',
    strict: true,
    schema: { type: 'object', additionalProperties: false, required: keys, properties: Object.fromEntries(keys.map((k) => [k, { type: 'string', enum: allowed }])) }
  }
  try {
    const r = await orgUser().ai.send({
      threadId: `match-${a.id}-${batchNo}-${attempt}-${Date.now().toString(36)}`,
      message, service: s.service, model: s.model, responseType: 'json_schema', jsonSchema
    })
    return r.content
  } catch (e) {
    console.error('[ai] batch', batchNo, 'failed:', e?.status, String(e?.message || e).slice(0, 300))
    if (e?.status === 402) throw new UserError('The viaSocket plan has no AI credits left. Upgrade the plan, then retry.')
    return null // treated as malformed; the batch is retried once
  }
}

async function runBatch(a, b, master, s) {
  const qs = db.prepare("SELECT * FROM questions WHERE assessment_id = ? AND batch_no = ? ORDER BY row").all(a.id, b.batch_no)
  const clientQs = Object.fromEntries(qs.map((q) => [q.cell, q.text]))
  const keys = Object.keys(clientQs)
  const masterQs = Object.fromEntries(master.map((m) => [m.key, m.question]))
  const masterKeys = new Set(Object.keys(masterQs))
  const byKey = new Map(master.map((m) => [m.key, m]))
  const letter = s.master.qCol

  let res = validate(await askAI(a, b.batch_no, 1, clientQs, masterQs, letter, s), keys, masterKeys)
  let retried = 0
  if (!res.ok) { retried = 1; res = validate(await askAI(a, b.batch_no, 2, clientQs, masterQs, letter, s), keys, masterKeys) }

  const results = qs.map((q) => {
    const mk = res.map[q.cell]
    if (mk === NOT_FOUND) return { q, status: 'not_found', masterKey: null, answer: null }
    const ans = byKey.get(mk).answer
    return ans ? { q, status: 'answered', masterKey: mk, answer: ans } : { q, status: 'empty_master', masterKey: mk, answer: null }
  })
  const cells = []
  for (const r of results) {
    if (r.status === 'answered') cells.push({ cell: `${a.a_col}${r.q.row}`, value: r.answer })
    else if (r.status === 'not_found' && s.markerNotFound) cells.push({ cell: `${a.a_col}${r.q.row}`, value: s.markerNotFound })
    else if (r.status === 'empty_master' && s.markerEmpty) cells.push({ cell: `${a.a_col}${r.q.row}`, value: s.markerEmpty })
  }
  await batchUpdate(a.spreadsheet_id, a.sheet_gid, cells) // one request per batch; rewriting the same values is harmless
  tx(() => {
    const up = db.prepare('UPDATE questions SET status = ?, master_key = ?, answer = ? WHERE id = ?')
    for (const r of results) up.run(r.status, r.masterKey, r.answer, r.q.id)
    db.prepare("UPDATE batches SET status = 'done', ai_retried = ?, invalid_keys = ?, error = NULL, done_at = ? WHERE assessment_id = ? AND batch_no = ?")
      .run(retried, res.invalid, now(), a.id, b.batch_no)
    db.prepare("UPDATE assessments SET batches_done = (SELECT COUNT(*) FROM batches WHERE assessment_id = ? AND status = 'done') WHERE id = ?").run(a.id, a.id)
  })
}

export function recount(id) {
  const c = db.prepare(`SELECT
      COUNT(*) total,
      SUM(status = 'answered') answered,
      SUM(status = 'not_found') not_found,
      SUM(status = 'empty_master') empty_master,
      SUM(status = 'skipped_existing') skipped_existing,
      SUM(status = 'manual') manual
    FROM questions WHERE assessment_id = ?`).get(id)
  setStatus(id, { total: c.total || 0, answered: c.answered || 0, not_found: c.not_found || 0, empty_master: c.empty_master || 0, skipped_existing: c.skipped_existing || 0, manual: c.manual || 0 })
  return c
}

/** Runs (or resumes) an assessment. Safe to call twice: a second call while running does nothing. */
export async function processAssessment(id) {
  if (running.has(id)) return
  running.add(id)
  try {
    let a = getAssessment(id)
    if (!a || ['Answered', 'Completed'].includes(a.status)) return
    const s = settings()
    if (!s.master) throw new UserError('Pick the master sheet in Settings first.')
    setStatus(id, { status: 'In Progress', failure_reason: null })
    await mirrorTracker(getAssessment(id))
    await prepare(a)
    a = getAssessment(id)

    // The master sheet is read once per assessment and kept, so a resumed run uses the same snapshot.
    let master = a.master_snapshot ? JSON.parse(a.master_snapshot) : null
    if (!master) {
      master = await readMaster(s.master)
      if (!master.length) throw new UserError('The master sheet has no questions in the chosen columns.')
      setStatus(id, { master_snapshot: JSON.stringify(master) })
    }

    const pending = db.prepare("SELECT * FROM batches WHERE assessment_id = ? AND status != 'done' ORDER BY batch_no").all(id)
    for (const b of pending) {
      db.prepare('UPDATE batches SET attempts = attempts + 1 WHERE assessment_id = ? AND batch_no = ?').run(id, b.batch_no)
      try {
        await runBatch(a, b, master, s)
      } catch (e) {
        const reason = e.userMessage || 'Something went wrong while processing.'
        db.prepare("UPDATE batches SET status = 'failed', error = ? WHERE assessment_id = ? AND batch_no = ?").run(reason, id, b.batch_no)
        throw new UserError(`Batch ${b.batch_no} of ${a.batches_total || pending.length}: ${reason}`, e)
      }
    }

    const c = recount(id)
    const unanswered = (c.not_found || 0) + (c.empty_master || 0)
    setStatus(id, { status: 'Answered', processed_at: now() })
    await mirrorTracker(getAssessment(id))
    if (unanswered === 0) await complete(id)
    else await notifyOnce(getAssessment(id), 'manual')
  } catch (e) {
    console.error(`[engine] assessment ${id} failed:`, e?.cause?.message || e?.message)
    setStatus(id, { status: 'Failed', failure_reason: e.userMessage || 'Something went wrong while processing. Try again.' })
    await mirrorTracker(getAssessment(id)).catch(() => {})
  } finally {
    running.delete(id)
  }
}

export const isRunning = (id) => running.has(id)

/** Completed: sets the time and sends the notification for the current state (each kind once per assessment). */
export async function complete(id) {
  recount(id)
  const a = getAssessment(id)
  if (!a.completed_at) setStatus(id, { status: 'Completed', completed_at: now() })
  const fresh = getAssessment(id)
  await mirrorTracker(fresh)
  const unanswered = fresh.not_found + fresh.empty_master
  return notifyOnce(fresh, unanswered === 0 ? 'all' : 'manual')
}

/** On start-up, resume anything that was interrupted mid-run. */
export function resumeInterrupted() {
  for (const { id } of db.prepare("SELECT id FROM assessments WHERE status IN ('In Progress', 'New')").all()) {
    processAssessment(id)
  }
}
