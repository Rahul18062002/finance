// Notifications (Gmail + Slack, each kind once per assessment) and the tracker mirror.
import { db, now, getSetting } from './db.js'
import { ACT, run, getConnection } from './viasocket.js'
import { sheetUrl } from './sheets.js'

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const slackEsc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function unansweredList(a) {
  return db.prepare("SELECT row, text, status FROM questions WHERE assessment_id = ? AND status IN ('not_found','empty_master') ORDER BY row").all(a.id)
}

const button = (href, label) =>
  `<a href="${esc(href)}" style="display:inline-block;background:#1a73e8;color:#ffffff;text-decoration:none;font-weight:600;padding:11px 20px;border-radius:6px;margin:4px 8px 4px 0">${esc(label)}</a>`

function card(inner) {
  return `<!DOCTYPE html><html><body style="margin:0;padding:24px;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#202124">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:10px;border:1px solid #e3e5e8">
<tr><td style="padding:28px 32px;font-size:15px;line-height:1.55">${inner}</td></tr></table></td></tr></table></body></html>`
}

export function buildMessages(a, kind, { masterUrl, senderName }) {
  const clientUrl = sheetUrl(a.spreadsheet_id, a.sheet_gid)
  const sign = senderName ? `<p style="margin:24px 0 0">Regards,<br>${esc(senderName)}</p>` : ''
  if (kind === 'all') {
    const text = `Hi Team, all questions received from ${a.client_name} have been answered from the master knowledge base. No manual action is required. Sheet: ${clientUrl}`
    return {
      subject: `All questions answered — ${a.client_name}`,
      html: card(`<p style="margin:0 0 14px">Hi Team,</p>
<p style="margin:0 0 20px">All questions received from <strong>${esc(a.client_name)}</strong> have been answered from the master knowledge base. No manual action is required.</p>
<p style="margin:0">${button(clientUrl, 'Open Google Sheet')}</p>${sign}`),
      slack: `Hi Team, all questions received from *${slackEsc(a.client_name)}* have been answered from the master knowledge base. No manual action is required. Sheet: <${clientUrl}|Open Google Sheet>`,
      text
    }
  }
  const list = unansweredList(a)
  const label = (s) => (s === 'empty_master' ? 'Empty in master' : 'Not Found')
  const rowsHtml = list.map((q) => `<tr><td style="padding:8px 10px;border-top:1px solid #eceef1;white-space:nowrap;vertical-align:top;color:#5f6368">Row ${q.row}</td><td style="padding:8px 10px;border-top:1px solid #eceef1">${esc(q.text)}</td><td style="padding:8px 10px;border-top:1px solid #eceef1;white-space:nowrap;vertical-align:top"><span style="background:${q.status === 'empty_master' ? '#fff4e5' : '#fdecea'};color:${q.status === 'empty_master' ? '#8a5300' : '#a50e0e'};padding:2px 8px;border-radius:10px;font-size:12px">${label(q.status)}</span></td></tr>`).join('')
  const buttons = button(clientUrl, 'Open Client Sheet') + (masterUrl ? button(masterUrl, 'Open Master Sheet') : '')
  const slackLines = list.map((q) => `• Row ${q.row} — ${slackEsc(q.text.replace(/\s+/g, ' ').slice(0, 300))} _(${label(q.status)})_`).join('\n')
  return {
    subject: `Manual answers needed — ${a.client_name} (${list.length})`,
    html: card(`<p style="margin:0 0 14px">Hi Team,</p>
<p style="margin:0 0 16px">${list.length} question${list.length === 1 ? '' : 's'} from <strong>${esc(a.client_name)}</strong> could not be answered from the master knowledge base and need${list.length === 1 ? 's' : ''} a manual answer:</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size:14px;border-collapse:collapse;margin:0 0 20px">${rowsHtml}</table>
<p style="margin:0">${buttons}</p>${sign}`),
    slack: `Hi Team, ${list.length} question${list.length === 1 ? '' : 's'} from *${slackEsc(a.client_name)}* need${list.length === 1 ? 's' : ''} a manual answer:\n${slackLines}\n<${clientUrl}|Open Client Sheet>${masterUrl ? ` · <${masterUrl}|Open Master Sheet>` : ''}`
  }
}

/** Claims the send in the DB first, so a retry or a second click never sends twice. Failed sends can be retried. */
function claim(key, a, kind, channel) {
  const ins = db.prepare("INSERT OR IGNORE INTO notifications (key, assessment_id, kind, channel, status, at) VALUES (?, ?, ?, ?, 'sending', ?)").run(key, a.id, kind, channel, now())
  if (ins.changes) return true
  const re = db.prepare("UPDATE notifications SET status = 'sending', error = NULL, at = ? WHERE key = ? AND status = 'failed'").run(now(), key)
  return re.changes > 0
}

export async function notifyOnce(a, kind) {
  const n = getSetting('notifications', {})
  const master = getSetting('master', null)
  const msg = buildMessages(a, kind, { masterUrl: master?.url, senderName: n.senderName })
  const results = []
  if (n.emailTo?.length && getConnection('gmail')) {
    const key = `${a.id}:${kind}:email`
    if (claim(key, a, kind, 'email')) {
      try {
        await run(ACT.sendEmail, { to: n.emailTo.join(','), subject: msg.subject, messageBody: msg.html, ...(n.senderName ? { fromName: n.senderName } : {}) })
        db.prepare("UPDATE notifications SET status = 'sent', at = ? WHERE key = ?").run(now(), key)
        results.push({ channel: 'email', sent: true })
      } catch (e) {
        db.prepare("UPDATE notifications SET status = 'failed', error = ? WHERE key = ?").run(e.userMessage || 'Send failed', key)
        results.push({ channel: 'email', sent: false, error: e.userMessage })
      }
    }
  }
  if (n.slackChannel?.value && getConnection('slack')) {
    const key = `${a.id}:${kind}:slack`
    if (claim(key, a, kind, 'slack')) {
      try {
        await run(ACT.sendSlack, {
          destination: { messageto: 'channel', channel_id: [n.slackChannel.value] },
          markdown_content: msg.slack,
          ...(n.senderName ? { bot_details: { bot_name: n.senderName } } : {})
        })
        db.prepare("UPDATE notifications SET status = 'sent', at = ? WHERE key = ?").run(now(), key)
        results.push({ channel: 'slack', sent: true })
      } catch (e) {
        db.prepare("UPDATE notifications SET status = 'failed', error = ? WHERE key = ?").run(e.userMessage || 'Send failed', key)
        results.push({ channel: 'slack', sent: false, error: e.userMessage })
      }
    }
  }
  return results
}

/** Mirrors Status, Processed At and the counts back to the tracker row the assessment came from. */
export async function mirrorTracker(a) {
  if (!a || a.source !== 'tracker' || !a.tracker_row) return
  const t = getSetting('tracker', null)
  if (!t) return
  const values = {
    Status: a.status,
    'Processed At': a.processed_at ? new Date(a.processed_at).toISOString().replace('T', ' ').slice(0, 19) + ' UTC' : '',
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
