// Email and Slack: which events send, to whom, with which (editable) template; a log of every message with retry;
// a daily summary; and the tracker mirror.
import { db, now, getSetting, setSetting } from './db.js'
import { ACT, run, getConnection, UserError } from './viasocket.js'
import { sheetUrl } from './sheets.js'

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const slackEsc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
export const statusLabel = (s) => (s === 'empty_master' ? 'Empty in knowledge base' : 'Not Found')

export const EVENTS = {
  all: { label: 'All questions answered', help: 'Every question was answered from the knowledge base.', email: true, slack: true },
  done: { label: 'Assessment processed', help: 'The last missing answers were filled in by your team, so every question now has an answer.', email: true, slack: true },
  manual: { label: 'Manual answers needed', help: 'The list of Not Found and empty questions. Sent by itself for questionnaires that arrive from the tracker, email or Slack; for ones you start in the app, you send it with a button.', email: true, slack: true },
  failed: { label: 'Assessment failed', help: 'Processing stopped with an error.', email: true, slack: true },
  applied: { label: 'Manual answers applied', help: 'Answers from Pending answers were written, and other questions are still waiting.', email: false, slack: false },
  started: { label: 'Assessment started', help: 'A new assessment began processing.', email: false, slack: false },
  digest: { label: 'Daily summary', help: 'Once a day: every question still waiting for an answer, across clients.', email: false, slack: false }
}

export const PLACEHOLDERS = {
  client_name: 'Client name', source: 'Where the questions came from', total: 'Number of questions', answered: 'Answered (automatic + manual)', manual_count: 'Answered by the team',
  pending_count: 'Questions still waiting', not_found: 'Not Found count', empty_in_kb: 'Empty-in-knowledge-base count', failure_reason: 'Why it failed',
  sheet_link: 'Client sheet / file link', master_link: 'Knowledge base link', pending_link: 'Pending answers page', app_link: 'This assessment in AssessmentFlow',
  sender_name: 'Sender name', date: 'Today', questions_table: 'Table of waiting questions (email)', questions_list: 'List of waiting questions',
  applied_list: 'List of answers just applied', client_sheet_button: 'Button: Open client sheet (email)', master_sheet_button: 'Button: Open knowledge base (email)',
  pending_button: 'Button: Open Pending answers (email)', regards: '"Regards," + sender name (email)'
}

// The team's existing messages are the defaults.
export const DEFAULT_TEMPLATES = {
  all: {
    email: { subject: 'All questions answered — {{client_name}}', body: 'Hi Legal Team,\n\nThis is to inform you that **all questions** received from **{{client_name}}** have been successfully answered using the existing entries in the master knowledge base.\n\nNo manual action is required. The automation can proceed using the available knowledge base responses.\n\n{{client_sheet_button}}\n\n{{regards}}' },
    slack: { text: 'Hi Team,\nThis is to inform you that all questions received from {{client_name}} have been successfully answered using the existing entries in the master knowledge base.\nNo manual action is required. The automation can proceed using the available knowledge base responses.\nGoogle Sheet:\n{{sheet_link}}' }
  },
  done: {
    email: { subject: 'Assessment processed — {{client_name}}', body: 'Hi Team,\n\nThe questionnaire from **{{client_name}}** has been processed. All questions now have an answer. These were answered by the team:\n\n{{applied_list}}\n\n{{client_sheet_button}} {{master_sheet_button}}\n\n{{regards}}' },
    slack: { text: 'Hi Team,\nThe questionnaire from *{{client_name}}* has been processed. All questions now have an answer, including {{manual_count}} answered by the team.\n*Client Sheet:* {{sheet_link}}' }
  },
  manual: {
    email: { subject: 'Manual answers needed — {{client_name}} ({{pending_count}})', body: 'Hi Team,\n\nWe received the following questions from **{{client_name}}**, but they could not be matched with any existing entries in the master knowledge base and require manual answers.\n\n{{questions_table}}\n\nPlease add the appropriate answers directly in the sheet for the corresponding rows, or in Pending answers.\n\n{{client_sheet_button}} {{master_sheet_button}} {{pending_button}}\n\n{{regards}}' },
    slack: { text: "Hi Team,\nWe received questions from *{{client_name}}* that couldn't be matched with any entry in the master knowledge base and need manual answers.\n{{questions_list}}\nPlease add the answers directly in the sheet for the corresponding rows, or in Pending answers.\n*Client Sheet:* {{sheet_link}}\n*Master Sheet:* {{master_link}}\n*Pending answers:* {{pending_link}}" }
  },
  failed: {
    email: { subject: 'Assessment failed — {{client_name}}', body: 'Hi Team,\n\nProcessing of the questions from **{{client_name}}** stopped: {{failure_reason}}\n\nFinished batches are kept. Open the assessment and click Retry to continue.\n\n{{client_sheet_button}}\n\n{{regards}}' },
    slack: { text: ':warning: Processing of *{{client_name}}* stopped: {{failure_reason}}\nOpen it and click Retry: {{app_link}}' }
  },
  applied: {
    email: { subject: 'Manual answers applied — {{client_name}}', body: 'Hi Team,\n\nThese answers were added for **{{client_name}}**:\n\n{{applied_list}}\n\n{{pending_count}} question(s) are still waiting.\n\n{{client_sheet_button}}\n\n{{regards}}' },
    slack: { text: 'Answers added for *{{client_name}}*:\n{{applied_list}}\n{{pending_count}} question(s) still waiting.\n{{sheet_link}}' }
  },
  started: {
    email: { subject: 'Assessment started — {{client_name}}', body: 'Hi Team,\n\nWe started answering **{{total}}** questions from **{{client_name}}** ({{source}}).\n\n{{regards}}' },
    slack: { text: 'Started answering questions from *{{client_name}}* ({{source}}).' }
  },
  digest: {
    email: { subject: 'Daily summary — {{pending_count}} questions waiting', body: 'Hi Team,\n\n**{{pending_count}}** questions are still waiting for an answer:\n\n{{questions_table}}\n\n{{pending_button}}\n\n{{regards}}' },
    slack: { text: '*Daily summary:* {{pending_count}} questions are waiting for an answer.\n{{questions_list}}\n{{pending_link}}' }
  }
}

export function rules() {
  const saved = getSetting('notifyRules', {})
  return Object.fromEntries(Object.entries(EVENTS).map(([k, e]) => [k, { email: saved[k]?.email ?? e.email, slack: saved[k]?.slack ?? e.slack }]))
}
export function templates() {
  const saved = getSetting('templates', {})
  return Object.fromEntries(Object.keys(EVENTS).map((k) => [k, {
    email: { ...DEFAULT_TEMPLATES[k].email, ...(saved[k]?.email || {}) },
    slack: { ...DEFAULT_TEMPLATES[k].slack, ...(saved[k]?.slack || {}) },
    custom: { email: !!saved[k]?.email, slack: !!saved[k]?.slack }
  }]))
}
/** Recipients. The first release kept one Slack channel: it becomes the list. */
export function recipients() {
  const n = getSetting('notifications', {})
  const slackChannels = n.slackChannels || (n.slackChannel?.value ? [n.slackChannel] : [])
  return { emailTo: n.emailTo || [], cc: n.cc || [], replyTo: n.replyTo || '', senderName: n.senderName || '', botName: n.botName || '', slackChannels, digestTime: n.digestTime || '18:00' }
}

const baseUrl = () => getSetting('baseUrl', '')
const SOURCES = { sheet: 'Google Sheet', xlsx: 'Excel file', csv: 'CSV file', docx: 'Word file', pdf: 'PDF file', paste: 'pasted list', gdoc: 'Google Doc', email: 'email', slack: 'Slack' }
const linkFor = (a) => {
  const m = JSON.parse(a?.meta || '{}')
  if (a?.kind === 'sheet') return sheetUrl(a.spreadsheet_id, a.sheet_gid)
  if (a?.kind === 'gdoc' && m.documentId) return `https://docs.google.com/document/d/${m.documentId}/edit`
  return a ? `${baseUrl()}/#/a/${a.id}` : baseUrl()
}
const kbLink = (a) => {
  const k = a?.kb_id ? db.prepare('SELECT * FROM knowledge_bases WHERE id = ?').get(a.kb_id) : db.prepare('SELECT * FROM knowledge_bases ORDER BY is_default DESC LIMIT 1').get()
  return k ? sheetUrl(k.spreadsheet_id, k.gid) : ''
}
export function waitingList(a) {
  if (a) return db.prepare("SELECT row, cell, text, status FROM questions WHERE assessment_id = ? AND status IN ('not_found','empty_master') ORDER BY row, id").all(a.id).map((q) => ({ ...q, client: a.client_name }))
  return db.prepare(`SELECT q.row, q.cell, q.text, q.status, a.client_name client FROM questions q JOIN assessments a ON a.id = q.assessment_id
    WHERE q.status IN ('not_found','empty_master') AND a.status IN ('Answered','Completed') ORDER BY a.id, q.row`).all()
}
const button = (href, label, color = '#2563eb') => href ? `<a href="${esc(href)}" style="background:${color};color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:6px;display:inline-block;font-weight:bold;margin-right:15px;margin-bottom:10px;">${esc(label)}</a>` : ''
const card = (inner) => `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
</head>
<body style="margin:0;padding:0;background-color:#f4f6f8;font-family:Arial,Helvetica,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f6f8;padding:30px 0;">
    <tr>
      <td align="center">
        <table width="700" cellpadding="0" cellspacing="0" border="0" style="background:#ffffff;border-radius:8px;">
          <tr>
            <td style="padding:30px 40px;color:#374151;font-size:14px;line-height:1.7;">
${inner}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`

/** Values for the placeholders: text ones (escaped where used) and email blocks (HTML). */
export function variables(a, { applied = [], list } = {}) {
  const r = recipients()
  const waiting = list || waitingList(a)
  const multi = !a
  const rowLabel = (q) => (multi ? `${q.client}` : (q.cell && !/^Q\d+$/.test(q.cell) ? `Row ${q.row}` : `#${q.row}`))
  const tableRows = waiting.slice(0, 200).map((q) => `<tr><td style="padding:8px 10px;border-top:1px solid #e5e7eb;white-space:nowrap;vertical-align:top;color:#6b7280;">${esc(rowLabel(q))}</td><td style="padding:8px 10px;border-top:1px solid #e5e7eb;white-space:pre-wrap;">${esc(q.text)}</td><td style="padding:8px 10px;border-top:1px solid #e5e7eb;white-space:nowrap;vertical-align:top;"><span style="background:${q.status === 'empty_master' ? '#fff4e5' : '#fdecea'};color:${q.status === 'empty_master' ? '#8a5300' : '#a50e0e'};padding:2px 8px;border-radius:10px;font-size:12px;">${statusLabel(q.status)}</span></td></tr>`).join('')
  const pendingLink = `${baseUrl()}/#/pending${a ? `?client=${encodeURIComponent(a.client_name)}` : ''}`
  return {
    text: {
      client_name: a?.client_name || 'All clients', source: SOURCES[a?.kind] || '', total: String(a?.total ?? waiting.length),
      answered: String((a?.answered ?? 0) + (a?.manual ?? 0)), manual_count: String(a?.manual ?? 0), pending_count: String(waiting.length), not_found: String(a?.not_found ?? 0),
      empty_in_kb: String(a?.empty_master ?? 0), failure_reason: a?.failure_reason || '', sheet_link: linkFor(a), master_link: kbLink(a),
      pending_link: pendingLink, app_link: a ? `${baseUrl()}/#/a/${a.id}` : baseUrl(), sender_name: r.senderName,
      date: new Date().toLocaleDateString('en-GB', { timeZone: getSetting('timeZone', 'Asia/Kolkata') }),
      questions_list: waiting.slice(0, 60).map((q) => `• ${rowLabel(q)} — ${q.text.replace(/\s+/g, ' ').slice(0, 300)} _(${statusLabel(q.status)})_`).join('\n') + (waiting.length > 60 ? `\n…and ${waiting.length - 60} more` : ''),
      applied_list: applied.map((x) => `• ${x.text.replace(/\s+/g, ' ').slice(0, 200)} → ${x.answer.replace(/\s+/g, ' ').slice(0, 300)}`).join('\n')
    },
    html: {
      questions_table: waiting.length ? `<table width="100%" cellpadding="0" cellspacing="0" border="0" style="font-size:14px;border-collapse:collapse;margin:0 0 16px;">${tableRows}</table>${waiting.length > 200 ? `<p>…and ${waiting.length - 200} more.</p>` : ''}` : '',
      applied_list: applied.length ? `<table width="100%" cellpadding="0" cellspacing="0" border="0" style="font-size:14px;border-collapse:collapse;">${applied.map((x) => `<tr><td style="padding:8px 10px;border-top:1px solid #e5e7eb;vertical-align:top;width:45%;">${esc(x.text)}</td><td style="padding:8px 10px;border-top:1px solid #e5e7eb;white-space:pre-wrap;">${esc(x.answer)}</td></tr>`).join('')}</table>` : '',
      client_sheet_button: a ? button(linkFor(a), a.kind === 'sheet' ? 'Open Client Sheet' : a.kind === 'gdoc' ? 'Open Client Doc' : 'Open in AssessmentFlow') : '',
      master_sheet_button: button(kbLink(a), 'Open Master Sheet', '#4b5563'),
      pending_button: button(pendingLink, 'Open Pending answers', '#0f766e'),
      regards: r.senderName ? `<p style="margin-top:30px;">Regards,<br><strong>${esc(r.senderName)}</strong></p>` : ''
    }
  }
}

const fill = (tpl, values, escFn = (x) => x) => String(tpl || '').replace(/\{\{\s*(\w+)\s*\}\}/g, (m, k) => (k in values ? escFn(values[k]) : m))
const BLOCKS = /\{\{\s*(questions_table|applied_list|client_sheet_button|master_sheet_button|pending_button|regards)\s*\}\}/g

/** Renders one event for both channels. tpl overrides the saved template (used by the editor's preview). */
export function render(event, a, { tpl, applied, list } = {}) {
  const T = tpl || templates()[event]
  if (event === 'done' && a?.id && !applied?.length) applied = db.prepare("SELECT text, answer FROM questions WHERE assessment_id = ? AND status = 'manual' ORDER BY row, id").all(a.id).map((q) => ({ text: q.text, answer: q.answer || '' }))
  const v = variables(a, { applied, list })
  // Email: plain text with **bold**, blank lines between paragraphs, and block placeholders (tables, buttons).
  const blocks = String(T.email?.body || '').replace(/\r/g, '').split(/\n{2,}/).map((para) => {
    const onlyBlocks = para.replace(BLOCKS, '').trim() === ''
    let h = esc(para).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\n/g, '<br>')
    h = fill(h, v.html)
    h = fill(h, v.text, esc)
    return onlyBlocks ? `<div style="margin:20px 0;">${h}</div>` : `<p>${h}</p>`
  }).join('\n')
  return {
    subject: fill(T.email?.subject || '', v.text).replace(/\s+/g, ' ').trim(),
    html: card(blocks.replace(/^<p>/, '<p style="margin-top:0;">')),
    slack: fill(T.slack?.text || '', v.text, slackEsc)
  }
}

// ---------- sending and the log ----------
function logStart(onceKey, a, event, channel, recipientsText, subject, payload, test) {
  if (onceKey) {
    const ins = db.prepare("INSERT OR IGNORE INTO messages (once_key, assessment_id, event, channel, recipients, subject, status, payload, test, at) VALUES (?, ?, ?, ?, ?, ?, 'sending', ?, ?, ?)")
      .run(onceKey, a?.id ?? null, event, channel, recipientsText, subject, JSON.stringify(payload), test ? 1 : 0, now())
    if (ins.changes) return Number(ins.lastInsertRowid)
    // Already there: only a failed automatic message may go again.
    const old = db.prepare('SELECT id, status FROM messages WHERE once_key = ?').get(onceKey)
    if (old.status !== 'failed') return null
    db.prepare("UPDATE messages SET status = 'sending', error = NULL, payload = ?, recipients = ?, subject = ?, at = ? WHERE id = ?").run(JSON.stringify(payload), recipientsText, subject, now(), old.id)
    return old.id
  }
  return Number(db.prepare("INSERT INTO messages (assessment_id, event, channel, recipients, subject, status, payload, test, at) VALUES (?, ?, ?, ?, ?, 'sending', ?, ?, ?)")
    .run(a?.id ?? null, event, channel, recipientsText, subject, JSON.stringify(payload), test ? 1 : 0, now()).lastInsertRowid)
}
async function sendPayload(id, channel, payload) {
  try {
    await run(channel === 'email' ? ACT.sendEmail : ACT.sendSlack, payload)
    db.prepare("UPDATE messages SET status = 'sent', at = ? WHERE id = ?").run(now(), id)
    return { id, channel, sent: true }
  } catch (e) {
    db.prepare("UPDATE messages SET status = 'failed', error = ?, at = ? WHERE id = ?").run(e.userMessage || 'Send failed', now(), id)
    return { id, channel, sent: false, error: e.userMessage }
  }
}
export const emailPayload = (msg, to, r) => ({
  to: to.join(','), subject: msg.subject, messageBody: msg.html,
  ...(r.cc?.length ? { cc: r.cc.join(',') } : {}), ...(r.replyTo ? { replyTo: r.replyTo } : {}), ...(r.senderName ? { fromName: r.senderName } : {})
})
export const slackPayload = (msg, channels, r) => ({
  destination: { messageto: 'channel', channel_id: channels.map((c) => c.value) },
  markdown_content: msg.slack,
  ...((r.botName || r.senderName) ? { bot_details: { bot_name: r.botName || r.senderName } } : {})
})

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: getSetting('timeZone', 'Asia/Kolkata') }).format(new Date())
const hhmm = () => new Intl.DateTimeFormat('en-GB', { timeZone: getSetting('timeZone', 'Asia/Kolkata'), hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date())

/**
 * Sends one event. Automatic sends (once=true) go out once per assessment, event and channel; "Send again" passes
 * once=false. channels limits the channels (else the on/off rules decide). Returns one result per channel.
 */
export async function sendEvent(a, event, { once = true, channels = null, applied, list, test = false, testTo = null, tpl } = {}) {
  if (!EVENTS[event]) throw new UserError('Unknown event.')
  const rule = rules()[event]
  const r = recipients()
  const msg = render(event, a, { applied, list, tpl })
  const out = []
  const want = channels || ['email', 'slack'].filter((c) => rule[c])
  const extra = a?.extra_emails ? JSON.parse(a.extra_emails) : []
  const key = (ch) => (once && !test ? `${a?.id ?? 'all'}:${event}:${ch}${event === 'digest' ? ':' + today() : ''}` : null)
  if (want.includes('email')) {
    const to = test ? [testTo].filter(Boolean) : [...new Set([...r.emailTo, ...extra])]
    if (!getConnection('gmail')) out.push({ channel: 'email', sent: false, skipped: 'Gmail is not connected.' })
    else if (!to.length) out.push({ channel: 'email', sent: false, skipped: 'No email recipients.' })
    else {
      const p = emailPayload(msg, to, test ? { ...r, cc: [] } : r)
      const id = logStart(key('email'), a, event, 'email', to.join(', '), msg.subject, p, test)
      out.push(id ? await sendPayload(id, 'email', p) : { channel: 'email', sent: false, skipped: 'Already sent.' })
    }
  }
  if (want.includes('slack')) {
    const chans = test ? [testTo].filter(Boolean) : r.slackChannels
    if (!getConnection('slack')) out.push({ channel: 'slack', sent: false, skipped: 'Slack is not connected.' })
    else if (!chans.length) out.push({ channel: 'slack', sent: false, skipped: 'No Slack channel.' })
    else {
      const p = slackPayload(msg, chans, r)
      const id = logStart(key('slack'), a, event, 'slack', chans.map((c) => c.label || c.value).join(', '), null, p, test)
      out.push(id ? await sendPayload(id, 'slack', p) : { channel: 'slack', sent: false, skipped: 'Already sent.' })
    }
  }
  return out
}
/** Automatic notification for an event (respects the on/off rules; once per assessment). */
export const notifyEvent = (a, event, opts = {}) => (a ? sendEvent(a, event, opts) : Promise.resolve([]))

export async function retryMessage(id) {
  const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(Number(id))
  if (!m) throw new UserError('That message is not in the log.')
  if (m.status !== 'failed') throw new UserError('Only a failed message can be retried.')
  db.prepare("UPDATE messages SET status = 'sending', error = NULL WHERE id = ?").run(m.id)
  return sendPayload(m.id, m.channel, JSON.parse(m.payload))
}
export const messageLog = ({ assessmentId, limit = 200 } = {}) => (assessmentId
  ? db.prepare('SELECT id, assessment_id, event, channel, recipients, subject, status, error, test, at FROM messages WHERE assessment_id = ? ORDER BY id DESC').all(Number(assessmentId))
  : db.prepare('SELECT m.id, m.assessment_id, m.event, m.channel, m.recipients, m.subject, m.status, m.error, m.test, m.at, a.client_name FROM messages m LEFT JOIN assessments a ON a.id = m.assessment_id ORDER BY m.id DESC LIMIT ?').all(limit))

// ---------- daily summary ----------
export async function digestTick() {
  const rule = rules().digest
  if (!rule.email && !rule.slack) return
  if (hhmm() < recipients().digestTime) return
  const list = waitingList(null)
  if (!list.length) return
  await sendEvent(null, 'digest', { list })
}
export function startDigest() {
  setInterval(() => digestTick().catch((e) => console.error('[digest]', e?.message)), 60_000).unref()
}

// ---------- settings writers ----------
export function saveRules(x) {
  const cur = getSetting('notifyRules', {})
  for (const [k, v] of Object.entries(x || {})) if (EVENTS[k]) cur[k] = { email: !!v.email, slack: !!v.slack }
  setSetting('notifyRules', cur)
}
export function saveTemplate(event, channel, value) {
  if (!EVENTS[event] || !['email', 'slack'].includes(channel)) throw new UserError('Unknown template.')
  const all = getSetting('templates', {})
  all[event] = all[event] || {}
  if (value == null) delete all[event][channel]
  else if (channel === 'email') {
    const subject = String(value.subject || '').trim(), body = String(value.body || '').trim()
    if (!subject || !body) throw new UserError('The email needs a subject and a message.')
    all[event].email = { subject: subject.slice(0, 300), body: body.slice(0, 20000) }
  } else {
    const text = String(value.text || '').trim()
    if (!text) throw new UserError('The Slack message is empty.')
    all[event].slack = { text: text.slice(0, 20000) }
  }
  setSetting('templates', all)
}

// ---------- tracker ----------
/** dd/mm/yyyy HH:mm in the team's time zone, as the tracker already writes it. */
export function trackerTime(iso, timeZone = getSetting('timeZone', 'Asia/Kolkata')) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone, day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(iso)).map((x) => [x.type, x.value]))
  return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}`
}

/** Mirrors Status, Processed At and the counts back to the tracker row the assessment came from. */
export async function mirrorTracker(a) {
  if (!a || a.source !== 'tracker' || !a.tracker_row) return
  const t = getSetting('tracker', null)
  if (!t) return
  const values = {
    Status: a.status,
    'Processed At': a.processed_at ? trackerTime(a.processed_at) : '',
    'Total Questions': String(a.total ?? 0),
    Answered: String((a.answered ?? 0) + (a.manual ?? 0)),
    'Not Found': String((a.not_found ?? 0) + (a.empty_master ?? 0))
  }
  const cols = Object.keys(values).filter((k) => values[k] !== '')
  try {
    await run(ACT.updateRow, {
      spreadsheet_Id: t.spreadsheetId, grid_Id: String(t.gid), record: a.tracker_row, column_key: true,
      column_selected: cols, column_name: Object.fromEntries(cols.map((k) => [k, values[k]]))
    })
  } catch (e) {
    console.error('[tracker] mirror failed for assessment', a.id, e.userMessage)
  }
}
