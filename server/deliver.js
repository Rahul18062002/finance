// Where answers go for inputs that are not a Google Sheet: a new tab in the Google Doc, a reply to the email
// thread (with the filled file), or a reply in the Slack thread. Sheets and files need nothing here: sheet cells
// are written per batch, and files are built when downloaded.
import crypto from 'node:crypto'
import { db, now, getSetting } from './db.js'
import { ACT, run, getConnection } from './viasocket.js'
import { trackerTime } from './notify.js'

const SECRET = crypto.createHash('sha256').update(String(process.env.APP_SECRET || process.env.VIASOCKET_EMBED_SECRET || 'assessmentflow')).digest()
/** A signed link to an assessment's answer file, so Gmail can fetch it as an attachment without signing in. */
export const fileSig = (id) => crypto.createHmac('sha256', SECRET).update(`file:${id}`).digest('hex').slice(0, 32)
export const checkFileSig = (id, sig) => {
  const want = fileSig(id)
  return typeof sig === 'string' && sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want))
}
export const fileLink = (a) => `${getSetting('baseUrl', '')}/f/${a.id}/${fileSig(a.id)}`

const log = (a, channel, recipients, subject, status, error, payload) =>
  db.prepare('INSERT INTO messages (assessment_id, event, channel, recipients, subject, status, error, payload, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(a.id, 'reply', channel, recipients, subject, status, error || null, JSON.stringify(payload), now())

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const answered = (qs) => qs.filter((q) => ['answered', 'manual'].includes(q.status) && q.answer)
const waiting = (qs) => qs.filter((q) => ['not_found', 'empty_master'].includes(q.status))

/** phase: 'auto' after processing, 'manual' after answers were applied from Pending answers (applied = those). */
export async function deliver(a, phase, applied = []) {
  if (!['gdoc', 'email', 'slack'].includes(a.kind)) return null
  const meta = JSON.parse(a.meta || '{}')
  const qs = db.prepare('SELECT * FROM questions WHERE assessment_id = ? ORDER BY row, id').all(a.id)
  if (phase === 'manual' && !applied.length) return null

  if (a.kind === 'gdoc') {
    if (!getConnection('google-docs')) return null
    const md = ['# Answers', '', `Prepared by AssessmentFlow on ${trackerTime(now())}.`, '']
    qs.forEach((q, i) => {
      md.push(`**${i + 1}. ${q.text.replace(/\s+/g, ' ')}**`, '')
      md.push(q.answer || q.existing_answer || '_Not answered yet._', '')
    })
    const title = phase === 'auto' ? 'AssessmentFlow answers' : `AssessmentFlow answers (updated ${trackerTime(now())})`
    const payload = { document_id: meta.documentId, tab_title: title, markdown_content: md.join('\n') }
    try { await run(ACT.docTab, payload); log(a, 'gdoc', meta.documentId, title, 'sent', null, { ...payload, markdown_content: '[answers]' }) } catch (e) { log(a, 'gdoc', meta.documentId, title, 'failed', e.userMessage, {}); throw e }
    return { ok: true }
  }

  if (a.kind === 'email') {
    if (!getConnection('gmail') || !meta.threadId) return null
    const sender = getSetting('notifications', {}).senderName || ''
    const list = phase === 'auto' ? answered(qs) : applied
    const rest = waiting(qs).length
    const rows = list.map((q) => `<tr><td style="padding:8px 10px;border-top:1px solid #e5e7eb;vertical-align:top;width:45%;">${esc(q.text)}</td><td style="padding:8px 10px;border-top:1px solid #e5e7eb;white-space:pre-wrap;">${esc(q.answer)}</td></tr>`).join('')
    const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;color:#374151;line-height:1.6">
<p>Hello,</p>
<p>${phase === 'auto' ? `Thank you for your questionnaire. We have answered <strong>${list.length}</strong> of ${qs.length} questions; the filled file is attached.` : `Here ${list.length === 1 ? 'is one more answer' : `are ${list.length} more answers`} to your questionnaire; the updated file is attached.`}${rest ? ` Our team is preparing the remaining ${rest}.` : ''}</p>
${rows && !a.upload_id ? `<table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:14px">${rows}</table>` : ''}
${sender ? `<p>Regards,<br><strong>${esc(sender)}</strong></p>` : ''}</div>`
    const payload = { threadId: meta.threadId, replyMode: 'sender', messageType: 'html', htmlBody: html, attachments: fileLink(a), ...(sender ? { fromName: sender } : {}) }
    try { await run(ACT.replyEmail, payload); log(a, 'email', meta.from || '', 'Reply with answers', 'sent', null, payload) } catch (e) { log(a, 'email', meta.from || '', 'Reply with answers', 'failed', e.userMessage, payload); throw e }
    return { ok: true }
  }

  if (a.kind === 'slack') {
    if (!getConnection('slack') || !meta.channel || !meta.ts) return null
    const list = phase === 'auto' ? answered(qs) : applied
    const miss = phase === 'auto' ? waiting(qs) : []
    const parts = list.map((q) => (qs.length > 1 ? `*Q:* ${q.text.replace(/\s+/g, ' ')}\n*A:* ${q.answer}` : q.answer))
    for (const q of miss) parts.push(`${qs.length > 1 ? `*Q:* ${q.text.replace(/\s+/g, ' ')}\n` : ''}_I couldn't find this in the knowledge base yet. The team has been asked and I'll reply here once it's answered._`)
    if (!parts.length) return null
    const bot = getSetting('notifications', {}).botName || getSetting('notifications', {}).senderName
    const payload = { destination: { messageto: 'thread', thread_channel_id: meta.channel, thread_ts: meta.ts }, markdown_content: parts.join('\n\n'), ...(bot ? { bot_details: { bot_name: bot } } : {}) }
    try { await run(ACT.sendSlack, payload); log(a, 'slack', meta.channel, 'Thread reply', 'sent', null, payload) } catch (e) { log(a, 'slack', meta.channel, 'Thread reply', 'failed', e.userMessage, payload); throw e }
    return { ok: true }
  }
  return null
}
