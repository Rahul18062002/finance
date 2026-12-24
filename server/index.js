import express from 'express'
import crypto from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { db, now, getSetting, setSetting, tx } from './db.js'
import { orgUser, APPS, saveConnection, connectionStatus, listPicker, UserError, getConnection, run, ACT, TRIGGERS, TRIGGER_IDS, viasocket } from './viasocket.js'
import { parseSheetLink, sheetUrl, listTabs, batchUpdate, detectTab } from './sheets.js'
import { processAssessment, complete, getAssessment, recount, resumeInterrupted, isRunning, settings, insertQuestions, match, promptTemplate, NOT_FOUND } from './engine.js'
import { trackerTime, EVENTS, PLACEHOLDERS, DEFAULT_TEMPLATES, rules, templates, recipients, render, sendEvent, saveRules, saveTemplate, retryMessage, messageLog, startDigest, mirrorTracker } from './notify.js'
import { MATCHING_PROMPT, checkPrompt } from './prompt.js'
import * as KB from './kb.js'
import * as P from './pending.js'
import { saveUpload, getUpload, sweepUploads, fileSheetQuestions, buildOutput, extractQuestions, pastedQuestions, fetchFile, MAX_UPLOAD } from './inputs.js'
import { checkFileSig, deliver } from './deliver.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const app = express()
app.set('trust proxy', true)

// ---------- optional shared password (APP_PASSWORD) ----------
const PASSWORD = process.env.APP_PASSWORD || ''
const sessionValue = () => crypto.createHmac('sha256', PASSWORD).update('assessmentflow-session-v1').digest('hex')
const readCookie = (req, name) => (req.headers.cookie || '').split(';').map((s) => s.trim().split('=')).find(([k]) => k === name)?.[1]
const PUBLIC = ['/login', '/api/events/tracker', '/api/events/email', '/api/events/slack', '/healthz', '/styles.css', '/favicon.svg']
const isPublic = (p) => PUBLIC.includes(p) || p.startsWith('/f/')

// The app's public address, for links in emails and Slack (taken from the requests the hosted app receives).
app.use((req, res, next) => {
  const host = req.get('x-forwarded-host') || req.get('host')
  if (host && !/^(localhost|127\.|0\.0\.0\.0|\[::1\])/.test(host)) {
    const url = `${req.get('x-forwarded-proto') || req.protocol || 'https'}://${host}`.replace(/^http:\/\/(?!localhost)/, 'https://')
    if (getSetting('baseUrl', '') !== url) setSetting('baseUrl', url)
  } else if (!getSetting('baseUrl', '')) setSetting('baseUrl', `http://${host}`)
  next()
})

app.post('/login', express.urlencoded({ extended: false }), (req, res) => {
  const given = String(req.body?.password || '')
  const ok = PASSWORD && given.length === PASSWORD.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(PASSWORD))
  if (!ok) return res.redirect('/login?wrong=1')
  res.setHeader('Set-Cookie', `af_session=${sessionValue()}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`)
  res.redirect('/')
})
app.use((req, res, next) => {
  if (!PASSWORD || isPublic(req.path)) return next()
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

// Uploads come as the raw file body (before the JSON parser).
app.post('/api/uploads', express.raw({ type: () => true, limit: MAX_UPLOAD + 1024 }), (req, res) => wrap(async () => {
  const name = decodeURIComponent(String(req.get('x-filename') || 'file'))
  return saveUpload(name, req.body)
})(req, res))
app.use(express.json({ limit: '4mb' }))

const wrap = (fn) => async (req, res) => {
  try { res.json(await fn(req, res)) } catch (e) {
    if (!(e instanceof UserError)) console.error('[api]', req.method, req.path, e)
    if (e?.type === 'entity.too.large') return res.status(413).json({ error: 'That is too large.' })
    res.status(e instanceof UserError ? 400 : 500).json({ error: e.userMessage || 'Something went wrong. Please try again.' })
  }
}
const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/
const emails = (v) => {
  const list = (Array.isArray(v) ? v : String(v || '').split(/[\s,;]+/)).map((s) => s.trim()).filter(Boolean)
  const bad = list.filter((e) => !EMAIL.test(e))
  if (bad.length) throw new UserError(`These don't look like email addresses: ${bad.join(', ')}`)
  return [...new Set(list)]
}
const pendingCount = () => db.prepare("SELECT COUNT(*) n FROM questions q JOIN assessments a ON a.id = q.assessment_id WHERE q.status IN ('not_found','empty_master') AND a.status IN ('Answered','Completed')").get().n

// ---------- setup state ----------
app.get('/api/state', wrap(async () => {
  const conns = await connectionStatus()
  const n = recipients()
  const intake = (k) => { const t = getSetting(k, null); return t ? { on: !!t.subscriptionId, label: t.label || null, channels: t.channels || null } : null }
  return {
    connections: conns,
    kbs: KB.listKbs().map(KB.kbView),
    tracker: (() => { const t = getSetting('tracker', null); return t ? { name: t.name, title: t.title, url: sheetUrl(t.spreadsheetId, t.gid), subscribed: !!t.subscriptionId } : null })(),
    notifications: { emailTo: n.emailTo, cc: n.cc, replyTo: n.replyTo, senderName: n.senderName, botName: n.botName, slackChannels: n.slackChannels, digestTime: n.digestTime },
    intake: { email: intake('emailIntake'), slack: intake('slackIntake') },
    options: { batchSize: getSetting('batchSize', 10), model: getSetting('model', 'gpt-5.6-luna'), markerNotFound: getSetting('markerNotFound', ''), markerEmpty: getSetting('markerEmpty', ''), companyNames: getSetting('companyNames', []), timeZone: getSetting('timeZone', 'Asia/Kolkata'), customPrompt: !!getSetting('promptTemplate', null) },
    assessments: db.prepare('SELECT COUNT(*) n FROM assessments').get().n,
    pending: pendingCount(),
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
    tab = tabs.find((t) => /question|assess|security|audit|vendor|questionnaire|checklist|master|knowledge/i.test(t.title)) || tabs[0]
    autoPicked = tabs.length > 1
  }
  return { spreadsheetId, tabs, gid: tab.gid, autoPicked }
}))
const layoutView = (tab, layout) => (!layout.found ? { found: false, notes: layout.notes, tab: tab.title } : {
  found: true, sure: layout.sure, notes: layout.notes, tab: tab.title,
  qCol: layout.qCol, aCol: layout.aCol, headerRow: layout.headerRow, startRow: layout.startRow, endRow: layout.endRow,
  count: layout.questions.length, existingCount: layout.existingCount, skippedLabels: layout.skippedLabels,
  headers: layout.headers, sample: layout.questions.slice(0, 5).map((q) => ({ cell: q.cell, text: q.text.slice(0, 200), existing: q.existing.slice(0, 80) }))
})
app.post('/api/sheets/detect', wrap(async (req) => {
  const { spreadsheetId, gid } = req.body || {}
  const { tab, layout } = await detectTab(spreadsheetId, gid, { companyNames: getSetting('companyNames', []) })
  return layoutView(tab, layout)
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
    if (x.emailTo !== undefined) n.emailTo = emails(x.emailTo)
    if (x.cc !== undefined) n.cc = emails(x.cc)
    if (x.replyTo !== undefined) { const r = String(x.replyTo).trim(); if (r && !EMAIL.test(r)) throw new UserError('Reply-to must be one email address.'); n.replyTo = r }
    if (x.senderName !== undefined) n.senderName = String(x.senderName).slice(0, 80)
    if (x.botName !== undefined) n.botName = String(x.botName).slice(0, 80)
    if (x.slackChannels !== undefined) { n.slackChannels = (x.slackChannels || []).filter((c) => c?.value).slice(0, 10).map((c) => ({ value: String(c.value), label: String(c.label || '') })); delete n.slackChannel }
    if (x.digestTime !== undefined) { if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(x.digestTime))) throw new UserError('Use a time like 18:00.'); n.digestTime = String(x.digestTime) }
    setSetting('notifications', n)
  }
  return { ok: true }
}))

// ---------- knowledge bases ----------
app.get('/api/kb', wrap(async () => KB.listKbs().map(KB.kbView)))
app.post('/api/kb/detect', wrap(async (req) => {
  const { spreadsheetId, gid } = req.body || {}
  const { tab, layout } = await detectTab(spreadsheetId, gid)
  if (!layout.found) throw new UserError("We couldn't find questions on that tab. Pick the tab that holds the knowledge base.")
  return { tab: tab.title, qCol: layout.qCol, aCol: layout.aCol, headerRow: layout.headerRow, sure: layout.sure, notes: layout.notes, headers: layout.headers }
}))
const saveKbRoute = async (req, id) => {
  const b = req.body || {}
  const x = { ...b, qCol: String(b.qCol || '').toUpperCase().trim(), aCol: String(b.aCol || '').toUpperCase().trim() }
  // Read it before saving, so a wrong tab or columns are caught now.
  const probe = { id: -1, name: x.name || 'Knowledge base', spreadsheet_id: x.spreadsheetId, gid: String(x.gid), q_col: x.qCol, a_col: x.aCol, header_row: Number(x.headerRow) || 0 }
  if (!x.spreadsheetId || x.gid == null) throw new UserError('Pick the spreadsheet and tab.')
  if (!/^[A-Z]{1,2}$/.test(x.qCol) || !/^[A-Z]{1,2}$/.test(x.aCol) || x.qCol === x.aCol) throw new UserError('Choose two different columns for questions and answers.')
  const data = await KB.readKb(probe, { fresh: true })
  KB.forget(-1)
  if (!data.entries.length) throw new UserError('We found no questions in those columns.')
  const kbId = KB.saveKb(x, id)
  db.prepare('UPDATE knowledge_bases SET count = ?, with_answers = ?, checked_at = ? WHERE id = ?').run(data.entries.length, data.entries.filter((e) => e.answer).length, now(), kbId)
  return { ok: true, id: kbId, count: data.entries.length, withAnswers: data.entries.filter((e) => e.answer).length }
}
app.post('/api/kb', wrap((req) => saveKbRoute(req, null)))
app.put('/api/kb/:id', wrap((req) => { if (!KB.getKb(req.params.id)) throw new UserError('That knowledge base no longer exists.'); return saveKbRoute(req, Number(req.params.id)) }))
app.patch('/api/kb/:id', wrap(async (req) => {
  const k = KB.getKb(req.params.id)
  if (!k) throw new UserError('That knowledge base no longer exists.')
  if (req.body?.name !== undefined) { const nm = String(req.body.name).trim().slice(0, 80); if (!nm) throw new UserError('Give it a name.'); db.prepare('UPDATE knowledge_bases SET name = ? WHERE id = ?').run(nm, k.id) }
  if (req.body?.isDefault) KB.setDefaultKb(k.id)
  return { ok: true }
}))
app.delete('/api/kb/:id', wrap(async (req) => { KB.removeKb(req.params.id); return { ok: true } }))
app.get('/api/kb/:id/entries', wrap(async (req) => {
  const k = KB.kbFor(req.params.id)
  const d = await KB.readKb(k, { fresh: req.query.fresh === '1' })
  const dups = KB.duplicateKeys(d.entries)
  return { kb: KB.kbView(KB.getKb(k.id)), readAt: new Date(d.at).toISOString(), entries: d.entries.map((e) => ({ ...e, duplicate: dups.has(e.key) })) }
}))
app.post('/api/kb/:id/similar', wrap(async (req) => {
  const k = KB.kbFor(req.params.id)
  const q = String(req.body?.question || '').trim()
  if (q.length < 4) return []
  const d = await KB.readKb(k)
  const exact = d.entries.find((e) => KB.norm(e.question) === KB.norm(q))
  return { exact: exact || null, similar: KB.similar(d.entries, q, { limit: 5, min: 0.35 }) }
}))
app.post('/api/kb/:id/add', wrap(async (req) => {
  const k = KB.kbFor(req.params.id)
  if (req.body?.confirm !== true) throw new UserError('Confirm before changing the knowledge base.')
  const r = await KB.addEntries(k, [{ question: req.body.question, answer: req.body.answer }], 'manual')
  if (!r.added.length && r.skipped.length) throw new UserError(`This question is already in the knowledge base (row ${r.skipped[0].row}).`)
  return r
}))
app.post('/api/kb/:id/bulk-preview', wrap(async (req) => {
  const k = KB.kbFor(req.params.id)
  const rows = KB.parseBulk(req.body?.text).slice(0, 1000)
  if (!rows.length) throw new UserError('Paste at least one row: the question, then a tab (or " | "), then the answer.')
  const d = await KB.readKb(k, { fresh: true })
  const have = new Map(d.entries.map((e) => [KB.norm(e.question), e.row]))
  const seen = new Set()
  return rows.map((r) => {
    const n = KB.norm(r.question)
    const dup = have.get(n) || null
    const again = seen.has(n); seen.add(n)
    return { ...r, existingRow: dup, repeated: again }
  })
}))
app.post('/api/kb/:id/bulk', wrap(async (req) => {
  const k = KB.kbFor(req.params.id)
  if (req.body?.confirm !== true) throw new UserError('Confirm before changing the knowledge base.')
  const rows = (req.body?.rows || []).slice(0, 1000)
  return KB.addEntries(k, rows, 'bulk')
}))
app.post('/api/kb/:id/answer', wrap(async (req) => {
  const k = KB.kbFor(req.params.id)
  const { row, answer, mode, question } = req.body || {}
  if (req.body?.confirm !== true) throw new UserError('Confirm before changing the knowledge base.')
  if (!Number.isInteger(Number(row)) || !String(answer || '').trim()) throw new UserError('Write an answer first.')
  const r = await KB.setAnswers(k, [{ row: Number(row), answer, question }], { onlyIfEmpty: mode !== 'edit', source: 'manual' })
  if (!r.written.length) throw new UserError(`Row ${row} already has an answer in the sheet (someone filled it). Refresh to see it.`)
  return { ok: true }
}))
app.get('/api/kb/:id/changes', wrap(async (req) => KB.changes(req.params.id)))

// ---------- matching prompt ----------
const PROMPT_HISTORY = 10
app.get('/api/prompt', wrap(async () => {
  const custom = getSetting('promptTemplate', null)
  return { text: custom || MATCHING_PROMPT, isDefault: !custom, default: MATCHING_PROMPT, history: getSetting('promptHistory', []) }
}))
app.put('/api/prompt', wrap(async (req) => {
  const text = String(req.body?.text || '').replace(/\r/g, '')
  const problems = checkPrompt(text)
  if (problems.length) throw new UserError(problems.join(' '))
  const prev = getSetting('promptTemplate', null) || MATCHING_PROMPT
  if (prev !== text) setSetting('promptHistory', [{ text: prev, savedAt: now(), wasDefault: prev === MATCHING_PROMPT }, ...getSetting('promptHistory', [])].slice(0, PROMPT_HISTORY))
  setSetting('promptTemplate', text === MATCHING_PROMPT ? null : text)
  return { ok: true }
}))
app.delete('/api/prompt', wrap(async () => {
  const prev = getSetting('promptTemplate', null)
  if (prev) setSetting('promptHistory', [{ text: prev, savedAt: now(), wasDefault: false }, ...getSetting('promptHistory', [])].slice(0, PROMPT_HISTORY))
  setSetting('promptTemplate', null)
  return { ok: true }
}))
/** Tries a prompt (saved or not) on a few questions against a knowledge base. Nothing is written anywhere. */
app.post('/api/prompt/test', wrap(async (req) => {
  const text = req.body?.text ? String(req.body.text).replace(/\r/g, '') : promptTemplate()
  const problems = checkPrompt(text)
  if (problems.length) throw new UserError(problems.join(' '))
  const qs = (Array.isArray(req.body?.questions) ? req.body.questions : String(req.body?.questions || '').split('\n')).map((s) => String(s).trim()).filter(Boolean).slice(0, 10)
  if (!qs.length) throw new UserError('Write one to ten questions to try.')
  const k = KB.kbFor(req.body?.kbId)
  const d = await KB.readKb(k)
  const clientQs = Object.fromEntries(qs.map((q, i) => [`Q${i + 1}`, q]))
  const r = await match('prompt-test', clientQs, d.entries, k, { ...settings(), prompt: text })
  const byKey = new Map(d.entries.map((e) => [e.key, e]))
  return { retried: !!r.retried, invalid: r.invalid, sent: r.sent, results: qs.map((q, i) => { const mk = r.map[`Q${i + 1}`]; const e = byKey.get(mk); return { question: q, key: mk === NOT_FOUND ? null : mk, kbQuestion: e?.question || null, answer: e?.answer || null } }) }
}))

// ---------- notifications ----------
app.get('/api/notify', wrap(async () => ({ events: EVENTS, placeholders: PLACEHOLDERS, rules: rules(), templates: templates(), defaults: DEFAULT_TEMPLATES, recipients: recipients() })))
app.put('/api/notify/rules', wrap(async (req) => { saveRules(req.body || {}); return { ok: true } }))
app.put('/api/notify/templates/:event/:channel', wrap(async (req) => { saveTemplate(req.params.event, req.params.channel, req.body?.reset ? null : req.body); return { ok: true } }))
const sampleAssessment = (id) => {
  if (id) { const a = getAssessment(Number(id)); if (a) return a }
  return db.prepare("SELECT * FROM assessments WHERE status IN ('Answered','Completed') ORDER BY id DESC LIMIT 1").get() ||
    { id: 0, client_name: 'Example Client', kind: 'sheet', spreadsheet_id: 'EXAMPLE', sheet_gid: '0', total: 40, answered: 36, manual: 0, not_found: 3, empty_master: 1, failure_reason: 'The Google Sheets connection has expired.', meta: null }
}
const sampleList = (a) => (a.id ? null : [{ row: 12, cell: 'B12', text: 'Do you perform annual penetration tests by a third party?', status: 'not_found', client: a.client_name }, { row: 30, cell: 'B30', text: 'Is customer data encrypted at rest?', status: 'empty_master', client: a.client_name }])
app.post('/api/notify/preview', wrap(async (req) => {
  const { event, tpl, assessmentId } = req.body || {}
  if (!EVENTS[event]) throw new UserError('Unknown event.')
  const a = event === 'digest' ? null : sampleAssessment(assessmentId)
  const list = event === 'digest' ? (await import('./notify.js')).waitingList(null) : sampleList(a)
  const applied = event === 'applied' ? [{ text: 'Do you perform annual penetration tests by a third party?', answer: 'Yes — an independent firm tests us every year.' }] : []
  const m = render(event, a, { tpl, list: list?.length ? list : sampleList({ id: 0, client_name: 'Example Client' }), applied })
  return { ...m, sample: !a?.id }
}))
app.post('/api/notify/test', wrap(async (req) => {
  const { event, channel, to, tpl } = req.body || {}
  if (!EVENTS[event] || !['email', 'slack'].includes(channel)) throw new UserError('Pick an event and a channel.')
  let target = null
  if (channel === 'email') { const e = String(to || '').trim(); if (!EMAIL.test(e)) throw new UserError('Enter the email address to send the test to.'); target = e }
  else { if (!to?.value) throw new UserError('Pick the Slack channel to send the test to.'); target = { value: String(to.value), label: String(to.label || '') } }
  const a = event === 'digest' ? null : sampleAssessment()
  const list = sampleList(a || { id: 0, client_name: 'Example Client' })
  const r = await sendEvent(a, event, { test: true, once: false, channels: [channel], testTo: target, tpl, list: event === 'digest' || !a?.id ? list : undefined, applied: event === 'applied' ? [{ text: 'Example question', answer: 'Example answer' }] : [] })
  const res = r[0]
  if (res?.skipped) throw new UserError(res.skipped)
  if (!res?.sent) throw new UserError(res?.error || 'Sending failed.')
  return { ok: true }
}))
app.get('/api/messages', wrap(async (req) => messageLog({ assessmentId: req.query.assessmentId })))
app.post('/api/messages/:id/retry', wrap(async (req) => retryMessage(req.params.id)))

// ---------- tracker ----------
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

/** Subscribes a trigger whose handler forwards each event to our endpoint with a secret token. */
async function subscribe(kind, req, inputData, path) {
  const tr = TRIGGERS[kind]
  const conn = getConnection(tr.app)
  if (!conn) throw new UserError(`Connect ${APPS[tr.app].name} first.`)
  const host = req.get('x-forwarded-host') || req.get('host')
  if (/^(localhost|127\.|0\.0\.0\.0)/.test(host)) throw new UserError('This needs the app at a public address (the hosted copy).')
  const token = crypto.randomBytes(24).toString('hex')
  const url = `https://${host}${path}`
  try {
    const sample = process.env.AF_FAKE === '1' ? {} : await viasocket.sampleEvent(TRIGGER_IDS[kind], conn.auth_id, 'Auth2.0', inputData)
    console.log(`[${kind}] sample event keys:`, Object.keys(sample || {}).join(','))
  } catch (e) { console.warn(`[${kind}] no sample event:`, String(e?.message || e).slice(0, 200)) }
  const handler = `await axios.post(${JSON.stringify(url)}, { event: context.req.body }, { headers: { "x-intake-token": ${JSON.stringify(token)} } })`
  try {
    const r = await orgUser().subscribe(tr.app, tr.key, { authId: conn.auth_id, inputData, version: tr.version, code: handler, description: `AssessmentFlow ${kind} intake` })
    return { scriptId: r.scriptId, token }
  } catch (e) {
    console.error(`[${kind}] subscribe failed:`, e?.status, String(e?.message || e).slice(0, 300))
    throw new UserError(`We couldn't turn this on. Check the ${APPS[tr.app].name} connection and try again.`)
  }
}
async function unsubscribe(settingKey) {
  const t = getSetting(settingKey, null)
  if (!t?.subscriptionId) return
  try { await orgUser().deleteFlow(t.subscriptionId) } catch (e) { console.error('[intake] unsubscribe failed:', String(e?.message || e).slice(0, 200)); throw new UserError("We couldn't turn it off. Try again.") }
  const { subscriptionId, token, ...rest } = t
  setSetting(settingKey, rest)
}
const tokenOk = (given, want) => !!want && typeof given === 'string' && given.length === want.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want))

app.post('/api/tracker/subscribe', wrap(async (req) => {
  const t = getSetting('tracker', null)
  if (!t) throw new UserError('Pick the tracker sheet first.')
  if (t.subscriptionId) return { ok: true, already: true }
  const r = await subscribe('tracker', req, { spreadSheet_id: t.spreadsheetId, sheet_id: t.gid, record_type: 'new_update', column_key: true, scheduledTime: '5' }, '/api/events/tracker')
  setSetting('tracker', { ...t, subscriptionId: r.scriptId, token: r.token, subscribedAt: now() })
  return { ok: true }
}))
app.delete('/api/tracker/subscribe', wrap(async () => { await unsubscribe('tracker'); const t = getSetting('tracker', null); if (t) setSetting('tracker', { ...t, token: crypto.randomBytes(24).toString('hex') }); return { ok: true } }))

const pick = (values, ...names) => {
  const entries = Object.entries(values || {})
  for (const n of names) {
    const hit = entries.find(([k]) => k.trim().toLowerCase() === n.toLowerCase()) || entries.find(([k]) => k.trim().toLowerCase().startsWith(n.toLowerCase()))
    if (hit && String(hit[1] ?? '').trim() !== '') return String(hit[1]).trim()
  }
  return ''
}
const intakeToken = (req) => req.get('x-intake-token') || req.get('x-tracker-token') || ''
const events = (req) => (Array.isArray(req.body?.event) ? req.body.event : [req.body?.event]).flatMap((e) => (Array.isArray(e) ? e : [e])).filter(Boolean)
app.post('/api/events/tracker', async (req, res) => {
  const t = getSetting('tracker', null)
  if (!tokenOk(intakeToken(req), t?.token)) return res.status(401).json({ error: 'unauthorized' })
  res.json({ ok: true }) // answer at once; work continues below
  for (const ev of events(req)) {
    const values = ev.values || ev
    const row = Number(ev._rowNumber ?? ev.rowNumber ?? ev.row_number ?? values['Row Number'])
    const log = (outcome) => db.prepare('INSERT INTO tracker_events (received_at, row, outcome) VALUES (?, ?, ?)').run(now(), row || null, outcome)
    try {
      if (!row) { log('ignored: no row number'); continue }
      if (pick(values, 'Status').toLowerCase() !== 'new') { log('ignored: status is not New'); continue }
      const existing = db.prepare("SELECT id FROM assessments WHERE source = 'tracker' AND tracker_row = ? AND status != 'Failed'").get(row)
      if (existing) { log(`ignored: already assessment ${existing.id}`); continue }
      const p = parseSheetLink(pick(values, 'Client Spreadsheet ID', 'Client Spreadsheet', 'Spreadsheet'))
      const qCol = pick(values, 'Question Column').toUpperCase()
      const aCol = pick(values, 'Answer Column').toUpperCase()
      const startRow = Number(pick(values, 'Start Row'))
      const endRow = Number(pick(values, 'End Row'))
      const client = pick(values, 'Client Name') || 'Client'
      if (!p || !/^[A-Z]{1,2}$/.test(qCol) || !/^[A-Z]{1,2}$/.test(aCol) || qCol === aCol || !startRow || !endRow || endRow < startRow) { log('ignored: row is missing the sheet link, columns or rows'); continue }
      const gid = pick(values, 'Sheet GID') || p.gid || '0'
      const id = createAssessment({ kind: 'sheet', clientName: client, spreadsheetId: p.spreadsheetId, gid, qCol, aCol, startRow, endRow, existingMode: 'skip', source: 'tracker', trackerRow: row })
      log(`started assessment ${id}`)
      processAssessment(id)
    } catch (e) { console.error('[tracker] event failed:', e); log('error') }
  }
})

// ---------- email and Slack intake ----------
app.post('/api/intake/email', wrap(async (req) => {
  const label = req.body?.label
  if (!label?.value) throw new UserError('Pick the Gmail label to watch.')
  await unsubscribe('emailIntake')
  const r = await subscribe('email', req, { thread: 'first_email_only', query: ['label'], searchFields: { label: [String(label.value)] }, scheduledTime: '5' }, '/api/events/email')
  setSetting('emailIntake', { label, subscriptionId: r.scriptId, token: r.token, kbId: req.body?.kbId || null })
  return { ok: true }
}))
app.delete('/api/intake/email', wrap(async () => { await unsubscribe('emailIntake'); return { ok: true } }))
app.post('/api/intake/slack', wrap(async (req) => {
  const channels = (req.body?.channels || []).filter((c) => c?.value).slice(0, 10)
  if (!channels.length) throw new UserError('Pick the Slack channel(s) to watch.')
  await unsubscribe('slackIntake')
  const r = await subscribe('slack', req, { channel_id: channels.map((c) => String(c.value)), scheduledTime: '5' }, '/api/events/slack')
  setSetting('slackIntake', { channels, subscriptionId: r.scriptId, token: r.token, kbId: req.body?.kbId || null })
  return { ok: true }
}))
app.delete('/api/intake/slack', wrap(async () => { await unsubscribe('slackIntake'); return { ok: true } }))
const seen = (key) => db.prepare('INSERT OR IGNORE INTO intake_seen (key, at) VALUES (?, ?)').run(key, now()).changes === 0

app.post('/api/events/email', async (req, res) => {
  const t = getSetting('emailIntake', null)
  if (!tokenOk(intakeToken(req), t?.token)) return res.status(401).json({ error: 'unauthorized' })
  res.json({ ok: true })
  for (const ev of events(req)) {
    try {
      const msgId = ev.rawId || ev.id || ev.messageIdHeader
      if (!msgId || seen(`email:${msgId}`)) continue
      const from = ev.From?.email || String(ev.rawPayloadHeaders?.From || '').match(/<([^>]+)>/)?.[1] || ''
      const client = (ev.From?.name || from.split('@')[1]?.split('.')[0] || 'Email').slice(0, 120)
      const meta = { threadId: ev.threadId, from, subject: ev.subject || '', messageUrl: ev.messageUrl || null }
      const att = (ev.attachmentDetails || []).find((x) => x?.url && /^https:/.test(x.url) && /\.(xlsx|xlsm|csv|docx|pdf)$/i.test(x.filename || ''))
      let id
      if (att) {
        const up = await saveUpload(att.filename, await fetchFile(att.url))
        id = await createFromUpload(up, { clientName: client, kind: 'email', meta, kbId: t.kbId, source: 'email' })
      } else {
        const qs = await extractQuestions(ev.bodyPlain || String(ev.bodyHtml || '').replace(/<[^>]+>/g, ' '))
        if (!qs.length) { console.log('[email] no questions in', msgId); continue }
        id = createWithQuestions({ kind: 'email', clientName: client, questions: qs, meta, kbId: t.kbId, source: 'email' })
      }
      processAssessment(id)
    } catch (e) { console.error('[email] event failed:', e?.userMessage || e?.message) }
  }
})
app.post('/api/events/slack', async (req, res) => {
  const t = getSetting('slackIntake', null)
  if (!tokenOk(intakeToken(req), t?.token)) return res.status(401).json({ error: 'unauthorized' })
  res.json({ ok: true })
  for (const ev of events(req)) {
    try {
      if (!ev.ts || !ev.channel || ev.bot_profile || ev.bot_id || ev.subtype) continue
      if (seen(`slack:${ev.channel}:${ev.ts}`)) continue
      const text = String(ev.text || '').replace(/<@[A-Z0-9]+>/g, '').trim()
      if (text.length < 6) continue
      let qs = text.split('\n').map((l) => l.replace(/^[\s•*\-\d.)]+/, '').trim()).filter((l) => l.length > 5 && /\?\s*$/.test(l))
      if (!qs.length) qs = [text]
      const chan = (t.channels || []).find((c) => c.value === ev.channel)
      const client = `Slack ${chan?.label ? '#' + chan.label.replace(/^#/, '') : ev.channel}${ev.username ? ' · ' + ev.username : ''}`.slice(0, 120)
      const id = createWithQuestions({ kind: 'slack', clientName: client, questions: qs.slice(0, 20), meta: { channel: ev.channel, ts: ev.ts, user: ev.user || null }, kbId: t.kbId, source: 'slack' })
      processAssessment(id)
    } catch (e) { console.error('[slack] event failed:', e?.userMessage || e?.message) }
  }
})

// ---------- assessments ----------
function createAssessment(x) {
  const r = db.prepare(`INSERT INTO assessments (client_name, spreadsheet_id, spreadsheet_name, sheet_gid, sheet_title, q_col, a_col, header_row, start_row, end_row, existing_mode, status, batch_size, source, tracker_row, created_at, kind, kb_id, upload_id, meta, extra_emails)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'New', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(x.clientName, x.spreadsheetId || '', x.spreadsheetName || null, String(x.gid ?? ''), x.sheetTitle || null, x.qCol || '', x.aCol || '', x.headerRow || null, x.startRow || 0, x.endRow || 0,
      x.existingMode || 'skip', getSetting('batchSize', 10), x.source || 'app', x.trackerRow || null, now(), x.kind || 'sheet', x.kbId ? Number(x.kbId) : (KB.defaultKb()?.id ?? null),
      x.uploadId || null, x.meta ? JSON.stringify(x.meta) : null, x.extraEmails?.length ? JSON.stringify(x.extraEmails) : null)
  return Number(r.lastInsertRowid)
}
/** Inputs without cells (pasted list, PDF, Google Doc, email, Slack): questions are Q1, Q2… */
function createWithQuestions({ kind, clientName, questions, meta, kbId, source, uploadId, extraEmails }) {
  if (!questions.length) throw new UserError('We found no questions.')
  const id = createAssessment({ kind, clientName, meta, kbId, source, uploadId, extraEmails, startRow: 1, endRow: questions.length })
  insertQuestions(getAssessment(id), questions.map((q, i) => ({ cell: `Q${i + 1}`, row: i + 1, text: typeof q === 'string' ? q : q.text, existing: q.existing || '', loc: q.loc || null })))
  return id
}
/** Excel/CSV need the sheet and columns; Word and PDF bring their questions. */
async function createFromUpload(up, { clientName, kind, meta = {}, kbId, source, sheet, qCol, aCol, startRow, endRow, existingMode = 'skip', extraEmails, questions }) {
  const parsed = up.parsed ? (typeof up.parsed === 'string' ? JSON.parse(up.parsed) : up.parsed) : up
  if (up.kind === 'xlsx' || up.kind === 'csv') {
    let s = parsed.sheets?.find((x) => x.name === (sheet || parsed.sheet)) || parsed.sheets?.[0]
    const L = { qCol: qCol || s?.qCol, aCol: aCol || s?.aCol, startRow: startRow || s?.startRow, endRow: endRow || s?.endRow }
    if (!s || !L.qCol || !L.aCol || !L.startRow) throw new UserError('We could not find the questions in this file. Pick the sheet and columns.')
    if (L.qCol === L.aCol) throw new UserError('Questions and answers must be in different columns.')
    const rows = await fileSheetQuestions(up, { sheet: s.name, ...L })
    if (!rows.length) throw new UserError(`We found no questions in column ${L.qCol}, rows ${L.startRow}–${L.endRow}.`)
    const id = createAssessment({ kind: kind || up.kind, clientName, uploadId: up.id, sheetTitle: s.name, qCol: L.qCol, aCol: L.aCol, startRow: L.startRow, endRow: L.endRow, existingMode, meta: { ...meta, sheet: s.name }, kbId, source, extraEmails })
    insertQuestions(getAssessment(id), rows)
    return id
  }
  const qs = (questions || parsed.questions || []).filter((q) => (q.text || q).trim?.() || q.text)
  if (!qs.length) throw new UserError('We found no questions in this file.')
  const id = createAssessment({ kind: kind || up.kind, clientName, uploadId: up.id, existingMode, meta, kbId, source, extraEmails, startRow: 1, endRow: qs.length })
  insertQuestions(getAssessment(id), qs.map((q, i) => ({ cell: `Q${i + 1}`, row: i + 1, text: q.text || q, existing: q.existing || '', loc: q.loc || null })))
  return id
}

app.post('/api/assessments', wrap(async (req) => {
  const b = req.body || {}
  if (!KB.listKbs().length) throw new UserError('Connect a knowledge base first.')
  const clientName = String(b.clientName || '').trim().slice(0, 120)
  if (!clientName) throw new UserError('Enter the client name.')
  if (b.kbId && !KB.getKb(b.kbId)) throw new UserError('That knowledge base was removed. Pick another one.')
  const existingMode = b.existingMode === 'overwrite' ? 'overwrite' : 'skip'
  if (existingMode === 'overwrite' && b.overwriteConfirmed !== true) throw new UserError('Confirm that existing answers may be overwritten.')
  const extraEmails = b.extraEmails ? emails(b.extraEmails) : []
  const common = { clientName, kbId: b.kbId || null, existingMode, extraEmails }
  const kind = b.kind || 'sheet'
  let id
  if (kind === 'sheet') {
    if (!b.spreadsheetId || b.gid == null) throw new UserError('Pick or paste the client sheet.')
    const qCol = String(b.qCol || '').toUpperCase(), aCol = String(b.aCol || '').toUpperCase()
    if (!/^[A-Z]{1,2}$/.test(qCol) || !/^[A-Z]{1,2}$/.test(aCol)) throw new UserError('Choose the question and answer columns.')
    if (qCol === aCol) throw new UserError('Questions and answers must be in different columns.')
    const startRow = Number(b.startRow), endRow = Number(b.endRow)
    if (!Number.isInteger(startRow) || !Number.isInteger(endRow) || startRow < 1 || endRow < startRow) throw new UserError('Check the start and end rows.')
    id = createAssessment({ ...common, kind: 'sheet', spreadsheetId: b.spreadsheetId, spreadsheetName: b.spreadsheetName, gid: b.gid, sheetTitle: b.sheetTitle, qCol, aCol, startRow, endRow, headerRow: b.headerRow })
  } else if (kind === 'file') {
    const up = getUpload(b.uploadId)
    if (!up) throw new UserError('The uploaded file has expired. Upload it again.')
    const startRow = b.startRow ? Number(b.startRow) : undefined, endRow = b.endRow ? Number(b.endRow) : undefined
    if (startRow && endRow && endRow < startRow) throw new UserError('Check the start and end rows.')
    id = await createFromUpload(up, { ...common, sheet: b.sheet, qCol: b.qCol ? String(b.qCol).toUpperCase() : undefined, aCol: b.aCol ? String(b.aCol).toUpperCase() : undefined, startRow, endRow, questions: Array.isArray(b.questions) ? b.questions : undefined, source: 'app' })
  } else if (kind === 'paste') {
    const qs = Array.isArray(b.questions) ? b.questions.map(String).filter((x) => x.trim()) : (b.useAI ? await extractQuestions(b.text) : pastedQuestions(b.text))
    if (!qs.length) throw new UserError('Paste at least one question.')
    id = createWithQuestions({ ...common, kind: 'paste', questions: qs.slice(0, 500), source: 'app' })
  } else if (kind === 'gdoc') {
    if (!getConnection('google-docs')) throw new UserError('Connect Google Docs in Settings first.')
    const documentId = String(b.documentId || '').match(/\/document\/d\/([\w-]{20,})/)?.[1] || String(b.documentId || '').trim()
    if (!/^[\w-]{20,}$/.test(documentId)) throw new UserError("That doesn't look like a Google Docs link.")
    const doc = await run(ACT.docContent, { document_id: documentId })
    const text = doc?.text || doc?.data?.text || ''
    if (!text.trim()) throw new UserError('This document is empty, or we could not read it.')
    const qs = Array.isArray(b.questions) ? b.questions : await extractQuestions(text)
    if (!qs.length) throw new UserError('We found no questions in this document.')
    id = createWithQuestions({ ...common, kind: 'gdoc', questions: qs, meta: { documentId, title: doc?.title || null }, source: 'app' })
  } else throw new UserError('Unknown input.')
  processAssessment(id)
  return { id }
}))
/** Reads a Google Doc's questions for the preview step (nothing is created). */
app.post('/api/gdoc/preview', wrap(async (req) => {
  if (!getConnection('google-docs')) throw new UserError('Connect Google Docs in Settings first.')
  const documentId = String(req.body?.documentId || '').match(/\/document\/d\/([\w-]{20,})/)?.[1] || String(req.body?.documentId || '').trim()
  if (!/^[\w-]{20,}$/.test(documentId)) throw new UserError("That doesn't look like a Google Docs link.")
  const doc = await run(ACT.docContent, { document_id: documentId })
  const text = doc?.text || doc?.data?.text || ''
  if (!text.trim()) throw new UserError('This document is empty, or we could not read it.')
  return { documentId, title: doc?.title || null, questions: await extractQuestions(text) }
}))
app.post('/api/paste/preview', wrap(async (req) => {
  const qs = req.body?.useAI ? await extractQuestions(req.body?.text) : pastedQuestions(req.body?.text)
  return { questions: qs }
}))

const view = (a) => a && ({
  ...a, master_snapshot: undefined, meta: a.meta ? JSON.parse(a.meta) : null, extra_emails: a.extra_emails ? JSON.parse(a.extra_emails) : [],
  sheet_url: a.kind === 'sheet' ? sheetUrl(a.spreadsheet_id, a.sheet_gid) : a.kind === 'gdoc' && a.meta ? `https://docs.google.com/document/d/${JSON.parse(a.meta).documentId}/edit` : null,
  file: a.upload_id ? (getUpload(a.upload_id)?.filename || null) : null,
  running: isRunning(a.id),
  coverage: a.total - a.skipped_existing > 0 ? Math.round((100 * a.answered) / (a.total - a.skipped_existing)) : null
})

app.get('/api/assessments', wrap(async () => db.prepare('SELECT * FROM assessments ORDER BY id DESC').all().map(view)))
app.get('/api/assessments/:id', wrap(async (req) => {
  const a = getAssessment(Number(req.params.id))
  if (!a) throw new UserError('That assessment no longer exists.')
  const order = "CASE status WHEN 'not_found' THEN 0 WHEN 'empty_master' THEN 1 WHEN 'pending' THEN 2 WHEN 'manual' THEN 3 WHEN 'answered' THEN 4 ELSE 5 END"
  const k = a.kb_id ? KB.getKb(a.kb_id) : KB.defaultKb()
  return {
    assessment: view(a),
    questions: db.prepare(`SELECT id, cell, row, text, existing_answer, status, master_key, answer, batch_no, master_action, applied_at, apply_error FROM questions WHERE assessment_id = ? ORDER BY ${order}, row`).all(a.id),
    batches: db.prepare('SELECT batch_no, status, attempts, ai_retried, invalid_keys, error FROM batches WHERE assessment_id = ? ORDER BY batch_no').all(a.id),
    messages: messageLog({ assessmentId: a.id }),
    kb: k ? KB.kbView(k) : null,
    downloadable: a.kind !== 'sheet'
  }
}))
app.get('/api/assessments/:id/download', async (req, res) => {
  try { await sendFile(res, Number(req.params.id)) } catch (e) { res.status(400).send(e.userMessage || 'Download failed.') }
})
async function sendFile(res, id) {
  const a = getAssessment(id)
  if (!a) throw new UserError('That assessment no longer exists.')
  const qs = db.prepare('SELECT * FROM questions WHERE assessment_id = ? ORDER BY row, id').all(a.id)
  const f = await buildOutput(a, qs, { markers: { notFound: getSetting('markerNotFound', ''), empty: getSetting('markerEmpty', '') } })
  res.setHeader('Content-Type', f.type)
  res.setHeader('Content-Disposition', `attachment; filename="${f.name.replace(/"/g, '')}"; filename*=UTF-8''${encodeURIComponent(f.name)}`)
  res.end(f.buf)
}
// Signed link used as an email attachment (no sign-in).
app.get('/f/:id/:sig', async (req, res) => {
  if (!checkFileSig(req.params.id, req.params.sig)) return res.status(404).send('Not found')
  try { await sendFile(res, Number(req.params.id)) } catch (e) { res.status(404).send('Not found') }
})
app.put('/api/assessments/:id/recipients', wrap(async (req) => {
  const a = getAssessment(Number(req.params.id))
  if (!a) throw new UserError('That assessment no longer exists.')
  const list = emails(req.body?.extraEmails || [])
  db.prepare('UPDATE assessments SET extra_emails = ? WHERE id = ?').run(list.length ? JSON.stringify(list) : null, a.id)
  return { ok: true }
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
  return { ok: true, sent: await complete(a.id) }
}))
/** "Send again": sends an event's message now, even if it was sent before. */
app.post('/api/assessments/:id/notify', wrap(async (req) => {
  const a = getAssessment(Number(req.params.id))
  if (!a) throw new UserError('That assessment no longer exists.')
  const event = req.body?.event
  if (!['all', 'manual', 'failed', 'started'].includes(event)) throw new UserError('Pick a message to send.')
  const channels = (req.body?.channels || ['email', 'slack']).filter((c) => ['email', 'slack'].includes(c))
  return sendEvent(a, event, { once: false, channels })
}))
app.post('/api/assessments/:id/deliver', wrap(async (req) => {
  const a = getAssessment(Number(req.params.id))
  if (!a) throw new UserError('That assessment no longer exists.')
  const r = await deliver(a, 'auto')
  if (!r) throw new UserError('There is nothing to send back for this assessment.')
  return { ok: true }
}))
app.post('/api/assessments/:id/sync', wrap(async (req) => P.syncFromSheet(req.params.id)))
app.post('/api/assessments/:id/sync-to-kb', wrap(async (req) => {
  if (req.body?.confirm !== true) throw new UserError('Confirm before changing the knowledge base.')
  return P.addFoundToKb(req.params.id, (req.body?.ids || []).map(Number))
}))
app.delete('/api/assessments/:id', wrap(async (req) => {
  const a = getAssessment(Number(req.params.id))
  if (!a) return { ok: true }
  if (isRunning(a.id)) throw new UserError('Wait for processing to stop before deleting.')
  db.prepare('DELETE FROM assessments WHERE id = ?').run(a.id)
  db.prepare('DELETE FROM messages WHERE assessment_id = ?').run(a.id)
  return { ok: true }
}))

// ---------- review (one question at a time, on the assessment page) ----------
const qWithA = (id) => {
  const q = db.prepare('SELECT * FROM questions WHERE id = ?').get(Number(id))
  if (!q) throw new UserError('That question no longer exists.')
  return { q, a: getAssessment(q.assessment_id) }
}
app.get('/api/questions/:id/suggestions', wrap(async (req) => {
  const { q, a } = qWithA(req.params.id)
  const k = KB.kbFor(a.kb_id)
  const { entries } = await KB.readKb(k)
  return KB.similar(entries, q.text, { limit: 3, min: 0.25, withAnswer: true }).map((e) => ({ key: e.key, question: e.question, answer: e.answer, score: e.score }))
}))
app.post('/api/questions/:id/answer', wrap(async (req) => {
  const { q, a } = qWithA(req.params.id)
  const answer = String(req.body?.answer || '').trim()
  if (!answer) throw new UserError('Write an answer first.')
  if (q.status === 'skipped_existing' && req.body?.overwriteConfirmed !== true) throw new UserError('This cell already has an answer. Confirm to overwrite it.')
  if (a.kind === 'sheet') await batchUpdate(a.spreadsheet_id, a.sheet_gid, [{ cell: `${a.a_col}${q.row}`, value: answer }])
  const wasOpen = ['not_found', 'empty_master'].includes(q.status)
  db.prepare("UPDATE questions SET answer = ?, status = 'manual', applied_at = ?, master_key = COALESCE(?, master_key) WHERE id = ?").run(answer, now(), req.body?.masterKey || null, q.id)
  recount(a.id)
  await mirrorTracker(getAssessment(a.id))
  if (wasOpen && ['slack', 'email', 'gdoc'].includes(a.kind)) deliver(getAssessment(a.id), 'manual', [{ text: q.text, answer }]).catch(() => {})
  // When the original gap was "empty in KB", the KB action fills that row; otherwise it appends a new row.
  return { ok: true, masterAction: q.master_action ? null : (q.status === 'empty_master' && q.master_key ? 'fill' : (req.body?.masterKey ? null : 'add')), remaining: db.prepare("SELECT COUNT(*) n FROM questions WHERE assessment_id = ? AND status IN ('not_found','empty_master')").get(a.id).n }
}))
app.post('/api/questions/:id/master', wrap(async (req) => {
  const { q, a } = qWithA(req.params.id)
  if (req.body?.confirm !== true) throw new UserError('Confirm before changing the knowledge base.')
  if (q.master_action) throw new UserError('This answer is already in the knowledge base.')
  if (!q.answer) throw new UserError('Save an answer first.')
  const k = KB.kbFor(a.kb_id)
  if (q.master_key) {
    const row = Number(q.master_key.replace(/^[A-Z]+/, ''))
    const r = await KB.setAnswers(k, [{ row, answer: q.answer, question: q.text }], { onlyIfEmpty: true, source: 'assessment' })
    if (!r.written.length) throw new UserError(`The knowledge base already answers this in row ${row}.`)
    db.prepare("UPDATE questions SET master_action = 'filled' WHERE id = ?").run(q.id)
    return { ok: true, action: 'filled', cell: `${k.a_col}${row}` }
  }
  const r = await KB.addEntries(k, [{ question: q.text, answer: q.answer }], 'assessment')
  if (!r.added.length) throw new UserError(`This question is already in the knowledge base (row ${r.skipped[0]?.row}).`)
  db.prepare("UPDATE questions SET master_action = 'added' WHERE id = ?").run(q.id)
  return { ok: true, action: 'added', row: r.added[0].row }
}))

// ---------- pending answers ----------
app.get('/api/pending', wrap(async (req) => ({ groups: P.groups({ client: req.query.client, type: req.query.type, search: req.query.search, assessmentId: req.query.assessmentId }), clients: [...new Set(P.groups().flatMap((g) => g.clients))].sort(), kbs: KB.listKbs().map(KB.kbView) })))
app.put('/api/pending/draft', wrap(async (req) => { P.saveDraft(req.body?.key, req.body?.answer, req.body?.addToKb !== false); return { ok: true, at: now() } }))
app.get('/api/pending/suggest', wrap(async (req) => P.suggestions(String(req.query.key || ''))))
app.post('/api/pending/plan', wrap(async (req) => { const p = await P.plan(req.body?.keys, { assessmentId: req.body?.assessmentId }); delete p._internal; return p }))
app.post('/api/pending/apply', wrap(async (req) => {
  if (req.body?.confirm !== true) throw new UserError('Confirm before writing the answers.')
  return P.apply(req.body?.keys, { overwrite: (req.body?.overwrite || []).map(Number), assessmentId: req.body?.assessmentId })
}))
app.post('/api/pending/export', wrap(async (req) => P.exportTab(req.body?.kbId)))
app.post('/api/pending/import', wrap(async (req) => P.importTab(req.body?.kbId)))

// ---------- ask box ----------
app.post('/api/ask', wrap(async (req) => {
  const question = String(req.body?.question || '').trim()
  if (question.length < 4) throw new UserError('Type a question.')
  const k = KB.kbFor(req.body?.kbId)
  const d = await KB.readKb(k)
  if (!d.entries.length) throw new UserError('This knowledge base has no questions yet.')
  const r = await match('ask', { Q1: question }, d.entries, k)
  const mk = r.map.Q1
  const e = mk !== NOT_FOUND ? d.entries.find((x) => x.key === mk) : null
  const status = !e ? 'not_found' : e.answer ? 'answered' : 'empty_master'
  db.prepare('INSERT INTO asks (question, kb_id, master_key, answer, status, at) VALUES (?, ?, ?, ?, ?, ?)').run(question, k.id, e?.key || null, e?.answer || null, status, now())
  return { status, question, kb: KB.kbView(k), match: e ? { key: e.key, row: e.row, question: e.question, answer: e.answer } : null, similar: e ? [] : KB.similar(d.entries, question, { limit: 3, min: 0.3, withAnswer: true }) }
}))
app.get('/api/asks', wrap(async () => db.prepare('SELECT a.*, k.name kb_name FROM asks a LEFT JOIN knowledge_bases k ON k.id = a.kb_id ORDER BY a.id DESC LIMIT 20').all()))

// ---------- dashboard ----------
app.get('/api/dashboard', wrap(async () => {
  const rows = db.prepare('SELECT * FROM assessments ORDER BY id DESC').all().map(view)
  const t = rows.reduce((s, a) => ({ auto: s.auto + a.answered, manual: s.manual + a.manual, base: s.base + Math.max(0, a.total - a.skipped_existing) }), { auto: 0, manual: 0, base: 0 })
  const top = P.groups().slice(0, 15).map((g) => ({ text: g.text, count: g.items.length, clients: g.clients, emptyInMaster: g.items.filter((i) => i.status === 'empty_master').length, key: g.key }))
  return { assessments: rows, coverage: t.base ? Math.round((100 * t.auto) / t.base) : null, totals: t, top, pending: pendingCount() }
}))

if (process.env.AF_FAKE === '1') {
  const { fake } = await import('../test/fake-viasocket.js')
  app.get('/__fake/state', (req, res) => res.json(fake.state))
  app.post('/__fake/reset-outbox', (req, res) => { fake.state.outbox = []; res.json({ ok: true }) })
  app.post('/__fake/set-cell', (req, res) => { const t = fake.state.sheets[req.body.sheet].tabs.find((x) => x.gid === String(req.body.gid)); t.cells[req.body.cell] = req.body.value; res.json({ ok: true }) })
  app.post('/__fake/fail-next', (req, res) => { fake.state.failNext = req.body.key; res.json({ ok: true }) })
}

app.get('*', (req, res) => res.sendFile(path.join(__dirname, '../public/index.html')))

const port = Number(process.env.PORT || 3000)
KB.migrateMaster()
sweepUploads()
setInterval(sweepUploads, 3600_000).unref()
startDigest()
app.listen(port, '0.0.0.0', () => {
  console.log(`AssessmentFlow on :${port}`)
  resumeInterrupted()
})
