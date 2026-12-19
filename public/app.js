import { connect, loadConnectScript } from '/vendor/viasocket-browser.js'

const $view = document.getElementById('view')
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content }
const fmt = (iso) => iso ? new Date(iso).toLocaleString(undefined, { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—'
const plural = (n, one, many = one + 's') => `${n} ${n === 1 ? one : many}`
const STATUS = { answered: 'Answered', manual: 'Answered by reviewer', not_found: 'Not Found', empty_master: 'Empty in master', skipped_existing: 'Already answered', pending: 'Waiting' }
const chip = (status) => `<span class="chip s-${esc(status).replace(' ', '-')}">${esc(status)}</span>`
const qchip = (s) => `<span class="chip q-${s}">${STATUS[s] || s}</span>`

async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) }, body: opts.body ? JSON.stringify(opts.body) : undefined })
  if (res.status === 401) { location.href = '/login'; throw new Error('Please sign in.') }
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error || 'Something went wrong. Please try again.')
  return data
}
function toast(msg, bad = false) {
  const t = document.getElementById('toast'); t.textContent = msg; t.className = 'show' + (bad ? ' bad' : '')
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.className = ''), bad ? 6000 : 3000)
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
const pageHead = (title, sub = '', actions = '', crumb = '') => `<div class="pagehead"><div>${crumb ? `<div class="crumb">${crumb}</div>` : ''}<h1>${title}</h1>${sub ? `<div class="sub">${sub}</div>` : ''}</div><div class="actions">${actions}</div></div>`
const loading = () => `<div class="panel"><div class="pb"><div class="skeleton" style="width:40%"></div><div class="skeleton"></div><div class="skeleton" style="width:75%"></div></div></div>`

/** A searchable picker filled from the org's real data (viaSocket listOptions, through our server). */
function picker(el, kind, { placeholder = 'Search…', extra = () => ({}), onPick, initial } = {}) {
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
        b.onclick = () => { input.value = o.label; menu.hidden = true; onPick(o) }
        menu.append(b)
      }
      if (r.hasMore) { paginate = r.paginate; const m = document.createElement('button'); m.type = 'button'; m.className = 'more'; m.textContent = 'Load more…'; m.onclick = () => load(true); menu.append(m) }
    } catch (e) { if (my === seq) menu.innerHTML = `<div class="note error">${esc(e.message)}</div>` }
  }
  input.onfocus = () => load()
  input.oninput = () => { clearTimeout(timer); timer = setTimeout(() => load(), 300) }
  document.addEventListener('click', (e) => { if (!el.contains(e.target)) menu.hidden = true })
}

// ---------------- shell ----------------
async function refreshSide(state) {
  const s = state || await api('/api/state').catch(() => null)
  if (!s) return
  document.getElementById('sideConn').innerHTML = `<h4>Connections</h4>${s.connections.map((c) => `<a class="conn" href="#/settings" style="color:inherit;text-decoration:none"><img src="${esc(c.logo)}" alt="">${esc(c.name)}<span class="dot ${c.expired ? 'warn' : c.connected ? 'on' : ''}" title="${c.expired ? 'Expired' : c.connected ? 'Connected' : 'Not connected'}"></span></a>`).join('')}`
  return s
}
const routes = [[/^#?\/?$/, dashboard, 'dash'], [/^#\/new$/, newAssessment, 'new'], [/^#\/settings$/, settingsView, 'settings'], [/^#\/a\/(\d+)$/, assessmentView, 'dash']]
let cleanup = null
async function route() {
  if (cleanup) { cleanup(); cleanup = null }
  const hash = location.hash || '#/'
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

// ---------------- overview ----------------
async function dashboard() {
  const [s, d] = await Promise.all([api('/api/state'), api('/api/dashboard')])
  refreshSide(s)
  const ready = s.connections.find((c) => c.app === 'google-sheets')?.connected && s.master
  if (!ready) return welcome(s)
  const review = d.assessments.filter((a) => a.status === 'Answered').length
  const running = d.assessments.filter((a) => ['New', 'In Progress'].includes(a.status)).length
  $view.innerHTML = pageHead('Overview', 'Client security questionnaires filled from your master knowledge base.', '<a class="btn primary" href="#/new">+ New assessment</a>')
  $view.append(h(`<div class="kpis">
    <div class="kpi"><div class="l">Assessments</div><div class="v">${d.assessments.length}${running ? `<small>${running} running</small>` : ''}</div></div>
    <div class="kpi"><div class="l">Questions handled</div><div class="v">${d.totals.base.toLocaleString()}</div></div>
    <div class="kpi ok"><div class="l">Answered automatically</div><div class="v">${d.totals.auto.toLocaleString()}</div></div>
    <div class="kpi"><div class="l">Automatic coverage</div><div class="v">${d.coverage == null ? '—' : d.coverage + '%'}</div></div>
    <div class="kpi ${review ? 'warn' : ''}"><div class="l">Waiting for review</div><div class="v">${review}</div></div></div>`))
  const table = d.assessments.length ? `<table><thead><tr><th>Client</th><th>Status</th><th>Coverage</th><th class="num">Total</th><th class="num">Answered</th><th class="num">Not found</th><th class="num">Empty</th><th>Processed</th><th></th></tr></thead><tbody>
    ${d.assessments.map((a) => `<tr class="click" data-id="${a.id}"><td><b>${esc(a.client_name)}</b><div class="small muted">${esc(a.sheet_title || a.spreadsheet_name || '')}${a.source === 'tracker' ? ' · from tracker' : ''}</div></td>
      <td>${chip(a.status)}</td>
      <td><div class="cov"><div class="bar thin ${a.coverage === 100 ? 'ok' : ''}"><i style="width:${a.coverage ?? 0}%"></i></div><span>${a.coverage == null ? '—' : a.coverage + '%'}</span></div></td>
      <td class="num">${a.total}</td><td class="num">${a.answered + a.manual}</td><td class="num">${a.not_found || '<span class="faint">0</span>'}</td><td class="num">${a.empty_master || '<span class="faint">0</span>'}</td>
      <td class="small muted">${fmt(a.processed_at)}</td><td><a href="${esc(a.sheet_url)}" target="_blank" rel="noopener" class="small" onclick="event.stopPropagation()">Sheet ↗</a></td></tr>`).join('')}</tbody></table>`
    : `<div class="empty"><b>No assessments yet</b>Add the first client sheet to get started.<div style="margin-top:14px"><a class="btn primary" href="#/new">+ New assessment</a></div></div>`
  $view.append(h(`<div class="panel"><div class="ph"><h2>Assessments</h2><span class="hint">Click a row to review it</span></div><div class="pb flush" style="overflow-x:auto">${table}</div></div>
    <div class="cols-2">
      <div class="panel"><div class="ph"><h2>Top unanswered questions</h2><span class="hint">Add these to the master sheet next</span></div><div class="pb">
        ${d.top.length ? `<ul class="toplist">${d.top.map((t) => `<li><div class="row between" style="align-items:flex-start;flex-wrap:nowrap"><div class="q grow">${esc(t.text)}</div><span class="tag">${t.count}×</span></div><div class="small muted" style="margin-top:3px">${t.clients.map(esc).join(', ')}${t.emptyInMaster ? ' · <span style="color:var(--warn)">in master without an answer</span>' : ''}</div></li>`).join('')}</ul>` : '<p class="muted">Nothing unanswered yet.</p>'}</div></div>
      <div class="panel"><div class="ph"><h2>Coverage by client</h2><span class="hint">Answered automatically</span></div><div class="pb">
        ${d.assessments.filter((a) => a.coverage != null).length ? d.assessments.filter((a) => a.coverage != null).map((a) => `<div style="margin:0 0 12px"><div class="row between small"><span>${esc(a.client_name)}</span><b class="num">${a.coverage}%</b></div><div class="bar thin ${a.coverage === 100 ? 'ok' : ''}" style="margin-top:5px"><i style="width:${a.coverage}%"></i></div></div>`).join('') : '<p class="muted">Shown once an assessment has been processed.</p>'}</div></div></div>`))
  $view.querySelectorAll('tr[data-id]').forEach((tr) => (tr.onclick = () => (location.hash = `#/a/${tr.dataset.id}`)))
}

function welcome(s) {
  const done = [s.connections.every((c) => c.connected), !!s.master, !!(s.notifications.emailTo.length || s.notifications.slackChannel), s.assessments > 0]
  $view.innerHTML = pageHead('Welcome to AssessmentFlow', 'Four quick steps, once for the whole team.')
  $view.append(h(`<div class="panel"><div class="pb">
    <div class="setup">${['Connect Google Sheets, Gmail and Slack', 'Pick the master sheet', 'Choose who gets notified', 'Add the first assessment'].map((t, i) => `<div class="${done[i] ? 'done' : ''}"><span class="n">${done[i] ? '✓' : i + 1}</span>${t}</div>`).join('')}</div>
    <p class="muted" style="margin:18px 0 14px">AssessmentFlow reads the client's questions, matches each one to your approved answers with AI, writes them into the client's sheet, and lists anything it couldn't answer for review.</p>
    <a class="btn primary" href="#/settings">Start setup</a></div></div>`))
}

// ---------------- settings ----------------
let connectData = null
async function settingsView() {
  const s = await api('/api/state')
  refreshSide(s)
  connectData = await api('/api/viasocket/token').catch((e) => { toast(e.message, true); return null }) // embed token only
  loadConnectScript().catch(() => {})
  const sheetsOk = s.connections.find((c) => c.app === 'google-sheets')?.connected
  const done = [s.connections.every((c) => c.connected && !c.expired), !!s.master, !!(s.notifications.emailTo.length || s.notifications.slackChannel), s.assessments > 0]
  $view.innerHTML = pageHead('Settings', 'Shared by the whole team.')
  $view.append(h(`<div class="panel"><div class="pb"><div class="setup">${['Connect apps', 'Master sheet', 'Notifications', 'First assessment'].map((t, i) => `<div class="${done[i] ? 'done' : ''}"><span class="n">${done[i] ? '✓' : i + 1}</span>${t}</div>`).join('')}</div></div></div>
    <div class="panel">
      <div class="srow" id="apps"><div><h2>Connected apps</h2><p>Connections belong to the team, not to one person. They are made through viaSocket; AssessmentFlow never sees your passwords.</p></div><div class="body"></div></div>
      <div class="srow" id="master"><div><h2>Master sheet</h2><p>Your knowledge base: one approved answer per question. Read once per assessment; only changed when you choose "Add to master".</p></div><div class="body"></div></div>
      <div class="srow" id="notify"><div><h2>Notifications</h2><p>Sent once per assessment: "All answered", or "Manual answers needed" with the list of questions.</p></div><div class="body"></div></div>
      <div class="srow" id="tracker"><div><h2>Tracker sheet <span class="faint" style="font-weight:500">· optional</span></h2><p>Keep the old tracker: a row with Status = <b>New</b> starts an assessment, and Status, Processed At and the counts are written back.</p></div><div class="body"></div></div>
      <div class="srow" id="advanced"><div><h2>Processing</h2><p>How questions are sent to AI and what is written in cells that couldn't be answered.</p></div><div class="body"></div></div>
    </div>`))

  // apps
  const appsEl = $view.querySelector('#apps .body')
  for (const c of s.connections) {
    const row = h(`<div class="app-row"><img src="${esc(c.logo)}" alt=""><div class="grow"><b>${esc(c.name)}</b><span class="small ${c.expired ? 'error' : 'muted'}">${c.expired ? 'Connection expired — reconnect to keep things working' : c.connected ? `Connected${c.label ? ' · ' + esc(c.label) : ''}` : 'Not connected'}</span></div><button class="${c.connected && !c.expired ? '' : 'primary'}">${c.expired ? 'Reconnect' : c.connected ? 'Reconnect' : 'Connect'}</button></div>`).firstChild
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
    appsEl.append(row)
  }

  // master
  const mEl = $view.querySelector('#master .body')
  if (s.master) mEl.append(h(`<div class="notice ok"><div class="grow"><b>${esc(s.master.name || 'Master sheet')}</b> › ${esc(s.master.title || '')}<div class="small">Questions in column <b>${esc(s.master.qCol)}</b>, answers in <b>${esc(s.master.aCol)}</b> · ${s.master.count ?? '?'} questions, ${s.master.withAnswers ?? '?'} with answers</div></div><a href="${esc(s.master.url)}" target="_blank" rel="noopener" class="small">Open ↗</a></div>`))
  if (!sheetsOk) mEl.append(h('<p class="muted">Connect Google Sheets first.</p>'))
  else {
    const wrap = h(`<details ${s.master ? '' : 'open'}><summary>${s.master ? 'Change the master sheet' : 'Choose the master sheet'}</summary><div style="margin-top:12px"></div></details>`).firstChild
    wrap.querySelector('div').append(sheetChooser({
      onTab: async (sel, out) => {
        out.innerHTML = '<p class="muted"><span class="spinner"></span> Reading the sheet…</p>'
        const d = await api('/api/settings/master/detect', { method: 'POST', body: { spreadsheetId: sel.spreadsheetId, gid: sel.gid } })
        out.innerHTML = ''
        out.append(h(`${colMap(d.headers, d.qCol, d.aCol)}<div class="notice ${d.sure ? '' : 'warn'}"><div class="grow">Questions in column <b>${d.qCol}</b>, answers in column <b>${d.aCol}</b>${d.headerRow ? ` (header in row ${d.headerRow})` : ''}. ${d.sure ? 'Looks right?' : 'Please check the columns.'}${d.notes.length ? `<div class="small">${d.notes.map(esc).join(' ')}</div>` : ''}</div></div>
          <div class="inline"><label>Question column <input name="q" value="${d.qCol}" maxlength="2" size="4"></label><label>Answer column <input name="a" value="${d.aCol}" maxlength="2" size="4"></label><button class="primary">Use this master sheet</button></div>`))
        out.querySelector('button').onclick = (e) => busy(e.currentTarget, async () => {
          const r = await api('/api/settings/master', { method: 'POST', body: { ...sel, qCol: out.querySelector('[name=q]').value.toUpperCase().trim(), aCol: out.querySelector('[name=a]').value.toUpperCase().trim(), headerRow: d.headerRow } })
          toast(`Master sheet saved: ${r.count} questions, ${r.withAnswers} with answers.`); route()
        })
      }
    }))
    mEl.append(wrap)
  }

  // notifications
  const nEl = $view.querySelector('#notify .body')
  const n = s.notifications
  nEl.append(h(`<div class="grid2">
    <label>Email recipients <input name="emailTo" placeholder="legal@company.com, security@company.com" value="${esc(n.emailTo.join(', '))}"><span class="help">Separate with commas. Sent from the connected Gmail account.</span></label>
    <label>Sender name <input name="senderName" placeholder="e.g. Manish Dhamnodiya" value="${esc(n.senderName)}"><span class="help">Shown under "Regards," and as the Slack bot name.</span></label></div>
    <label>Slack channel <div id="slackPick"></div><span class="help">${n.slackChannel ? `Now posting to <b>${esc(n.slackChannel.label || n.slackChannel.value)}</b>.` : 'No channel chosen yet.'}</span></label>
    <button class="primary" id="saveNotify">Save notifications</button>`))
  let chosenChannel = n.slackChannel
  if (s.connections.find((c) => c.app === 'slack')?.connected) picker(nEl.querySelector('#slackPick'), 'slackChannel', { placeholder: 'Search channels…', initial: n.slackChannel, onPick: (o) => (chosenChannel = o) })
  else nEl.querySelector('#slackPick').innerHTML = '<p class="muted small" style="margin-top:6px">Connect Slack to pick a channel.</p>'
  nEl.querySelector('#saveNotify').onclick = (e) => busy(e.currentTarget, async () => {
    await api('/api/settings', { method: 'PUT', body: { notifications: { emailTo: nEl.querySelector('[name=emailTo]').value, senderName: nEl.querySelector('[name=senderName]').value, slackChannel: chosenChannel } } })
    toast('Notifications saved.'); route()
  })

  // tracker
  const tEl = $view.querySelector('#tracker .body')
  if (s.tracker) {
    tEl.append(h(`<div class="notice ${s.tracker.subscribed ? 'ok' : ''}"><div class="grow"><b>${esc(s.tracker.name || 'Tracker')}</b> › ${esc(s.tracker.title || '')}<div class="small">Intake is <b>${s.tracker.subscribed ? 'on' : 'off'}</b>. ${s.tracker.subscribed ? 'viaSocket checks the sheet every 5 minutes.' : ''}</div></div><a href="${esc(s.tracker.url)}" target="_blank" rel="noopener" class="small">Open ↗</a></div>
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
    <label>Your company and product names <input name="companyNames" value="${esc((o.companyNames || []).join(', '))}" placeholder="e.g. Walkover, MSG91"><span class="help">Finds your response column (like “MSG91 Responses”) in client sheets.</span></label>
    <label>Time zone <input name="timeZone" value="${esc(o.timeZone)}"><span class="help">For "Processed At" in the tracker (dd/mm/yyyy HH:mm).</span></label>
    <label>Questions per batch <input name="batchSize" type="number" min="1" max="50" value="${o.batchSize}"></label>
    <label>AI model <input name="model" value="${esc(o.model)}"></label>
    <label>Text for "Not Found" cells <input name="markerNotFound" value="${esc(o.markerNotFound)}" placeholder="Leave the cell empty"></label>
    <label>Text for "Empty in master" cells <input name="markerEmpty" value="${esc(o.markerEmpty)}" placeholder="Leave the cell empty"></label></div>
    <p class="small muted">Counts always come from AssessmentFlow, never from the text in the sheet.</p>
    <button class="primary" id="saveAdv">Save</button>`))
  aEl.querySelector('#saveAdv').onclick = (e) => busy(e.currentTarget, async () => {
    const v = (k) => aEl.querySelector(`[name=${k}]`).value
    await api('/api/settings', { method: 'PUT', body: { batchSize: Number(v('batchSize')), model: v('model'), markerNotFound: v('markerNotFound'), markerEmpty: v('markerEmpty'), companyNames: v('companyNames'), timeZone: v('timeZone').trim() } })
    toast('Saved.')
  })
}

const colMap = (headers = {}, q, a) => {
  const cols = Object.keys(headers)
  if (!cols.length) return ''
  return `<div class="colmap">${cols.map((c) => `<div class="${c === q ? 'q' : c === a ? 'a' : ''}"><b>${c}</b><span title="${esc(headers[c])}">${esc(headers[c] || '—')}</span>${c === q ? '<em>Questions</em>' : c === a ? '<em>Our answers</em>' : ''}</div>`).join('')}</div>`
}

/** Spreadsheet picker (or pasted link) → tab picker. Calls onTab({spreadsheetId, gid, name, title}, outEl). */
function sheetChooser({ onTab }) {
  const root = h(`<div>
    <div class="grid2"><label>Spreadsheet <div class="sp"></div><span class="help">Search the connected Google account's sheets.</span></label>
    <label>…or paste its link <input class="link" placeholder="https://docs.google.com/spreadsheets/d/…"><span class="help">The tab in the link is used when it has one.</span></label></div>
    <div class="tabsel"></div><div class="out"></div></div>`).firstChild
  const out = root.querySelector('.out'), tabsel = root.querySelector('.tabsel')
  let sel = {}
  const showTabs = async (body, name) => {
    tabsel.innerHTML = '<p class="muted"><span class="spinner"></span> Opening the spreadsheet…</p>'; out.innerHTML = ''
    try {
      const r = await api('/api/sheets/resolve', { method: 'POST', body })
      sel = { spreadsheetId: r.spreadsheetId, name }
      tabsel.innerHTML = `<label style="max-width:360px">Tab <select>${r.tabs.map((t) => `<option value="${esc(t.gid)}" ${t.gid === r.gid ? 'selected' : ''}>${esc(t.title)}</option>`).join('')}</select>${r.autoPicked ? '<span class="help">We picked the tab that looks like it holds the questions.</span>' : ''}</label>`
      const s = tabsel.querySelector('select')
      const go = async () => { sel = { ...sel, gid: s.value, title: s.selectedOptions[0].textContent }; try { await onTab(sel, out) } catch (e) { out.innerHTML = `<div class="notice bad">${esc(e.message)}</div>` } }
      s.onchange = go; go()
    } catch (e) { tabsel.innerHTML = `<div class="notice bad">${esc(e.message)}</div>` }
  }
  picker(root.querySelector('.sp'), 'spreadsheet', { placeholder: 'Search your spreadsheets…', onPick: (o) => showTabs({ spreadsheetId: o.value }, o.label) })
  const link = root.querySelector('input.link')
  link.onchange = () => { const v = link.value.trim(); if (v) showTabs({ link: v }, null) }
  return root
}

// ---------------- new assessment ----------------
async function newAssessment() {
  const s = await api('/api/state')
  refreshSide(s)
  $view.innerHTML = pageHead('New assessment', 'Pick the client\'s sheet. Nothing is written until you confirm.', '', '<a href="#/">Overview</a> / New assessment')
  if (!s.connections.find((c) => c.app === 'google-sheets')?.connected || !s.master) {
    $view.append(h('<div class="notice warn"><div class="grow">First connect Google Sheets and pick the master sheet in <a href="#/settings">Settings</a>.</div></div>'))
    return
  }
  $view.append(h(`<div class="stepper"><div class="on" id="st1"><span class="n">1</span>Client sheet</div><div id="st2"><span class="n">2</span>Confirm layout</div><div id="st3"><span class="n">3</span>Fill answers</div></div>
    <div class="panel"><div class="ph"><h2>Client</h2></div><div class="pb"><label style="max-width:420px">Client name <input name="client" placeholder="e.g. Leegality" maxlength="120"></label><div id="chooser"></div></div></div>
    <div id="preview"></div>`))
  const step = (n) => ['st1', 'st2', 'st3'].forEach((id, i) => { const el = $view.querySelector('#' + id); el.className = i + 1 < n ? 'done' : i + 1 === n ? 'on' : '' })
  const preview = $view.querySelector('#preview')
  $view.querySelector('#chooser').append(sheetChooser({
    onTab: async (sel, out) => {
      preview.innerHTML = `<div class="panel"><div class="pb"><span class="spinner"></span> Finding the questions in <b>${esc(sel.title)}</b>…</div></div>`
      step(2)
      const d = await api('/api/sheets/detect', { method: 'POST', body: { spreadsheetId: sel.spreadsheetId, gid: sel.gid } })
      const L = d.found ? d : { qCol: 'B', aCol: 'C', startRow: 2, endRow: 100, count: 0, existingCount: 0, notes: [] }
      preview.innerHTML = ''
      preview.append(h(`<div class="panel"><div class="ph"><h2>Confirm the layout</h2>${d.found ? (d.sure ? '<span class="chip s-Completed">Detected</span>' : '<span class="chip s-In-Progress">Please check</span>') : ''}</div><div class="pb">
        ${d.found ? `<p class="big">We found <b>${d.count}</b> questions in column <b>${L.qCol}</b> (rows ${L.startRow}–${L.endRow}). Answers will go in column <b>${L.aCol}</b>${d.headers?.[L.aCol] ? ` (“${esc(d.headers[L.aCol])}”)` : ''}.${d.sure ? ' Looks right?' : ''}</p>` : `<div class="notice warn"><div class="grow">${d.notes.map(esc).join(' ')} Pick another tab, or set the columns yourself below.</div></div>`}
        ${colMap(d.headers, L.qCol, L.aCol)}
        ${d.found && d.notes.length ? `<div class="notice ${d.sure ? '' : 'warn'}"><div class="grow small">${d.notes.map(esc).join(' ')}</div></div>` : ''}
        ${d.skippedLabels ? `<p class="small muted">${plural(d.skippedLabels, 'section label')} and blank rows will be skipped.</p>` : ''}
        ${d.sample?.length ? `<details style="margin:6px 0 14px"><summary>Preview the first questions</summary><table style="margin-top:8px"><tbody>${d.sample.map((q) => `<tr><td class="mono" style="width:60px">${esc(q.cell)}</td><td class="small">${esc(q.text)}</td></tr>`).join('')}</tbody></table></details>` : ''}
        <details ${d.found && d.sure ? '' : 'open'} style="margin-bottom:14px"><summary>Adjust columns and rows</summary>
          <div class="grid4" style="margin-top:12px"><label>Question column <input name="qCol" value="${L.qCol}" maxlength="2"></label><label>Answer column <input name="aCol" value="${L.aCol}" maxlength="2"></label>
          <label>Start row <input name="startRow" type="number" min="1" value="${L.startRow}"></label><label>End row <input name="endRow" type="number" min="1" value="${L.endRow}"></label></div></details>
        ${d.existingCount ? `<div class="notice warn"><div class="grow"><b>${plural(d.existingCount, 'answer cell')} already ${d.existingCount === 1 ? 'has' : 'have'} content.</b> What should we do with ${d.existingCount === 1 ? 'it' : 'them'}?
          <label class="radio"><input type="radio" name="existing" value="skip" checked><span><b>Skip them</b> — leave what's there (recommended)</span></label>
          <label class="radio"><input type="radio" name="existing" value="overwrite"><span><b>Overwrite them</b> with answers from the master sheet</span></label></div></div>` : ''}
        <div class="row"><button class="primary" id="go">Fill the answers</button><span class="small muted">Questions go to AI in batches of ${s.options.batchSize}.</span></div></div></div>`))
      preview.querySelector('#go').onclick = (e) => busy(e.currentTarget, async () => {
        const v = (k) => preview.querySelector(`[name=${k}]`).value
        const client = $view.querySelector('[name=client]').value.trim()
        if (!client) { $view.querySelector('[name=client]').focus(); throw new Error('Enter the client name.') }
        const existingMode = preview.querySelector('[name=existing]:checked')?.value || 'skip'
        let overwriteConfirmed = false
        if (existingMode === 'overwrite') {
          overwriteConfirmed = await confirmDialog('Overwrite existing answers?', `${plural(d.existingCount, 'cell')} in column ${esc(v('aCol').toUpperCase())} already ${d.existingCount === 1 ? 'has' : 'have'} content. Matched answers will replace it. This can't be undone from AssessmentFlow.`, 'Overwrite', true)
          if (!overwriteConfirmed) return
        }
        step(3)
        const r = await api('/api/assessments', { method: 'POST', body: { clientName: client, spreadsheetId: sel.spreadsheetId, spreadsheetName: sel.name, gid: sel.gid, sheetTitle: sel.title, qCol: v('qCol'), aCol: v('aCol'), startRow: Number(v('startRow')), endRow: Number(v('endRow')), headerRow: d.headerRow, existingMode, overwriteConfirmed } })
        location.hash = `#/a/${r.id}`
      })
    }
  }))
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

    const actions = `<a class="btn" href="${esc(a.sheet_url)}" target="_blank" rel="noopener">Client sheet ↗</a>${d.master ? `<a class="btn" href="${esc(d.master.url)}" target="_blank" rel="noopener">Master sheet ↗</a>` : ''}
      ${a.status === 'Answered' ? '<button class="primary" id="complete">Mark completed</button>' : ''}`
    $view.innerHTML = pageHead(`${esc(a.client_name)} &nbsp;${chip(a.status)}`, `${esc(a.spreadsheet_name || 'Client sheet')}${a.sheet_title ? ' › ' + esc(a.sheet_title) : ''} · questions ${esc(a.q_col)}${a.start_row}–${a.q_col}${a.end_row} · answers in column ${esc(a.a_col)}${a.source === 'tracker' && a.tracker_row ? ` · from tracker row ${a.tracker_row}` : ''}`, actions, '<a href="#/">Overview</a> / Assessment')

    if (a.status === 'Failed') $view.append(h(`<div class="notice bad"><div class="grow"><b>Processing stopped.</b> ${esc(a.failure_reason || '')}<div class="small">Finished batches are kept; a retry continues from the batch that stopped.</div></div><button class="primary" id="retry">Retry</button></div>`))
    if (active || (a.batches_total && a.batches_done < a.batches_total && a.status !== 'Failed')) {
      const cur = Math.min(a.batches_done + 1, a.batches_total)
      $view.append(h(`<div class="panel"><div class="pb"><div class="row between"><b class="big">${a.batches_total ? `Batch ${cur} of ${a.batches_total} — ${qDone} of ${toDo} questions done` : 'Reading the client sheet and the master sheet…'}</b><span class="spinner"></span></div>
        <div class="bar" style="margin-top:12px"><i style="width:${a.batches_total ? Math.max(3, Math.round((100 * a.batches_done) / a.batches_total)) : 3}%"></i></div>
        ${d.batches.length ? `<div class="batches">${d.batches.map((b) => `<i class="${b.status === 'done' ? 'done' : b.status === 'failed' ? 'failed' : b.batch_no === cur && active ? 'now' : ''}" title="Batch ${b.batch_no}: ${b.status}"></i>`).join('')}</div>` : ''}</div></div>`))
    }
    $view.append(h(`<div class="kpis">
      <div class="kpi"><div class="l">Questions</div><div class="v">${a.total}</div></div>
      <div class="kpi ok"><div class="l">Answered automatically</div><div class="v">${a.answered}</div></div>
      <div class="kpi"><div class="l">Answered by reviewer</div><div class="v">${a.manual}</div></div>
      <div class="kpi ${a.not_found ? 'bad' : ''}"><div class="l">Not Found</div><div class="v">${a.not_found}</div></div>
      <div class="kpi ${a.empty_master ? 'warn' : ''}"><div class="l">Empty in master</div><div class="v">${a.empty_master}</div></div>
      <div class="kpi"><div class="l">Coverage</div><div class="v">${a.coverage == null ? '—' : a.coverage + '%'}</div></div></div>`))
    if (['Answered', 'Completed'].includes(a.status)) {
      $view.append(h(`<div class="notice ${a.status === 'Completed' ? 'ok' : unanswered.length ? 'warn' : 'ok'}"><div class="grow">
        ${a.status === 'Completed' ? `<b>Completed</b> ${fmt(a.completed_at)}.` : unanswered.length ? `<b>${plural(unanswered.length, 'question')} need${unanswered.length === 1 ? 's' : ''} a manual answer.</b> Answer them below, then mark the assessment completed.` : '<b>Everything is answered.</b>'}
        <span class="small">Processed ${fmt(a.processed_at)}${a.skipped_existing ? ` · ${plural(a.skipped_existing, 'cell')} already had an answer and ${a.skipped_existing === 1 ? 'was' : 'were'} left alone` : ''}.</span>
        ${d.notifications.length ? `<div class="small" style="margin-top:4px">Notifications: ${d.notifications.map((n) => `${n.kind === 'all' ? '“All answered”' : '“Manual answers needed”'} by ${n.channel === 'email' ? 'email' : 'Slack'} — ${n.status === 'sent' ? 'sent' : n.status === 'failed' ? `<span class="error">failed: ${esc(n.error)}</span>` : 'sending…'}`).join(' · ')}</div>` : ''}</div>
        <div class="row">${unanswered.length ? '<button id="pending">Send to “Pending answers”</button>' : ''}${d.notifications.some((n) => n.status === 'failed') ? '<button id="renotify">Retry notifications</button>' : ''}</div></div>`))
    }

    // review workspace
    const tabs = [['unanswered', 'To answer', unanswered.length], ['answered', 'Answered', (counts.answered || 0) + (counts.manual || 0)], ['skipped_existing', 'Existing', counts.skipped_existing || 0], ['all', 'All', d.questions.length]]
    const inFilter = (q) => filter === 'all' || (filter === 'unanswered' ? ['not_found', 'empty_master'].includes(q.status) : filter === 'answered' ? ['answered', 'manual'].includes(q.status) : q.status === filter)
    const list = d.questions.filter(inFilter).filter((q) => !search || q.text.toLowerCase().includes(search.toLowerCase()) || q.cell.toLowerCase() === search.toLowerCase())
    if (!selected || !list.find((q) => q.id === selected)) selected = list[0]?.id || null
    const ws = h(`<div class="panel"><div class="ph"><h2>Review</h2><span class="hint">Unanswered questions first · saving writes one cell in the client sheet</span></div><div class="review">
      <div class="qlist"><div class="tools"><div class="seg">${tabs.map(([k, l, n]) => `<button data-f="${k}" class="${filter === k ? 'on' : ''}">${l} <span class="faint">${n}</span></button>`).join('')}</div><input type="search" placeholder="Search questions or a cell like B38" value="${esc(search)}"></div>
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

    $view.append(h(`<div class="row" style="margin-top:8px"><button class="danger" id="del">Delete assessment</button><span class="small muted">Removes it from AssessmentFlow only; the Google Sheets are not changed.</span></div>`))
    $view.querySelector('#retry')?.addEventListener('click', (e) => busy(e.currentTarget, async () => { await api(`/api/assessments/${id}/retry`, { method: 'POST' }); render() }))
    $view.querySelector('#complete')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const msg = unanswered.length ? `${plural(unanswered.length, 'question')} ${unanswered.length === 1 ? 'is' : 'are'} still unanswered. The “Manual answers needed” email and Slack message go out once per assessment; if they were already sent, nothing is sent again.` : 'This sends the “All answered” email and Slack message (once).'
      if (!(await confirmDialog('Mark as completed?', msg, 'Mark completed'))) return
      await api(`/api/assessments/${id}/complete`, { method: 'POST' }); toast('Marked completed.'); render()
    }))
    $view.querySelector('#renotify')?.addEventListener('click', (e) => busy(e.currentTarget, async () => { await api(`/api/assessments/${id}/notify-retry`, { method: 'POST' }); render() }))
    $view.querySelector('#pending')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      if (!(await confirmDialog('Send to “Pending answers”?', `Adds ${plural(unanswered.length, 'unanswered question')}, with the client name as a comment, to the “Pending answers” tab of the master sheet. Questions already added are skipped.`, 'Add them'))) return
      const r = await api(`/api/assessments/${id}/pending-tab`, { method: 'POST' })
      toast(r.added ? `Added ${plural(r.added, 'question')} to “Pending answers”.` : 'They were already added.')
    }))
    $view.querySelector('#del').onclick = async () => {
      if (!(await confirmDialog('Delete this assessment?', 'It is removed from AssessmentFlow. Nothing in the Google Sheets is changed.', 'Delete', true))) return
      try { await api(`/api/assessments/${id}`, { method: 'DELETE' }); location.hash = '#/' } catch (e) { toast(e.message, true) }
    }
    if (active) poll = setTimeout(render, 2500)
  }
  await render()
}

function questionDetail(q, a, d, rerender) {
  const el = h(`<div><div class="row between"><span class="mono">${esc(q.cell)} · row ${q.row}</span>${qchip(q.status)}</div>
    <div class="qtext">${esc(q.text)}</div>
    ${q.answer ? `<h3>${q.status === 'manual' ? 'Reviewer\'s answer' : 'Answer from the master sheet'}</h3><div class="answerbox">${esc(q.answer)}</div>` : ''}
    ${q.existing_answer && q.status === 'skipped_existing' ? `<h3>Answer already in the sheet</h3><div class="answerbox">${esc(q.existing_answer)}</div>` : ''}
    <div class="meta">${q.master_key && q.status !== 'manual' ? `<span>Matched master <b class="mono">${esc(q.master_key)}</b></span>` : ''}${q.status === 'empty_master' ? '<span style="color:var(--warn)">That master row has no answer yet.</span>' : ''}${q.status === 'not_found' ? '<span>No confident match in the master sheet.</span>' : ''}${q.master_action ? `<span style="color:var(--ok)">✓ ${q.master_action === 'added' ? 'Added to' : 'Filled in'} the master sheet</span>` : ''}${q.batch_no ? `<span>Batch ${q.batch_no}</span>` : ''}</div>
    <div class="editor" style="margin-top:18px"></div></div>`).firstChild
  const ed = el.querySelector('.editor')
  const canEdit = ['Answered', 'Completed', 'Failed'].includes(a.status) && q.status !== 'pending'
  if (!canEdit) { if (q.status === 'pending') ed.innerHTML = '<p class="muted small">Waiting for its batch to finish.</p>'; return el }
  if (['not_found', 'empty_master'].includes(q.status)) openEditor()
  else {
    const row = h(`<div class="row"><button class="edit">${q.status === 'skipped_existing' ? 'Replace the existing answer' : 'Edit answer'}</button>${q.status === 'manual' && !q.master_action ? '<button class="ghost add">Add to master sheet…</button>' : ''}</div>`).firstChild
    row.querySelector('.edit').onclick = openEditor
    row.querySelector('.add')?.addEventListener('click', async () => {
      if (!(await confirmDialog('Add to master sheet?', 'Write this answer into the master sheet (fills the empty master row, or adds a new row)?', 'Add to master'))) return
      try { const m = await api(`/api/questions/${q.id}/master`, { method: 'POST', body: { confirm: true } }); toast(m.action === 'filled' ? `Filled ${m.cell} in the master sheet.` : 'Added to the master sheet.'); rerender() } catch (e) { toast(e.message, true) }
    })
    ed.append(row)
  }
  return el

  function openEditor() {
    ed.innerHTML = ''
    ed.append(h(`<div><label>Your answer <textarea placeholder="Write the answer that should go into ${esc(a.a_col + q.row)}…">${esc(['manual', 'answered'].includes(q.status) ? q.answer || '' : '')}</textarea></label>
      <div class="row"><button class="primary save">Save to client sheet</button><button class="ghost sug">Suggest from master sheet</button></div><div class="sg" style="margin-top:12px"></div></div>`))
    const ta = ed.querySelector('textarea')
    let pickedKey = null
    ed.querySelector('.sug').onclick = async (e) => {
      const sg = ed.querySelector('.sg'); e.currentTarget.remove()
      sg.innerHTML = '<p class="small muted"><span class="spinner"></span> Looking for close entries…</p>'
      try {
        const list = await api(`/api/questions/${q.id}/suggestions`)
        sg.innerHTML = list.length ? '<h3>Closest master entries</h3>' : '<p class="small muted">No close entries in the master sheet.</p>'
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
        overwriteConfirmed = await confirmDialog('Replace the existing answer?', `Cell ${esc(a.a_col + q.row)} already has an answer in the client sheet. Saving replaces it.`, 'Replace', true)
        if (!overwriteConfirmed) return
      }
      const r = await api(`/api/questions/${q.id}/answer`, { method: 'POST', body: { answer: ta.value, masterKey: pickedKey, overwriteConfirmed } })
      toast(`Saved to ${a.a_col}${q.row}.`)
      ta.blur()
      if (r.masterAction) {
        const fill = r.masterAction === 'fill'
        const yes = await confirmDialog(fill ? 'Fill the answer in the master sheet?' : 'Add to master sheet?',
          fill ? `Master row ${esc(q.master_key)} has this question but no answer. Write this answer into it so future assessments get it automatically?` : 'Add this question and answer as a new row in the master sheet, so future assessments answer it automatically?', fill ? 'Fill it in' : 'Add to master')
        if (yes) { try { const m = await api(`/api/questions/${q.id}/master`, { method: 'POST', body: { confirm: true } }); toast(m.action === 'filled' ? `Filled ${m.cell} in the master sheet.` : 'Added to the master sheet.') } catch (err) { toast(err.message, true) } }
      }
      rerender()
    })
  }
}

route()
