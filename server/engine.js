// Processing: read the knowledge base once per run, batch, match with AI, validate, write, count.
// Retry-safe and resumable per batch. Works for every input kind; only where the answers go differs.
import { db, now, tx, getSetting } from './db.js'
import { orgUser, UserError } from './viasocket.js'
import { buildPrompt, MATCHING_PROMPT } from './prompt.js'
import { readColumn, batchUpdate } from './sheets.js'
import { kbFor, readKb, shortlist } from './kb.js'
import { notifyEvent, mirrorTracker } from './notify.js'
import { getUpload, fileSheetQuestions } from './inputs.js'
import { deliver } from './deliver.js'

export const NOT_FOUND = 'Not Found'
const AI_MESSAGE_LIMIT = 50000
const SHORTLIST_AT = 400 // knowledge bases larger than this send each batch only its closest entries
const running = new Set()

export const promptTemplate = () => getSetting('promptTemplate', null) || MATCHING_PROMPT
export const settings = () => ({
  batchSize: getSetting('batchSize', 10),
  model: getSetting('model', 'gpt-5.6-luna'),
  service: getSetting('service', 'openai'),
  markerNotFound: getSetting('markerNotFound', ''),
  markerEmpty: getSetting('markerEmpty', ''),
  prompt: promptTemplate()
})

export const getAssessment = (id) => db.prepare('SELECT * FROM assessments WHERE id = ?').get(id)
export const setStatus = (id, fields) => {
  const keys = Object.keys(fields)
  db.prepare(`UPDATE assessments SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => fields[k]), id)
}

/** Inserts the question rows and batches. rows: [{ cell, row, text, existing, loc }] */
export function insertQuestions(a, rows) {
  const size = a.batch_size || 10
  tx(() => {
    const ins = db.prepare('INSERT INTO questions (assessment_id, cell, row, text, existing_answer, status, batch_no, loc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    let i = 0
    for (const r of rows) {
      const existing = String(r.existing || '').trim()
      const skip = existing && a.existing_mode !== 'overwrite'
      const batch = skip ? null : Math.floor(i / size) + 1
      if (!skip) i++
      ins.run(a.id, r.cell, r.row, String(r.text).trim(), existing || null, skip ? 'skipped_existing' : 'pending', batch, r.loc ? JSON.stringify(r.loc) : null)
    }
    const nb = Math.ceil(i / size)
    const insB = db.prepare('INSERT OR IGNORE INTO batches (assessment_id, batch_no) VALUES (?, ?)')
    for (let b = 1; b <= nb; b++) insB.run(a.id, b)
    setStatus(a.id, { total: rows.length, batches_total: nb })
  })
}

/** Reads the questions (Google Sheet or spreadsheet file) the first time; other kinds got theirs when created. */
export async function prepare(a) {
  const has = db.prepare('SELECT COUNT(*) n FROM questions WHERE assessment_id = ?').get(a.id).n
  if (has) return
  let rows
  if (a.kind === 'sheet') {
    const [qMap, aMap] = await Promise.all([
      readColumn(a.spreadsheet_id, a.sheet_gid, a.q_col, a.start_row, a.end_row),
      readColumn(a.spreadsheet_id, a.sheet_gid, a.a_col, a.start_row, a.end_row)
    ])
    rows = [...qMap.entries()].filter(([, t]) => t.trim()).sort((x, y) => x[0] - y[0]).map(([r, text]) => ({ cell: `${a.q_col}${r}`, row: r, text, existing: aMap.get(r) || '' }))
  } else if (a.kind === 'xlsx' || a.kind === 'csv') {
    const up = getUpload(a.upload_id)
    if (!up) throw new UserError('The uploaded file has expired. Upload it again.')
    rows = await fileSheetQuestions(up, { sheet: JSON.parse(a.meta || '{}').sheet, qCol: a.q_col, aCol: a.a_col, startRow: a.start_row, endRow: a.end_row })
  } else throw new UserError('This assessment has no questions.')
  const skipRows = JSON.parse(a.meta || '{}').skipRows || []
  rows = rows.filter((r) => !skipRows.includes(r.row))
  if (!rows.length) throw new UserError(`We found no questions in column ${a.q_col}, rows ${a.start_row}–${a.end_row}.`)
  insertQuestions(a, rows)
}

/** Validates an AI answer. Returns { map, invalid, ok } where invalid counts keys that had to become Not Found. */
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

/** The knowledge-base entries to send with a batch: all of them, or the closest ones for a big knowledge base. */
export function entriesFor(entries, questions, letter, template) {
  const all = Object.fromEntries(entries.map((m) => [m.key, m.question]))
  const probe = buildPrompt(Object.fromEntries(questions.map((q, i) => [`Q${i}`, q])), all, letter, template)
  if (entries.length <= SHORTLIST_AT && probe.length <= AI_MESSAGE_LIMIT) return entries
  let cap = 150
  let list = shortlist(entries, questions, cap)
  while (cap > 20 && buildPrompt(Object.fromEntries(questions.map((q, i) => [`Q${i}`, q])), Object.fromEntries(list.map((m) => [m.key, m.question])), letter, template).length > AI_MESSAGE_LIMIT) {
    cap = Math.floor(cap * 0.7); list = shortlist(entries, questions, cap)
  }
  return list
}

/** One AI matching call. Returns the raw content, or null when the call failed (the batch is then retried once). */
export async function askAI(tag, clientQs, masterQs, letter, s) {
  const message = buildPrompt(clientQs, masterQs, letter, s.prompt)
  if (message.length > AI_MESSAGE_LIMIT) throw new UserError(`The questions are too long to send to AI in one request (${message.length.toLocaleString()} characters; the limit is ${AI_MESSAGE_LIMIT.toLocaleString()}). Lower the batch size in Settings.`)
  const keys = Object.keys(clientQs)
  const allowed = [...Object.keys(masterQs), NOT_FOUND]
  const jsonSchema = {
    name: 'question_matches',
    strict: true,
    schema: { type: 'object', additionalProperties: false, required: keys, properties: Object.fromEntries(keys.map((k) => [k, { type: 'string', enum: allowed }])) }
  }
  try {
    const r = await orgUser().ai.send({ threadId: `${tag}-${Date.now().toString(36)}`, message, service: s.service, model: s.model, responseType: 'json_schema', jsonSchema })
    return r.content
  } catch (e) {
    console.error('[ai]', tag, 'failed:', e?.status, String(e?.message || e).slice(0, 300))
    if (e?.status === 402) throw new UserError('The viaSocket plan has no AI credits left. Upgrade the plan, then retry.')
    return null
  }
}

/** Matches questions ({ key: text }) against knowledge-base entries; retries once on a bad answer. */
export async function match(tag, clientQs, entries, kb, s = settings()) {
  const keys = Object.keys(clientQs)
  const use = entriesFor(entries, Object.values(clientQs), kb.q_col, s.prompt)
  const masterQs = Object.fromEntries(use.map((m) => [m.key, m.question]))
  const masterKeys = new Set(Object.keys(masterQs))
  let res = validate(await askAI(`${tag}-1`, clientQs, masterQs, kb.q_col, s), keys, masterKeys)
  let retried = 0
  if (!res.ok) { retried = 1; res = validate(await askAI(`${tag}-2`, clientQs, masterQs, kb.q_col, s), keys, masterKeys) }
  return { ...res, retried, sent: use.length }
}

async function runBatch(a, b, kbData, kb, s) {
  const qs = db.prepare('SELECT * FROM questions WHERE assessment_id = ? AND batch_no = ? ORDER BY row, id').all(a.id, b.batch_no)
  const clientQs = Object.fromEntries(qs.map((q) => [q.cell, q.text]))
  const byKey = new Map(kbData.entries.map((m) => [m.key, m]))
  const res = await match(`match-${a.id}-${b.batch_no}`, clientQs, kbData.entries, kb, s)

  const results = qs.map((q) => {
    const mk = res.map[q.cell]
    if (mk === NOT_FOUND) return { q, status: 'not_found', masterKey: null, answer: null }
    const ans = byKey.get(mk).answer
    return ans ? { q, status: 'answered', masterKey: mk, answer: ans } : { q, status: 'empty_master', masterKey: mk, answer: null }
  })
  if (a.kind === 'sheet') {
    const cells = []
    for (const r of results) {
      if (r.status === 'answered') cells.push({ cell: `${a.a_col}${r.q.row}`, value: r.answer })
      else if (r.status === 'not_found' && s.markerNotFound) cells.push({ cell: `${a.a_col}${r.q.row}`, value: s.markerNotFound })
      else if (r.status === 'empty_master' && s.markerEmpty) cells.push({ cell: `${a.a_col}${r.q.row}`, value: s.markerEmpty })
    }
    await batchUpdate(a.spreadsheet_id, a.sheet_gid, cells) // one request per batch; rewriting the same values is harmless
  }
  tx(() => {
    const up = db.prepare('UPDATE questions SET status = ?, master_key = ?, answer = ? WHERE id = ?')
    for (const r of results) up.run(r.status, r.masterKey, r.answer, r.q.id)
    db.prepare("UPDATE batches SET status = 'done', ai_retried = ?, invalid_keys = ?, error = NULL, done_at = ? WHERE assessment_id = ? AND batch_no = ?")
      .run(res.retried, res.invalid, now(), a.id, b.batch_no)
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
    const kb = kbFor(a.kb_id)
    if (!a.kb_id) setStatus(id, { kb_id: kb.id })
    const first = a.status === 'New'
    setStatus(id, { status: 'In Progress', failure_reason: null })
    await mirrorTracker(getAssessment(id))
    if (first) notifyEvent(getAssessment(id), 'started').catch(() => {})
    await prepare(a)
    a = getAssessment(id)

    // Read once per run from the sheet (nothing is stored); a resumed run reads it again.
    const kbData = await readKb(kb, { fresh: true })
    if (!kbData.entries.length) throw new UserError(`The knowledge base “${kb.name}” has no questions in the chosen columns.`)

    const pending = db.prepare("SELECT * FROM batches WHERE assessment_id = ? AND status != 'done' ORDER BY batch_no").all(id)
    for (const b of pending) {
      db.prepare('UPDATE batches SET attempts = attempts + 1 WHERE assessment_id = ? AND batch_no = ?').run(id, b.batch_no)
      try {
        await runBatch(a, b, kbData, kb, s)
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
    await deliver(getAssessment(id), 'auto').catch((e) => console.error('[deliver]', id, e?.userMessage || e?.message))
    if (unanswered === 0) await complete(id)
    // Someone started this one in the app and is asked for the missing answers there; they choose whether to send the list.
    else if (a.source !== 'app') await notifyEvent(getAssessment(id), 'manual')
  } catch (e) {
    console.error(`[engine] assessment ${id} failed:`, e?.cause?.message || e?.message)
    setStatus(id, { status: 'Failed', failure_reason: e.userMessage || 'Something went wrong while processing. Try again.' })
    await mirrorTracker(getAssessment(id)).catch(() => {})
    await notifyEvent(getAssessment(id), 'failed').catch(() => {})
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
  if (!unanswered) return notifyEvent(fresh, fresh.manual ? 'done' : 'all')
  // Completed with gaps: the list goes out, unless someone already sent it.
  if (db.prepare("SELECT 1 FROM messages WHERE assessment_id = ? AND event = 'manual' AND status = 'sent' AND test = 0").get(id)) return []
  return notifyEvent(fresh, 'manual')
}

/** On start-up, resume anything that was interrupted mid-run. */
export function resumeInterrupted() {
  for (const { id } of db.prepare("SELECT id FROM assessments WHERE status IN ('In Progress', 'New')").all()) processAssessment(id)
}
