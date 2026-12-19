// Notifications (Gmail + Slack, each kind once per assessment) and the tracker mirror.
import { db, now, getSetting } from './db.js'
import { ACT, run, getConnection } from './viasocket.js'
import { sheetUrl } from './sheets.js'

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const slackEsc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function unansweredList(a) {
  return db.prepare("SELECT row, text, status FROM questions WHERE assessment_id = ? AND status IN ('not_found','empty_master') ORDER BY row").all(a.id)
}

// Same layout as the team's existing emails: grey page, white card, blue "Open" buttons.
const button = (href, label, color = '#2563eb') =>
  `<a href="${esc(href)}" style="background:${color};color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:6px;display:inline-block;font-weight:bold;margin-right:15px;margin-bottom:10px;">${esc(label)}</a>`

function card(inner) {
  return `<!DOCTYPE html>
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
}

const regards = (senderName) => senderName ? `<p style="margin-top:30px;">Regards,<br><strong>${esc(senderName)}</strong></p>` : ''
export const statusLabel = (s) => (s === 'empty_master' ? 'Empty in master' : 'Not Found')

export function buildMessages(a, kind, { masterUrl, senderName }) {
  const clientUrl = sheetUrl(a.spreadsheet_id, a.sheet_gid)
  if (kind === 'all') {
    return {
      subject: `All questions answered — ${a.client_name}`,
      html: card(`<p style="margin-top:0;">Hi Legal Team,</p>
<p>This is to inform you that <strong>all questions</strong> received from <strong>${esc(a.client_name)}</strong> have been successfully answered using the existing entries in the master knowledge base.</p>
<p>No manual action is required. The automation can proceed using the available knowledge base responses.</p>
<div style="margin:30px 0;">${button(clientUrl, 'Open Google Sheet')}</div>
${regards(senderName)}`),
      slack: `Hi Team,\nThis is to inform you that all questions received from ${slackEsc(a.client_name)} have been successfully answered using the existing entries in the master knowledge base.\nNo manual action is required. The automation can proceed using the available knowledge base responses.\nGoogle Sheet:\n${clientUrl}`
    }
  }
  const list = unansweredList(a)
  const rowsHtml = list.map((q) => `<tr><td style="padding:8px 10px;border-top:1px solid #e5e7eb;white-space:nowrap;vertical-align:top;color:#6b7280;">Row ${q.row}</td><td style="padding:8px 10px;border-top:1px solid #e5e7eb;white-space:pre-wrap;">${esc(q.text)}</td><td style="padding:8px 10px;border-top:1px solid #e5e7eb;white-space:nowrap;vertical-align:top;"><span style="background:${q.status === 'empty_master' ? '#fff4e5' : '#fdecea'};color:${q.status === 'empty_master' ? '#8a5300' : '#a50e0e'};padding:2px 8px;border-radius:10px;font-size:12px;">${statusLabel(q.status)}</span></td></tr>`).join('')
  const slackLines = list.map((q) => `• Row ${q.row} — ${slackEsc(q.text.replace(/\s+/g, ' ').slice(0, 300))} _(${statusLabel(q.status)})_`).join('\n')
  return {
    subject: `Manual answers needed — ${a.client_name} (${list.length})`,
    html: card(`<p style="margin-top:0;">Hi Team,</p>
<p>We received the following questions from <strong>${esc(a.client_name)}</strong>, but they could not be matched with any existing entries in the master knowledge base and require manual answers.</p>
<table width="100%" cellpadding="0" cellspacing="0" border="0" style="font-size:14px;border-collapse:collapse;margin:0 0 16px;">${rowsHtml}</table>
<p>Please add the appropriate answers directly in the sheet for the corresponding rows.</p>
<div style="margin:25px 0;">${button(clientUrl, 'Open Client Sheet')}${masterUrl ? button(masterUrl, 'Open Master Sheet', '#4b5563') : ''}</div>
${regards(senderName)}`),
    slack: `Hi Team,\nWe received questions from *${slackEsc(a.client_name)}* that couldn't be matched with any entry in the master knowledge base and need manual answers.\n${slackLines}\nPlease add the answers directly in the sheet for the corresponding rows.\n*Client Sheet:* ${clientUrl}${masterUrl ? `\n*Master Sheet:* ${masterUrl}` : ''}`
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
