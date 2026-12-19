import { connect, loadConnectScript } from '/vendor/viasocket-browser.js'

const $view = document.getElementById('view')
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
const h = (html) => { const t = document.createElement('template'); t.innerHTML = html.trim(); return t.content }
const fmt = (iso) => iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : '—'
const STATUS_LABEL = { answered: 'Answered', manual: 'Answered by reviewer', not_found: 'Not Found', empty_master: 'Empty in master', skipped_existing: 'Already had an answer', pending: 'Waiting' }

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
  try { return await fn() } catch (e) { toast(e.message, true) } finally { btn.disabled = false; btn.innerHTML = label }
}
function confirmDialog(title, body, yes = 'Yes', danger = false) {
  return new Promise((resolve) => {
    const d = h(`<dialog><h2>${esc(title)}</h2><p>${body}</p><div class="row" style="justify-content:flex-end"><button value="no">Cancel</button><button value="yes" class="${danger ? 'danger' : 'primary'}">${esc(yes)}</button></div></dialog>`).firstChild
    document.body.append(d)
    d.querySelectorAll('button').forEach((b) => (b.onclick = () => { d.close(); d.remove(); resolve(b.value === 'yes') }))
    d.addEventListener('cancel', () => { d.remove(); resolve(false) })
    d.showModal()
  })
}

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

// ---------------- routing ----------------
const routes = [
  [/^#?\/?$/, dashboard, 'dash'], [/^#\/new$/, newAssessment, 'new'], [/^#\/settings$/, settingsView, 'settings'], [/^#\/a\/(\d+)$/, assessmentView, 'dash']
]
let cleanup = null
async function route() {
  if (cleanup) { cleanup(); cleanup = null }
  const hash = location.hash || '#/'
  for (const [re, fn, nav] of routes) {
    const m = hash.match(re)
    if (m) {
      document.querySelectorAll('[data-nav]').forEach((a) => a.classList.toggle('on', a.dataset.nav === nav))
      $view.innerHTML = '<p class="muted"><span class="spinner"></span> Loading…</p>'
      try { await fn(...m.slice(1)) } catch (e) { $view.innerHTML = `<div class="notice bad">${esc(e.message)}</div>` }
      return
    }
  }
  location.hash = '#/'
}
window.addEventListener('hashchange', route)

// ---------------- first run / settings ----------------
let connectData = null
async function prepareConnect() {
  connectData = await api('/api/viasocket/token') // the embed token only: the secret and script ids never reach the browser
  loadConnectScript().catch(() => {})
}

async function settingsView() {
  const s = await api('/api/state')
  await prepareConnect().catch((e) => toast(e.message, true))
  const sheetsOk = s.connections.find((c) => c.app === 'google-sheets')?.connected
  const steps = [
    ['Connect Google Sheets, Gmail and Slack', s.connections.every((c) => c.connected && !c.expired)],
    ['Pick the master sheet', !!s.master],
    ['Choose who gets notified', !!(s.notifications.emailTo.length || s.notifications.slackChannel)],
    ['Add the first assessment', s.assessments > 0]
  ]
  $view.innerHTML = ''
  $view.append(h(`
  <h1>Settings</h1><p class="muted">Set this up once for the whole team.</p>
  <div class="card"><h2>Getting started</h2><ol class="steps">${steps.map(([t, d], i) => `<li class="${d ? 'done' : ''}"><span class="dot">${d ? '✓' : i + 1}</span>${esc(t)}</li>`).join('')}</ol>
    ${steps.slice(0, 2).every((x) => x[1]) ? '<p style="margin:12px 0 0"><a href="#/new"><button class="primary">Add an assessment</button></a></p>' : ''}</div>
  <div class="card" id="apps"><h2>1. Connected apps</h2><p class="muted small">Connections belong to the team, not to one person. They are made through viaSocket; AssessmentFlow never sees your passwords.</p></div>
  <div class="card" id="master"><h2>2. Master sheet (knowledge base)</h2></div>
  <div class="card" id="notify"><h2>3. Notifications</h2></div>
  <div class="card" id="tracker"><h2>Tracker sheet <span class="muted small">(optional)</span></h2></div>
  <div class="card" id="advanced"><h2>Processing</h2></div>`))

  // apps
  const appsEl = $view.querySelector('#apps')
  for (const c of s.connections) {
    const row = h(`<div class="app-row"><img src="${esc(c.logo)}" alt=""><div class="grow"><b>${esc(c.name)}</b><div class="small muted">${c.expired ? '<span class="error">Connection expired — reconnect to keep things working.</span>' : c.connected ? `Connected${c.label ? ' · ' + esc(c.label) : ''}` : 'Not connected'}</div></div><button class="${c.connected && !c.expired ? '' : 'primary'}">${c.expired ? 'Reconnect' : c.connected ? 'Connect again' : 'Connect ' + esc(c.name)}</button></div>`).firstChild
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
  const mEl = $view.querySelector('#master')
  if (s.master) mEl.append(h(`<div class="notice ok">Using <b>${esc(s.master.name || 'master sheet')}</b> › ${esc(s.master.title || '')} — questions in column <b>${esc(s.master.qCol)}</b>, answers in <b>${esc(s.master.aCol)}</b>. ${s.master.count ?? ''} questions, ${s.master.withAnswers ?? ''} with answers. <a href="${esc(s.master.url)}" target="_blank" rel="noopener">Open</a></div>`))
  if (!sheetsOk) mEl.append(h('<p class="muted">Connect Google Sheets first.</p>'))
  else mEl.append(sheetChooser({
    title: s.master ? 'Change the master sheet' : 'Choose the spreadsheet and tab',
    onTab: async (sel, out) => {
      out.innerHTML = '<p class="muted"><span class="spinner"></span> Reading the sheet…</p>'
      const d = await api('/api/settings/master/detect', { method: 'POST', body: { spreadsheetId: sel.spreadsheetId, gid: sel.gid } })
      out.innerHTML = ''
      out.append(h(`<div class="${d.sure ? 'notice' : 'notice warn'}">Questions look like they're in column <b>${d.qCol}</b> and answers in column <b>${d.aCol}</b>${d.headerRow ? ` (header in row ${d.headerRow})` : ''}. ${d.sure ? 'Looks right?' : 'Please check the columns.'}${d.notes.length ? `<br><span class="small">${d.notes.map(esc).join(' ')}</span>` : ''}</div>
        <div class="row"><label>Question column <input name="q" value="${d.qCol}" maxlength="2" size="3"></label><label>Answer column <input name="a" value="${d.aCol}" maxlength="2" size="3"></label><button class="primary">Use this master sheet</button></div>`))
      out.querySelector('button').onclick = (e) => busy(e.currentTarget, async () => {
        const r = await api('/api/settings/master', { method: 'POST', body: { ...sel, qCol: out.querySelector('[name=q]').value.toUpperCase().trim(), aCol: out.querySelector('[name=a]').value.toUpperCase().trim(), headerRow: d.headerRow } })
        toast(`Master sheet saved: ${r.count} questions, ${r.withAnswers} with answers.`); route()
      })
    }
  }))

  // notifications
  const nEl = $view.querySelector('#notify')
  const n = s.notifications
  nEl.append(h(`<div class="grid2">
    <label>Email recipients <input name="emailTo" placeholder="name@company.com, other@company.com" value="${esc(n.emailTo.join(', '))}"><span class="small muted">Separate with commas. Sent from the connected Gmail account.</span></label>
    <label>Sender name <input name="senderName" placeholder="e.g. Security Team" value="${esc(n.senderName)}"></label></div>
    <label>Slack channel <div id="slackPick"></div><span class="small muted">${n.slackChannel ? `Now: <b>${esc(n.slackChannel.label || n.slackChannel.value)}</b>` : 'No channel chosen.'}</span></label>
    <button class="primary" id="saveNotify">Save notifications</button>`))
  let chosenChannel = n.slackChannel
  const slackOk = s.connections.find((c) => c.app === 'slack')?.connected
  if (slackOk) picker(nEl.querySelector('#slackPick'), 'slackChannel', { placeholder: 'Search channels…', initial: n.slackChannel, onPick: (o) => (chosenChannel = o) })
  else nEl.querySelector('#slackPick').innerHTML = '<p class="muted small">Connect Slack to pick a channel.</p>'
  nEl.querySelector('#saveNotify').onclick = (e) => busy(e.currentTarget, async () => {
    await api('/api/settings', { method: 'PUT', body: { notifications: { emailTo: nEl.querySelector('[name=emailTo]').value, senderName: nEl.querySelector('[name=senderName]').value, slackChannel: chosenChannel } } })
    toast('Notifications saved.'); route()
  })

  // tracker
  const tEl = $view.querySelector('#tracker')
  tEl.append(h('<p class="muted small">Keep using the old tracker sheet if you like: when a row gets Status = <b>New</b>, AssessmentFlow picks it up (viaSocket checks the sheet every 5 minutes), runs it, and writes Status, Processed At and the counts back to that row.</p>'))
  if (s.tracker) {
    tEl.append(h(`<div class="notice ${s.tracker.subscribed ? 'ok' : ''}">Tracker: <b>${esc(s.tracker.name || '')}</b> › ${esc(s.tracker.title || '')} <a href="${esc(s.tracker.url)}" target="_blank" rel="noopener">Open</a> — intake is <b>${s.tracker.subscribed ? 'on' : 'off'}</b>.</div>
      <div class="row"><button class="primary" id="tOn" ${s.tracker.subscribed ? 'hidden' : ''}>Turn intake on</button><button id="tOff" ${s.tracker.subscribed ? '' : 'hidden'}>Turn intake off</button><button class="link" id="tRemove" ${s.tracker.subscribed ? 'hidden' : ''}>Remove tracker</button></div>`))
    tEl.querySelector('#tOn').onclick = (e) => busy(e.currentTarget, async () => { await api('/api/tracker/subscribe', { method: 'POST' }); toast('Tracker intake is on.'); route() })
    tEl.querySelector('#tOff').onclick = (e) => busy(e.currentTarget, async () => { await api('/api/tracker/subscribe', { method: 'DELETE' }); toast('Tracker intake is off.'); route() })
    tEl.querySelector('#tRemove').onclick = (e) => busy(e.currentTarget, async () => { await api('/api/settings/tracker', { method: 'DELETE' }); route() })
  } else if (sheetsOk) {
    tEl.append(sheetChooser({
      title: 'Choose the tracker spreadsheet and tab',
      onTab: async (sel, out) => {
        out.innerHTML = ''
        const b = h('<button class="primary">Use this tracker</button>').firstChild
        b.onclick = () => busy(b, async () => { await api('/api/settings/tracker', { method: 'POST', body: sel }); toast('Tracker saved.'); route() })
        out.append(b)
      }
    }))
  }

  // processing
  const o = s.options
  const aEl = $view.querySelector('#advanced')
  aEl.append(h(`<div class="grid4">
    <label>Questions per batch <input name="batchSize" type="number" min="1" max="50" value="${o.batchSize}"></label>
    <label>AI model <input name="model" value="${esc(o.model)}"></label>
    <label>Text for "Not Found" cells <input name="markerNotFound" value="${esc(o.markerNotFound)}" placeholder="(leave empty)"></label>
    <label>Text for "Empty in master" cells <input name="markerEmpty" value="${esc(o.markerEmpty)}" placeholder="(leave empty)"></label></div>
    <p class="small muted">By default, unanswered cells are left empty in the client sheet. Counts always come from AssessmentFlow, never from this text.</p>
    <button class="primary" id="saveAdv">Save</button>`))
  aEl.querySelector('#saveAdv').onclick = (e) => busy(e.currentTarget, async () => {
    const v = (k) => aEl.querySelector(`[name=${k}]`).value
    await api('/api/settings', { method: 'PUT', body: { batchSize: Number(v('batchSize')), model: v('model'), markerNotFound: v('markerNotFound'), markerEmpty: v('markerEmpty') } })
    toast('Saved.')
  })
}

/** Spreadsheet picker (or pasted link) → tab picker. Calls onTab({spreadsheetId, gid, name, title}, outEl). */
function sheetChooser({ title, onTab, allowLink = true, initialLinkNote = '' }) {
  const root = h(`<div><h3>${esc(title)}</h3>
    <div class="grid2"><label>Spreadsheet <div class="sp"></div></label>
    ${allowLink ? '<label>…or paste its link <input class="link" placeholder="https://docs.google.com/spreadsheets/d/…"></label>' : ''}</div>
    <div class="tabsel"></div><div class="out"></div></div>`).firstChild
  const out = root.querySelector('.out'), tabsel = root.querySelector('.tabsel')
  let sel = {}
  const showTabs = async (spreadsheetId, name, gidHint) => {
    tabsel.innerHTML = '<p class="muted"><span class="spinner"></span> Opening the spreadsheet…</p>'; out.innerHTML = ''
    try {
      const r = await api('/api/sheets/resolve', { method: 'POST', body: { spreadsheetId, gid: gidHint ?? undefined } })
      sel = { spreadsheetId: r.spreadsheetId, name }
      tabsel.innerHTML = `<label>Tab <select>${r.tabs.map((t) => `<option value="${esc(t.gid)}" ${t.gid === r.gid ? 'selected' : ''}>${esc(t.title)}</option>`).join('')}</select></label>${r.autoPicked ? '<p class="small muted">We picked the tab that looks like it holds the questions. Change it if needed.</p>' : ''}`
      const s = tabsel.querySelector('select')
      const go = async () => { sel = { ...sel, gid: s.value, title: s.selectedOptions[0].textContent }; try { await onTab(sel, out) } catch (e) { out.innerHTML = `<div class="notice bad">${esc(e.message)}</div>` } }
      s.onchange = go; go()
    } catch (e) { tabsel.innerHTML = `<div class="notice bad">${esc(e.message)}</div>` }
  }
  picker(root.querySelector('.sp'), 'spreadsheet', { placeholder: 'Search your spreadsheets…', onPick: (o) => showTabs(o.value, o.label) })
  const link = root.querySelector('input.link')
  if (link) link.onchange = async () => {
    const v = link.value.trim(); if (!v) return
    tabsel.innerHTML = '<p class="muted"><span class="spinner"></span> Opening the spreadsheet…</p>'
    try {
      const r = await api('/api/sheets/resolve', { method: 'POST', body: { link: v } })
      await showTabs(r.spreadsheetId, null, r.gid)
    } catch (e) { tabsel.innerHTML = `<div class="notice bad">${esc(e.message)}</div>` }
  }
  return root
}

// ---------------- new assessment ----------------
async function newAssessment() {
  const s = await api('/api/state')
  $view.innerHTML = ''
  if (!s.connections.find((c) => c.app === 'google-sheets')?.connected || !s.master) {
    $view.append(h('<h1>New assessment</h1><div class="notice warn">First connect Google Sheets and pick the master sheet in <a href="#/settings">Settings</a>.</div>'))
    return
  }
  $view.append(h(`<h1>New assessment</h1><p class="muted">Pick the client's sheet. We'll find the questions and show you what we'll do before anything is written.</p>
    <div class="card"><label>Client name <input name="client" placeholder="e.g. Acme Bank" maxlength="120"></label><div id="chooser"></div></div>`))
  $view.querySelector('#chooser').append(sheetChooser({
    title: 'Client sheet',
    onTab: async (sel, out) => {
      out.innerHTML = '<p class="muted"><span class="spinner"></span> Finding the questions…</p>'
      const d = await api('/api/sheets/detect', { method: 'POST', body: { spreadsheetId: sel.spreadsheetId, gid: sel.gid } })
      out.innerHTML = ''
      if (!d.found) { out.append(h(`<div class="notice warn">${d.notes.map(esc).join(' ')} Pick another tab, or set the columns yourself below.</div>`)) }
      const L = d.found ? d : { qCol: 'B', aCol: 'C', startRow: 2, endRow: 100, count: 0, existingCount: 0, notes: [] }
      out.append(h(`<div class="card" style="background:#fbfcfe">
        ${d.found ? `<p class="preview-big">We found <b>${d.count}</b> question${d.count === 1 ? '' : 's'} in column <b>${L.qCol}</b> (rows ${L.startRow}–${L.endRow}). Answers will go in column <b>${L.aCol}</b>${d.headers?.[L.aCol] ? ` (“${esc(d.headers[L.aCol])}”)` : ''}. ${d.sure ? 'Looks right?' : ''}</p>` : ''}
        ${d.found && !d.sure ? `<div class="notice warn">We're not fully sure about this layout — please check the columns and rows. <span class="small">${d.notes.map(esc).join(' ')}</span></div>` : ''}
        ${d.skippedLabels ? `<p class="small muted">${d.skippedLabels} section label${d.skippedLabels === 1 ? '' : 's'} and blank rows will be skipped.</p>` : ''}
        ${d.sample?.length ? `<details><summary class="small">See the first questions</summary><ul class="small">${d.sample.map((q) => `<li><b>${esc(q.cell)}</b> ${esc(q.text)}</li>`).join('')}</ul></details>` : ''}
        <details ${d.found && d.sure ? '' : 'open'}><summary class="small">Adjust columns and rows</summary>
          <div class="kv"><label>Question column <input name="qCol" value="${L.qCol}" maxlength="2"></label><label>Answer column <input name="aCol" value="${L.aCol}" maxlength="2"></label>
          <label>Start row <input name="startRow" type="number" min="1" value="${L.startRow}"></label><label>End row <input name="endRow" type="number" min="1" value="${L.endRow}"></label></div>
          <p class="small muted">Changing these re-counts when processing starts.</p></details>
        ${d.existingCount ? `<div class="notice warn" style="margin-top:12px"><b>${d.existingCount}</b> answer cell${d.existingCount === 1 ? ' already has' : 's already have'} content.
          <label style="font-weight:400;margin:8px 0 0"><input type="radio" name="existing" value="skip" checked> Skip them and leave what's there (recommended)</label>
          <label style="font-weight:400;margin:4px 0 0"><input type="radio" name="existing" value="overwrite"> Overwrite them</label></div>` : ''}
        <div class="row" style="margin-top:14px"><button class="primary" id="go">Looks right — fill the answers</button></div></div>`))
      out.querySelector('#go').onclick = (e) => busy(e.currentTarget, async () => {
        const v = (k) => out.querySelector(`[name=${k}]`).value
        const client = $view.querySelector('[name=client]').value.trim()
        if (!client) throw new Error('Enter the client name.')
        const existingMode = out.querySelector('[name=existing]:checked')?.value || 'skip'
        let overwriteConfirmed = false
        if (existingMode === 'overwrite') {
          overwriteConfirmed = await confirmDialog('Overwrite existing answers?', `${d.existingCount} cell${d.existingCount === 1 ? '' : 's'} in column ${esc(v('aCol').toUpperCase())} already ${d.existingCount === 1 ? 'has' : 'have'} content. Matched answers will replace it. This can't be undone from AssessmentFlow.`, 'Overwrite', true)
          if (!overwriteConfirmed) return
        }
        const r = await api('/api/assessments', { method: 'POST', body: { clientName: client, spreadsheetId: sel.spreadsheetId, spreadsheetName: sel.name, gid: sel.gid, sheetTitle: sel.title, qCol: v('qCol'), aCol: v('aCol'), startRow: Number(v('startRow')), endRow: Number(v('endRow')), headerRow: d.headerRow, existingMode, overwriteConfirmed } })
        location.hash = `#/a/${r.id}`
      })
    }
  }))
}

// ---------------- assessment: progress + review ----------------
async function assessmentView(id) {
  let filter = null
  let poll
  cleanup = () => clearTimeout(poll)
  const render = async () => {
    const d = await api(`/api/assessments/${id}`)
    const a = d.assessment
    const done = a.batches_done, total = a.batches_total
    const qDone = d.questions.filter((q) => !['pending'].includes(q.status)).length
    const unanswered = d.questions.filter((q) => ['not_found', 'empty_master'].includes(q.status))
    const counts = d.questions.reduce((m, q) => ((m[q.status] = (m[q.status] || 0) + 1), m), {})
    if (filter === null) filter = unanswered.length ? 'unanswered' : 'all'
    const open = document.activeElement && $view.contains(document.activeElement) && ['TEXTAREA', 'INPUT'].includes(document.activeElement.tagName)
    if (open) { poll = setTimeout(render, 3000); return } // don't redraw while someone is typing
    $view.innerHTML = ''
    $view.append(h(`
      <p><a href="#/">← Dashboard</a></p>
      <div class="row" style="justify-content:space-between"><div><h1>${esc(a.client_name)}</h1>
        <p class="muted">${esc(a.spreadsheet_name || 'Client sheet')}${a.sheet_title ? ' › ' + esc(a.sheet_title) : ''} · questions in ${esc(a.q_col)}${a.start_row}–${a.end_row}, answers in column ${esc(a.a_col)} · <a href="${esc(a.sheet_url)}" target="_blank" rel="noopener">Open client sheet</a>${d.master ? ` · <a href="${esc(d.master.url)}" target="_blank" rel="noopener">Open master sheet</a>` : ''}</p></div>
        <span class="pill s-${a.status.replace(' ', '-')}">${esc(a.status)}</span></div>
      ${a.status === 'Failed' ? `<div class="notice bad"><b>Stopped.</b> ${esc(a.failure_reason || '')} <button class="primary" id="retry" style="margin-left:8px">Retry from where it stopped</button></div>` : ''}
      ${['New', 'In Progress'].includes(a.status) ? `<div class="card"><p class="preview-big">${total ? `Batch ${Math.min(done + 1, total)} of ${total} — ${qDone} of ${a.total} questions done` : 'Reading the sheets…'}</p><div class="bar"><i style="width:${total ? Math.round((100 * done) / total) : 3}%"></i></div></div>` : ''}
      <div class="grid4" style="margin-bottom:18px">
        <div class="stat"><b>${a.total}</b><span>Questions</span></div>
        <div class="stat"><b>${a.answered + a.manual}</b><span>Answered${a.manual ? ` (${a.manual} by reviewer)` : ''}</span></div>
        <div class="stat"><b>${a.not_found}</b><span>Not Found</span></div>
        <div class="stat"><b>${a.empty_master}</b><span>Empty in master</span></div></div>
      ${a.skipped_existing ? `<p class="small muted">${a.skipped_existing} question${a.skipped_existing === 1 ? '' : 's'} already had an answer and ${a.skipped_existing === 1 ? 'was' : 'were'} left alone.</p>` : ''}
      ${['Answered', 'Completed'].includes(a.status) ? `<div class="card"><div class="row" style="justify-content:space-between"><div>
          ${a.status === 'Completed' ? `<b>Completed</b> ${fmt(a.completed_at)}` : unanswered.length ? `<b>${unanswered.length}</b> question${unanswered.length === 1 ? ' needs' : 's need'} a manual answer.` : 'Everything is answered.'}
          <div class="small muted">Processed ${fmt(a.processed_at)} · ${a.coverage ?? 0}% answered automatically</div>
          ${d.notifications.length ? `<div class="small muted">Notifications: ${d.notifications.map((n) => `${n.kind === 'all' ? 'All answered' : 'Manual answers needed'} by ${n.channel} — ${n.status === 'sent' ? 'sent' : n.status === 'failed' ? `<span class="error">failed: ${esc(n.error)}</span>` : 'sending'}`).join(' · ')}</div>` : ''}</div>
        <div class="row">${unanswered.length ? '<button id="pending">Add unanswered to "Pending answers" tab</button>' : ''}
          ${d.notifications.some((n) => n.status === 'failed') ? '<button id="renotify">Retry failed notifications</button>' : ''}
          ${a.status !== 'Completed' ? '<button class="primary" id="complete">Mark completed</button>' : ''}</div></div></div>` : ''}
      <div class="tabs">${[['unanswered', `Needs an answer (${unanswered.length})`], ['answered', `Answered (${(counts.answered || 0) + (counts.manual || 0)})`], ['skipped_existing', `Already answered (${counts.skipped_existing || 0})`], ['all', `All (${d.questions.length})`]].map(([k, l]) => `<button data-f="${k}" class="${filter === k ? 'on' : ''}">${l}</button>`).join('')}</div>
      <div id="qs"></div>
      <p style="margin-top:28px"><button class="danger" id="del">Delete this assessment</button> <span class="small muted">Removes it from AssessmentFlow only; the sheets are not changed.</span></p>`))
    $view.querySelectorAll('[data-f]').forEach((b) => (b.onclick = () => { filter = b.dataset.f; render() }))
    const list = d.questions.filter((q) => filter === 'all' || (filter === 'unanswered' ? ['not_found', 'empty_master'].includes(q.status) : filter === 'answered' ? ['answered', 'manual'].includes(q.status) : q.status === filter))
    const qs = $view.querySelector('#qs')
    if (!list.length) qs.innerHTML = `<p class="muted">${filter === 'unanswered' && ['Answered', 'Completed'].includes(a.status) ? 'Nothing left to answer. 🎉' : 'Nothing here.'}</p>`
    for (const q of list) qs.append(questionCard(q, a, d, render))
    $view.querySelector('#retry')?.addEventListener('click', (e) => busy(e.currentTarget, async () => { await api(`/api/assessments/${id}/retry`, { method: 'POST' }); render() }))
    $view.querySelector('#complete')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      const msg = unanswered.length ? `${unanswered.length} question${unanswered.length === 1 ? ' is' : 's are'} still unanswered. Completing sends the “Manual answers needed” email and Slack message (once).` : 'This sends the “All answered” email and Slack message (once).'
      if (!(await confirmDialog('Mark as completed?', msg, 'Mark completed'))) return
      await api(`/api/assessments/${id}/complete`, { method: 'POST' }); toast('Marked completed.'); render()
    }))
    $view.querySelector('#renotify')?.addEventListener('click', (e) => busy(e.currentTarget, async () => { await api(`/api/assessments/${id}/notify-retry`, { method: 'POST' }); render() }))
    $view.querySelector('#pending')?.addEventListener('click', (e) => busy(e.currentTarget, async () => {
      if (!(await confirmDialog('Add to “Pending answers”?', `Adds ${unanswered.length} unanswered question${unanswered.length === 1 ? '' : 's'} with the client name to the “Pending answers” tab of the master sheet. Questions already added are skipped.`, 'Add them'))) return
      const r = await api(`/api/assessments/${id}/pending-tab`, { method: 'POST' })
      toast(r.added ? `Added ${r.added} question${r.added === 1 ? '' : 's'} to “Pending answers”.` : 'They were already added.')
    }))
    $view.querySelector('#del').onclick = async () => {
      if (!(await confirmDialog('Delete this assessment?', 'It is removed from AssessmentFlow. Nothing in the Google Sheets is changed.', 'Delete', true))) return
      try { await api(`/api/assessments/${id}`, { method: 'DELETE' }); location.hash = '#/' } catch (e) { toast(e.message, true) }
    }
    if (['New', 'In Progress'].includes(a.status) || a.running) poll = setTimeout(render, 2500)
  }
  await render()
}

function questionCard(q, a, d, rerender) {
  const el = h(`<div class="qcard"><div class="row" style="justify-content:space-between"><b>${esc(q.cell)}</b><span class="pill q-${q.status}">${STATUS_LABEL[q.status] || q.status}</span></div>
    <div class="qtext">${esc(q.text)}</div>
    ${q.answer ? `<div class="ans">${esc(q.answer)}</div><div class="small muted" style="margin-top:4px">${q.status === 'answered' ? `From master ${esc(q.master_key)}` : q.status === 'manual' ? 'Written by a reviewer' : ''}${q.master_action ? ` · ${q.master_action === 'added' ? 'added to' : 'filled in'} the master sheet` : ''}</div>` : ''}
    ${q.existing_answer && q.status === 'skipped_existing' ? `<div class="ans">${esc(q.existing_answer)}</div>` : ''}
    ${q.status === 'empty_master' ? `<p class="small muted">Matched master ${esc(q.master_key)}, but that row has no answer yet.</p>` : ''}
    <div class="editor"></div></div>`).firstChild
  const ed = el.querySelector('.editor')
  const canEdit = ['Answered', 'Completed', 'Failed'].includes(a.status) && q.status !== 'pending'
  if (!canEdit) return el
  if (['not_found', 'empty_master'].includes(q.status)) openEditor()
  else { const b = h(`<button class="link small">${q.status === 'skipped_existing' ? 'Replace the existing answer' : 'Edit answer'}</button>`).firstChild; b.onclick = openEditor; ed.append(b) }
  if (q.status === 'manual' && !q.master_action) offerMaster()
  return el

  function openEditor() {
    ed.innerHTML = ''
    ed.append(h(`<div><div class="sg"></div><label style="margin-top:8px">Your answer <textarea>${esc(q.status === 'manual' || q.status === 'answered' ? q.answer || '' : '')}</textarea></label>
      <div class="row"><button class="primary save">Save to client sheet</button><button class="link sug">Show suggestions from the master sheet</button></div></div>`))
    const ta = ed.querySelector('textarea')
    let pickedKey = null
    ed.querySelector('.sug').onclick = async (e) => {
      const sg = ed.querySelector('.sg'); e.currentTarget.remove()
      sg.innerHTML = '<p class="small muted"><span class="spinner"></span> Looking…</p>'
      try {
        const list = await api(`/api/questions/${q.id}/suggestions`)
        sg.innerHTML = list.length ? '<p class="small muted">Closest master entries — pick one to use its answer:</p>' : '<p class="small muted">No close entries in the master sheet.</p>'
        for (const s of list) {
          const c = h(`<div class="sugg"><b>${esc(s.key)}</b> ${esc(s.question)}<div class="muted" style="margin:4px 0">${esc(s.answer.slice(0, 400))}${s.answer.length > 400 ? '…' : ''}</div><button class="link small">Use this answer</button></div>`).firstChild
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
      document.activeElement?.blur()
      if (r.masterAction) {
        const fill = r.masterAction === 'fill'
        const yes = await confirmDialog(fill ? 'Fill the answer in the master sheet?' : 'Add to master sheet?',
          fill ? `Master row ${esc(q.master_key)} has this question but no answer. Write this answer into it so future assessments get it automatically?` : 'Add this question and answer as a new row in the master sheet, so future assessments answer it automatically?', fill ? 'Fill it in' : 'Add to master')
        if (yes) { const m = await api(`/api/questions/${q.id}/master`, { method: 'POST', body: { confirm: true } }); toast(m.action === 'filled' ? `Filled ${m.cell} in the master sheet.` : 'Added to the master sheet.') }
      }
      rerender()
    })
  }
  function offerMaster() {
    const b = h('<button class="link small" style="margin-left:12px">Add to master sheet…</button>').firstChild
    b.onclick = async () => {
      if (!(await confirmDialog('Add to master sheet?', 'Write this answer into the master sheet (fills the empty master row, or adds a new row)?', 'Yes'))) return
      try { const m = await api(`/api/questions/${q.id}/master`, { method: 'POST', body: { confirm: true } }); toast(m.action === 'filled' ? `Filled ${m.cell} in the master sheet.` : 'Added to the master sheet.'); rerender() } catch (e) { toast(e.message, true) }
    }
    ed.append(b)
  }
}

// ---------------- dashboard ----------------
async function dashboard() {
  const [s, d] = await Promise.all([api('/api/state'), api('/api/dashboard')])
  $view.innerHTML = ''
  if (!s.connections.find((c) => c.app === 'google-sheets')?.connected || !s.master) {
    $view.append(h(`<div class="card"><h1>Welcome to AssessmentFlow</h1><p>It fills client security questionnaires in Google Sheets from your master knowledge base.</p>
      <ol class="steps"><li><span class="dot">1</span>Connect Google Sheets, Gmail and Slack</li><li><span class="dot">2</span>Pick the master sheet</li><li><span class="dot">3</span>Add the first assessment</li><li><span class="dot">4</span>Review anything we couldn't answer</li></ol>
      <p style="margin:14px 0 0"><a href="#/settings"><button class="primary">Start setup</button></a></p></div>`))
    return
  }
  $view.append(h(`<div class="row" style="justify-content:space-between"><h1>Assessments</h1><a href="#/new"><button class="primary">New assessment</button></a></div>
    <div class="grid4" style="margin:14px 0 18px">
      <div class="stat"><b>${d.assessments.length}</b><span>Assessments</span></div>
      <div class="stat"><b>${d.totals.base}</b><span>Questions handled</span></div>
      <div class="stat"><b>${d.totals.auto}</b><span>Answered automatically</span></div>
      <div class="stat"><b>${d.coverage == null ? '—' : d.coverage + '%'}</b><span>Coverage overall</span></div></div>
    <div class="card" style="overflow-x:auto">${d.assessments.length ? `<table><thead><tr><th>Client</th><th>Status</th><th>Processed</th><th class="num">Total</th><th class="num">Answered</th><th class="num">Not found</th><th class="num">Empty</th><th class="num">Coverage</th><th></th></tr></thead><tbody>
      ${d.assessments.map((a) => `<tr><td><a href="#/a/${a.id}"><b>${esc(a.client_name)}</b></a>${a.source === 'tracker' ? ' <span class="small muted">(tracker)</span>' : ''}</td><td><span class="pill s-${a.status.replace(' ', '-')}">${esc(a.status)}</span></td><td class="small">${fmt(a.processed_at)}</td>
        <td class="num">${a.total}</td><td class="num">${a.answered + a.manual}</td><td class="num">${a.not_found}</td><td class="num">${a.empty_master}</td><td class="num">${a.coverage == null ? '—' : a.coverage + '%'}</td><td><a href="${esc(a.sheet_url)}" target="_blank" rel="noopener" class="small">Sheet ↗</a></td></tr>`).join('')}
      </tbody></table>` : '<p class="muted">No assessments yet. <a href="#/new">Add the first one</a>.</p>'}</div>
    <div class="card"><h2>Top unanswered questions</h2><p class="small muted">Questions the master sheet couldn't answer, most common first — add these to the master sheet next.</p>
      ${d.top.length ? `<table><thead><tr><th>Question</th><th class="num">Times</th><th>Clients</th></tr></thead><tbody>${d.top.map((t) => `<tr><td>${esc(t.text.slice(0, 300))}${t.emptyInMaster ? ' <span class="pill q-empty_master">in master, no answer</span>' : ''}</td><td class="num">${t.count}</td><td class="small">${t.clients.map(esc).join(', ')}</td></tr>`).join('')}</tbody></table>` : '<p class="muted">Nothing unanswered yet.</p>'}</div>`))
}

route()
