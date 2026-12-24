import { connect, loadConnectScript } from '/vendor/viasocket-browser.js'

const $view = document.getElementById('view')
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content }
const fmt = (iso) => iso ? new Date(iso).toLocaleString(undefined, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`
const STATUS = { answered: 'Answered', manual: 'Answered by reviewer', not_found: 'Not Found', empty_master: 'Empty in knowledge base', skipped_existing: 'Already answered', pending: 'Waiting' }
const KIND = { sheet: 'Google Sheet', xlsx: 'Excel file', csv: 'CSV file', docx: 'Word file', pdf: 'PDF', paste: 'Pasted list', gdoc: 'Google Doc', email: 'Email', slack: 'Slack' }
const chip = (status) => `<span class="chip s-${esc(status).replace(' ', '-')}">${esc(status)}</span>`
const qchip = (s) => `<span class="chip q-${s}">${STATUS[s] || s}</span>`
const sw = (name, on, extra = '') => `<label class="switch"><input type="checkbox" name="${esc(name)}" ${on ? 'checked' : ''} ${extra}><i></i></label>`

let page = 0 // counts page changes
async function api(path, opts = {}) {
  const from = page
  const res = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }, body: opts.body ? JSON.stringify(opts.body) : undefined })
  if (res.status === 401) { location.href = '/login'; throw new Error('Please sign in.') }
  const data = await res.json().catch(() => ({}))
  // The reader moved on: a page that was still loading must not draw into the new one. Saves always carry on.
  if (from !== page && !opts.method) return new Promise(() => {})
  if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.')
  return data
}
function toast(msg, bad = false) {
  const t = document.getElementById('toast'); t.textContent = msg; t.className = 'show' + (bad ? ' bad' : '')
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.className = ''), bad ? 6000 : 3200)
}
async function busy(btn, fn) {
  const label = btn.innerHTML; btn.disabled = true; btn.innerHTML = `<span class="spinner"></span> ${label}`
  try { return await fn() } catch (e) { toast(e.message, true) } finally { if (btn.isConnected) { btn.disabled = false; btn.innerHTML = label } }
}
function confirmDialog(title, body, yes = 'Confirm', danger = false) {
  return new Promise((resolve) => {
    const d = h(`<dialog><h2>${esc(title)}</h2><p>${body}</p><div class="row" style="justify-content:flex-end;margin-top:16px"><button value="no">Cancel</button><button value="yes" class="${danger ? 'danger' : 'primary'}">${esc(yes)}</button></div></dialog>`).firstChild
    document.body.append(d)
    d.querySelectorAll('button').forEach((b) => (b.onclick = () => { d.close(); d.remove(); resolve(b.value === 'yes') }))
    d.addEventListener('cancel', () => { d.remove(); resolve(false) })
    d.showModal()
  })
}
/** A wide dialog whose body is built by fill(el, close). Resolves with what close() was given. */
function modal(title, fill) {
  return new Promise((resolve) => {
    const d = h(`<dialog class="wide"><div class="row between"><h2>${esc(title)}</h2><button class="ghost x" aria-label="Close">✕</button></div><div class="body"></div></dialog>`).firstChild
    document.body.append(d)
    const close = (v) => { d.close(); d.remove(); resolve(v) }
    // data-saving: a write is running, so its result must not be hidden.
    d.querySelector('.x').onclick = () => { if (!d.dataset.saving) close(null) }
    d.addEventListener('cancel', (e) => { e.preventDefault(); if (!d.dataset.saving) close(null) })
    fill(d.querySelector('.body'), close)
    d.showModal()
  })
}
const pageHead = (title, sub = '', actions = '', crumb = '') => `<div class="pagehead"><div>${crumb ? `<div class="crumb">${crumb}</div>` : ''}<h1>${title}</h1>${sub ? `<div class="sub">${sub}</div>` : ''}</div><div class="actions">${actions}</div></div>`
const loading = () => `<div class="panel"><div class="pb"><div class="skeleton" style="width:40%"></div><div class="skeleton"></div><div class="skeleton" style="width:75%"></div></div></div>`
const kbSelect = (kbs, selected, name = 'kbId') => kbs.length > 1 ? `<label>Knowledge base <select name="${name}">${kbs.map((k) => `<option value="${k.id}" ${String(selected || (k.isDefault ? k.id : '')) === String(k.id) ? 'selected' : ''}>${esc(k.name)}${k.isDefault ? ' (default)' : ''}</option>`).join('')}</select></label>` : ''

/** A searchable picker filled from the org's real data (viaSocket listOptions, through our server). */
function picker(el, kind, { placeholder = 'Search…', extra = () => ({}), onPick, initial, keep = true } = {}) {
  el.classList.add('picker')
  el.innerHTML = `<input type="text" placeholder="${esc(placeholder)}" autocomplete="off" value="${esc(initial?.label || '')}"><div class="menu" hidden></div>`
  const input = el.querySelector('input'), menu = el.querySelector('.menu')
  let paginate = null, timer, seq = 0
  const load = async (more = false) => {
    const my = ++seq
    if (!more) { paginate = null; menu.innerHTML = '<div class="note"><span class="spinner"></span> Loading…</div>' }
    menu.hidden = false
    try {
      const q = new URLSearchParams({ search: input.value.trim(), ...extra() })
      if (more && paginate != null) q.set('paginate', JSON.stringify(paginate))
      const r = await api(`/api/pickers/${kind}?${q}`)
      if (my !== seq) return
      if (!more) menu.innerHTML = ''
      menu.querySelector('.more')?.remove()
      if (!r.options.length && !more) menu.innerHTML = `<div class="note">${esc(r.message || 'Nothing found.')}</div>`
      for (const o of r.options) {
        const b = document.createElement('button'); b.type = 'button'; b.textContent = o.label
        b.onclick = () => { input.value = keep ? o.label : ''; menu.hidden = true; onPick(o) }
        menu.append(b)
      }
      if (r.hasMore) { paginate = r.paginate; const m = document.createElement('button'); m.type = 'button'; m.className = 'more'; m.textContent = 'Load more…'; m.onclick = () => load(true); menu.append(m) }
    } catch (e) { if (my === seq) menu.innerHTML = `<div class="note error">${esc(e.message)}</div>` }
  }
  input.onfocus = () => load()
  input.oninput = () => { clearTimeout(timer); timer = setTimeout(() => load(), 300) }
  document.addEventListener('click', (e) => { if (!el.contains(e.target)) menu.hidden = true })
}
/** Several Slack channels: a picker plus removable pills. */
function multiChannel(el, initial = [], onChange = () => {}) {
  let list = [...initial]
  el.innerHTML = '<div class="pick"></div><div class="row pills" style="margin-top:8px"></div>'
  const draw = () => {
    const p = el.querySelector('.pills')
    p.innerHTML = list.length ? list.map((c, i) => `<span class="pill">#${esc(c.label || c.value)}<button type="button" data-i="${i}" aria-label="Remove">×</button></span>`).join('') : '<span class="small muted">No channel yet.</span>'
    p.querySelectorAll('button').forEach((b) => (b.onclick = () => { list.splice(Number(b.dataset.i), 1); draw(); onChange(list) }))
  }
  picker(el.querySelector('.pick'), 'slackChannel', { placeholder: 'Add a channel…', keep: false, onPick: (o) => { if (!list.some((c) => c.value === o.value)) list.push({ value: o.value, label: o.label }); draw(); onChange(list) } })
  draw()
  return () => list
}

// ---------------- shell ----------------
let lastState = null
async function refreshSide(state) {
  const s = state || await api('/api/state').catch(() => null)
  if (!s) return
  lastState = s
  document.getElementById('sideConn').innerHTML = `<h4>Connections</h4>${s.connections.map((c) => `<a class="conn" href="#/settings" style="color:inherit;text-decoration:none"><img src="${esc(c.logo)}" alt="">${esc(c.name)}<span class="dot ${c.expired ? 'warn' : c.connected ? 'on' : ''}" title="${c.expired ? 'Expired' : c.connected ? 'Connected' : c.optional ? 'Optional' : 'Not connected'}"></span></a>`).join('')}`
  const b = document.getElementById('pendingBadge')
  b.hidden = !s.pending; b.textContent = s.pending
  return s
}
const routes = [
  [/^#?\/?$/, dashboard, 'dash'], [/^#\/new$/, newAssessment, 'new'], [/^#\/ask$/, askView, 'ask'], [/^#\/pending$/, pendingView, 'pending'],
  [/^#\/kb$/, kbView, 'kb'], [/^#\/kb\/(\d+)$/, kbView, 'kb'], [/^#\/notifications$/, notifyView, 'notify'], [/^#\/settings$/, settingsView, 'settings'], [/^#\/a\/(\d+)$/, assessmentView, 'dash']
]
let cleanup = null
const query = () => new URLSearchParams((location.hash.split('?')[1]) || '')
async function route() {
  page++
  if (cleanup) { cleanup(); cleanup = null }
  document.querySelectorAll('dialog').forEach((d) => { if (d.open) d.close(); d.remove() })
  const hash = (location.hash || '#/').split('?')[0]
  for (const [re, fn, nav] of routes) {
    const m = hash.match(re)
    if (!m) continue
    document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('on', a.dataset.nav === nav))
    $view.innerHTML = loading()
    try { await fn(...m.slice(1)) } catch (e) { $view.innerHTML = `<div class="notice bad">${esc(e.message)}</div>` }
    window.scrollTo(0, 0)
    return
  }
  location.hash = '#/'
}
window.addEventListener('hashchange', route)
const needsSetup = (s) => !s.connections.find((c) => c.app === 'google-sheets')?.connected || !s.kbs.length

// ---------------- overview ----------------
async function dashboard() {
  const [s, d] = await Promise.all([api('/api/state'), api('/api/dashboard')])
  refreshSide(s)
  if (needsSetup(s)) return welcome(s)
  const running = d.assessments.filter((a) => ['New', 'In Progress'].includes(a.status)).length
  $view.innerHTML = pageHead('Overview', 'Questionnaires answered from your knowledge base.', '<a class="btn" href="#/ask">Ask a question</a><a class="btn primary" href="#/new">+ New assessment</a>')
  $view.append(h(`<div class="kpis">
    <div class="kpi"><div class="l">Assessments</div><div class="v">${d.assessments.length}${running ? `<small>${running} running</small>` : ''}</div></div>
    <div class="kpi"><div class="l">Questions handled</div><div class="v">${d.totals.base.toLocaleString()}</div></div>
    <div class="kpi ok"><div class="l">Answered automatically</div><div class="v">${d.totals.auto.toLocaleString()}</div></div>
    <div class="kpi"><div class="l">Automatic coverage</div><div class="v">${d.coverage == null ? '—' : d.coverage + '%'}</div></div>
    <a class="kpi ${d.pending ? 'warn' : ''}" href="#/pending" style="text-decoration:none;color:inherit"><div class="l">Pending answers</div><div class="v">${d.pending}</div></a></div>`))
  const table = d.assessments.length ? `<table><thead><tr><th>Client</th><th>Source</th><th>Status</th><th>Coverage</th><th class="num">Total</th><th class="num">Answered</th><th class="num">Not found</th><th class="num">Empty</th><th>Processed</th></tr></thead><tbody>
    ${d.assessments.map((a) => `<tr class="click" data-id="${a.id}"><td><b>${esc(a.client_name)}</b><div class="small muted">${esc(a.sheet_title || a.file || a.spreadsheet_name || '')}${a.source === 'tracker' ? ' · from tracker' : ''}</div></td>
      <td><span class="tag">${KIND[a.kind] || a.kind}</span></td><td>${chip(a.status)}</td>
      <td><div class="cov"><div class="bar thin ${a.coverage === 100 ? 'ok' : ''}"><i style="width:${a.coverage ?? 0}%"></i></div><span>${a.coverage == null ? '—' : a.coverage + '%'}</span></div></td>
      <td class="num">${a.total}</td><td class="num">${a.answered + a.manual}</td><td class="num">${a.not_found || '<span class="faint">0</span>'}</td><td class="num">${a.empty_master || '<span class="faint">0</span>'}</td>
      <td class="small muted">${fmt(a.processed_at)}</td></tr>`).join('')}</tbody></table>`
    : `<div class="empty"><b>No assessments yet</b>Add the first questionnaire to get started.<div style="margin-top:14px"><a class="btn primary" href="#/new">+ New assessment</a></div></div>`
  $view.append(h(`<div class="panel"><div class="ph"><h2>Assessments</h2><span class="hint">Click a row to review it</span></div><div class="pb flush" style="overflow-x:auto">${table}</div></div>
    <div class="cols-2">
      <div class="panel"><div class="ph"><h2>Waiting for an answer</h2><a class="small" href="#/pending">Open Pending answers →</a></div><div class="pb">
        ${d.top.length ? `<ul class="toplist">${d.top.map((t) => `<li><div class="row between" style="align-items:flex-start;flex-wrap:nowrap"><div class="q grow">${esc(t.text)}</div><span class="tag">${t.clients.length > 1 ? `${t.clients.length} clients` : '1 client'}</span></div><div class="small muted" style="margin-top:3px">${t.clients.map(esc).join(', ')}${t.emptyInMaster ? ' · <span style="color:var(--warn)">in the knowledge base without an answer</span>' : ''}</div></li>`).join('')}</ul>` : '<p class="muted">Nothing is waiting. 🎉</p>'}</div></div>
      <div class="panel"><div class="ph"><h2>Coverage by client</h2><span class="hint">Answered automatically</span></div><div class="pb">
        ${d.assessments.filter((a) => a.coverage != null).length ? d.assessments.filter((a) => a.coverage != null).slice(0, 12).map((a) => `<div style="margin:0 0 12px"><div class="row between small"><span>${esc(a.client_name)}</span><b class="num">${a.coverage}%</b></div><div class="bar thin ${a.coverage === 100 ? 'ok' : ''}" style="margin-top:5px"><i style="width:${a.coverage}%"></i></div></div>`).join('') : '<p class="muted">Shown once an assessment has been processed.</p>'}</div></div></div>`))
  $view.querySelectorAll('tr[data-id]').forEach((tr) => (tr.onclick = () => (location.hash = `#/a/${tr.dataset.id}`)))
}

function welcome(s) {
  const req = s.connections.filter((c) => !c.optional)
  const done = [req.every((c) => c.connected), s.kbs.length > 0, !!(s.notifications.emailTo.length || s.notifications.slackChannels.length), s.assessments > 0]
  $view.innerHTML = pageHead('Welcome to AssessmentFlow', 'Four quick steps, once for the whole team.')
  $view.append(h(`<div class="panel"><div class="pb">
    <div class="setup">${[['Connect Google Sheets, Gmail and Slack', '#/settings'], ['Connect your knowledge base', '#/kb'], ['Choose who gets notified', '#/notifications'], ['Add the first assessment', '#/new']].map(([t, href], i) => `<a href="${href}" class="${done[i] ? 'done' : ''}" style="text-decoration:none;color:inherit;border:1px solid var(--line);border-radius:10px;padding:12px;display:flex;gap:10px;align-items:center;font-weight:500"><span class="n">${done[i] ? '✓' : i + 1}</span>${t}</a>`).join('')}</div>
    <p class="muted" style="margin:18px 0 14px">AssessmentFlow reads a client's questions — from a Google Sheet, a file, a Google Doc, an email or Slack — matches each one to your approved answers with AI, writes the answers back where the questions came from, and collects anything it couldn't answer in Pending answers.</p>
    <a class="btn primary" href="${!done[0] ? '#/settings' : '#/kb'}">Start setup</a></div></div>`))
}

// ---------------- connections (used on Settings) ----------------
let connectData = null
function appRow(c) {
  const row = h(`<div class="app-row"><img src="${esc(c.logo)}" alt=""><div class="grow"><b>${esc(c.name)}${c.optional ? ' <span class="faint" style="font-weight:500">· optional</span>' : ''}</b><span class="small ${c.expired ? 'error' : 'muted'}">${c.expired ? 'Connection expired — reconnect to keep things working' : c.connected ? `Connected${c.label ? ' · ' + esc(c.label) : ''}` : c.app === 'google-docs' ? 'Needed only to read questions from Google Docs' : 'Not connected'}</span></div><button class="${c.connected && !c.expired ? '' : 'primary'}">${c.connected || c.expired ? 'Reconnect' : 'Connect'}</button></div>`).firstChild
  row.querySelector('button').onclick = async (ev) => {
    const btn = ev.currentTarget
    if (!connectData) return toast('Still loading, try again in a second.', true)
    const save = async (authId) => { await api('/api/viasocket/connected', { method: 'POST', body: { app: c.app, authId } }); toast(`${c.name} connected.`); route() }
    btn.disabled = true
    try {
      const { authId } = await connect({
        embedToken: connectData.token, serviceId: c.serviceId, actions: c.actions, skipActionSelection: true,
        ...(c.reconnectAuthId ? { authId: c.reconnectAuthId } : {}),
        onLateSuccess: ({ authId }) => save(authId).catch((e) => toast(e.message, true))
      })
      await save(authId)
    } catch (e) {
      if (e.code !== 'closed') toast(e.code === 'unavailable' ? 'Your browser blocked the sign-in window. Allow pop-ups for this site and try again.' : (e.message || 'Connecting failed.'), true)
    } finally { btn.disabled = false }
  }
  return row
}

const colMap = (headers = {}, q, a) => {
  const cols = Object.keys(headers)
  if (!cols.length) return ''
  return `<div class="colmap">${cols.map((c) => `<div class="${c === q ? 'q' : c === a ? 'a' : ''}"><b>${c}</b><span title="${esc(headers[c])}">${esc(headers[c] || '—')}</span>${c === q ? '<em>Questions</em>' : c === a ? '<em>Answers</em>' : ''}</div>`).join('')}</div>`
}

/** Spreadsheet picker (or pasted link) → tab picker. Calls onTab({spreadsheetId, gid, name, title}, outEl). */
function sheetChooser({ onTab }) {
  const root = h(`<div>
    <div class="grid2"><label>Spreadsheet <div class="sp"></div><span class="help">Search the connected Google account's sheets.</span></label>
    <label>…or paste its link <input class="link" placeholder="https://docs.google.com/spreadsheets/d/…"><span class="help">The tab in the link is used when it has one.</span></label></div>
    <div class="tabsel"></div><div class="out"></div></div>`).firstChild
  const out = root.querySelector('.out'), tabsel = root.querySelector('.tabsel')
  let sel = {}, last = ''
  const showTabs = async (body, name) => {
    tabsel.innerHTML = '<p class="muted"><span class="spinner"></span> Opening the spreadsheet…</p>'; out.innerHTML = ''
    try {
      const r = await api('/api/sheets/resolve', { method: 'POST', body })
      sel = { spreadsheetId: r.spreadsheetId, name }
      tabsel.innerHTML = `<label style="max-width:360px">Tab <select>${r.tabs.map((t) => `<option value="${esc(t.gid)}" ${t.gid === r.gid ? 'selected' : ''}>${esc(t.title)}</option>`).join('')}</select>${r.autoPicked ? '<span class="help">We picked the tab that looks right.</span>' : ''}</label>`
      const s = tabsel.querySelector('select')
      const go = async () => { sel = { ...sel, gid: s.value, title: s.selectedOptions[0].textContent }; try { await onTab(sel, out) } catch (e) { out.innerHTML = `<div class="notice bad">${esc(e.message)}</div>` } }
      s.onchange = go; go()
    } catch (e) { tabsel.innerHTML = `<div class="notice bad">${esc(e.message)}</div>` }
  }
  picker(root.querySelector('.sp'), 'spreadsheet', { placeholder: 'Search your spreadsheets…', onPick: (o) => { last = ''; showTabs({ spreadsheetId: o.value }, o.label) } })
  const link = root.querySelector('input.link')
  link.onchange = () => { const v = link.value.trim(); if (v && v !== last) { last = v; showTabs({ link: v }, null) } }
  link.onpaste = () => setTimeout(link.onchange) // open it at once, without leaving the field
  return root
}

// ---------------- new assessment ----------------
const ICONS = {
  sheet: '<svg viewBox="0 0 24 24"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M4 9h16M4 15h16M10 3v18"/></svg>',
  file: '<svg viewBox="0 0 24 24"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M12 11v6M9 14l3-3 3 3"/></svg>',
  paste: '<svg viewBox="0 0 24 24"><rect x="5" y="4" width="14" height="17" rx="2"/><path d="M9 4V3h6v1M8 10h8M8 14h8M8 18h5"/></svg>',
  gdoc: '<svg viewBox="0 0 24 24"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4M9 12h6M9 15h6M9 18h4"/></svg>'
}
async function newAssessment() {
  const s = await api('/api/state')
  refreshSide(s)
  $view.innerHTML = pageHead('New assessment', 'Where are the questions? Nothing is written until you confirm.', '', '<a href="#/">Overview</a> / New assessment')
  if (needsSetup(s)) { $view.append(h('<div class="notice warn"><div class="grow">First connect Google Sheets in <a href="#/settings">Settings</a> and a <a href="#/kb">knowledge base</a>.</div></div>')); return }
  const docsOk = s.connections.find((c) => c.app === 'google-docs')?.connected
  const kinds = [['sheet', 'Google Sheet', 'Answers go straight into the client\'s sheet.'], ['file', 'Upload a file', 'Excel, CSV, Word or PDF. Download it filled.'], ['paste', 'Paste questions', 'From an email, a portal or anywhere.'], ['gdoc', 'Google Doc', docsOk ? 'Answers are added as a new tab in the doc.' : 'Connect Google Docs in Settings first.']]
  $view.append(h(`<div class="tiles">${kinds.map(([k, t, d]) => `<button class="tile" data-k="${k}" ${k === 'gdoc' && !docsOk ? 'disabled' : ''}>${ICONS[k]}<b>${t}</b><span>${d}</span></button>`).join('')}</div>
    <div class="panel"><div class="ph"><h2>Client</h2></div><div class="pb"><div class="grid2"><label>Client name <input name="client" placeholder="e.g. Leegality" maxlength="120"></label>${kbSelect(s.kbs) || '<div></div>'}</div>
      <details><summary>More options</summary><div style="margin-top:12px;max-width:520px"><label>Also email these people about this assessment <input name="extra" placeholder="sales.owner@company.com"><span class="help">Added to the usual recipients, for this client only.</span></label></div></details></div></div>
    <div id="flow"></div>`))
  const flow = $view.querySelector('#flow')
  const common = () => {
    const client = $view.querySelector('[name=client]').value.trim()
    if (!client) { $view.querySelector('[name=client]').focus(); throw new Error('Enter the client name.') }
    return { clientName: client, kbId: $view.querySelector('[name=kbId]')?.value || null, extraEmails: $view.querySelector('[name=extra]').value }
  }
  const start = async (body) => { const r = await api('/api/assessments', { method: 'POST', body: { ...common(), ...body } }); location.hash = `#/a/${r.id}` }
  const pickKind = (k) => {
    $view.querySelectorAll('.tile').forEach((t) => t.classList.toggle('on', t.dataset.k === k))
    flow.innerHTML = ''
    if (k === 'sheet') sheetFlow(flow, s, start, common)
    if (k === 'file') fileFlow(flow, s, start)
    if (k === 'paste') pasteFlow(flow, start)
    if (k === 'gdoc') gdocFlow(flow, start)
  }
  $view.querySelectorAll('.tile').forEach((t) => (t.onclick = () => pickKind(t.dataset.k)))
  pickKind('sheet')
}

/**
 * The check before processing, shared by Google Sheets and spreadsheet files: columns and rows as editable fields.
 * recheck(layout) recounts from the sheet after an edit; files have none, and are read again when processing starts.
 */
function layoutPanel(d, s, { onStart, recheck }) {
  const L = d.found ? d : { qCol: 'B', aCol: 'C', startRow: 2, endRow: 100 }
  const el = h(`<div class="panel layout"><div class="ph"><h2>Check before processing</h2>${d.found && d.sure ? `<span class="chip s-Completed">${d.by === 'ai' ? 'Checked by AI' : 'Detected'}</span>` : '<span class="chip s-In-Progress">Please check</span>'}</div><div class="pb">
    <p class="muted">${d.found ? `${d.by === 'ai' ? 'AI filled these in.' : 'We filled these in.'} Change anything that is wrong.` : 'Fill these in yourself.'}${d.reason ? ` <span class="small">${esc(d.reason)}</span>` : ''}</p>
    <div class="grid4"><label>Question column <input name="qCol" value="${esc(L.qCol)}" maxlength="2"></label><label>Answer column <input name="aCol" value="${esc(L.aCol)}" maxlength="2"></label>
      <label>Start row <input name="startRow" type="number" min="1" value="${L.startRow}"></label><label>End row <input name="endRow" type="number" min="1" value="${L.endRow}"></label></div>
    ${d.notes?.length ? `<div class="notice ${d.sure ? '' : 'warn'}"><div class="grow small">${d.notes.map(esc).join('<br>')}</div></div>` : ''}
    <div class="map"></div><div class="sum"></div>
    <div class="row"><button class="primary" id="go">Process</button><span class="small muted">Answers from the knowledge base are written to the answer column.</span></div></div></div>`).firstChild
  const inp = (k) => el.querySelector(`[name=${k}]`), go = el.querySelector('#go'), sum = el.querySelector('.sum')
  const now = () => ({ qCol: inp('qCol').value.toUpperCase().trim(), aCol: inp('aCol').value.toUpperCase().trim(), startRow: Number(inp('startRow').value), endRow: Number(inp('endRow').value) })
  let cur = d.found ? d : null, turn = 0
  const draw = () => {
    const v = now()
    el.querySelector('.map').innerHTML = colMap(d.headers, v.qCol, v.aCol)
    if (!cur) { sum.innerHTML = '<p class="small muted">The questions are read again from these columns and rows when you click Process.</p>'; return }
    const hd = cur.headings || []
    sum.innerHTML = `<p class="big"><b>${plural(cur.count, 'question')}</b> to answer. Answers go in column <b>${esc(v.aCol)}</b>${d.headers?.[v.aCol] ? ` (“${esc(d.headers[v.aCol])}”)` : ''}.</p>
      ${cur.sample?.length ? `<details style="margin:6px 0 14px"><summary>Preview the first questions</summary><table style="margin-top:8px"><tbody>${cur.sample.map((q) => `<tr><td class="mono" style="width:60px">${esc(q.cell)}</td><td class="small">${esc(q.text)}</td></tr>`).join('')}</tbody></table></details>` : ''}
      ${hd.length ? `<label class="row small" style="font-weight:500">${sw('skip', true)} Leave out ${plural(hd.length, 'section heading')}</label><details style="margin:0 0 14px"><summary>Show ${hd.length === 1 ? 'it' : 'them'}</summary><div class="small" style="margin-top:8px;max-height:180px;overflow:auto">${hd.map((x) => `<div><span class="mono muted">${esc(v.qCol)}${x.row}</span> ${esc(x.text)}</div>`).join('')}</div></details>` : ''}
      ${cur.existingCount ? `<div class="notice warn"><div class="grow"><b>${plural(cur.existingCount, 'answer cell')} already ${cur.existingCount === 1 ? 'has' : 'have'} content.</b> What should we do with ${cur.existingCount === 1 ? 'it' : 'them'}?
        <label class="radio"><input type="radio" name="existing" value="skip" checked><span><b>Skip them</b> — leave what's there (recommended)</span></label>
        <label class="radio"><input type="radio" name="existing" value="overwrite"><span><b>Overwrite them</b> with answers from the knowledge base</span></label></div></div>` : ''}`
  }
  const edited = async () => {
    if (!recheck) { cur = null; draw(); return }
    const mine = ++turn
    go.disabled = true; sum.innerHTML = '<p class="muted"><span class="spinner"></span> Counting the questions…</p>'
    const v = now()
    try {
      // AI's headings only hold for the column it looked at.
      const r = await recheck({ ...v, headings: d.by === 'ai' && v.qCol === d.qCol ? d.headings.map((x) => x.row) : undefined })
      if (mine !== turn) return
      cur = r; draw(); go.disabled = !r.count
    } catch (e) {
      if (mine !== turn) return
      sum.innerHTML = `<div class="notice bad"><div class="grow">${esc(e.message)}</div><button type="button" class="again">Check again</button></div>`
      sum.querySelector('.again').onclick = edited
    }
  }
  for (const k of ['qCol', 'aCol', 'startRow', 'endRow']) inp(k).onchange = edited
  draw()
  if (!d.found && recheck) edited()
  go.onclick = (e) => busy(e.currentTarget, async () => {
    const v = now()
    const existingMode = el.querySelector('[name=existing]:checked')?.value || 'skip'
    let overwriteConfirmed = false
    if (existingMode === 'overwrite') {
      overwriteConfirmed = await confirmDialog('Overwrite existing answers?', `${plural(cur.existingCount, 'cell')} in column ${esc(v.aCol)} already ${cur.existingCount === 1 ? 'has' : 'have'} content. Matched answers will replace it. This can't be undone from AssessmentFlow.`, 'Overwrite', true)
      if (!overwriteConfirmed) return
    }
    await onStart({ ...v, existingMode, overwriteConfirmed, skipRows: el.querySelector('[name=skip]')?.checked ? cur.headings.map((x) => x.row) : [] })
  })
  return el
}

function sheetFlow(flow, s, start, common) {
  flow.append(h('<div class="panel"><div class="ph"><h2>Client sheet</h2></div><div class="pb"><div class="chooser"></div></div></div><div class="preview"></div>'))
  const preview = flow.querySelector('.preview')
  let turn = 0
  flow.querySelector('.chooser').append(sheetChooser({
    onTab: (sel, out) => {
      turn++; preview.innerHTML = ''
      out.innerHTML = `<div class="row"><button type="button" class="primary check">Check sheet</button><span class="small muted">AI finds the question column, answer column, start row and end row. Nothing is written yet.</span></div>`
      out.querySelector('.check').onclick = (e) => busy(e.currentTarget, async () => {
        common() // the client name comes first
        const mine = ++turn, where = { spreadsheetId: sel.spreadsheetId, gid: sel.gid }
        preview.innerHTML = `<div class="panel"><div class="pb"><span class="spinner"></span> AI is reading <b>${esc(sel.title)}</b>…</div></div>`
        try {
          const d = await api('/api/sheets/detect', { method: 'POST', body: where })
          if (mine !== turn) return
          preview.innerHTML = ''
          preview.append(layoutPanel(d, s, {
            recheck: (L) => api('/api/sheets/recheck', { method: 'POST', body: { ...where, ...L } }),
            onStart: (L) => start({ kind: 'sheet', ...where, spreadsheetName: sel.name, sheetTitle: sel.title, headerRow: d.headerRow, ...L })
          }))
          preview.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
        } catch (err) { if (mine === turn) preview.innerHTML = `<div class="notice bad">${esc(err.message)}</div>` }
      })
    }
  }))
}

/** Sends the Not Found and empty questions of one assessment to the team, on request. Returns true when it went out. */
async function sendMissing(a, channel) {
  const slack = channel === 'slack'
  if (!(await confirmDialog(slack ? 'Send the list to Slack?' : 'Send the list by email?', `The Not Found and empty questions from <b>${esc(a.client_name)}</b> go to ${slack ? 'the Slack channels' : 'the email recipients'} set in Notifications, with links to the client sheet and Pending answers.`, 'Send'))) return false
  const [r] = await api(`/api/assessments/${a.id}/notify`, { method: 'POST', body: { event: 'manual', channels: [channel] } })
  toast(r?.sent ? (slack ? 'List sent to Slack.' : 'List sent by email.') : `${r?.skipped || r?.error || 'Not sent.'}${r?.skipped ? ' Set it up in Notifications or Settings.' : ''}`, !r?.sent)
  return !!r?.sent
}

function fileFlow(flow, s, start) {
  flow.append(h(`<div class="panel"><div class="ph"><h2>Upload the questionnaire</h2><span class="hint">Kept for 7 days, then deleted</span></div><div class="pb">
    <div class="drop" tabindex="0"><b>Drop a file here, or click to choose</b>Excel (.xlsx), CSV, Word (.docx) or PDF · up to 15 MB</div><input type="file" accept=".xlsx,.xlsm,.csv,.docx,.pdf" hidden></div></div><div class="preview"></div>`))
  const drop = flow.querySelector('.drop'), input = flow.querySelector('input[type=file]'), preview = flow.querySelector('.preview')
  const send = async (file) => {
    if (!file) return
    drop.innerHTML = `<b><span class="spinner"></span> Reading ${esc(file.name)}…</b>${/\.pdf$/i.test(file.name) ? 'AI is finding the questions in the PDF.' : ''}`
    preview.innerHTML = ''
    try {
      const res = await fetch('/api/uploads', { method: 'POST', headers: { 'x-filename': encodeURIComponent(file.name), 'Content-Type': 'application/octet-stream' }, body: file })
      const up = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(up.error || 'Upload failed.')
      drop.innerHTML = `<b>✓ ${esc(file.name)}</b>Click to choose another file`
      if (up.sheets) {
        const draw = (name) => {
          const sh = up.sheets.find((x) => x.name === name)
          preview.innerHTML = ''
          if (up.sheets.length > 1) preview.append(h(`<div class="panel"><div class="pb"><label style="max-width:360px;margin:0">Sheet <select>${up.sheets.map((x) => `<option ${x.name === name ? 'selected' : ''}>${esc(x.name)}</option>`).join('')}</select></label></div></div>`))
          preview.querySelector('select')?.addEventListener('change', (e) => draw(e.target.value))
          preview.append(layoutPanel(sh, s, { onStart: (L) => start({ kind: 'file', uploadId: up.id, sheet: sh.name, ...L }) }))
        }
        draw(up.sheet)
      } else questionList(preview, up.questions.map((q) => q.text), { note: up.kind === 'docx' ? 'Answers are written under each question, or into the answer column of a table.' : 'You will get an Excel file with the answers (a PDF can\'t be edited reliably).', onStart: (qs) => start({ kind: 'file', uploadId: up.id, questions: up.questions.filter((q) => qs.includes(q.text)) }) })
    } catch (e) { drop.innerHTML = `<b class="error">${esc(e.message)}</b>Click to try another file` }
  }
  drop.onclick = () => input.click()
  drop.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') input.click() }
  input.onchange = () => send(input.files[0])
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over') }
  drop.ondragleave = () => drop.classList.remove('over')
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); send(e.dataTransfer.files[0]) }
}

/** A list of found questions with checkboxes, then Start. */
function questionList(el, questions, { note = '', onStart }) {
  if (!questions.length) { el.innerHTML = '<div class="notice warn"><div class="grow">We found no questions. Try another file, or paste the questions instead.</div></div>'; return }
  el.innerHTML = ''
  el.append(h(`<div class="panel"><div class="ph"><h2>We found ${plural(questions.length, 'question')}</h2><span class="hint">Untick anything that isn't a question</span></div><div class="pb">
    <div class="qcheck">${questions.map((q, i) => `<label><input type="checkbox" checked data-i="${i}"><span>${esc(q)}</span></label>`).join('')}</div>
    ${note ? `<p class="small muted" style="margin-top:10px">${note}</p>` : ''}<div class="row" style="margin-top:12px"><button class="primary go">Fill the answers</button></div></div></div>`))
  el.querySelector('.go').onclick = (e) => busy(e.currentTarget, async () => {
    const chosen = [...el.querySelectorAll('[data-i]:checked')].map((c) => questions[Number(c.dataset.i)])
    if (!chosen.length) throw new Error('Pick at least one question.')
    await onStart(chosen)
  })
}

function pasteFlow(flow, start) {
  flow.append(h(`<div class="panel"><div class="ph"><h2>Paste the questions</h2></div><div class="pb">
    <label>Questions <textarea name="text" style="min-height:200px" placeholder="One question per line. Or paste a whole email and tick “Use AI to find the questions”."></textarea></label>
    <label class="row" style="font-weight:500"><input type="checkbox" name="ai" style="width:auto"> Use AI to find the questions (for an email or a messy text)</label>
    <button class="primary" id="pv">Find the questions</button></div></div><div class="preview"></div>`))
  flow.querySelector('#pv').onclick = (e) => busy(e.currentTarget, async () => {
    const text = flow.querySelector('[name=text]').value
    if (!text.trim()) throw new Error('Paste the questions first.')
    const r = await api('/api/paste/preview', { method: 'POST', body: { text, useAI: flow.querySelector('[name=ai]').checked } })
    questionList(flow.querySelector('.preview'), r.questions, { note: 'You can download the answers as an Excel file, and copy them from the review screen.', onStart: (qs) => start({ kind: 'paste', questions: qs }) })
  })
}

function gdocFlow(flow, start) {
  flow.append(h(`<div class="panel"><div class="ph"><h2>Google Doc</h2></div><div class="pb">
    <div class="grid2"><label>Document <div class="dp"></div><span class="help">Search the connected Google account's documents.</span></label><label>…or paste its link <input name="link" placeholder="https://docs.google.com/document/d/…"></label></div>
    <button class="primary" id="pv">Find the questions</button></div></div><div class="preview"></div>`))
  let docId = null
  picker(flow.querySelector('.dp'), 'document', { placeholder: 'Search documents…', onPick: (o) => { docId = o.value; flow.querySelector('[name=link]').value = '' } })
  flow.querySelector('#pv').onclick = (e) => busy(e.currentTarget, async () => {
    const id = flow.querySelector('[name=link]').value.trim() || docId
    if (!id) throw new Error('Pick a document or paste its link.')
    const r = await api('/api/gdoc/preview', { method: 'POST', body: { documentId: id } })
    questionList(flow.querySelector('.preview'), r.questions, { note: `Answers are added to “${esc(r.title || 'the document')}” as a new tab called “AssessmentFlow answers”. The client's text is not changed.`, onStart: (qs) => start({ kind: 'gdoc', documentId: r.documentId, questions: qs }) })
  })
}

// ---------------- assessment: progress + review workspace ----------------
async function assessmentView(id) {
  let filter = null, selected = null, search = '', poll
  cleanup = () => clearTimeout(poll)
  const typing = () => document.activeElement && $view.contains(document.activeElement) && ['TEXTAREA', 'INPUT'].includes(document.activeElement.tagName) && document.activeElement.value
  const render = async () => {
    const d = await api(`/api/assessments/${id}`)
    const a = d.assessment
    const active = ['New', 'In Progress'].includes(a.status) || a.running
    if (typing()) { if (active) poll = setTimeout(render, 3000); return } // never redraw over someone's typing
    const unanswered = d.questions.filter((q) => ['not_found', 'empty_master'].includes(q.status))
    const counts = d.questions.reduce((m, q) => ((m[q.status] = (m[q.status] || 0) + 1), m), {})
    if (filter === null) filter = unanswered.length ? 'unanswered' : 'all'
    const qDone = d.questions.filter((q) => !['pending', 'skipped_existing'].includes(q.status)).length
    const toDo = d.questions.filter((q) => q.status !== 'skipped_existing').length
    const where = a.kind === 'sheet' ? `${esc(a.spreadsheet_name || 'Client sheet')}${a.sheet_title ? ' › ' + esc(a.sheet_title) : ''} · questions ${esc(a.q_col)}${a.start_row}–${a.q_col}${a.end_row} · answers in column ${esc(a.a_col)}`
      : `${KIND[a.kind]}${a.file ? ' · ' + esc(a.file) : ''}${a.meta?.subject ? ' · “' + esc(a.meta.subject) + '”' : ''}${a.meta?.from ? ' · from ' + esc(a.meta.from) : ''}`
    const actions = `${a.sheet_url ? `<a class="btn" href="${esc(a.sheet_url)}" target="_blank" rel="noopener">${a.kind === 'gdoc' ? 'Client doc' : 'Client sheet'} ↗</a>` : ''}
      ${d.downloadable && !active ? `<a class="btn ${a.kind === 'sheet' ? '' : 'primary'}" href="/api/assessments/${a.id}/download">Download answers</a>` : ''}
      ${a.status === 'Answered' ? '<button id="complete">Mark completed</button>' : ''}`
    $view.innerHTML = pageHead(`${esc(a.client_name)} &nbsp;${chip(a.status)}`, `${where}${d.kb ? ` · knowledge base <a href="#/kb/${d.kb.id}">${esc(d.kb.name)}</a>` : ''}${a.source === 'tracker' && a.tracker_row ? ` · from tracker row ${a.tracker_row}` : ''}`, actions, '<a href="#/">Overview</a> / Assessment')

    if (a.status === 'Failed') $view.append(h(`<div class="notice bad"><div class="grow"><b>Processing stopped.</b> ${esc(a.failure_reason || '')}<div class="small">Finished batches are kept; a retry continues from the batch that stopped.</div></div><button class="primary" id="retry">Retry</button></div>`))
    if (active || (a.batches_total && a.batches_done < a.batches_total && a.status !== 'Failed')) {
      const cur = Math.min(a.batches_done + 1, a.batches_total)
      $view.append(h(`<div class="panel"><div class="pb"><div class="row between"><b class="big">${a.batches_total ? `Batch ${cur} of ${a.batches_total} — ${qDone} of ${toDo} questions done` : 'Reading the questions and the knowledge base…'}</b><span class="spinner"></span></div>
        <div class="bar" style="margin-top:12px"><i style="width:${a.batches_total ? Math.max(3, Math.round((100 * a.batches_done) / a.batches_total)) : 3}%"></i></div>
        ${d.batches.length ? `<div class="batches">${d.batches.map((b) => `<i class="${b.status === 'done' ? 'done' : b.status === 'failed' ? 'failed' : b.batch_no === cur && active ? 'now' : ''}" title="Batch ${b.batch_no}: ${b.status}"></i>`).join('')}</div>` : ''}</div></div>`))
    }
    $view.append(h(`<div class="kpis">
      <div class="kpi"><div class="l">Questions</div><div class="v">${a.total}</div></div>
      <div class="kpi ok"><div class="l">Answered automatically</div><div class="v">${a.answered}</div></div>
      <div class="kpi"><div class="l">Answered by reviewer</div><div class="v">${a.manual}</div></div>
      <div class="kpi ${a.not_found ? 'bad' : ''}"><div class="l">Not Found</div><div class="v">${a.not_found}</div></div>
      <div class="kpi ${a.empty_master ? 'warn' : ''}"><div class="l">Empty in knowledge base</div><div class="v">${a.empty_master}</div></div>
      <div class="kpi"><div class="l">Coverage</div><div class="v">${a.coverage == null ? '—' : a.coverage + '%'}</div></div></div>`))
    if (['Answered', 'Completed'].includes(a.status)) {
      $view.append(h(`<div class="notice ${a.status === 'Completed' || !unanswered.length ? 'ok' : 'warn'}"><div class="grow">
        ${a.status === 'Completed' ? `<b>Completed</b> ${fmt(a.completed_at)}.` : unanswered.length ? `<b>${plural(unanswered.length, 'question')} need${unanswered.length === 1 ? 's' : ''} a manual answer.</b> Answer them below or in Pending answers — answers go to the client${a.kind === 'sheet' ? ' sheet' : ''} and, if you choose, the knowledge base.` : '<b>Everything is answered.</b>'}
        <span class="small">Processed ${fmt(a.processed_at)}${a.skipped_existing ? ` · ${plural(a.skipped_existing, 'answer')} already there ${a.skipped_existing === 1 ? 'was' : 'were'} left alone` : ''}.</span></div>
        <div class="row">${unanswered.length ? '<button class="primary" id="fillMissing">Fill missing answers</button><button data-missing="slack">Send list to Slack</button><button data-missing="email">Send list by email</button>' : ''}${a.kind === 'sheet' && unanswered.length ? '<button id="sync">Check the sheet for answers</button>' : ''}</div></div>`))
    }

    // review workspace
    const tabs = [['unanswered', 'To answer', unanswered.length], ['answered', 'Answered', (counts.answered || 0) + (counts.manual || 0)], ['skipped_existing', 'Existing', counts.skipped_existing || 0], ['all', 'All', d.questions.length]]
    const inFilter = (q) => filter === 'all' || (filter === 'unanswered' ? ['not_found', 'empty_master'].includes(q.status) : filter === 'answered' ? ['answered', 'manual'].includes(q.status) : q.status === filter)
    const list = d.questions.filter(inFilter).filter((q) => !search || q.text.toLowerCase().includes(search.toLowerCase()) || q.cell.toLowerCase() === search.toLowerCase())
    if (!selected || !list.find((q) => q.id === selected)) selected = list[0]?.id || null
    const ws = h(`<div class="panel"><div class="ph"><h2>Review</h2><span class="hint">Unanswered questions first${a.kind === 'sheet' ? ' · saving writes one cell in the client sheet' : ''}</span></div><div class="review">
      <div class="qlist"><div class="tools"><div class="seg">${tabs.map(([k, l, n]) => `<button data-f="${k}" class="${filter === k ? 'on' : ''}">${l} <span class="faint">${n}</span></button>`).join('')}</div><input type="search" placeholder="Search questions${a.kind === 'sheet' ? ' or a cell like B38' : ''}" value="${esc(search)}"></div>
        <div class="qitems">${list.length ? list.map((q) => `<button class="qitem ${q.id === selected ? 'on' : ''}" data-q="${q.id}"><span class="sdot ${q.status}"></span><span class="cell">${esc(q.cell)}</span><span class="t">${esc(q.text)}</span></button>`).join('') : `<div class="empty"><b>${filter === 'unanswered' && ['Answered', 'Completed'].includes(a.status) ? 'Nothing left to answer' : 'Nothing here'}</b>${filter === 'unanswered' && ['Answered', 'Completed'].includes(a.status) ? 'Every question has an answer.' : ''}</div>`}</div></div>
      <div class="qdetail"></div></div></div>`).firstChild
    $view.append(ws)
    ws.querySelectorAll('[data-f]').forEach((b) => (b.onclick = () => { filter = b.dataset.f; selected = null; render() }))
    const sIn = ws.querySelector('input[type=search]')
    sIn.oninput = () => { clearTimeout(sIn.t); sIn.t = setTimeout(() => { search = sIn.value.trim(); selected = null; render().then(() => { const i = $view.querySelector('input[type=search]'); i.focus(); i.setSelectionRange(i.value.length, i.value.length) }) }, 250) }
    ws.querySelectorAll('[data-q]').forEach((b) => (b.onclick = () => { selected = Number(b.dataset.q); ws.querySelectorAll('.qitem').forEach((x) => x.classList.toggle('on', x === b)); showDetail() }))
    const showDetail = () => {
      const det = ws.querySelector('.qdetail'); det.innerHTML = ''
      const q = d.questions.find((x) => x.id === selected)
      if (!q) { det.innerHTML = '<div class="empty"><b>Select a question</b>Its answer and actions appear here.</div>'; return }
      det.append(questionDetail(q, a, d, render))
    }
    showDetail()

    // messages + recipients
    const msgs = d.messages
    const msgPanel = h(`<div class="cols-2"><div class="panel"><div class="ph"><h2>Messages</h2><span class="hint">Email, Slack and replies for this assessment</span></div><div class="pb flush" style="overflow-x:auto">
      ${msgs.length ? `<table class="loglist"><tbody>${msgs.map((m) => `<tr><td class="small muted" style="white-space:nowrap">${fmt(m.at)}</td><td>${m.event === 'reply' ? 'Answers sent back' : esc(EVENT_LABEL[m.event] || m.event)}<div class="small muted">${m.channel === 'email' ? 'Email' : m.channel === 'slack' ? 'Slack' : 'Google Doc'} · ${esc(m.recipients || '')}</div></td><td>${m.status === 'sent' ? '<span class="chip s-Completed">Sent</span>' : m.status === 'failed' ? `<span class="chip s-Failed">Failed</span><div class="small error">${esc(m.error || '')}</div>` : '<span class="chip s-In-Progress">Sending</span>'}</td><td>${m.status === 'failed' ? `<button class="ghost" data-retry="${m.id}">Retry</button>` : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="muted" style="padding:16px 18px;margin:0">No messages yet.</p>'}
      <div style="padding:12px 18px;border-top:1px solid var(--line-2)" class="row"><select id="sendEvent" style="width:auto"><option value="manual">Manual answers needed</option><option value="done">Assessment processed</option><option value="all">All answered</option><option value="failed">Failed</option></select><button id="sendAgain">Send now</button>${['email', 'slack', 'gdoc'].includes(a.kind) ? '<button id="deliver">Send the answers back again</button>' : ''}</div></div></div>
      <div class="panel"><div class="ph"><h2>Extra recipients</h2></div><div class="pb"><label>Also email for this client <input name="extraEmails" value="${esc((a.extra_emails || []).join(', '))}" placeholder="sales.owner@company.com"><span class="help">Added to the usual recipients for this assessment only.</span></label><button id="saveExtra">Save</button></div></div></div>`)
    $view.append(msgPanel)
    $view.querySelectorAll('[data-retry]').forEach((b) => (b.onclick = () => busy(b, async () => { const r = await api(`/api/messages/${b.dataset.retry}/retry`, { method: 'POST' }); toast(r.sent ? 'Sent.' : r.error || 'Failed again.', !r.sent); render() })))
    $view.querySelector('#sendAgain').onclick = (e) => busy(e.currentTarget, async () => {
      const ev = $view.querySelector('#sendEvent').value
      if (!(await confirmDialog('Send this message now?', `“${esc(EVENT_LABEL[ev])}” goes to the usual email recipients and Slack channels, even if it was sent before.`, 'Send'))) return
      const r = await api(`/api/assessments/${a.id}/notify`, { method: 'POST', body: { event: ev } })
      toast(r.map((x) => `${x.channel === 'email' ? 'Email' : 'Slack'}: ${x.sent ? 'sent' : x.skipped || x.error}`).join(' · '), r.some((x) => !x.sent)); render()
    })
    $view.querySelector('#deliver')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      if (!(await confirmDialog('Send the answers back again?', a.kind === 'email' ? 'Replies to the email thread with the answer file.' : a.kind === 'slack' ? 'Replies in the Slack thread with the answers.' : 'Adds another “AssessmentFlow answers” tab to the Google Doc.', 'Send'))) return
      await api(`/api/assessments/${a.id}/deliver`, { method: 'POST' }); toast('Sent.'); render()
    }))
    $view.querySelector('#saveExtra').onclick = (e) => busy(e.currentTarget, async () => { await api(`/api/assessments/${a.id}/recipients`, { method: 'PUT', body: { extraEmails: $view.querySelector('[name=extraEmails]').value } }); toast('Saved.') })

    $view.append(h(`<div class="row" style="margin-top:8px"><button class="danger" id="del">Delete assessment</button><span class="small muted">Removes it from AssessmentFlow only; the client's sheet or file is not changed.</span></div>`))
    $view.querySelector('#retry')?.addEventListener('click', (e) => busy(e.currentTarget, async () => { await api(`/api/assessments/${id}/retry`, { method: 'POST' }); render() }))
    $view.querySelector('#complete')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const msg = unanswered.length ? `${plural(unanswered.length, 'question')} ${unanswered.length === 1 ? 'is' : 'are'} still unanswered. The “Manual answers needed” message goes out once per assessment; if it was already sent, nothing is sent again.` : 'This tells the team by email and Slack that every question is answered (once).'
      if (!(await confirmDialog('Mark as completed?', msg, 'Mark completed'))) return
      await api(`/api/assessments/${id}/complete`, { method: 'POST' }); toast('Marked completed.'); render()
    }))
    $view.querySelector('#sync')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const r = await api(`/api/assessments/${id}/sync`, { method: 'POST' })
      if (!r.found.length) { toast('No new answers in the sheet.'); return }
      const yes = await confirmDialog(`Found ${plural(r.found.length, 'answer')} in the sheet`, `${r.found.map((f) => `<b>${esc(f.cell)}</b> ${esc(f.answer.slice(0, 80))}`).join('<br>')}<br><br>They now count as answered. Add them to the knowledge base too, so future assessments get them automatically?`, 'Add to knowledge base')
      if (yes) { const k = await api(`/api/assessments/${id}/sync-to-kb`, { method: 'POST', body: { confirm: true, ids: r.found.map((f) => f.id) } }); toast(`Knowledge base: ${k.added} added, ${k.filled} filled${k.skipped ? `, ${k.skipped} already there` : ''}.`) }
      render()
    }))
    $view.querySelector('#del').onclick = async () => {
      if (!(await confirmDialog('Delete this assessment?', 'It is removed from AssessmentFlow. Nothing in the client\'s sheet or file is changed.', 'Delete', true))) return
      try { await api(`/api/assessments/${id}`, { method: 'DELETE' }); location.hash = '#/' } catch (e) { toast(e.message, true) }
    }
    if (active) poll = setTimeout(render, 2500)
    else refreshSide()
    // Finished with gaps: ask for the missing answers first. "Later" keeps it closed for this browser session.
    $view.querySelectorAll('[data-missing]').forEach((b) => (b.onclick = () => busy(b, async () => { if (await sendMissing(a, b.dataset.missing)) render() })))
    $view.querySelector('#fillMissing')?.addEventListener('click', () => fillMissing(a, d.kb, render))
    if (a.status === 'Answered' && !active && unanswered.length && !sessionStorage.getItem(`later-${a.id}`) && !document.querySelector('dialog[open]')) fillMissing(a, d.kb, render)
  }
  await render()
}
const EVENT_LABEL = { all: 'All answered', done: 'Assessment processed', manual: 'Manual answers needed', failed: 'Assessment failed', applied: 'Manual answers applied', started: 'Assessment started', digest: 'Daily summary' }

/** The popup with every Not Found / empty question of one assessment. Save writes the client and the knowledge base. */
async function fillMissing(a, kb, rerender) {
  const p = await api(`/api/pending?assessmentId=${a.id}`).catch((e) => { toast(e.message, true); return null })
  if (!p?.groups.length || location.hash.split('?')[0] !== `#/a/${a.id}` || document.querySelector('dialog[open]')) return
  p.groups.sort((x, y) => x.items[0].row - y.items[0].row) // the order of the questionnaire
  const place = { sheet: 'the client sheet', gdoc: 'the client doc', email: 'the email thread', slack: 'the Slack thread' }[a.kind] || 'this assessment'
  const kbName = kb?.name || 'knowledge base'
  const jobs = new Map() // key -> { timer, saving }
  const later = () => sessionStorage.setItem(`later-${a.id}`, '1')
  const saved = await modal(`${plural(p.groups.length, 'question')} need${p.groups.length === 1 ? 's' : ''} your answer`, (body, close) => {
    body.append(h(`<div><p class="muted">No approved answer was found for ${p.groups.length === 1 ? 'this question' : 'these questions'} from <b>${esc(a.client_name)}</b>. Save writes your answers to ${place} and to the knowledge base “${esc(kbName)}”, so they are answered automatically next time.</p>
      <div class="scroll fill">${p.groups.map((g, i) => `<div class="fillq" data-i="${i}"><div class="row between" style="align-items:flex-start;flex-wrap:nowrap"><label class="q grow" for="fill${i}">${i + 1}. ${esc(g.text)}</label>${g.types.map(qchip).join(' ')}</div>
        <textarea id="fill${i}" placeholder="Write the answer…">${esc(g.draft)}</textarea>
        <div class="row between"><label class="row small" style="margin:0;font-weight:500">${sw('kb', g.addToKb)} Save in the knowledge base</label><button type="button" class="ghost sug">Suggest</button></div><div class="sg"></div></div>`).join('')}</div>
      <div class="msg"></div>
      <div class="row small ask"><span class="muted">Someone else knows the answers?</span><button type="button" class="ghost" data-send="slack">Send list to Slack</button><button type="button" class="ghost" data-send="email">Send list by email</button></div>
      <div class="row between" style="margin-top:8px"><span class="small muted count"></span><div class="row"><button type="button" class="later">Later</button><button type="button" class="primary save">Save answers</button></div></div></div>`))
    const cards = [...body.querySelectorAll('.fillq')]
    const val = (c) => c.querySelector('textarea').value.trim()
    const count = () => { const n = cards.filter(val).length; body.querySelector('.count').textContent = `${n} of ${cards.length} answered${n && n < cards.length ? ' · the rest stay in Pending answers' : ''}`; body.querySelector('.save').disabled = !n }
    const draft = (c) => {
      const g = p.groups[Number(c.dataset.i)], j = jobs.get(g.key) || {}
      clearTimeout(j.timer)
      j.saving = (j.saving || Promise.resolve()).catch(() => {}).then(() => api('/api/pending/draft', { method: 'PUT', body: { key: g.key, answer: c.querySelector('textarea').value, addToKb: c.querySelector('[name=kb]').checked } }))
      jobs.set(g.key, j)
      return j.saving
    }
    cards.forEach((c) => {
      const g = p.groups[Number(c.dataset.i)], ta = c.querySelector('textarea')
      ta.oninput = () => { count(); const j = jobs.get(g.key) || {}; clearTimeout(j.timer); j.timer = setTimeout(() => draft(c).catch(() => {}), 600); jobs.set(g.key, j) }
      c.querySelector('[name=kb]').onchange = () => draft(c).catch((e) => toast(e.message, true))
      c.querySelector('.sug').onclick = (ev) => busy(ev.currentTarget, async () => {
        const list = await api(`/api/pending/suggest?key=${encodeURIComponent(g.key)}`), sg = c.querySelector('.sg')
        sg.innerHTML = list.length ? list.map((x, i) => `<div class="sugg"><div class="row between"><span class="small muted">Row ${x.row} · ${esc(x.question.slice(0, 120))}</span><button type="button" class="ghost" data-s="${i}">Use</button></div><div class="a">${esc(x.answer.slice(0, 400))}</div></div>`).join('') : '<p class="small muted">No close answers in the knowledge base.</p>'
        sg.querySelectorAll('[data-s]').forEach((b) => (b.onclick = () => { ta.value = list[Number(b.dataset.s)].answer; ta.oninput(); ta.focus() }))
      })
    })
    count()
    body.querySelectorAll('[data-send]').forEach((b) => (b.onclick = () => busy(b, () => sendMissing(a, b.dataset.send))))
    body.querySelector('.later').onclick = () => close(null)
    body.querySelector('.save').onclick = (ev) => busy(ev.currentTarget, async () => {
      const lock = (on) => body.querySelectorAll('textarea, input, .later, .sug, [data-send]').forEach((x) => (x.disabled = on))
      const dlg = body.closest('dialog')
      lock(true); dlg.dataset.saving = '1'
      try {
        await Promise.all(cards.map(draft)) // the server saves from the drafts, so they must all be in first
        const keys = cards.filter(val).map((c) => p.groups[Number(c.dataset.i)].key)
        const scope = { keys, assessmentId: a.id }
        const plan = await api('/api/pending/plan', { method: 'POST', body: scope })
        let overwrite = []
        if (plan.conflicts.length) {
          const yes = await confirmDialog(`${plural(plan.conflicts.length, 'cell')} already ${plan.conflicts.length === 1 ? 'has' : 'have'} text`, `Someone typed in the client sheet since it was processed:<br>${plan.conflicts.slice(0, 10).map((c) => `<b>${esc(c.cell)}</b> “${esc(c.current.slice(0, 100))}”`).join('<br>')}${plan.conflicts.length > 10 ? `<br>…and ${plan.conflicts.length - 10} more` : ''}<br><br>Replace with your answers? Cancel changes nothing.`, 'Replace', true)
          if (!yes) return
          overwrite = plan.conflicts.map((c) => c.id)
        }
        const r = await api('/api/pending/apply', { method: 'POST', body: { ...scope, confirm: true, overwrite } })
        const bad = r.clients.find((c) => c.error)
        if (bad) { body.querySelector('.msg').innerHTML = `<div class="notice bad" style="margin-top:12px"><div class="grow"><b>The answers were not written to ${place}.</b> ${esc(bad.error)}<div class="small">Nothing you typed is lost. Try Save again.</div></div></div>`; return }
        close(r)
      } finally { delete dlg.dataset.saving; if (body.isConnected) { lock(false); setTimeout(count) } }
    })
  })
  // Closed without saving: drafts are kept, and it doesn't open by itself again.
  if (!saved) { later(); return }
  const n = saved.clients.reduce((t, c) => t + c.written, 0), k = saved.kb[0]
  if (k?.error) {
    const again = await confirmDialog('The knowledge base was not updated', `Your ${plural(n, 'answer')} reached ${place}, but saving to “${esc(kbName)}” failed: ${esc(k.error)}`, 'Try again')
    if (again) try { const x = await api(`/api/assessments/${a.id}/sync-to-kb`, { method: 'POST', body: { confirm: true, ids: k.failedIds || [] } }); toast(`Knowledge base: ${x.added} added, ${x.filled} filled.`) } catch (e) { toast(e.message, true) }
  } else toast(`Saved ${plural(n, 'answer')} to ${place}${k ? ` · knowledge base: ${k.added} added, ${k.filled} filled${k.skipped.length ? `, ${k.skipped.length} already there` : ''}` : ''}.`)
  if (saved.clients.length) later() // questions left blank stay reachable from the page and Pending answers
  rerender()
}

function questionDetail(q, a, d, rerender) {
  const el = h(`<div><div class="row between"><span class="mono">${esc(q.cell)}${a.kind === 'sheet' || a.kind === 'xlsx' || a.kind === 'csv' ? ` · row ${q.row}` : ''}</span>${qchip(q.status)}</div>
    <div class="qtext">${esc(q.text)}</div>
    ${q.answer ? `<h3>${q.status === 'manual' ? 'Reviewer\'s answer' : 'Answer from the knowledge base'}</h3><div class="answerbox">${esc(q.answer)}</div>` : ''}
    ${q.existing_answer && q.status === 'skipped_existing' ? `<h3>Answer already there</h3><div class="answerbox">${esc(q.existing_answer)}</div>` : ''}
    <div class="meta">${q.master_key && q.status !== 'manual' ? `<span>Matched knowledge-base row <b class="mono">${esc(q.master_key)}</b></span>` : ''}${q.status === 'empty_master' ? '<span style="color:var(--warn)">That knowledge-base row has no answer yet.</span>' : ''}${q.status === 'not_found' ? '<span>No confident match in the knowledge base.</span>' : ''}${q.master_action ? `<span style="color:var(--ok)">✓ ${q.master_action === 'added' ? 'Added to' : 'Filled in'} the knowledge base</span>` : ''}${q.apply_error ? `<span class="error">${esc(q.apply_error)}</span>` : ''}</div>
    <div class="editor" style="margin-top:18px"></div></div>`).firstChild
  const ed = el.querySelector('.editor')
  const canEdit = ['Answered', 'Completed', 'Failed'].includes(a.status) && q.status !== 'pending'
  if (!canEdit) { if (q.status === 'pending') ed.innerHTML = '<p class="muted small">Waiting for its batch to finish.</p>'; return el }
  if (['not_found', 'empty_master'].includes(q.status)) openEditor()
  else {
    const row = h(`<div class="row"><button class="edit">${q.status === 'skipped_existing' ? 'Replace the existing answer' : 'Edit answer'}</button>${q.status === 'manual' && !q.master_action ? '<button class="ghost add">Add to knowledge base…</button>' : ''}</div>`).firstChild
    row.querySelector('.edit').onclick = openEditor
    row.querySelector('.add')?.addEventListener('click', async () => {
      if (!(await confirmDialog('Add to the knowledge base?', 'Write this answer into the knowledge-base sheet (fills the empty row, or adds a new row)?', 'Add'))) return
      try { const m = await api(`/api/questions/${q.id}/master`, { method: 'POST', body: { confirm: true } }); toast(m.action === 'filled' ? `Filled ${m.cell} in the knowledge base.` : `Added to the knowledge base${m.row ? ` (row ${m.row})` : ''}.`); rerender() } catch (e) { toast(e.message, true) }
    })
    ed.append(row)
  }
  return el

  function openEditor() {
    ed.innerHTML = ''
    const target = a.kind === 'sheet' ? `Save to client sheet (${esc(a.a_col + q.row)})` : 'Save answer'
    ed.append(h(`<div><label>Your answer <textarea placeholder="Write the answer…">${esc(['manual', 'answered'].includes(q.status) ? q.answer || '' : '')}</textarea></label>
      <div class="row"><button class="primary save">${target}</button><button class="ghost sug">Suggest from knowledge base</button></div><div class="sg" style="margin-top:12px"></div></div>`))
    const ta = ed.querySelector('textarea')
    let pickedKey = null
    ed.querySelector('.sug').onclick = async (e) => {
      const sg = ed.querySelector('.sg'); e.currentTarget.remove()
      sg.innerHTML = '<p class="small muted"><span class="spinner"></span> Looking for close entries…</p>'
      try {
        const list = await api(`/api/questions/${q.id}/suggestions`)
        sg.innerHTML = list.length ? '<h3>Closest knowledge-base entries</h3>' : '<p class="small muted">No close entries in the knowledge base.</p>'
        for (const s of list) {
          const c = h(`<div class="sugg"><div class="row between"><b class="mono">${esc(s.key)}</b><button class="ghost">Use this answer</button></div><div>${esc(s.question)}</div><div class="a">${esc(s.answer.slice(0, 500))}${s.answer.length > 500 ? '…' : ''}</div></div>`).firstChild
          c.querySelector('button').onclick = () => { ta.value = s.answer; pickedKey = s.key; ta.focus() }
          sg.append(c)
        }
      } catch (err) { sg.innerHTML = `<p class="error small">${esc(err.message)}</p>` }
    }
    ed.querySelector('.save').onclick = (e) => busy(e.currentTarget, async () => {
      let overwriteConfirmed = false
      if (q.status === 'skipped_existing') {
        overwriteConfirmed = await confirmDialog('Replace the existing answer?', `This question already has an answer${a.kind === 'sheet' ? ` in ${esc(a.a_col + q.row)}` : ''}. Saving replaces it.`, 'Replace', true)
        if (!overwriteConfirmed) return
      }
      const r = await api(`/api/questions/${q.id}/answer`, { method: 'POST', body: { answer: ta.value, masterKey: pickedKey, overwriteConfirmed } })
      toast(a.kind === 'sheet' ? `Saved to ${a.a_col}${q.row}.` : 'Saved.')
      ta.blur()
      if (r.masterAction) {
        const fill = r.masterAction === 'fill'
        const yes = await confirmDialog(fill ? 'Fill the answer in the knowledge base?' : 'Add to the knowledge base?',
          fill ? `Knowledge-base row ${esc(q.master_key)} has this question but no answer. Write this answer into it so future assessments get it automatically?` : 'Add this question and answer as a new row in the knowledge base, so future assessments answer it automatically?', fill ? 'Fill it in' : 'Add')
        if (yes) { try { const m = await api(`/api/questions/${q.id}/master`, { method: 'POST', body: { confirm: true } }); toast(m.action === 'filled' ? `Filled ${m.cell} in the knowledge base.` : 'Added to the knowledge base.') } catch (err) { toast(err.message, true) } }
      }
      rerender()
    })
  }
}

// ---------------- ask ----------------
async function askView() {
  const s = await api('/api/state')
  refreshSide(s)
  $view.innerHTML = pageHead('Ask', 'Type a question and get the approved answer from your knowledge base.')
  if (!s.kbs.length) { $view.append(h('<div class="notice warn"><div class="grow">Connect a <a href="#/kb">knowledge base</a> first.</div></div>')); return }
  $view.append(h(`<div class="cols-2"><div><div class="panel"><div class="pb">
    <label>Question <textarea name="q" style="min-height:90px" placeholder="e.g. Do you encrypt customer data at rest?"></textarea></label>
    <div class="row between">${kbSelect(s.kbs) ? `<div style="min-width:240px">${kbSelect(s.kbs)}</div>` : '<span></span>'}<button class="primary" id="ask">Find the answer</button></div></div></div><div id="result"></div></div>
    <div class="panel"><div class="ph"><h2>Recent questions</h2></div><div class="pb" id="recent"><p class="muted">Loading…</p></div></div></div>`))
  const ta = $view.querySelector('[name=q]')
  ta.onkeydown = (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) $view.querySelector('#ask').click() }
  const recent = async () => {
    const list = await api('/api/asks')
    const el = $view.querySelector('#recent')
    el.innerHTML = list.length ? `<ul class="toplist">${list.map((x) => `<li><a href="#" data-q="${esc(x.question)}" class="q" style="color:inherit">${esc(x.question)}</a><div class="small muted">${x.status === 'answered' ? '✓ answered' : x.status === 'empty_master' ? 'in the knowledge base without an answer' : 'not found'} · ${fmt(x.at)}</div></li>`).join('')}</ul>` : '<p class="muted">Nothing asked yet.</p>'
    el.querySelectorAll('[data-q]').forEach((a) => (a.onclick = (e) => { e.preventDefault(); ta.value = a.dataset.q; $view.querySelector('#ask').click() }))
  }
  recent()
  $view.querySelector('#ask').onclick = (e) => busy(e.currentTarget, async () => {
    const out = $view.querySelector('#result')
    const r = await api('/api/ask', { method: 'POST', body: { question: ta.value, kbId: $view.querySelector('[name=kbId]')?.value } })
    out.innerHTML = ''
    if (r.status === 'answered') {
      out.append(h(`<div class="panel"><div class="ph"><h2>Answer</h2><span class="hint">From ${esc(r.kb.name)}, row ${r.match.row}</span></div><div class="pb"><div class="answercard">${esc(r.match.answer)}</div>
        <p class="small muted" style="margin-top:10px">Matched: “${esc(r.match.question)}”</p><div class="row"><button class="copy">Copy answer</button><a class="btn ghost" href="${esc(r.kb.url)}" target="_blank" rel="noopener">Open the knowledge base ↗</a></div></div></div>`))
      out.querySelector('.copy').onclick = () => navigator.clipboard.writeText(r.match.answer).then(() => toast('Copied.'))
    } else {
      out.append(h(`<div class="panel"><div class="ph"><h2>${r.status === 'empty_master' ? 'In the knowledge base, but without an answer' : 'Not in the knowledge base yet'}</h2></div><div class="pb">
        <div class="answercard ${r.status === 'empty_master' ? 'empty' : 'miss'}">${r.status === 'empty_master' ? `Row ${r.match.row} asks “${esc(r.match.question)}” but has no answer.` : 'No confident match. Add the answer below so everyone gets it next time.'}</div>
        ${r.similar.length ? `<h3 style="margin-top:16px">Related answers</h3>${r.similar.map((x) => `<div class="sugg"><div class="row between"><b class="mono">${esc(x.key)}</b></div><div>${esc(x.question)}</div><div class="a">${esc(x.answer.slice(0, 400))}</div></div>`).join('')}` : ''}
        <h3 style="margin-top:16px">${r.status === 'empty_master' ? 'Fill in the answer' : 'Add to the knowledge base'}</h3>
        ${r.status === 'empty_master' ? '' : `<label>Question <input name="nq" value="${esc(r.question)}"></label>`}<label>Answer <textarea name="na"></textarea></label><button class="primary add">${r.status === 'empty_master' ? `Fill row ${r.match.row}` : 'Add to knowledge base'}</button></div></div>`))
      out.querySelector('.add').onclick = (ev) => busy(ev.currentTarget, async () => {
        const answer = out.querySelector('[name=na]').value.trim()
        if (!answer) throw new Error('Write the answer first.')
        if (!(await confirmDialog('Change the knowledge base?', r.status === 'empty_master' ? `Writes this answer into row ${r.match.row} of “${esc(r.kb.name)}”.` : `Adds a new row to “${esc(r.kb.name)}”.`, r.status === 'empty_master' ? 'Fill it in' : 'Add'))) return
        if (r.status === 'empty_master') await api(`/api/kb/${r.kb.id}/answer`, { method: 'POST', body: { row: r.match.row, answer, question: r.match.question, confirm: true } })
        else { const x = await api(`/api/kb/${r.kb.id}/add`, { method: 'POST', body: { question: out.querySelector('[name=nq]').value, answer, confirm: true } }); toast(`Added to row ${x.added[0]?.row ?? 'the end'}.`) }
        out.innerHTML = '<div class="notice ok"><div class="grow">Saved to the knowledge base.</div></div>'
      })
    }
    recent()
  })
}

// ---------------- pending answers ----------------
async function pendingView() {
  const q = query()
  let filters = { client: q.get('client') || '', type: '', search: '' }
  const draw = async () => {
    const p = await api(`/api/pending?${new URLSearchParams(Object.fromEntries(Object.entries(filters).filter(([, v]) => v)))}`)
    refreshSide()
    $view.innerHTML = pageHead('Pending answers', 'Questions no knowledge-base answer covered. Write the answers, then apply them to the clients and the knowledge base in one go.',
      `<button id="export">Export to a sheet tab</button><button id="import">Import from the sheet tab</button>`)
    $view.append(h(`<div class="panel"><div class="pb row">
      <select name="client" style="width:auto"><option value="">All clients</option>${p.clients.map((c) => `<option ${c === filters.client ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select>
      <select name="type" style="width:auto"><option value="">Not Found and Empty</option><option value="not_found" ${filters.type === 'not_found' ? 'selected' : ''}>Not Found only</option><option value="empty_master" ${filters.type === 'empty_master' ? 'selected' : ''}>Empty in knowledge base only</option></select>
      <input type="search" name="search" class="grow" placeholder="Search questions" value="${esc(filters.search)}"></div></div><div id="list"></div>`))
    const list = $view.querySelector('#list')
    if (!p.groups.length) list.append(h(`<div class="panel"><div class="empty"><b>Nothing is waiting</b>${filters.client || filters.type || filters.search ? 'Nothing matches these filters.' : 'Every question from finished assessments has an answer.'}</div></div>`))
    for (const g of p.groups) {
      const empty = g.types.includes('empty_master')
      const el = h(`<div class="pgroup ${g.draft.trim() ? 'ready' : ''}" data-key="${esc(g.key)}">
        <div class="row between" style="align-items:flex-start"><div class="q grow">${esc(g.text)}</div>${g.types.map(qchip).join(' ')}</div>
        <div class="who">${g.items.map((it) => `<span class="pill" title="${esc(KIND[it.kind])}">${esc(it.client)}${it.answerCell ? ` · ${esc(it.answerCell)}` : ''}</span>`).join('')}${g.items.some((i) => i.error) ? `<span class="small error">${esc(g.items.find((i) => i.error).error)}</span>` : ''}</div>
        <textarea placeholder="Write the answer…">${esc(g.draft)}</textarea>
        <div class="row between" style="margin-top:8px"><label class="row" style="margin:0;font-weight:500">${sw('kb', g.addToKb)} ${empty ? 'Fill the empty answer in the knowledge base' : 'Add to the knowledge base'}</label>
          <span class="row"><span class="small muted saved">${g.updatedAt ? 'Draft saved' : ''}</span><button class="ghost sug">Suggest</button></span></div><div class="sg"></div></div>`).firstChild
      const ta = el.querySelector('textarea'), kb = el.querySelector('[name=kb]')
      let t
      const save = async () => { try { await api('/api/pending/draft', { method: 'PUT', body: { key: g.key, answer: ta.value, addToKb: kb.checked } }); g.draft = ta.value; el.querySelector('.saved').textContent = 'Draft saved'; el.classList.toggle('ready', !!ta.value.trim()); bar() } catch (e) { toast(e.message, true) } }
      ta.oninput = () => { el.querySelector('.saved').textContent = 'Saving…'; clearTimeout(t); t = setTimeout(save, 600) }
      kb.onchange = save
      el.querySelector('.sug').onclick = async (e) => {
        const sg = el.querySelector('.sg'); sg.innerHTML = '<p class="small muted"><span class="spinner"></span> Looking…</p>'
        try {
          const s = await api(`/api/pending/suggest?key=${encodeURIComponent(g.key)}`)
          sg.innerHTML = s.length ? s.map((x, i) => `<div class="sugg"><div class="row between"><span class="small muted">Row ${x.row} · ${esc(x.question.slice(0, 120))}</span><button class="ghost" data-i="${i}">Use</button></div><div class="a">${esc(x.answer.slice(0, 400))}</div></div>`).join('') : '<p class="small muted">No close answers in the knowledge base.</p>'
          sg.querySelectorAll('[data-i]').forEach((b) => (b.onclick = () => { ta.value = s[Number(b.dataset.i)].answer; save() }))
        } catch (err) { sg.innerHTML = `<p class="small error">${esc(err.message)}</p>` }
        e.currentTarget.remove()
      }
      list.append(el)
    }
    const barEl = h('<div class="stickybar" hidden><b class="count"></b><span class="small muted grow">Nothing is written until you confirm.</span><button class="primary apply">Review &amp; apply</button></div>').firstChild
    $view.append(barEl)
    const bar = () => { const n = [...$view.querySelectorAll('.pgroup textarea')].filter((x) => x.value.trim()).length; barEl.hidden = !n; barEl.querySelector('.count').textContent = `${plural(n, 'answer')} ready` }
    bar()
    barEl.querySelector('.apply').onclick = (e) => busy(e.currentTarget, async () => { await new Promise((r) => setTimeout(r, 650)); await reviewAndApply(); draw() })
    const sel = (n) => $view.querySelector(`[name=${n}]`)
    sel('client').onchange = () => { filters.client = sel('client').value; draw() }
    sel('type').onchange = () => { filters.type = sel('type').value; draw() }
    sel('search').oninput = () => { clearTimeout(sel('search').t); sel('search').t = setTimeout(() => { filters.search = sel('search').value.trim(); draw().then(() => { const i = sel('search'); i.focus(); i.setSelectionRange(i.value.length, i.value.length) }) }, 300) }
    const pickKb = async (title, action) => p.kbs.length <= 1 ? p.kbs[0]?.id : modal(title, (body, close) => {
      body.append(h(`<p class="muted">${action}</p>${kbSelect(p.kbs)}<div class="row" style="justify-content:flex-end"><button class="primary ok">Continue</button></div>`))
      body.querySelector('.ok').onclick = () => close(body.querySelector('[name=kbId]').value)
    })
    $view.querySelector('#export').onclick = (e) => busy(e.currentTarget, async () => {
      const kbId = await pickKb('Export to a sheet tab', 'The questions go to a “Pending answers” tab in this knowledge base\'s spreadsheet, with columns Questions, Comment (the clients) and Answer.')
      if (!kbId) return
      const r = await api('/api/pending/export', { method: 'POST', body: { kbId } })
      toast(r.added ? `Added ${plural(r.added, 'question')} to the “Pending answers” tab.` : 'They were already exported.')
      if (r.url) window.open(r.url, '_blank', 'noopener')
    })
    $view.querySelector('#import').onclick = (e) => busy(e.currentTarget, async () => {
      const kbId = await pickKb('Import from the sheet tab', 'Answers typed in the “Answer” column of the “Pending answers” tab become drafts here. Nothing is written to the clients yet.')
      if (!kbId) return
      const r = await api('/api/pending/import', { method: 'POST', body: { kbId } })
      toast(r.imported ? `Imported ${plural(r.imported, 'answer')} as drafts.` : 'No new answers in the tab.'); draw()
    })
  }
  await draw()
}

async function reviewAndApply() {
  const p = await api('/api/pending/plan', { method: 'POST', body: {} })
  const ok = await modal('Review & apply', (body, close) => {
    body.append(h(`<div class="sumgrid"><div><span class="small muted">Answers</span><b>${p.answers}</b></div><div><span class="small muted">Client places</span><b>${p.clients.reduce((n, c) => n + c.cells, 0)}</b><span class="small muted">${plural(p.clients.length, 'client')}</span></div><div><span class="small muted">Knowledge base</span><b>${p.kb.reduce((n, k) => n + k.add + k.fill, 0)}</b><span class="small muted">${p.kb.map((k) => `${k.add} new, ${k.fill} filled`).join(' · ') || 'nothing'}</span></div></div>
      <div class="scroll"><table><thead><tr><th>Client</th><th>Where</th><th class="num">Answers</th></tr></thead><tbody>${p.clients.map((c) => `<tr><td>${esc(c.client)}</td><td>${esc(KIND[c.kind])}${c.error ? `<div class="small error">${esc(c.error)}</div>` : ''}</td><td class="num">${c.cells}</td></tr>`).join('')}</tbody></table>
      ${p.kb.length ? `<p class="small" style="margin-top:12px">${p.kb.map((k) => `<b>${esc(k.name)}</b>: ${plural(k.add, 'new row')}, ${plural(k.fill, 'empty answer')} filled.`).join('<br>')}</p>` : ''}
      ${p.conflicts.length ? `<div class="notice warn" style="margin-top:12px"><div class="grow"><b>${plural(p.conflicts.length, 'cell')} already ${p.conflicts.length === 1 ? 'has' : 'have'} text in the client sheet</b> (someone typed there since). They are skipped unless you tick them.
        ${p.conflicts.map((c) => `<label class="radio" style="display:flex"><input type="checkbox" value="${c.id}" style="width:auto"><span><b>${esc(c.client)} · ${esc(c.cell)}</b><br><span class="small">Now: “${esc(c.current.slice(0, 160))}”<br>Yours: “${esc(c.answer.slice(0, 160))}”</span></span></label>`).join('')}</div></div>` : ''}</div>
      <div class="row" style="justify-content:flex-end;margin-top:16px"><button class="cancel">Cancel</button><button class="primary go">Write ${plural(p.answers, 'answer')}</button></div>`))
    body.querySelector('.cancel').onclick = () => close(null)
    body.querySelector('.go').onclick = () => close({ overwrite: [...body.querySelectorAll('input[type=checkbox]:checked')].map((x) => Number(x.value)) })
  })
  if (!ok) return
  const r = await api('/api/pending/apply', { method: 'POST', body: { confirm: true, overwrite: ok.overwrite } })
  const written = r.clients.reduce((n, c) => n + c.written, 0)
  const errs = [...r.clients.filter((c) => c.error).map((c) => `${c.client}: ${c.error}`), ...r.kb.filter((k) => k.error).map((k) => `${k.name}: ${k.error}`)]
  await modal('Done', (body, close) => {
    body.append(h(`<p><b>${plural(written, 'answer')}</b> written to the clients.${r.kb.map((k) => ` ${esc(k.name)}: ${plural(k.added || 0, 'row')} added, ${k.filled || 0} filled.`).join('')}</p>
      ${r.skipped.length ? `<p class="small muted">${plural(r.skipped.length, 'cell')} skipped because ${r.skipped.length === 1 ? 'it' : 'they'} already had text — still in Pending answers.</p>` : ''}
      ${r.kb.flatMap((k) => k.skipped || []).length ? `<p class="small muted">${r.kb.flatMap((k) => k.skipped || []).map(esc).join('<br>')}</p>` : ''}
      ${errs.length ? `<div class="notice bad"><div class="grow">${errs.map(esc).join('<br>')}<div class="small">Answers that did not reach a client stay as drafts; apply again to retry. If only the knowledge base failed, open the assessment, pick the question and choose “Add to knowledge base”.</div></div></div>` : ''}
      <div class="row" style="justify-content:flex-end"><button class="primary ok">OK</button></div>`))
    body.querySelector('.ok').onclick = () => close(true)
  })
}

// ---------------- knowledge base ----------------
async function kbView(id) {
  const s = await api('/api/state')
  refreshSide(s)
  const kbs = s.kbs
  const current = kbs.find((k) => String(k.id) === String(id)) || kbs.find((k) => k.isDefault) || kbs[0]
  $view.innerHTML = pageHead('Knowledge base', 'Your approved answers stay in your own Google Sheet. AssessmentFlow reads it when it needs to and writes only when you add or change an answer here.', '<button class="primary" id="connectKb">+ Connect a knowledge base</button>')
  const sheetsOk = s.connections.find((c) => c.app === 'google-sheets')?.connected
  if (!sheetsOk) { $view.append(h('<div class="notice warn"><div class="grow">Connect Google Sheets in <a href="#/settings">Settings</a> first.</div></div>')); $view.querySelector('#connectKb').disabled = true; return }
  $view.querySelector('#connectKb').onclick = () => connectKb()
  if (!kbs.length) { $view.append(h('<div class="panel"><div class="empty"><b>No knowledge base yet</b>Connect the Google Sheet that holds your approved questions and answers — for example questions in column A and answers in column B.</div></div>')); connectKb(); return }
  $view.append(h(`<div>${kbs.map((k) => `<div class="kbcard ${k.id === current.id ? 'on' : ''}" data-id="${k.id}"><div class="ic"><img src="https://stuff.thingsofbrand.com/google.com/images/img4_googlesheet.png" width="20" height="20" alt=""></div><div class="grow"><b>${esc(k.name)}</b> ${k.isDefault ? '<span class="tag">Default</span>' : ''}<div class="small muted">${esc(k.spreadsheetName || 'Google Sheet')}${k.title ? ' › ' + esc(k.title) : ''} · questions in <b>${esc(k.qCol)}</b>, answers in <b>${esc(k.aCol)}</b> · ${k.count ?? '?'} questions, ${k.count != null ? k.count - (k.withAnswers || 0) : '?'} without an answer</div></div><a class="btn ghost" href="${esc(k.url)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">Open ↗</a></div>`).join('')}</div>`))
  $view.querySelectorAll('.kbcard').forEach((c) => (c.onclick = () => (location.hash = `#/kb/${c.dataset.id}`)))
  const panel = h(`<div class="panel"><div class="pb"><div class="tabs"><button data-t="entries" class="on">Questions &amp; answers</button><button data-t="add">Add</button><button data-t="log">Change log</button><button data-t="manage">Settings</button></div><div class="tb"></div></div></div>`).firstChild
  $view.append(panel)
  const tb = panel.querySelector('.tb')
  const tabs = { entries: () => kbEntries(tb, current), add: () => kbAdd(tb, current), log: () => kbLog(tb, current), manage: () => kbManage(tb, current, kbs) }
  panel.querySelectorAll('[data-t]').forEach((b) => (b.onclick = () => { panel.querySelectorAll('[data-t]').forEach((x) => x.classList.toggle('on', x === b)); tabs[b.dataset.t]() }))
  tabs.entries()

  function connectKb(existing) {
    modal(existing ? `Change “${existing.name}”` : 'Connect a knowledge base', (body, close) => {
      body.append(h(`<label>Name <input name="name" value="${esc(existing?.name || '')}" placeholder="e.g. Master sheet, MSG91, viaSocket"></label><div class="ch"></div>`))
      body.querySelector('.ch').append(sheetChooser({
        onTab: async (sel, out) => {
          out.innerHTML = '<p class="muted"><span class="spinner"></span> Reading the sheet…</p>'
          const d = await api('/api/kb/detect', { method: 'POST', body: { spreadsheetId: sel.spreadsheetId, gid: sel.gid } })
          out.innerHTML = ''
          out.append(h(`${colMap(d.headers, d.qCol, d.aCol)}<div class="notice ${d.sure ? '' : 'warn'}"><div class="grow">Questions in column <b>${d.qCol}</b>, answers in column <b>${d.aCol}</b>${d.headerRow ? ` (header in row ${d.headerRow})` : ''}. ${d.sure ? 'Looks right?' : 'Please check the columns.'}</div></div>
            <div class="inline"><label>Question column <input name="q" value="${d.qCol}" maxlength="2" size="4"></label><label>Answer column <input name="a" value="${d.aCol}" maxlength="2" size="4"></label><button class="primary">${existing ? 'Save' : 'Connect'}</button></div>`))
          out.querySelector('button').onclick = (e) => busy(e.currentTarget, async () => {
            const body2 = { ...sel, spreadsheetName: sel.name, name: body.querySelector('[name=name]').value || sel.name || sel.title, qCol: out.querySelector('[name=q]').value, aCol: out.querySelector('[name=a]').value, headerRow: d.headerRow }
            const r = await api(existing ? `/api/kb/${existing.id}` : '/api/kb', { method: existing ? 'PUT' : 'POST', body: body2 })
            toast(`Knowledge base saved: ${r.count} questions, ${r.withAnswers} with answers.`)
            close(true); location.hash = `#/kb/${r.id}`; route()
          })
        }
      }))
    })
  }
  kbView.connectKb = connectKb
}

async function kbEntries(tb, kb, fresh = false) {
  let filter = 'all', search = ''
  tb.innerHTML = '<p class="muted"><span class="spinner"></span> Reading the sheet…</p>'
  let d
  try { d = await api(`/api/kb/${kb.id}/entries${fresh ? '?fresh=1' : ''}`) } catch (e) { tb.innerHTML = `<div class="notice bad"><div class="grow">${esc(e.message)}</div></div>`; return }
  const draw = () => {
    const all = d.entries
    const list = all.filter((e) => (filter === 'all' || (filter === 'missing' && !e.answer) || (filter === 'dups' && e.duplicate)) && (!search || (e.question + ' ' + e.answer).toLowerCase().includes(search)))
    tb.innerHTML = ''
    tb.append(h(`<div class="row between" style="margin-bottom:12px"><div class="seg"><button data-f="all" class="${filter === 'all' ? 'on' : ''}">All <span class="faint">${all.length}</span></button><button data-f="missing" class="${filter === 'missing' ? 'on' : ''}">Missing answer <span class="faint">${all.filter((e) => !e.answer).length}</span></button><button data-f="dups" class="${filter === 'dups' ? 'on' : ''}">Possible duplicates <span class="faint">${all.filter((e) => e.duplicate).length}</span></button></div>
      <div class="row"><input type="search" placeholder="Search" value="${esc(search)}" style="width:240px"><button class="refresh">Refresh</button></div></div>
      <p class="small muted">Read from the sheet ${fmt(d.readAt)}.</p>
      <div style="overflow-x:auto"><table class="kbtable"><thead><tr><th style="width:64px">Row</th><th>Question</th><th>Answer</th><th style="width:110px"></th></tr></thead><tbody>
      ${list.slice(0, 500).map((e) => `<tr class="${e.answer ? '' : 'missing'}"><td class="mono"><a href="${esc(kb.url)}&range=${esc(kb.qCol + e.row)}" target="_blank" rel="noopener">${e.row}</a></td><td class="q">${esc(e.question)}${e.duplicate ? ' <span class="tag">duplicate</span>' : ''}</td><td class="a"><div class="ans">${e.answer ? esc(e.answer) : '<span class="faint">No answer yet</span>'}</div></td><td><button class="ghost" data-row="${e.row}">${e.answer ? 'Edit' : 'Fill in'}</button></td></tr>`).join('')}</tbody></table></div>
      ${list.length > 500 ? `<p class="small muted">Showing 500 of ${list.length}. Search to narrow it down.</p>` : ''}`))
    tb.querySelectorAll('[data-f]').forEach((b) => (b.onclick = () => { filter = b.dataset.f; draw() }))
    const si = tb.querySelector('input[type=search]')
    si.oninput = () => { clearTimeout(si.t); si.t = setTimeout(() => { search = si.value.trim().toLowerCase(); draw(); const i = tb.querySelector('input[type=search]'); i.focus(); i.setSelectionRange(i.value.length, i.value.length) }, 250) }
    tb.querySelector('.refresh').onclick = () => kbEntries(tb, kb, true)
    tb.querySelectorAll('[data-row]').forEach((b) => (b.onclick = () => {
      const e = all.find((x) => x.row === Number(b.dataset.row))
      modal(e.answer ? `Edit the answer in row ${e.row}` : `Fill in row ${e.row}`, (body, close) => {
        body.append(h(`<p class="muted">${esc(e.question)}</p><label>Answer <textarea name="a" style="min-height:160px">${esc(e.answer)}</textarea></label>
          ${e.answer ? '<p class="small muted">This replaces the answer in your knowledge-base sheet. The old text is kept in the change log.</p>' : ''}<div class="row" style="justify-content:flex-end"><button class="cancel">Cancel</button><button class="primary save">${e.answer ? 'Replace answer' : 'Save answer'}</button></div>`))
        body.querySelector('.cancel').onclick = () => close(null)
        body.querySelector('.save').onclick = (ev) => busy(ev.currentTarget, async () => {
          const answer = body.querySelector('[name=a]').value
          if (e.answer && !(await confirmDialog('Replace this answer?', `Row ${e.row} of “${esc(kb.name)}” will be changed.`, 'Replace', true))) return
          await api(`/api/kb/${kb.id}/answer`, { method: 'POST', body: { row: e.row, answer, question: e.question, mode: e.answer ? 'edit' : 'fill', confirm: true } })
          toast('Saved to the knowledge base.'); close(true); kbEntries(tb, kb, true)
        })
      })
    }))
  }
  draw()
}

function kbAdd(tb, kb) {
  tb.innerHTML = ''
  tb.append(h(`<div class="cols-2"><div><h3>Add one question</h3>
    <label>Question <textarea name="q" style="min-height:80px"></textarea></label><div class="simq"></div>
    <label>Answer <textarea name="a" style="min-height:120px"></textarea></label><button class="primary one">Add to knowledge base</button></div>
    <div><h3>Add many at once</h3><p class="small muted">Paste rows from a spreadsheet (question, Tab, answer), or one per line as <span class="mono">question | answer</span>, or a CSV with two columns.</p>
    <label><textarea name="bulk" class="mono" style="min-height:200px" placeholder="Do you have ISO 27001?&#9;Yes, certified since 2021."></textarea></label><button class="prev">Preview</button><div class="bp" style="margin-top:12px"></div></div></div>`))
  const q = tb.querySelector('[name=q]'), sim = tb.querySelector('.simq')
  q.oninput = () => { clearTimeout(q.t); q.t = setTimeout(async () => {
    if (q.value.trim().length < 8) { sim.innerHTML = ''; return }
    try {
      const r = await api(`/api/kb/${kb.id}/similar`, { method: 'POST', body: { question: q.value } })
      sim.innerHTML = r.exact ? `<div class="notice warn"><div class="grow">Already in row ${r.exact.row}${r.exact.answer ? '' : ' (without an answer)'}.</div></div>` : r.similar?.length ? `<div class="notice"><div class="grow small"><b>Similar questions already there:</b><br>${r.similar.map((x) => `Row ${x.row}: ${esc(x.question.slice(0, 140))}`).join('<br>')}</div></div>` : ''
    } catch { sim.innerHTML = '' }
  }, 450) }
  tb.querySelector('.one').onclick = (e) => busy(e.currentTarget, async () => {
    const question = q.value.trim(), answer = tb.querySelector('[name=a]').value.trim()
    if (!question) throw new Error('Write the question.')
    if (!(await confirmDialog('Add to the knowledge base?', `A new row is added to “${esc(kb.name)}”.`, 'Add'))) return
    const r = await api(`/api/kb/${kb.id}/add`, { method: 'POST', body: { question, answer, confirm: true } })
    toast(`Added to row ${r.added[0]?.row ?? 'the end'}.`); q.value = ''; tb.querySelector('[name=a]').value = ''; sim.innerHTML = ''
  })
  tb.querySelector('.prev').onclick = (e) => busy(e.currentTarget, async () => {
    const rows = await api(`/api/kb/${kb.id}/bulk-preview`, { method: 'POST', body: { text: tb.querySelector('[name=bulk]').value } })
    const fresh = rows.filter((r) => !r.existingRow && !r.repeated)
    const bp = tb.querySelector('.bp')
    bp.innerHTML = `<div class="scroll" style="max-height:300px;overflow:auto;border:1px solid var(--line);border-radius:10px"><table><tbody>${rows.map((r) => `<tr><td class="small">${esc(r.question)}</td><td class="small muted">${esc(r.answer.slice(0, 80))}</td><td>${r.existingRow ? `<span class="tag">in row ${r.existingRow}</span>` : r.repeated ? '<span class="tag">repeated</span>' : '<span class="chip q-answered">new</span>'}</td></tr>`).join('')}</tbody></table></div>
      <div class="row" style="margin-top:10px"><button class="primary go" ${fresh.length ? '' : 'disabled'}>Add ${plural(fresh.length, 'row')}</button><span class="small muted">${rows.length - fresh.length ? `${rows.length - fresh.length} skipped (already there)` : ''}</span></div>`
    bp.querySelector('.go').onclick = (ev) => busy(ev.currentTarget, async () => {
      if (!(await confirmDialog('Add these rows?', `${plural(fresh.length, 'row')} are added to “${esc(kb.name)}” in one write.`, 'Add'))) return
      const r = await api(`/api/kb/${kb.id}/bulk`, { method: 'POST', body: { confirm: true, rows: fresh } })
      toast(`Added ${plural(r.added.length, 'row')}.`); bp.innerHTML = ''; tb.querySelector('[name=bulk]').value = ''
    })
  })
}

async function kbLog(tb, kb) {
  tb.innerHTML = '<p class="muted">Loading…</p>'
  const log = await api(`/api/kb/${kb.id}/changes`)
  const src = { manual: 'Knowledge base page', bulk: 'Bulk add', pending: 'Pending answers', assessment: 'Assessment review', ask: 'Ask' }
  tb.innerHTML = log.length ? `<table><thead><tr><th>When</th><th>Change</th><th>Row</th><th>Question / answer</th><th>From</th></tr></thead><tbody>${log.map((c) => `<tr><td class="small muted" style="white-space:nowrap">${fmt(c.at)}</td><td>${c.action === 'add' ? 'Added' : c.action === 'fill' ? 'Filled' : 'Edited'}</td><td class="mono">${c.row ?? '—'}</td><td class="small">${esc((c.question || '').slice(0, 120))}${c.before ? `<div class="muted">Was: ${esc(c.before.slice(0, 120))}</div>` : ''}<div>Now: ${esc((c.after || '').slice(0, 160))}</div></td><td class="small muted">${src[c.source] || esc(c.source)}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">No changes made from AssessmentFlow yet.</p>'
}

function kbManage(tb, kb, kbs) {
  tb.innerHTML = ''
  tb.append(h(`<div style="max-width:560px"><label>Name <input name="name" value="${esc(kb.name)}"></label><div class="row"><button class="save">Save name</button>${kb.isDefault ? '<span class="tag">Default for new assessments</span>' : '<button class="def">Make default</button>'}</div>
    <hr style="border:0;border-top:1px solid var(--line);margin:20px 0"><p class="small muted">Sheet: ${esc(kb.spreadsheetName || '')} › ${esc(kb.title || '')} · questions in ${esc(kb.qCol)}, answers in ${esc(kb.aCol)}${kb.headerRow ? ` · header in row ${kb.headerRow}` : ''}</p>
    <div class="row"><button class="change">Change sheet or columns</button><button class="danger rm">Disconnect</button></div><p class="small muted" style="margin-top:8px">Disconnecting only removes the link from AssessmentFlow. Your sheet is not changed.</p></div>`))
  tb.querySelector('.save').onclick = (e) => busy(e.currentTarget, async () => { await api(`/api/kb/${kb.id}`, { method: 'PATCH', body: { name: tb.querySelector('[name=name]').value } }); toast('Saved.'); route() })
  tb.querySelector('.def')?.addEventListener('click', (e) => busy(e.currentTarget, async () => { await api(`/api/kb/${kb.id}`, { method: 'PATCH', body: { isDefault: true } }); toast('Now the default.'); route() }))
  tb.querySelector('.change').onclick = () => kbView.connectKb(kb)
  tb.querySelector('.rm').onclick = async () => {
    if (!(await confirmDialog(`Disconnect “${kb.name}”?`, `AssessmentFlow stops using this sheet.${kbs.length === 1 ? ' New assessments need a knowledge base, so connect another one.' : ''} The sheet itself is not changed.`, 'Disconnect', true))) return
    try { await api(`/api/kb/${kb.id}`, { method: 'DELETE' }); location.hash = '#/kb'; route() } catch (e) { toast(e.message, true) }
  }
}

// ---------------- notifications ----------------
async function notifyView() {
  const [s, n] = await Promise.all([api('/api/state'), api('/api/notify')])
  refreshSide(s)
  const gmailOk = s.connections.find((c) => c.app === 'gmail')?.connected, slackOk = s.connections.find((c) => c.app === 'slack')?.connected
  $view.innerHTML = pageHead('Notifications', 'Who hears about what, and exactly what the email and Slack messages say.')
  if (!gmailOk || !slackOk) $view.append(h(`<div class="notice warn"><div class="grow">${[!gmailOk && 'Gmail', !slackOk && 'Slack'].filter(Boolean).join(' and ')} ${!gmailOk && !slackOk ? 'are' : 'is'} not connected, so those messages can't be sent. <a href="#/settings">Connect in Settings</a>.</div></div>`))
  const r = n.recipients
  // recipients
  const rec = h(`<div class="panel"><div class="ph"><h2>Recipients</h2></div><div class="pb"><div class="grid2">
    <label>Email to <input name="emailTo" value="${esc(r.emailTo.join(', '))}" placeholder="legal@company.com, security@company.com"><span class="help">Separate with commas. Sent from the connected Gmail account.</span></label>
    <label>CC <input name="cc" value="${esc(r.cc.join(', '))}" placeholder="optional"></label>
    <label>Reply-to <input name="replyTo" value="${esc(r.replyTo)}" placeholder="optional, one address"></label>
    <label>Sender name <input name="senderName" value="${esc(r.senderName)}" placeholder="e.g. Manish Dhamnodiya"><span class="help">Shown as the email sender and under “Regards,”.</span></label>
    <label>Slack channels <div class="chans"></div></label>
    <label>Slack bot name <input name="botName" value="${esc(r.botName)}" placeholder="defaults to the sender name"></label>
    <label>Daily summary time <input name="digestTime" type="time" value="${esc(r.digestTime)}"><span class="help">In ${esc(s.options.timeZone)}. Turn the summary on below.</span></label></div>
    <button class="primary save">Save recipients</button></div></div>`).firstChild
  $view.append(rec)
  let chans = () => r.slackChannels
  if (slackOk) chans = multiChannel(rec.querySelector('.chans'), r.slackChannels)
  else rec.querySelector('.chans').innerHTML = '<p class="small muted" style="margin-top:6px">Connect Slack to pick channels.</p>'
  rec.querySelector('.save').onclick = (e) => busy(e.currentTarget, async () => {
    const v = (k) => rec.querySelector(`[name=${k}]`).value
    await api('/api/settings', { method: 'PUT', body: { notifications: { emailTo: v('emailTo'), cc: v('cc'), replyTo: v('replyTo'), senderName: v('senderName'), botName: v('botName'), slackChannels: chans(), digestTime: v('digestTime') } } })
    toast('Recipients saved.')
  })
  // rules
  const ev = Object.entries(n.events)
  const rules = h(`<div class="panel"><div class="ph"><h2>When to send</h2><span class="hint">Automatic messages go once per assessment</span></div><div class="pb flush"><table class="rules"><thead><tr><th>Event</th><th>Email</th><th>Slack</th></tr></thead><tbody>
    ${ev.map(([k, e]) => `<tr><td><b>${esc(e.label)}</b><div class="small muted">${esc(e.help)}</div></td><td>${sw(`${k}.email`, n.rules[k].email)}</td><td>${sw(`${k}.slack`, n.rules[k].slack)}</td></tr>`).join('')}</tbody></table></div></div>`).firstChild
  $view.append(rules)
  rules.querySelectorAll('input').forEach((i) => (i.onchange = async () => {
    const body = Object.fromEntries(ev.map(([k]) => [k, { email: rules.querySelector(`[name="${k}.email"]`).checked, slack: rules.querySelector(`[name="${k}.slack"]`).checked }]))
    try { await api('/api/notify/rules', { method: 'PUT', body }); toast('Saved.') } catch (e) { toast(e.message, true) }
  }))
  // templates
  const tp = h(`<div class="panel"><div class="ph"><h2>Messages</h2><span class="hint">Edit the words; values in {{ }} are filled in for each assessment</span></div><div class="pb">
    <div class="row" style="margin-bottom:14px"><select name="event" style="width:auto">${ev.map(([k, e]) => `<option value="${k}">${esc(e.label)}</option>`).join('')}</select><div class="seg"><button data-c="email" class="on">Email</button><button data-c="slack">Slack</button></div><span class="custom small muted"></span></div>
    <div class="cols-2 tplgrid"><div class="editor"></div><div><div class="row between" style="margin-bottom:8px"><h3 style="margin:0">Preview</h3><span class="small muted pvnote"></span></div><div class="pv"></div></div></div></div></div>`).firstChild
  $view.append(tp)
  let event = 'manual', channel = 'email'
  tp.querySelector('[name=event]').value = event
  const phChips = Object.entries(n.placeholders).filter(([k]) => channel === 'email' || !/_button$|^regards$|^questions_table$/.test(k))
  const drawEditor = () => {
    const T = n.templates[event]
    tp.querySelector('.custom').textContent = T.custom[channel] ? 'Customised' : 'Default text'
    const ed = tp.querySelector('.editor'); ed.innerHTML = ''
    const chipsFor = Object.entries(n.placeholders).filter(([k]) => channel === 'email' || !/_button$|^regards$|^questions_table$/.test(k))
    void phChips
    ed.append(h(`${channel === 'email' ? `<label>Subject <input name="subject" value="${esc(T.email.subject)}"></label><label>Message <textarea name="body" class="mono" style="min-height:280px">${esc(T.email.body)}</textarea><span class="help">Blank line = new paragraph. **bold** for bold. Buttons and tables are placeholders.</span></label>` : `<label>Slack message <textarea name="text" class="mono" style="min-height:280px">${esc(T.slack.text)}</textarea><span class="help">Slack formatting: *bold*, _italic_, links as plain URLs.</span></label>`}
      <div class="small muted">Insert:</div><div class="ph-chips">${chipsFor.map(([k, l]) => `<button type="button" data-ph="${k}" title="${esc(l)}">{{${k}}}</button>`).join('')}</div>
      <div class="row"><button class="primary save">Save</button><button class="reset">Reset to default</button><span class="grow"></span>${channel === 'email' ? '<input name="testTo" placeholder="you@company.com" style="width:200px">' : '<div class="tc" style="width:220px"></div>'}<button class="test">Send test</button></div>`))
    let lastField = ed.querySelector(channel === 'email' ? '[name=body]' : '[name=text]')
    ed.querySelectorAll('input[name=subject], textarea').forEach((f) => (f.onfocus = () => (lastField = f)))
    ed.querySelectorAll('[data-ph]').forEach((b) => (b.onclick = () => { const f = lastField; const t = `{{${b.dataset.ph}}}`; const i = f.selectionStart ?? f.value.length; f.value = f.value.slice(0, i) + t + f.value.slice(f.selectionEnd ?? i); f.focus(); f.setSelectionRange(i + t.length, i + t.length); preview() }))
    ed.querySelectorAll('input[name=subject], textarea').forEach((f) => (f.oninput = () => { clearTimeout(f.t); f.t = setTimeout(preview, 400) }))
    const tpl = () => ({ email: channel === 'email' ? { subject: ed.querySelector('[name=subject]').value, body: ed.querySelector('[name=body]').value } : T.email, slack: channel === 'slack' ? { text: ed.querySelector('[name=text]').value } : T.slack })
    let testChan = r.slackChannels[0] || null
    if (channel === 'slack' && slackOk) picker(ed.querySelector('.tc'), 'slackChannel', { placeholder: 'Test channel…', initial: testChan, onPick: (o) => (testChan = o) })
    ed.querySelector('.save').onclick = (e) => busy(e.currentTarget, async () => { await api(`/api/notify/templates/${event}/${channel}`, { method: 'PUT', body: tpl()[channel] }); n.templates[event][channel] = tpl()[channel]; n.templates[event].custom[channel] = true; toast('Message saved.'); drawEditor() })
    ed.querySelector('.reset').onclick = (e) => busy(e.currentTarget, async () => {
      if (!(await confirmDialog('Reset to the default text?', 'Your changes to this message are replaced by the default.', 'Reset'))) return
      await api(`/api/notify/templates/${event}/${channel}`, { method: 'PUT', body: { reset: true } }); n.templates[event][channel] = n.defaults[event][channel]; n.templates[event].custom[channel] = false; toast('Reset.'); drawEditor()
    })
    ed.querySelector('.test').onclick = (e) => busy(e.currentTarget, async () => {
      const to = channel === 'email' ? ed.querySelector('[name=testTo]').value.trim() : testChan
      await api('/api/notify/test', { method: 'POST', body: { event, channel, to, tpl: tpl() } })
      toast(`Test sent to ${channel === 'email' ? to : '#' + (to.label || to.value)}.`)
    })
    async function preview() {
      const pv = tp.querySelector('.pv')
      try {
        const m = await api('/api/notify/preview', { method: 'POST', body: { event, tpl: tpl() } })
        tp.querySelector('.pvnote').textContent = m.sample ? 'With example data' : 'With your latest assessment'
        if (channel === 'email') { pv.innerHTML = `<div class="small" style="margin-bottom:6px"><b>Subject:</b> ${esc(m.subject)}</div><iframe class="mailprev" sandbox="allow-same-origin" title="Email preview"></iframe>`; const fr = pv.querySelector('iframe'); fr.onload = () => { try { fr.contentDocument.body.style.zoom = Math.max(0.72, Math.min(1, (fr.clientWidth - 4) / 740)) } catch { /* preview only */ } }; fr.srcdoc = m.html }
        else pv.innerHTML = `<div class="slackprev">${esc(m.slack).replace(/\*([^*\n]+)\*/g, '<b>$1</b>').replace(/(^|\s)_([^_\n]+)_/g, '$1<i>$2</i>')}</div>`
      } catch (e) { pv.innerHTML = `<p class="error small">${esc(e.message)}</p>` }
    }
    preview()
  }
  tp.querySelector('[name=event]').onchange = (e) => { event = e.target.value; drawEditor() }
  tp.querySelectorAll('[data-c]').forEach((b) => (b.onclick = () => { channel = b.dataset.c; tp.querySelectorAll('[data-c]').forEach((x) => x.classList.toggle('on', x === b)); drawEditor() }))
  drawEditor()
  // log
  const log = await api('/api/messages')
  const lp = h(`<div class="panel"><div class="ph"><h2>Message log</h2><span class="hint">The last 200</span></div><div class="pb flush" style="overflow-x:auto">${log.length ? `<table class="loglist"><thead><tr><th>When</th><th>Message</th><th>To</th><th>Status</th><th></th></tr></thead><tbody>${log.map((m) => `<tr><td class="small muted" style="white-space:nowrap">${fmt(m.at)}</td><td>${m.event === 'reply' ? 'Answers sent back' : esc(EVENT_LABEL[m.event] || m.event)}${m.test ? ' <span class="tag">test</span>' : ''}<div class="small muted">${m.client_name ? `<a href="#/a/${m.assessment_id}">${esc(m.client_name)}</a> · ` : ''}${m.channel === 'email' ? 'Email' : m.channel === 'slack' ? 'Slack' : 'Google Doc'}</div></td><td class="small">${esc(m.recipients || '')}</td><td>${m.status === 'sent' ? '<span class="chip s-Completed">Sent</span>' : m.status === 'failed' ? `<span class="chip s-Failed">Failed</span><div class="small error">${esc(m.error || '')}</div>` : '<span class="chip s-In-Progress">Sending</span>'}</td><td>${m.status === 'failed' && m.event !== 'reply' ? `<button class="ghost" data-retry="${m.id}">Retry</button>` : ''}</td></tr>`).join('')}</tbody></table>` : '<p class="muted" style="padding:16px 18px;margin:0">No messages yet.</p>'}</div></div>`).firstChild
  $view.append(lp)
  lp.querySelectorAll('[data-retry]').forEach((b) => (b.onclick = () => busy(b, async () => { const x = await api(`/api/messages/${b.dataset.retry}/retry`, { method: 'POST' }); toast(x.sent ? 'Sent.' : x.error || 'Failed again.', !x.sent); route() })))
}

// ---------------- settings ----------------
async function settingsView() {
  const s = await api('/api/state')
  refreshSide(s)
  connectData = await api('/api/viasocket/token').catch((e) => { toast(e.message, true); return null }) // embed token only
  loadConnectScript().catch(() => {})
  const sheetsOk = s.connections.find((c) => c.app === 'google-sheets')?.connected
  const gmailOk = s.connections.find((c) => c.app === 'gmail')?.connected
  const slackOk = s.connections.find((c) => c.app === 'slack')?.connected
  $view.innerHTML = pageHead('Settings', 'Shared by the whole team.')
  $view.append(h(`<div class="panel">
      <div class="srow" id="apps"><div><h2>Connected apps</h2><p>Connections belong to the team, not to one person. They are made through viaSocket; AssessmentFlow never sees your passwords.</p></div><div class="body"></div></div>
      <div class="srow" id="prompt"><div><h2>Matching prompt</h2><p>The instructions AI follows to match a client's questions to your knowledge base. Change the wording to suit your team; the answer format is always checked.</p></div><div class="body"></div></div>
      <div class="srow" id="intake"><div><h2>Questions by email and Slack <span class="faint" style="font-weight:500">· optional</span></h2><p>Forward questionnaires to a Gmail label, or ask in a Slack channel: AssessmentFlow answers in the same thread. viaSocket checks every 5 minutes.</p></div><div class="body"></div></div>
      <div class="srow" id="tracker"><div><h2>Tracker sheet <span class="faint" style="font-weight:500">· optional</span></h2><p>Keep the old tracker: a row with Status = <b>New</b> starts an assessment, and Status, Processed At and the counts are written back.</p></div><div class="body"></div></div>
      <div class="srow" id="advanced"><div><h2>Processing</h2><p>How questions are sent to AI and what is written in cells that couldn't be answered.</p></div><div class="body"></div></div>
    </div>`))
  const appsEl = $view.querySelector('#apps .body')
  for (const c of s.connections) appsEl.append(appRow(c))

  // prompt
  const pEl = $view.querySelector('#prompt .body')
  const pr = await api('/api/prompt')
  pEl.append(h(`<div class="row between" style="margin-bottom:6px"><span class="small ${pr.isDefault ? 'muted' : ''}">${pr.isDefault ? 'Using the default prompt.' : '<b>Using your own prompt.</b>'}</span><span class="small muted">Must keep <span class="mono">{{CLIENT_QUESTIONS_JSON}}</span> and <span class="mono">{{MASTER_QUESTIONS_JSON}}</span></span></div>
    <textarea name="prompt" class="mono" style="min-height:300px">${esc(pr.text)}</textarea>
    <div class="row" style="margin-top:10px"><button class="primary save">Save prompt</button><button class="try">Try it…</button><button class="reset" ${pr.isDefault ? 'disabled' : ''}>Reset to default</button>${pr.history.length ? '<button class="ghost hist">Earlier versions</button>' : ''}</div>`))
  const pta = pEl.querySelector('[name=prompt]')
  pEl.querySelector('.save').onclick = (e) => busy(e.currentTarget, async () => {
    if (!(await confirmDialog('Use this prompt?', 'New assessments, the Ask page and retries use it from now on. The previous version is kept under “Earlier versions”.', 'Save'))) return
    await api('/api/prompt', { method: 'PUT', body: { text: pta.value } }); toast('Prompt saved.'); route()
  })
  pEl.querySelector('.reset').onclick = (e) => busy(e.currentTarget, async () => {
    if (!(await confirmDialog('Go back to the default prompt?', 'Your prompt is kept under “Earlier versions”.', 'Reset'))) return
    await api('/api/prompt', { method: 'DELETE' }); toast('Back to the default prompt.'); route()
  })
  pEl.querySelector('.hist')?.addEventListener('click', () => modal('Earlier versions', (body, close) => {
    body.append(h(`<div class="scroll">${pr.history.map((x, i) => `<div class="sugg"><div class="row between"><b>${fmt(x.savedAt)}${x.wasDefault ? ' · default' : ''}</b><button class="ghost" data-i="${i}">Put in the editor</button></div><pre class="mono" style="white-space:pre-wrap;max-height:160px;overflow:auto;margin:6px 0 0">${esc(x.text.slice(0, 1500))}${x.text.length > 1500 ? '…' : ''}</pre></div>`).join('')}</div>`))
    body.querySelectorAll('[data-i]').forEach((b) => (b.onclick = () => { pta.value = pr.history[Number(b.dataset.i)].text; close(true); toast('Loaded into the editor — click Save prompt to use it.') }))
  }))
  pEl.querySelector('.try').onclick = () => modal('Try the prompt', (body) => {
    body.append(h(`<p class="muted small">Runs the prompt in the editor (saved or not) on a few questions. Nothing is written anywhere.</p>${kbSelect(s.kbs)}<label>Questions, one per line <textarea name="qs" placeholder="Is customer data encrypted at rest?&#10;Do you have cyber insurance?"></textarea></label><button class="primary run">Run</button><div class="res" style="margin-top:12px"></div>`))
    body.querySelector('.run').onclick = (e) => busy(e.currentTarget, async () => {
      const r = await api('/api/prompt/test', { method: 'POST', body: { text: pta.value, kbId: body.querySelector('[name=kbId]')?.value, questions: body.querySelector('[name=qs]').value } })
      body.querySelector('.res').innerHTML = `<table><thead><tr><th>Question</th><th>Matched</th></tr></thead><tbody>${r.results.map((x) => `<tr><td class="small">${esc(x.question)}</td><td class="small">${x.key ? `<b class="mono">${esc(x.key)}</b> ${esc(x.kbQuestion)}<div class="muted">${esc((x.answer || 'no answer in the knowledge base').slice(0, 200))}</div>` : '<span class="chip q-not_found">Not Found</span>'}</td></tr>`).join('')}</tbody></table>${r.retried ? '<p class="small muted">The first answer was not valid, so AI was asked again.</p>' : ''}`
    })
  })

  // email + Slack intake
  const iEl = $view.querySelector('#intake .body')
  const ei = s.intake.email, si = s.intake.slack
  iEl.append(h(`<div class="app-row" style="align-items:flex-start"><img src="https://stuff.thingsofbrand.com/gmail.com/images/imge_idrA5FDGTH_1763454052978.svg" alt=""><div class="grow"><b>Email</b><span class="small muted">${ei?.on ? `On — watching the label <b>${esc(ei.label?.label || ei.label?.value || '')}</b>. Questions in the email or an attached Excel, Word or PDF are answered by replying to the sender with the filled file.` : 'Emails with this Gmail label are answered automatically: the sender gets a reply with the filled file.'}</span>
      ${gmailOk ? `<div class="row" style="margin-top:10px"><div class="lp" style="width:260px"></div>${ei?.on ? '<button class="off">Turn off</button>' : '<button class="primary on" disabled>Turn on</button>'}</div>` : '<div class="small error" style="margin-top:6px">Connect Gmail first.</div>'}</div></div>
    <div class="app-row" style="align-items:flex-start"><img src="https://stuff.thingsofbrand.com/slack.com/images/img668216333e_slack.jpg" alt=""><div class="grow"><b>Slack</b><span class="small muted">${si?.on ? `On — watching ${(si.channels || []).map((c) => '#' + esc(c.label || c.value)).join(', ')}. Questions get an answer in the thread; unknown ones go to Pending answers and are answered in the thread later.` : 'A question asked in these channels gets the approved answer in the thread.'}</span>
      ${slackOk ? `<div style="margin-top:10px"><div class="sc"></div><div class="row" style="margin-top:8px">${si?.on ? '<button class="off">Turn off</button><button class="primary on">Update channels</button>' : '<button class="primary on">Turn on</button>'}</div></div>` : '<div class="small error" style="margin-top:6px">Connect Slack first.</div>'}</div></div>`))
  const [emailRow, slackRow] = iEl.querySelectorAll('.app-row')
  if (gmailOk) {
    let label = ei?.label || null
    picker(emailRow.querySelector('.lp'), 'gmailLabel', { placeholder: 'Pick a Gmail label…', initial: label, onPick: (o) => { label = o; const b = emailRow.querySelector('.on'); if (b) b.disabled = false } })
    emailRow.querySelector('.on')?.addEventListener('click', (e) => busy(e.currentTarget, async () => { await api('/api/intake/email', { method: 'POST', body: { label } }); toast('Email intake is on.'); route() }))
    emailRow.querySelector('.off')?.addEventListener('click', (e) => busy(e.currentTarget, async () => { await api('/api/intake/email', { method: 'DELETE' }); toast('Email intake is off.'); route() }))
  }
  if (slackOk) {
    const get = multiChannel(slackRow.querySelector('.sc'), si?.channels || [])
    slackRow.querySelector('.on').onclick = (e) => busy(e.currentTarget, async () => { await api('/api/intake/slack', { method: 'POST', body: { channels: get() } }); toast('Slack questions are on.'); route() })
    slackRow.querySelector('.off')?.addEventListener('click', (e) => busy(e.currentTarget, async () => { await api('/api/intake/slack', { method: 'DELETE' }); toast('Slack questions are off.'); route() }))
  }

  // tracker
  const tEl = $view.querySelector('#tracker .body')
  if (s.tracker) {
    tEl.append(h(`<div class="notice ${s.tracker.subscribed ? 'ok' : ''}"><div class="grow"><b>${esc(s.tracker.name || 'Tracker')}</b> › ${esc(s.tracker.title || '')}<div class="small">Intake is <b>${s.tracker.subscribed ? 'on' : 'off'}</b>. ${s.tracker.subscribed ? 'viaSocket checks the sheet every 5 minutes.' : ''} Add “New” (and “Failed”) to the Status dropdown.</div></div><a href="${esc(s.tracker.url)}" target="_blank" rel="noopener" class="small">Open ↗</a></div>
      <div class="row"><button class="primary" id="tOn" ${s.tracker.subscribed ? 'hidden' : ''}>Turn intake on</button><button id="tOff" ${s.tracker.subscribed ? '' : 'hidden'}>Turn intake off</button><button class="ghost" id="tRemove" ${s.tracker.subscribed ? 'hidden' : ''}>Remove tracker</button></div>`))
    tEl.querySelector('#tOn').onclick = (e) => busy(e.currentTarget, async () => { await api('/api/tracker/subscribe', { method: 'POST' }); toast('Tracker intake is on.'); route() })
    tEl.querySelector('#tOff').onclick = (e) => busy(e.currentTarget, async () => { await api('/api/tracker/subscribe', { method: 'DELETE' }); toast('Tracker intake is off.'); route() })
    tEl.querySelector('#tRemove').onclick = (e) => busy(e.currentTarget, async () => { await api('/api/settings/tracker', { method: 'DELETE' }); route() })
  } else if (sheetsOk) {
    const wrap = h('<details><summary>Choose the tracker sheet</summary><div style="margin-top:12px"></div></details>').firstChild
    wrap.querySelector('div').append(sheetChooser({
      onTab: async (sel, out) => {
        out.innerHTML = ''
        const b = h('<button class="primary">Use this tracker</button>').firstChild
        b.onclick = () => busy(b, async () => { await api('/api/settings/tracker', { method: 'POST', body: sel }); toast('Tracker saved.'); route() })
        out.append(b)
      }
    }))
    tEl.append(wrap)
  } else tEl.append(h('<p class="muted">Connect Google Sheets first.</p>'))

  // processing
  const o = s.options
  const aEl = $view.querySelector('#advanced .body')
  aEl.append(h(`<div class="grid2">
    <label>Your company and product names <input name="companyNames" value="${esc((o.companyNames || []).join(', '))}" placeholder="e.g. Walkover, MSG91"><span class="help">Finds your response column (like “MSG91 Responses”) in client sheets and files.</span></label>
    <label>Time zone <input name="timeZone" value="${esc(o.timeZone)}"><span class="help">For "Processed At" in the tracker (dd/mm/yyyy HH:mm) and the daily summary.</span></label>
    <label>Questions per batch <input name="batchSize" type="number" min="1" max="50" value="${o.batchSize}"></label>
    <label>AI model <input name="model" value="${esc(o.model)}"></label>
    <label>Text for "Not Found" cells <input name="markerNotFound" value="${esc(o.markerNotFound)}" placeholder="Leave the cell empty"></label>
    <label>Text for "Empty in knowledge base" cells <input name="markerEmpty" value="${esc(o.markerEmpty)}" placeholder="Leave the cell empty"></label></div>
    <p class="small muted">Counts always come from AssessmentFlow, never from the text in the sheet.</p>
    <button class="primary" id="saveAdv">Save</button>`))
  aEl.querySelector('#saveAdv').onclick = (e) => busy(e.currentTarget, async () => {
    const v = (k) => aEl.querySelector(`[name=${k}]`).value
    await api('/api/settings', { method: 'PUT', body: { batchSize: Number(v('batchSize')), model: v('model'), markerNotFound: v('markerNotFound'), markerEmpty: v('markerEmpty'), companyNames: v('companyNames'), timeZone: v('timeZone').trim() } })
    toast('Saved.')
  })
}

route()
refreshSide()
