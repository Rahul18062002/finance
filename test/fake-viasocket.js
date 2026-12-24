// An in-memory stand-in for viaSocket, used only when AF_FAKE=1 (tests and local demos).
// Google Sheets keep real cell grids; Gmail, Slack and Docs writes are recorded in state.outbox;
// AI matching uses shared words, so results are predictable.

const colToNum = (c) => c.toUpperCase().split('').reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0)
const numToCol = (n) => { let s = ''; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26) } return s }
const cellRef = (ref) => { const m = /^([A-Z]+)(\d+)$/.exec(String(ref).trim()); return m ? { col: m[1], row: Number(m[2]) } : null }

const state = {
  // spreadsheetId -> { name, tabs: [{ gid, title, rows, cols, cells: { 'B9': 'text' } }] }
  sheets: {},
  docs: {},
  outbox: [],
  flows: [],
  aiCalls: 0,
  aiLayout: null, // overrides what AI answers for the "Check sheet" step
  failNext: null // e.g. 'Send_Email' makes the next call of that action fail
}

const W = (s) => new Set(String(s).toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !['the', 'and', 'you', 'your', 'are', 'for', 'have', 'does', 'any', 'with', 'our', 'what', 'how', 'please', 'provide', 'describe'].includes(w)))
const sim = (a, b) => { const x = W(a), y = W(b); if (!x.size || !y.size) return 0; let i = 0; for (const w of x) if (y.has(w)) i++; return (2 * i) / (x.size + y.size) }

const tab = (sid, gid) => {
  const s = state.sheets[sid]
  if (!s) throw Object.assign(new Error('Requested entity was not found. 404'), { status: 404 })
  const t = s.tabs.find((x) => x.gid === String(gid))
  if (!t) throw new Error('Unable to parse range: no such sheet')
  return t
}
const header = (t, col) => t.cells[`${col}1`] || col

function run(app, key, input) {
  if (state.failNext === key) { state.failNext = null; throw new Error(key === 'Send_Email' ? 'invalid_grant: token expired' : 'channel_not_found') }
  switch (key) {
    case 'List_Spreadsheet_Tabs': {
      const s = state.sheets[input.spreadSheet_id]
      if (!s) throw Object.assign(new Error('Requested entity was not found. 404'), { status: 404 })
      return { sheets: s.tabs.map((t, i) => ({ properties: { sheetId: Number(t.gid), title: t.title, index: i, gridProperties: { rowCount: t.rows, columnCount: t.cols } } })) }
    }
    case 'Get_Rows_From_Range': {
      const t = tab(input.spreadsheet_Id, input.grid_Id)
      const [a, b] = input.range.split(':')
      const A = cellRef(a), B = cellRef(b || a)
      const out = []
      for (let r = A.row; r <= B.row; r++) {
        const row = { 'Row Number': r }
        let any = false
        for (let c = colToNum(A.col); c <= colToNum(B.col); c++) {
          const v = t.cells[`${numToCol(c)}${r}`]
          row[header(t, numToCol(c))] = v ?? ''
          if (v) any = true
        }
        if (any) out.push(row)
      }
      if (!out.length) throw new Error('The range is empty: no data')
      return out
    }
    case 'Batch_Update_Cell_Values': {
      const t = tab(input.spreadSheet_id, input.sheet_id)
      for (const u of input.updates) {
        const r = cellRef(u.range)
        if (r.row > t.rows) throw new Error('Range exceeds grid limits')
        t.cells[u.range] = String(u.values)
      }
      state.outbox.push({ app, key, sheet: input.spreadSheet_id, gid: String(input.sheet_id), updates: input.updates.map((u) => [u.range, String(u.values).slice(0, 60)]) })
      return { totalUpdatedCells: input.updates.length }
    }
    case 'Add_Multiple_Rows': {
      const t = tab(input.spreadSheet_Id, input.sheet_id)
      const rows = JSON.parse(input.rows_json)
      let last = 0
      for (const k of Object.keys(t.cells)) last = Math.max(last, cellRef(k).row)
      for (const row of rows) {
        last++
        if (last > t.rows) t.rows = last
        for (const [h, v] of Object.entries(row)) {
          let col = null
          for (let c = 1; c <= t.cols; c++) if ((t.cells[`${numToCol(c)}1`] || '') === h) col = numToCol(c)
          if (!col && /^[A-Z]{1,2}$/.test(h)) col = h
          if (col && v !== '') t.cells[`${col}${last}`] = String(v)
        }
      }
      state.outbox.push({ app, key, sheet: input.spreadSheet_Id, gid: String(input.sheet_id), rows: rows.length })
      return { updates: { updatedRows: rows.length } }
    }
    case 'Create_Subsheet': {
      const s = state.sheets[input.spreadsheet_Id]
      const gid = String(1000 + s.tabs.length)
      const cells = {}
      input.column_names.split(',').forEach((n, i) => { cells[`${numToCol(i + 1)}1`] = n.trim() })
      s.tabs.push({ gid, title: input.sheet_title, rows: 1000, cols: 26, cells })
      return { sheetId: Number(gid) }
    }
    case 'Update_Spreadsheet_Row': {
      const t = tab(input.spreadsheet_Id, input.grid_Id)
      for (const [h, v] of Object.entries(input.column_name)) {
        for (let c = 1; c <= t.cols; c++) if ((t.cells[`${numToCol(c)}1`] || '') === h) t.cells[`${numToCol(c)}${input.record}`] = v
      }
      state.outbox.push({ app, key, row: input.record, values: input.column_name })
      return { ok: true }
    }
    case 'Send_Email': case 'Reply_To_Thread': case 'Send_Message': case 'Create_Tab_in_Document':
      state.outbox.push({ app, key, input })
      return key === 'Create_Tab_in_Document' ? { tabId: 't.9' } : { id: 'm' + state.outbox.length, ok: true }
    case 'Get_Document_Content': {
      const d = state.docs[input.document_id]
      if (!d) throw new Error('404 not found')
      return { text: d.text, title: d.title, documentId: input.document_id }
    }
  }
  throw new Error(`fake: no action ${key}`)
}

/** Finds the JSON objects in a prompt (client questions and knowledge-base questions). */
function jsonObjects(text) {
  const out = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '{' || text[i + 1] !== '"') continue
    let depth = 0, inStr = false
    for (let j = i; j < text.length; j++) {
      const c = text[j]
      if (inStr) { if (c === '\\') j++; else if (c === '"') inStr = false; continue }
      if (c === '"') inStr = true
      else if (c === '{') depth++
      else if (c === '}') { depth--; if (!depth) { try { out.push(JSON.parse(text.slice(i, j + 1))); i = j } catch { /* not json */ } break } }
    }
  }
  return out
}

const user = {
  token: async () => 'fake-embed-token',
  listConnections: async () => ['google-sheets', 'gmail', 'slack', 'google-docs'].map((a, i) => ({ id: `auth-${a}`, service_id: ['rowqm5xi2', 'rowo0bqrhj5g', 'rowbu58rc', 'row14rstzmzo'][i], connection_label: `demo@${a}` })),
  findEnabled: async (app) => `script-${app}`,
  enable: async (app) => ({ scriptId: `script-${app}` }),
  listOptions: async (app, action, { fieldKey, search, existingFields }) => {
    let options = []
    if (fieldKey === 'spreadsheet_Id') options = Object.entries(state.sheets).map(([id, s]) => ({ label: s.name, value: id }))
    if (fieldKey === 'grid_Id') options = (state.sheets[existingFields.spreadsheet_Id]?.tabs || []).map((t) => ({ label: t.title, value: t.gid }))
    if (fieldKey === 'destination.channel_id') options = [{ label: 'security-team', value: 'C001' }, { label: 'legal', value: 'C002' }, { label: 'sales', value: 'C003' }]
    if (fieldKey === 'searchFields.label') options = [{ label: 'Questionnaires', value: 'Label_9' }, { label: 'INBOX', value: 'INBOX' }]
    if (fieldKey === 'document_id') options = Object.entries(state.docs).map(([id, d]) => ({ label: d.title, value: id }))
    if (search) options = options.filter((o) => o.label.toLowerCase().includes(String(search).toLowerCase()))
    return { options, hasMore: false }
  },
  subscribe: async (app, key, opts) => { const id = `flow-${state.flows.length + 1}`; state.flows.push({ id, app, key, inputData: opts.inputData, code: opts.code }); return { scriptId: id } },
  deleteFlow: async (id) => { state.flows = state.flows.filter((f) => f.id !== id) },
  ai: {
    send: async ({ message, jsonSchema }) => {
      state.aiCalls++
      await new Promise((r) => setTimeout(r, 40))
      if (state.failNext === 'ai') { state.failNext = null; throw new Error('AI is unavailable') }
      if (jsonSchema.name === 'sheet_layout') {
        const rows = message.split('ROWS:\n')[1].split('\n').filter((l) => l.includes('\t')).map((l) => ({ r: Number(l.split('\t')[0]), c: JSON.parse(l.slice(l.indexOf('\t') + 1)) }))
        const head = rows.find((x) => Object.values(x.c).some((v) => /^questions?$/i.test(v))) || { r: 0, c: {} }
        const find = (re) => Object.entries(head.c).find(([, v]) => re.test(v))?.[0]
        const q = find(/^questions?$/i) || 'A', body = rows.filter((x) => x.r > head.r && x.c[q])
        const asked = body.filter((x) => /\?/.test(x.c[q]))
        return { content: { question_column: q, answer_column: find(/MSG91/) || find(/respon|remark/i) || 'B', header_row: head.r, start_row: asked[0]?.r || 0, end_row: asked.at(-1)?.r || 0, heading_rows: body.filter((x) => !/\?/.test(x.c[q])).map((x) => x.r), confident: true, reason: 'The headers name these columns.', ...state.aiLayout } }
      }
      if (jsonSchema.name === 'questions') {
        const text = message.split('TEXT:\n')[1] || ''
        return { content: { questions: text.split('\n').map((l) => l.trim()).filter((l) => /\?$/.test(l) || /^(confirm|provide|describe)\b/i.test(l)) } }
      }
      const keys = jsonSchema.schema.required
      const allowed = new Set(jsonSchema.schema.properties[keys[0]].enum)
      const objs = jsonObjects(message)
      const client = objs.find((o) => keys.every((k) => k in o)) || {}
      const master = objs.find((o) => Object.keys(o).length && Object.keys(o).every((k) => allowed.has(k))) || {}
      const out = {}
      for (const k of keys) {
        let best = 'Not Found', score = 0
        for (const [mk, mq] of Object.entries(master)) { const s = sim(client[k] || '', mq); if (s > score) { score = s; best = mk } }
        out[k] = score >= 0.6 ? best : 'Not Found'
      }
      return { content: out }
    }
  }
}

export const fake = { state, run: async (app, key, input) => run(app, key, input), user }

/** Demo data: a knowledge base, a client questionnaire like the real Testing Sheet, a tracker and a doc. */
export function seed() {
  const kb = { 1: 'Questions', 1.1: '' }
  const cells = { A1: 'Questions', B1: 'Remarks' }
  const qa = [
    ['Information Security', ''],
    ['Do you have an information security policy approved by management?', 'Yes. Our Information Security Policy is approved by management and reviewed every year.'],
    ['Is customer data encrypted at rest?', 'Yes, AES-256 encryption is used for all customer data at rest.'],
    ['Is data encrypted in transit?', 'Yes, TLS 1.2 or higher is enforced for all traffic.'],
    ['Do you perform annual penetration testing by a third party?', ''],
    ['Do you have a documented incident response plan?', 'Yes, it is tested twice a year.'],
    ['Are backups taken daily and tested for restore?', 'Yes, daily backups with quarterly restore tests.'],
    ['Do you enforce multi-factor authentication for administrator access?', 'Yes, MFA is mandatory for all privileged accounts.'],
    ['Do you have a data retention and deletion policy?', 'Yes, data is deleted 30 days after contract end.'],
    ['Is there a business continuity plan?', 'Yes, reviewed annually.']
  ]
  qa.forEach(([q, a], i) => { cells[`A${i + 2}`] = q; if (a) cells[`B${i + 2}`] = a })
  void kb
  state.sheets.KBSHEET000000000000000000000001 = { name: 'Master Knowledge Base', tabs: [{ gid: '0', title: 'Master', rows: 200, cols: 4, cells }] }

  const c = { A1: 'Vendor Assessment', B8: 'Question', C8: 'Response', D8: 'Evidence', G8: 'MSG91 Responses', A8: 'Domain' }
  const qs = [
    'Is customer data encrypted at rest using strong encryption?',
    'Is data encrypted in transit over public networks?',
    'Do you perform annual penetration testing by an independent third party?',
    'Do you have a documented incident response plan?',
    'Do you have cyber insurance coverage?',
    'Is multi-factor authentication enforced for administrator access?',
    'Do you have a data retention and deletion policy?',
    'Do you screen employees with background checks before hiring?'
  ]
  qs.forEach((q, i) => { c[`A${9 + i}`] = 'Security'; c[`B${9 + i}`] = q })
  c.C9 = 'client note'
  state.sheets.CLIENTSHEET0000000000000000000001 = { name: 'Testing Sheet', tabs: [{ gid: '1972837073', title: 'Questionnaire', rows: 100, cols: 8, cells: c }] }

  const tr = {}
  ;['Client Name', 'Client Spreadsheet ID', 'Sheet GID', 'Question Column', 'Answer Column', 'Start Row', 'End Row', 'Status', 'Processed At', 'Total Questions', 'Answered', 'Not Found'].forEach((h, i) => { tr[`${numToCol(i + 1)}1`] = h })
  state.sheets.TRACKERSHEET00000000000000000001 = { name: 'Client/Vendor Technical Assessment', tabs: [{ gid: '0', title: 'Tracker', rows: 100, cols: 12, cells: tr }] }

  state.docs.DOC00000000000000000000001 = { title: 'Acme vendor questions', text: 'Acme security review\nDo you have an information security policy approved by management?\nAre backups taken daily and tested?\nDo you sign NDAs with all contractors?\nThanks!' }
  return state
}

seed()
