import express from 'express'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { db, now, getSetting, setSetting } from './db.js'
import { viasocket, orgUser, APPS, saveConnection, connectionStatus, listPicker, UserError, getConnection } from './viasocket.js'
import { parseSheetLink, sheetUrl, listTabs, appendRows, ensureTab, batchUpdate, colToNum } from './sheets.js'
import { processAssessment, complete, detectTab, readMaster, getAssessment, recount, resumeInterrupted, isRunning, settings } from './engine.js'
import { notifyOnce, trackerTime } from './notify.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const app = express()
app.set('trust proxy', true)
app.use(express.json({ limit: '1mb' }))

// ---------- optional shared password (APP_PASSWORD) ----------
const PASSWORD = process.env.APP_PASSWORD || ''
const sessionValue = () => crypto.createHmac('sha256', PASSWORD).update('assessmentflow-session-v1').digest('hex')
const readCookie = (req, name) => (req.headers.cookie || '').split(';').map((s) => s.trim().split('=')).find(([k]) => k === name)?.[1]
const PUBLIC = ['/login', '/api/events/tracker', '/healthz', '/styles.css', '/favicon.svg']

app.post('/login', express.urlencoded({ extended: false }), (req, res) => {
  const given = String(req.body?.password || '')
  const ok = PASSWORD && given.length === PASSWORD.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(PASSWORD))
  if (!ok) return res.redirect('/login?wrong=1')
  res.setHeader('Set-Cookie', `af_session=${sessionValue()}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`)
  res.redirect('/')
})
app.use((req, res, next) => {
  if (!PASSWORD || PUBLIC.includes(req.path)) return next()
  if (req.get('X-Embarko-Visitor') === 'member') return next()
  const c = readCookie(req, 'af_session')
  if (c && c.length === sessionValue().length && crypto.timingSafeEqual(Buffer.from(c), Buffer.from(sessionValue()))) return next()
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Please sign in again.' })
  return res.redirect('/login')
})
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, '../public/login.html')))
app.get('/healthz', (req, res) => res.json({ ok: true }))

app.use(express.static(path.join(__dirname, '../public')))
// The browser half of viasocket-apps (no imports), served as an ES module for the Connect buttons.
app.get('/vendor/viasocket-browser.js', (req, res) => res.type('application/javascript').sendFile(path.resolve('node_modules/viasocket-apps/dist/esm/browser.js')))

const wrap = (fn) => async (req, res) => {
  try { res.json(await fn(req, res)) } catch (e) {
    if (!(e instanceof UserError)) console.error('[api]', req.method, req.path, e)
    res.status(e instanceof UserError ? 400 : 500).json({ error: e.userMessage || 'Something went wrong. Please try again.' })
  }
}
const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/

// ---------- setup state ----------
app.get('/api/state', wrap(async () => {
  const conns = await connectionStatus()
  const master = getSetting('master', null)
  const n = getSetting('notifications', {})
  return {
    connections: conns,
    master: master ? { name: master.name, title: master.title, qCol: master.qCol, aCol: master.aCol, url: master.url, count: master.count, withAnswers: master.withAnswers } : null,
    tracker: (() => { const t = getSetting('tracker', null); return t ? { name: t.name, title: t.title, url: sheetUrl(t.spreadsheetId, t.gid), subscribed: !!t.subscriptionId } : null })(),
    notifications: { emailTo: n.emailTo || [], slackChannel: n.slackChannel || null, senderName: n.senderName || '' },
    options: { batchSize: getSetting('batchSize', 10), model: getSetting('model', 'gpt-5.6-luna'), markerNotFound: getSetting('markerNotFound', ''), markerEmpty: getSetting('markerEmpty', ''), companyNames: getSetting('companyNames', []), timeZone: getSetting('timeZone', 'Asia/Kolkata') },
    assessments: db.prepare('SELECT COUNT(*) n FROM assessments').get().n,
    passwordProtected: !!PASSWORD
  }
}))

// ---------- connections (viaSocket Embed) ----------
app.get('/api/viasocket/token', wrap(async () => {
  const token = await orgUser().token()
  return { token, apps: Object.entries(APPS).map(([app, m]) => ({ app, name: m.name, serviceId: m.serviceId, actions: m.actions, logo: m.logo })) }
}))
app.post('/api/viasocket/connected', wrap(async (req) => {
  const { app: slug, authId } = req.body || {}
  await saveConnection(slug, authId)
  return { ok: true, connections: await connectionStatus() }
}))
app.get('/api/connections', wrap(async () => connectionStatus()))

// ---------- pickers ----------
app.get('/api/pickers/:kind', wrap(async (req) => {
  let paginate = req.query.paginate
  if (paginate) { try { paginate = JSON.parse(paginate) } catch { /* as is */ } }
  return listPicker(req.params.kind, { search: req.query.search, spreadsheetId: req.query.spreadsheetId, paginate })
}))
app.get('/api/tabs', wrap(async (req) => {
  if (!req.query.spreadsheetId) throw new UserError('Pick a spreadsheet first.')
  return listTabs(String(req.query.spreadsheetId))
}))

/** A pasted link or a picked spreadsheet → its tabs and the tab to use. */
app.post('/api/sheets/resolve', wrap(async (req) => {
  let { link, spreadsheetId, gid } = req.body || {}
  if (link) {
    const p = parseSheetLink(link)
    if (!p) throw new UserError("That doesn't look like a Google Sheets link. Copy the link from the browser's address bar.")
    spreadsheetId = p.spreadsheetId; gid = gid ?? p.gid
  }
  if (!spreadsheetId) throw new UserError('Pick or paste a spreadsheet.')
  const tabs = await listTabs(spreadsheetId)
  if (!tabs.length) throw new UserError('This spreadsheet has no tabs we can read.')
  let tab = gid != null ? tabs.find((t) => t.gid === String(gid)) : null
  let autoPicked = false
  if (!tab) {
    tab = tabs.find((t) => /question|assess|security|audit|vendor|questionnaire|checklist/i.test(t.title)) || tabs[0]
    autoPicked = tabs.length > 1
  }
  return { spreadsheetId, tabs, gid: tab.gid, autoPicked }
}))

app.post('/api/sheets/detect', wrap(async (req) => {
  const { spreadsheetId, gid } = req.body || {}
  const { tab, layout } = await detectTab(spreadsheetId, gid, { companyNames: getSetting('companyNames', []) })
  if (!layout.found) return { found: false, notes: layout.notes, tab: tab.title }
  return {
    found: true, sure: layout.sure, notes: layout.notes, tab: tab.title,
    qCol: layout.qCol, aCol: layout.aCol, headerRow: layout.headerRow, startRow: layout.startRow, endRow: layout.endRow,
    count: layout.questions.length, existingCount: layout.existingCount, skippedLabels: layout.skippedLabels,
    headers: layout.headers, sample: layout.questions.slice(0, 5).map((q) => ({ cell: q.cell, text: q.text.slice(0, 200), existing: q.existing.slice(0, 80) }))
  }
}))

// ---------- settings ----------
app.put('/api/settings', wrap(async (req) => {
  const b = req.body || {}
  if (b.batchSize !== undefined) {
    const n = Number(b.batchSize)
    if (!Number.isInteger(n) || n < 1 || n > 50) throw new UserError('Batch size must be a whole number from 1 to 50.')
    setSetting('batchSize', n)
  }
  if (b.model !== undefined) { if (!String(b.model).trim()) throw new UserError('Enter a model name.'); setSetting('model', String(b.model).trim()) }
  if (b.markerNotFound !== undefined) setSetting('markerNotFound', String(b.markerNotFound))
  if (b.markerEmpty !== undefined) setSetting('markerEmpty', String(b.markerEmpty))
  if (b.companyNames !== undefined) setSetting('companyNames', String(b.companyNames).split(',').map((x) => x.trim()).filter(Boolean).slice(0, 10))
  if (b.timeZone !== undefined) {
    try { new Intl.DateTimeFormat('en-GB', { timeZone: String(b.timeZone) }) } catch { throw new UserError('That time zone is not recognised. Use a name like Asia/Kolkata.') }
    setSetting('timeZone', String(b.timeZone))
  }
  if (b.notifications) {
    const n = getSetting('notifications', {})
    const x = b.notifications
    if (x.emailTo !== undefined) {
      const list = (Array.isArray(x.emailTo) ? x.emailTo : String(x.emailTo).split(/[\s,;]+/)).map((s) => s.trim()).filter(Boolean)
      const bad = list.filter((e) => !EMAIL.test(e))
      if (bad.length) throw new UserError(`These don't look like email addresses: ${bad.join(', ')}`)
      n.emailTo = [...new Set(list)]
    }
    if (x.slackChannel !== undefined) n.slackChannel = x.slackChannel && x.slackChannel.value ? { value: String(x.slackChannel.value), label: String(x.slackChannel.label || '') } : null
    if (x.senderName !== undefined) n.senderName = String(x.senderName).slice(0, 80)
    setSetting('notifications', n)
  }
  return { ok: true }
}))

app.post('/api/settings/master/detect', wrap(async (req) => {
  const { spreadsheetId, gid } = req.body || {}
  const { tab, layout } = await detectTab(spreadsheetId, gid)
  if (!layout.found) throw new UserError("We couldn't find questions on that tab. Pick the tab that holds the master questions.")
  return { tab: tab.title, qCol: layout.qCol, aCol: layout.aCol, headerRow: layout.headerRow, sure: layout.sure, notes: layout.notes, headers: layout.headers }
}))
app.post('/api/settings/master', wrap(async (req) => {
  const { spreadsheetId, gid, name, title, qCol, aCol, headerRow } = req.body || {}
  if (!spreadsheetId || gid == null) throw new UserError('Pick the master spreadsheet and tab.')
  if (!/^[A-Z]{1,2}$/.test(qCol || '') || !/^[A-Z]{1,2}$/.test(aCol || '') || qCol === aCol) throw new UserError('Choose two different columns for questions and answers.')
  const master = { spreadsheetId, gid: String(gid), name: name || null, title: title || null, qCol, aCol, headerRow: Number(headerRow) || 0, url: sheetUrl(spreadsheetId, gid) }
  const entries = await readMaster(master)
  if (!entries.length) throw new UserError('We found no master questions in those columns.')
  master.count = entries.length
  master.withAnswers = entries.filter((e) => e.answer).length
  setSetting('master', master)
  return { ok: true, count: master.count, withAnswers: master.withAnswers }
}))

app.post('/api/settings/tracker', wrap(async (req) => {
  const { spreadsheetId, gid, name, title } = req.body || {}
  if (!spreadsheetId || gid == null) throw new UserError('Pick the tracker spreadsheet and tab.')
  const old = getSetting('tracker', null)
  if (old?.subscriptionId) throw new UserError('Turn tracker intake off before picking another tracker sheet.')
  setSetting('tracker', { spreadsheetId, gid: String(gid), name: name || null, title: title || null, token: crypto.randomBytes(24).toString('hex') })
  return { ok: true }
}))
app.delete('/api/settings/tracker', wrap(async () => {
  const t = getSetting('tracker', null)
  if (t?.subscriptionId) throw new UserError('Turn tracker intake off first.')
  db.prepare("DELETE FROM settings WHERE key = 'tracker'").run()
  return { ok: true }
}))

const TRACKER_TRIGGER = { app: 'google-sheets', key: 'Row_Added_Or_Updated', version: 'v20' }
// sampleEvent takes the trigger_id (from the trigger's page), not a version id.
const TRACKER_TRIGGER_ID = 'rowyysj8ut82'
app.post('/api/tracker/subscribe', wrap(async (req) => {
  const t = getSetting('tracker', null)
  if (!t) throw new UserError('Pick the tracker sheet first.')
  if (t.subscriptionId) return { ok: true, already: true }
  const conn = getConnection('google-sheets')
  if (!conn) throw new UserError('Connect Google Sheets first.')
  const host = req.get('x-forwarded-host') || req.get('host')
  if (/^(localhost|127\.|0\.0\.0\.0)/.test(host)) throw new UserError('Tracker intake needs the app at a public address (the hosted copy).')
  const url = `https://${host}/api/events/tracker`
  const inputData = { spreadSheet_id: t.spreadsheetId, sheet_id: t.gid, record_type: 'new_update', column_key: true, scheduledTime: '5' }
  try {
    const sample = await viasocket.sampleEvent(TRACKER_TRIGGER_ID, conn.auth_id, 'Auth2.0', inputData)
    console.log('[tracker] sample event keys:', Object.keys(sample || {}).join(','))
  } catch (e) { console.warn('[tracker] no sample event:', String(e?.message || e).slice(0, 200)) }
  const handler = `await axios.post(${JSON.stringify(url)}, { event: context.req.body }, { headers: { "x-tracker-token": ${JSON.stringify(t.token)} } })`
  let r
  try {
    r = await orgUser().subscribe(TRACKER_TRIGGER.app, TRACKER_TRIGGER.key, { authId: conn.auth_id, inputData, version: TRACKER_TRIGGER.version, code: handler, description: 'AssessmentFlow tracker intake' })
  } catch (e) {
    console.error('[tracker] subscribe failed:', e?.status, String(e?.message || e).slice(0, 300))
    throw new UserError("We couldn't turn on tracker intake. Check that the connected Google account can open the tracker sheet.")
  }
  setSetting('tracker', { ...t, subscriptionId: r.scriptId, subscribedAt: now() })
  return { ok: true }
}))
app.delete('/api/tracker/subscribe', wrap(async () => {
  const t = getSetting('tracker', null)
  if (!t?.subscriptionId) return { ok: true }
  try { await orgUser().deleteFlow(t.subscriptionId) } catch (e) { console.error('[tracker] unsubscribe failed:', String(e?.message || e).slice(0, 200)) ; throw new UserError("We couldn't turn tracker intake off. Try again.") }
  const { subscriptionId, subscribedAt, ...rest } = t
  setSetting('tracker', rest)
  return { ok: true }
}))

// Events from the tracker subscription's handler (runs on viaSocket). Authenticated by the tracker's own token.
const pick = (values, ...names) => {
  const entries = Object.entries(values || {})
  for (const n of names) {
    const hit = entries.find(([k]) => k.trim().toLowerCase() === n.toLowerCase()) || entries.find(([k]) => k.trim().toLowerCase().startsWith(n.toLowerCase()))
    if (hit && String(hit[1] ?? '').trim() !== '') return String(hit[1]).trim()
  }
  return ''
}
app.post('/api/events/tracker', async (req, res) => {
  const t = getSetting('tracker', null)
  const tok = req.get('x-tracker-token') || ''
  if (!t?.token || tok.length !== t.token.length || !crypto.timingSafeEqual(Buffer.from(tok), Buffer.from(t.token))) return res.status(401).json({ error: 'unauthorized' })
  res.json({ ok: true }) // answer at once; work continues below
  const events = Array.isArray(req.body?.event) ? req.body.event : [req.body?.event]
  for (const ev of events) {
    if (!ev) continue
    const values = ev.values || ev
    const row = Number(ev._rowNumber ?? ev.rowNumber ?? ev.row_number)
    const log = (outcome) => db.prepare('INSERT INTO tracker_events (received_at, row, outcome) VALUES (?, ?, ?)').run(now(), row || null, outcome)
    try {
      if (!row) { log('ignored: no row number'); continue }
      if (pick(values, 'Status').toLowerCase() !== 'new') { log('ignored: status is not New'); continue }
      const existing = db.prepare("SELECT id FROM assessments WHERE source = 'tracker' AND tracker_row = ? AND status != 'Failed'").get(row)
      if (existing) { log(`ignored: already assessment ${existing.id}`); continue }
      const link = pick(values, 'Client Spreadsheet ID', 'Client Spreadsheet', 'Spreadsheet')
      const p = parseSheetLink(link)
      const qCol = pick(values, 'Question Column').toUpperCase()
      const aCol = pick(values, 'Answer Column').toUpperCase()
      const startRow = Number(pick(values, 'Start Row'))
      const endRow = Number(pick(values, 'End Row'))
      const client = pick(values, 'Client Name') || 'Client'
      if (!p || !/^[A-Z]{1,2}$/.test(qCol) || !/^[A-Z]{1,2}$/.test(aCol) || !startRow || !endRow || endRow < startRow) { log('ignored: row is missing the sheet link, columns or rows'); continue }
      const gid = pick(values, 'Sheet GID') || p.gid || '0'
      const id = createAssessment({ clientName: client, spreadsheetId: p.spreadsheetId, gid, qCol, aCol, startRow, endRow, headerRow: null, existingMode: 'skip', source: 'tracker', trackerRow: row })
      log(`started assessment ${id}`)
      processAssessment(id)
    } catch (e) {
      console.error('[tracker] event failed:', e)
      log('error')
    }
  }
})

// ---------- assessments ----------
function createAssessment(x) {
  const r = db.prepare(`INSERT INTO assessments (client_name, spreadsheet_id, spreadsheet_name, sheet_gid, sheet_title, q_col, a_col, header_row, start_row, end_row, existing_mode, status, batch_size, source, tracker_row, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'New', ?, ?, ?, ?)`)
    .run(x.clientName, x.spreadsheetId, x.spreadsheetName || null, String(x.gid), x.sheetTitle || null, x.qCol, x.aCol, x.headerRow || null, x.startRow, x.endRow, x.existingMode, getSetting('batchSize', 10), x.source || 'app', x.trackerRow || null, now())
  return Number(r.lastInsertRowid)
}

app.post('/api/assessments', wrap(async (req) => {
  const b = req.body || {}
  if (!settings().master) throw new UserError('Pick the master sheet in Settings first.')
  if (!String(b.clientName || '').trim()) throw new UserError('Enter the client name.')
  if (!b.spreadsheetId || b.gid == null) throw new UserError('Pick or paste the client sheet.')
  const qCol = String(b.qCol || '').toUpperCase(), aCol = String(b.aCol || '').toUpperCase()
  if (!/^[A-Z]{1,2}$/.test(qCol) || !/^[A-Z]{1,2}$/.test(aCol)) throw new UserError('Choose the question and answer columns.')
  if (qCol === aCol) throw new UserError('Questions and answers must be in different columns.')
  const startRow = Number(b.startRow), endRow = Number(b.endRow)
  if (!Number.isInteger(startRow) || !Number.isInteger(endRow) || startRow < 1 || endRow < startRow) throw new UserError('Check the start and end rows.')
  const existingMode = b.existingMode === 'overwrite' ? 'overwrite' : 'skip'
  if (existingMode === 'overwrite' && b.overwriteConfirmed !== true) throw new UserError('Confirm that existing answers may be overwritten.')
  const id = createAssessment({ clientName: String(b.clientName).trim(), spreadsheetId: b.spreadsheetId, spreadsheetName: b.spreadsheetName, gid: b.gid, sheetTitle: b.sheetTitle, qCol, aCol, startRow, endRow, headerRow: b.headerRow, existingMode })
  processAssessment(id)
  return { id }
}))

const view = (a) => a && ({
  ...a, master_snapshot: undefined, sheet_url: sheetUrl(a.spreadsheet_id, a.sheet_gid), running: isRunning(a.id),
  coverage: a.total - a.skipped_existing > 0 ? Math.round((100 * a.answered) / (a.total - a.skipped_existing)) : null
})

app.get('/api/assessments', wrap(async () => db.prepare('SELECT * FROM assessments ORDER BY id DESC').all().map(view)))
app.get('/api/assessments/:id', wrap(async (req) => {
  const a = getAssessment(Number(req.params.id))
  if (!a) throw new UserError('That assessment no longer exists.')
  const order = "CASE status WHEN 'not_found' THEN 0 WHEN 'empty_master' THEN 1 WHEN 'pending' THEN 2 WHEN 'manual' THEN 3 WHEN 'answered' THEN 4 ELSE 5 END"
  return {
    assessment: view(a),
    questions: db.prepare(`SELECT id, cell, row, text, existing_answer, status, master_key, answer, batch_no, master_action, pending_exported_at FROM questions WHERE assessment_id = ? ORDER BY ${order}, row`).all(a.id),
    batches: db.prepare('SELECT batch_no, status, attempts, ai_retried, invalid_keys, error FROM batches WHERE assessment_id = ? ORDER BY batch_no').all(a.id),
    notifications: db.prepare('SELECT kind, channel, status, error, at FROM notifications WHERE assessment_id = ? ORDER BY at').all(a.id),
    master: (() => { const m = getSetting('master', null); return m ? { url: m.url, qCol: m.qCol, aCol: m.aCol } : null })()
  }
}))
app.post('/api/assessments/:id/retry', wrap(async (req) => {
  const a = getAssessment(Number(req.params.id))
  if (!a) throw new UserError('That assessment no longer exists.')
  if (a.status !== 'Failed') throw new UserError('Only a failed assessment can be retried.')
  db.prepare("UPDATE batches SET status = 'pending' WHERE assessment_id = ? AND status = 'failed'").run(a.id)
  processAssessment(a.id)
  return { ok: true }
}))
app.post('/api/assessments/:id/complete', wrap(async (req) => {
  const a = getAssessment(Number(req.params.id))
  if (!a) throw new UserError('That assessment no longer exists.')
  if (!['Answered', 'Completed'].includes(a.status)) throw new UserError('An assessment can be completed once processing has finished.')
  const sent = await complete(a.id)
  return { ok: true, sent }
}))
app.post('/api/assessments/:id/notify-retry', wrap(async (req) => {
  const a = getAssessment(Number(req.params.id))
  if (!a) throw new UserError('That assessment no longer exists.')
  const kinds = db.prepare("SELECT DISTINCT kind FROM notifications WHERE assessment_id = ? AND status = 'failed'").all(a.id).map((r) => r.kind)
  const out = []
  for (const k of kinds) out.push(...(await notifyOnce(a, k)))
  return { ok: true, sent: out }
}))
app.delete('/api/assessments/:id', wrap(async (req) => {
  const a = getAssessment(Number(req.params.id))
  if (!a) return { ok: true }
  if (isRunning(a.id)) throw new UserError('Wait for processing to stop before deleting.')
  db.prepare('DELETE FROM assessments WHERE id = ?').run(a.id)
  db.prepare('DELETE FROM notifications WHERE assessment_id = ?').run(a.id)
  return { ok: true }
}))

// ---------- review ----------
const qWithA = (id) => {
  const q = db.prepare('SELECT * FROM questions WHERE id = ?').get(Number(id))
  if (!q) throw new UserError('That question no longer exists.')
  return { q, a: getAssessment(q.assessment_id) }
}
const STOP = new Set('a an the and or of to in for on with by is are do does you your we our any have has be been as at from that this it its which what how there their they will can if all per such other'.split(' '))
const words = (s) => new Set(String(s).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)))

app.get('/api/questions/:id/suggestions', wrap(async (req) => {
  const { q, a } = qWithA(req.params.id)
  const master = a.master_snapshot ? JSON.parse(a.master_snapshot) : []
  const qw = words(q.text)
  return master.filter((m) => m.answer).map((m) => {
    const mw = words(m.question)
    const inter = [...qw].filter((w) => mw.has(w)).length
    return { key: m.key, question: m.question, answer: m.answer, score: inter / Math.max(1, Math.min(qw.size, mw.size)) }
  }).filter((x) => x.score >= 0.25).sort((x, y) => y.score - x.score).slice(0, 3)
}))

app.post('/api/questions/:id/answer', wrap(async (req) => {
  const { q, a } = qWithA(req.params.id)
  const answer = String(req.body?.answer || '').trim()
  if (!answer) throw new UserError('Write an answer first.')
  if (q.status === 'skipped_existing' && req.body?.overwriteConfirmed !== true) throw new UserError('This cell already has an answer. Confirm to overwrite it.')
  await batchUpdate(a.spreadsheet_id, a.sheet_gid, [{ cell: `${a.a_col}${q.row}`, value: answer }])
  db.prepare("UPDATE questions SET answer = ?, status = 'manual', master_key = COALESCE(?, master_key) WHERE id = ?").run(answer, req.body?.masterKey || null, q.id)
  recount(a.id)
  // When the original gap was "empty in master", the master action fills that row; otherwise it appends a new row.
  return { ok: true, masterAction: q.master_action ? null : (q.status === 'empty_master' && q.master_key ? 'fill' : (req.body?.masterKey ? null : 'add')), remaining: remaining(a.id) }
}))
const remaining = (id) => db.prepare("SELECT COUNT(*) n FROM questions WHERE assessment_id = ? AND status IN ('not_found','empty_master')").get(id).n

app.post('/api/questions/:id/master', wrap(async (req) => {
  const { q } = qWithA(req.params.id)
  if (req.body?.confirm !== true) throw new UserError('Confirm before changing the master sheet.')
  if (q.master_action) throw new UserError('This answer is already in the master sheet.')
  if (!q.answer) throw new UserError('Save an answer first.')
  const m = settings().master
  if (!m) throw new UserError('Pick the master sheet in Settings first.')
  const masterRow = q.master_key ? Number(q.master_key.replace(/^[A-Z]+/, '')) : null
  const a = getAssessment(q.assessment_id)
  const snap = a.master_snapshot ? JSON.parse(a.master_snapshot) : []
  const entry = q.master_key && snap.find((e) => e.key === q.master_key)
  if (entry && entry.answer) throw new UserError(`The master sheet already answers this in row ${masterRow}.`)
  if (entry && !entry.answer && masterRow) {
    await batchUpdate(m.spreadsheetId, m.gid, [{ cell: `${m.aCol}${masterRow}`, value: q.answer }])
    db.prepare("UPDATE questions SET master_action = 'filled' WHERE id = ?").run(q.id)
    return { ok: true, action: 'filled', cell: `${m.aCol}${masterRow}` }
  }
  // Append: write by the master's own header names (row headerRow), or by column letter when it has none.
  const headers = m.headerRow ? await masterHeaders(m) : {}
  const qh = headers[m.qCol] || m.qCol, ah = headers[m.aCol] || m.aCol
  await appendRows(m.spreadsheetId, m.gid, [{ [qh]: q.text, [ah]: q.answer }])
  db.prepare("UPDATE questions SET master_action = 'added' WHERE id = ?").run(q.id)
  return { ok: true, action: 'added' }
}))
async function masterHeaders(m) {
  const { readColumn } = await import('./sheets.js')
  const out = {}
  for (const c of [m.qCol, m.aCol]) out[c] = (await readColumn(m.spreadsheetId, m.gid, c, m.headerRow, m.headerRow)).get(m.headerRow) || ''
  return out
}

app.post('/api/assessments/:id/pending-tab', wrap(async (req) => {
  const a = getAssessment(Number(req.params.id))
  if (!a) throw new UserError('That assessment no longer exists.')
  const m = settings().master
  if (!m) throw new UserError('Pick the master sheet in Settings first.')
  const qs = db.prepare("SELECT * FROM questions WHERE assessment_id = ? AND status IN ('not_found','empty_master') AND pending_exported_at IS NULL ORDER BY row").all(a.id)
  if (!qs.length) return { ok: true, added: 0 }
  const cols = ['Questions', 'Comment', 'Client Cell', 'Status', 'Added At']
  const gid = await ensureTab(m.spreadsheetId, 'Pending answers', cols)
  const stamp = now()
  await appendRows(m.spreadsheetId, gid, qs.map((q) => ({ Questions: q.text, Comment: a.client_name, 'Client Cell': q.cell, Status: q.status === 'empty_master' ? 'Empty in master' : 'Not Found', 'Added At': trackerTime(stamp) })))
  const up = db.prepare('UPDATE questions SET pending_exported_at = ? WHERE id = ?')
  for (const q of qs) up.run(stamp, q.id)
  return { ok: true, added: qs.length, url: sheetUrl(m.spreadsheetId, gid) }
}))

// ---------- dashboard ----------
app.get('/api/dashboard', wrap(async () => {
  const rows = db.prepare('SELECT * FROM assessments ORDER BY id DESC').all().map(view)
  const t = rows.reduce((s, a) => ({ auto: s.auto + a.answered, base: s.base + Math.max(0, a.total - a.skipped_existing) }), { auto: 0, base: 0 })
  const norm = (s) => s.toLowerCase().replace(/^\s*[\d.)\-]+\s*/, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()
  const groups = new Map()
  for (const q of db.prepare(`SELECT q.text, q.status, a.client_name, a.id aid FROM questions q JOIN assessments a ON a.id = q.assessment_id WHERE q.status IN ('not_found','empty_master')`).all()) {
    const k = norm(q.text)
    const g = groups.get(k) || { text: q.text, count: 0, clients: new Set(), emptyInMaster: 0 }
    g.count++; g.clients.add(q.client_name); if (q.status === 'empty_master') g.emptyInMaster++
    groups.set(k, g)
  }
  const top = [...groups.values()].sort((a, b) => b.clients.size - a.clients.size || b.count - a.count).slice(0, 15)
    .map((g) => ({ text: g.text, count: g.count, clients: [...g.clients], emptyInMaster: g.emptyInMaster }))
  return { assessments: rows, coverage: t.base ? Math.round((100 * t.auto) / t.base) : null, totals: t, top }
}))

app.get('*', (req, res) => res.sendFile(path.join(__dirname, '../public/index.html')))

const port = Number(process.env.PORT || 3000)
app.listen(port, '0.0.0.0', () => {
  console.log(`AssessmentFlow on :${port}`)
  resumeInterrupted()
})
