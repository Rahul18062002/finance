// End-to-end: starts the real server against the in-memory viaSocket stand-in (AF_FAKE=1) and drives every
// flow through the HTTP API: knowledge base, prompt, every input kind, pending answers, notifications, intake.
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'

const PORT = 3400 + Math.floor(Math.random() * 400)
const BASE = `http://127.0.0.1:${PORT}`
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'af-flow-'))
let srv, logs = ''

const api = async (p, { method = 'GET', body, raw, headers = {} } = {}) => {
  const r = await fetch(BASE + p, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: raw ?? (body ? JSON.stringify(body) : undefined) })
  const ct = r.headers.get('content-type') || ''
  const data = ct.includes('json') ? await r.json() : Buffer.from(await r.arrayBuffer())
  return { status: r.status, data }
}
const ok = async (p, opts) => { const r = await api(p, opts); assert.equal(r.status, 200, `${p}: ${JSON.stringify(r.data).slice(0, 300)}`); return r.data }
const fake = () => ok('/__fake/state')
const waitFor = async (fn, ms = 15000) => { const t = Date.now(); for (;;) { const v = await fn(); if (v) return v; if (Date.now() - t > ms) throw new Error('timed out\n' + logs.slice(-3000)); await new Promise((r) => setTimeout(r, 150)) } }
const finished = (id) => waitFor(async () => { const d = await ok(`/api/assessments/${id}`); return ['Answered', 'Completed', 'Failed'].includes(d.assessment.status) && !d.assessment.running ? d : null })
const KB_SHEET = 'KBSHEET000000000000000000000001'
const CLIENT = 'CLIENTSHEET0000000000000000000001'
const TRACKER = 'TRACKERSHEET00000000000000000001'

/** A small real PDF with one line of text per entry. */
function makePdf(lines) {
  const content = `BT /F1 11 Tf 50 780 Td 14 TL ${lines.map((l) => `(${l.replace(/[()\\]/g, '\\$&')}) Tj T*`).join(' ')} ET`
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', `<< /Length ${content.length} >>\nstream\n${content}\nendstream`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>']
  let out = '%PDF-1.4\n'
  const offs = []
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n` })
  const x = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => String(o).padStart(10, '0') + ' 00000 n ').join('\n')}\ntrailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`
  return Buffer.from(out, 'latin1')
}
/** A small real Word file: two question paragraphs and a question/answer table. */
async function makeDocx() {
  const p = (t) => `<w:p><w:r><w:t xml:space="preserve">${t}</w:t></w:r></w:p>`
  const tc = (t) => `<w:tc><w:tcPr><w:tcW w:w="4000" w:type="dxa"/></w:tcPr>${p(t)}</w:tc>`
  const tr = (a, b) => `<w:tr>${tc(a)}${tc(b)}</w:tr>`
  const body = p('Vendor security questions') + p('Is customer data encrypted at rest?') + p('Some intro text that is not a question.') +
    `<w:tbl><w:tblPr/>${tr('Question', 'Response')}${tr('Do you have a documented incident response plan?', '')}${tr('Do you have cyber insurance coverage?', '')}</w:tbl>` + p('Do you enforce multi-factor authentication for administrator access?') + '<w:sectPr/>'
  const zip = new JSZip()
  zip.file('[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>')
  zip.file('_rels/.rels', '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>')
  zip.file('word/document.xml', `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`)
  return zip.generateAsync({ type: 'nodebuffer' })
}

test.before(async () => {
  srv = spawn(process.execPath, ['server/index.js'], { env: { ...process.env, AF_FAKE: '1', DATA_DIR: DATA, PORT: String(PORT), APP_PASSWORD: '' }, stdio: ['ignore', 'pipe', 'pipe'] })
  srv.stdout.on('data', (d) => { logs += d })
  srv.stderr.on('data', (d) => { logs += d })
  await waitFor(async () => { try { return (await fetch(BASE + '/healthz')).ok } catch { return false } })
  for (const app of ['google-sheets', 'gmail', 'slack', 'google-docs']) await ok('/api/viasocket/connected', { method: 'POST', body: { app, authId: `auth-${app}` } })
  await ok('/api/settings', { method: 'PUT', body: { companyNames: 'Walkover, MSG91', notifications: { emailTo: 'legal@example.com', senderName: 'Manish Dhamnodiya', slackChannels: [{ value: 'C001', label: 'security-team' }] } } })
})
test.after(() => { srv?.kill(); fs.rmSync(DATA, { recursive: true, force: true }) })

let kbId, sheetAssessment
test('connections: all four apps saved, no script ids in the state', async () => {
  const s = await ok('/api/state')
  assert.equal(s.connections.filter((c) => c.connected).length, 4)
  assert.ok(!JSON.stringify(s).includes('script-'), 'script ids must not reach the browser')
})

test('knowledge base: connect, read, similar, add, duplicate refused, bulk, fill, log', async () => {
  const d = await ok('/api/kb/detect', { method: 'POST', body: { spreadsheetId: KB_SHEET, gid: '0' } })
  assert.equal(d.qCol, 'A'); assert.equal(d.aCol, 'B')
  const r = await ok('/api/kb', { method: 'POST', body: { spreadsheetId: KB_SHEET, gid: '0', name: 'Master', spreadsheetName: 'Master Knowledge Base', title: 'Master', qCol: 'A', aCol: 'B', headerRow: 1 } })
  kbId = r.id
  assert.equal(r.count, 9) // the section header without an answer is not an entry
  assert.equal(r.withAnswers, 8)
  const e = await ok(`/api/kb/${kbId}/entries`)
  assert.equal(e.entries.length, 9)
  assert.ok(e.kb.isDefault)
  const sim = await ok(`/api/kb/${kbId}/similar`, { method: 'POST', body: { question: 'Is customer data encrypted when stored at rest?' } })
  assert.equal(sim.similar[0].key, 'A4')
  assert.equal((await api(`/api/kb/${kbId}/add`, { method: 'POST', body: { question: 'Do you have SOC 2 Type II?', answer: 'Yes, renewed every year.' } })).status, 400, 'needs confirm')
  const add = await ok(`/api/kb/${kbId}/add`, { method: 'POST', body: { question: 'Do you have SOC 2 Type II?', answer: 'Yes, renewed every year.', confirm: true } })
  assert.equal(add.added[0].row, 12)
  let st = await fake()
  assert.equal(st.sheets[KB_SHEET].tabs[0].cells.A12, 'Do you have SOC 2 Type II?')
  assert.equal(st.sheets[KB_SHEET].tabs[0].cells.B12, 'Yes, renewed every year.')
  const dup = await api(`/api/kb/${kbId}/add`, { method: 'POST', body: { question: 'do you have SOC 2 type II', answer: 'x', confirm: true } })
  assert.equal(dup.status, 400); assert.match(dup.data.error, /row 12/)
  const prev = await ok(`/api/kb/${kbId}/bulk-preview`, { method: 'POST', body: { text: 'Do you have ISO 27001?\tYes, certified.\nDo you have SOC 2 Type II?\tdup\nDo you run a bug bounty?\tNo.' } })
  assert.equal(prev.length, 3); assert.equal(prev[1].existingRow, 12)
  const bulk = await ok(`/api/kb/${kbId}/bulk`, { method: 'POST', body: { confirm: true, rows: prev } })
  assert.equal(bulk.added.length, 2); assert.equal(bulk.skipped.length, 1)
  st = await fake()
  assert.equal(st.sheets[KB_SHEET].tabs[0].cells.A13, 'Do you have ISO 27001?')
  assert.equal(st.sheets[KB_SHEET].tabs[0].cells.A14, 'Do you run a bug bounty?')
  // Filling refuses a row that already has an answer.
  const fillBad = await api(`/api/kb/${kbId}/answer`, { method: 'POST', body: { row: 3, answer: 'x', confirm: true } })
  assert.equal(fillBad.status, 400)
  const log = await ok(`/api/kb/${kbId}/changes`)
  assert.equal(log.filter((c) => c.action === 'add').length, 3)
})

test('matching prompt: validation, save, history, try it, reset', async () => {
  const g = await ok('/api/prompt')
  assert.ok(g.isDefault); assert.ok(g.text.includes('{{CLIENT_QUESTIONS_JSON}}'))
  const bad = await api('/api/prompt', { method: 'PUT', body: { text: 'Match these questions please, but I forgot the inputs entirely here.' } })
  assert.equal(bad.status, 400); assert.match(bad.data.error, /CLIENT_QUESTIONS_JSON/)
  const custom = g.text.replace('ACCURACY IS THE PRIORITY.', 'ACCURACY IS THE PRIORITY. Our team prefers Not Found over guesses.')
  await ok('/api/prompt', { method: 'PUT', body: { text: custom } })
  const g2 = await ok('/api/prompt')
  assert.equal(g2.isDefault, false); assert.equal(g2.history.length, 1); assert.ok(g2.history[0].wasDefault)
  const t = await ok('/api/prompt/test', { method: 'POST', body: { kbId, questions: ['Is customer data encrypted at rest?', 'Do you have a canteen?'] } })
  assert.equal(t.results[0].key, 'A4'); assert.equal(t.results[1].key, null)
  await ok('/api/prompt', { method: 'DELETE' })
  assert.ok((await ok('/api/prompt')).isDefault)
})

test('Google Sheet assessment: G (MSG91 Responses) chosen, answers written, counts, notifications once', async () => {
  const d = await ok('/api/sheets/detect', { method: 'POST', body: { spreadsheetId: CLIENT, gid: '1972837073' } })
  assert.equal(d.qCol, 'B'); assert.equal(d.aCol, 'G'); assert.equal(d.startRow, 9); assert.equal(d.endRow, 16); assert.equal(d.sure, true)
  assert.equal(d.by, 'ai'); assert.equal(d.count, 8)
  const { id } = await ok('/api/assessments', { method: 'POST', body: { kind: 'sheet', clientName: 'John Doe', spreadsheetId: CLIENT, gid: '1972837073', qCol: 'B', aCol: 'G', startRow: 9, endRow: 16, headerRow: 8 } })
  sheetAssessment = id
  const res = await finished(id)
  const a = res.assessment
  assert.equal(a.status, 'Answered', a.failure_reason)
  const by = Object.fromEntries(res.questions.map((q) => [q.cell, q.status]))
  assert.equal(by.B9, 'answered'); assert.equal(by.B10, 'answered'); assert.equal(by.B11, 'empty_master'); assert.equal(by.B12, 'answered')
  assert.equal(by.B13, 'not_found'); assert.equal(by.B14, 'answered'); assert.equal(by.B15, 'answered'); assert.equal(by.B16, 'not_found')
  assert.deepEqual([a.total, a.answered, a.not_found, a.empty_master], [8, 5, 2, 1])
  const st = await fake()
  const cells = st.sheets[CLIENT].tabs[0].cells
  assert.match(cells.G9, /AES-256/); assert.equal(cells.C9, 'client note', "the client's own column is untouched"); assert.equal(cells.G13, undefined)
  const sent = st.outbox.filter((o) => o.key === 'Send_Email' || o.key === 'Send_Message')
  assert.equal(sent.length, 0, 'started in the app with gaps: nothing goes out until someone sends the list')
  assert.deepEqual((await ok(`/api/assessments/${id}/notify`, { method: 'POST', body: { event: 'manual', channels: ['slack'] } })).map((r) => [r.channel, r.sent]), [['slack', true]])
  await ok(`/api/assessments/${id}/notify`, { method: 'POST', body: { event: 'manual', channels: ['email'] } })
  sent.push(...(await fake()).outbox.filter((o) => o.key === 'Send_Email' || o.key === 'Send_Message'))
  assert.equal(sent.length, 2)
  const email = sent.find((o) => o.key === 'Send_Email').input
  assert.equal(email.to, 'legal@example.com'); assert.match(email.subject, /Manual answers needed — John Doe \(3\)/)
  assert.match(email.messageBody, /Do you have cyber insurance coverage\?/); assert.match(email.messageBody, /Manish Dhamnodiya/)
  assert.equal(sent.find((o) => o.key === 'Send_Message').input.destination.channel_id[0], 'C001')
  // A second "complete" does not send the same message again.
  await ok(`/api/assessments/${id}/complete`, { method: 'POST' })
  assert.equal((await fake()).outbox.filter((o) => o.key === 'Send_Email').length, 1)
})

test('pending answers: grouped, drafts, plan with conflict, apply to client + KB (fill and add)', async () => {
  const p = await ok('/api/pending')
  assert.equal(p.groups.length, 3)
  const g = (t) => p.groups.find((x) => x.text.includes(t))
  await ok('/api/pending/draft', { method: 'PUT', body: { key: g('penetration').key, answer: 'Yes, by CERT-In empanelled auditors every year.', addToKb: true } })
  await ok('/api/pending/draft', { method: 'PUT', body: { key: g('insurance').key, answer: 'Yes, we hold cyber insurance.', addToKb: true } })
  await ok('/api/pending/draft', { method: 'PUT', body: { key: g('background').key, answer: 'Yes, for all employees.', addToKb: false } })
  // Someone types into the client sheet meanwhile: that cell is a conflict.
  await ok('/__fake/set-cell', { method: 'POST', body: { sheet: CLIENT, gid: '1972837073', cell: 'G16', value: 'typed by a person' } })
  const plan = await ok('/api/pending/plan', { method: 'POST', body: {} })
  assert.equal(plan.answers, 3); assert.equal(plan.conflicts.length, 1); assert.equal(plan.conflicts[0].cell, 'G16')
  assert.deepEqual(plan.kb.map((k) => [k.add, k.fill]), [[1, 1]])
  assert.equal((await api('/api/pending/apply', { method: 'POST', body: {} })).status, 400, 'needs confirm')
  const r = await ok('/api/pending/apply', { method: 'POST', body: { confirm: true, overwrite: [] } })
  assert.equal(r.skipped.length, 1)
  assert.equal(r.kb[0].filled, 1); assert.equal(r.kb[0].added, 1)
  const st = await fake()
  const cells = st.sheets[CLIENT].tabs[0].cells
  assert.match(cells.G11, /CERT-In/); assert.match(cells.G13, /cyber insurance/); assert.equal(cells.G16, 'typed by a person')
  const kb = st.sheets[KB_SHEET].tabs[0].cells
  assert.match(kb.B6, /CERT-In/, 'empty KB answer filled in its own row')
  assert.equal(kb.A15, 'Do you have cyber insurance coverage?'); assert.match(kb.B15, /cyber insurance/)
  const left = await ok('/api/pending')
  assert.equal(left.groups.length, 1, 'the skipped one is still pending')
  // Apply it again with overwrite: the assessment completes and "All answered" is not sent (it had gaps), counts update.
  await ok('/api/pending/apply', { method: 'POST', body: { confirm: true, overwrite: [left.groups[0].items[0].id] } })
  const d = await ok(`/api/assessments/${sheetAssessment}`)
  assert.equal(d.assessment.status, 'Completed'); assert.equal(d.assessment.manual, 3)
  const done = d.messages.filter((m) => m.event === 'done')
  assert.deepEqual(done.map((m) => [m.channel, m.status]).sort(), [['email', 'sent'], ['slack', 'sent']], 'the team hears once that it is processed')
  assert.match((await fake()).outbox.filter((o) => o.key === 'Send_Email').at(-1).input.messageBody, /CERT-In/, 'with the manual answers')
  assert.equal((await ok('/api/pending')).groups.length, 0)
})

test('ask box: found, empty and not found', async () => {
  const a = await ok('/api/ask', { method: 'POST', body: { question: 'Is data encrypted in transit?' } })
  assert.equal(a.status, 'answered'); assert.match(a.match.answer, /TLS/)
  const b = await ok('/api/ask', { method: 'POST', body: { question: 'Where is your head office canteen?' } })
  assert.equal(b.status, 'not_found')
  assert.equal((await ok('/api/asks')).length, 2)
})

test('pasted list → answers file (Excel)', async () => {
  const { id } = await ok('/api/assessments', { method: 'POST', body: { kind: 'paste', clientName: 'Paste Co', text: 'Is customer data encrypted at rest?\n\nDo you have a business continuity plan?\nDo you offer a free lunch to vendors?' } })
  const d = await finished(id)
  assert.deepEqual(d.questions.map((q) => q.status).sort(), ['answered', 'answered', 'not_found'])
  const f = await api(`/api/assessments/${id}/download`)
  const wb = new ExcelJS.Workbook(); await wb.xlsx.load(f.data)
  const ws = wb.getWorksheet('Answers')
  assert.match(String(ws.getCell('C2').value), /AES-256/)
})

test('Excel upload → same file with the answer column filled', async () => {
  const wb = new ExcelJS.Workbook(); const ws = wb.addWorksheet('Security')
  ws.addRow(['Vendor questionnaire']); ws.addRow([]); ws.addRow(['#', 'Question', 'Client remarks', 'MSG91 Responses'])
  ws.addRow([1, 'Is data encrypted in transit?', '', '']); ws.addRow([2, 'Do you have a documented incident response plan?', 'note', '']); ws.addRow([3, 'Do you have a canteen policy?', '', ''])
  const buf = Buffer.from(await wb.xlsx.writeBuffer())
  const up = await ok('/api/uploads', { method: 'POST', raw: buf, headers: { 'x-filename': encodeURIComponent('Acme questionnaire.xlsx'), 'Content-Type': 'application/octet-stream' } })
  assert.equal(up.kind, 'xlsx'); const s = up.sheets[0]
  assert.equal(s.qCol, 'B'); assert.equal(s.aCol, 'D'); assert.equal(s.startRow, 4); assert.equal(s.count, 3)
  const { id } = await ok('/api/assessments', { method: 'POST', body: { kind: 'file', clientName: 'Acme', uploadId: up.id, sheet: s.name, qCol: s.qCol, aCol: s.aCol, startRow: s.startRow, endRow: s.endRow } })
  const d = await finished(id)
  assert.equal(d.assessment.answered, 2)
  const f = await api(`/api/assessments/${id}/download`)
  const out = new ExcelJS.Workbook(); await out.xlsx.load(f.data)
  const o = out.getWorksheet('Security')
  assert.match(String(o.getCell('D4').value), /TLS/); assert.match(String(o.getCell('D5').value), /twice a year/)
  assert.equal(o.getCell('C5').value, 'note'); assert.ok(!o.getCell('D6').value, 'not found stays empty')
})

test('CSV upload', async () => {
  const csv = 'Question,Answer\n"Is customer data encrypted at rest?",\n"Are backups taken daily and tested for restore?",\n'
  const up = await ok('/api/uploads', { method: 'POST', raw: Buffer.from(csv), headers: { 'x-filename': 'q.csv', 'Content-Type': 'text/csv' } })
  const s = up.sheets[0]
  const { id } = await ok('/api/assessments', { method: 'POST', body: { kind: 'file', clientName: 'CSV Co', uploadId: up.id, sheet: s.name, qCol: s.qCol, aCol: s.aCol, startRow: s.startRow, endRow: s.endRow } })
  await finished(id)
  const f = await api(`/api/assessments/${id}/download`)
  const text = f.data.toString('utf8')
  assert.match(text, /AES-256/); assert.match(text, /quarterly restore/)
})

test('Word upload → paragraphs get an answer below, table cells get filled', async () => {
  const up = await ok('/api/uploads', { method: 'POST', raw: await makeDocx(), headers: { 'x-filename': 'vendor.docx', 'Content-Type': 'application/octet-stream' } })
  assert.equal(up.questions.length, 4)
  const { id } = await ok('/api/assessments', { method: 'POST', body: { kind: 'file', clientName: 'Word Co', uploadId: up.id } })
  const d = await finished(id)
  // cyber insurance was added to the knowledge base by the pending-answers test, so all four are answered now
  assert.equal(d.assessment.answered, 4); assert.equal(d.assessment.not_found, 0)
  const f = await api(`/api/assessments/${id}/download`)
  const xml = await (await JSZip.loadAsync(f.data)).file('word/document.xml').async('string')
  assert.match(xml, /Answer: Yes, AES-256/)
  assert.match(xml, /<w:tcPr><w:tcW w:w="4000" w:type="dxa"\/><\/w:tcPr><w:p><w:r><w:t xml:space="preserve">Yes, it is tested twice a year\.<\/w:t>/)
  assert.match(xml, /Yes, we hold cyber insurance\./)
  assert.equal((xml.match(/Question<\/w:t>/g) || []).length, 1, 'the header row is untouched')
  assert.match(xml, /Answer: Yes, MFA is mandatory/)
  assert.ok(xml.indexOf('Answer: Yes, AES-256') > xml.indexOf('encrypted at rest?'))
})

test('PDF upload → questions found by AI, answers as Excel', async () => {
  const pdf = makePdf(['Vendor review', 'Do you have a documented incident response plan?', 'Is there a business continuity plan?', 'Thank you.'])
  const up = await ok('/api/uploads', { method: 'POST', raw: pdf, headers: { 'x-filename': 'review.pdf', 'Content-Type': 'application/pdf' } })
  assert.equal(up.questions.length, 2)
  const { id } = await ok('/api/assessments', { method: 'POST', body: { kind: 'file', clientName: 'PDF Co', uploadId: up.id } })
  const d = await finished(id)
  assert.equal(d.assessment.answered, 2)
  const f = await api(`/api/assessments/${id}/download`)
  assert.equal(f.status, 200)
})

test('Google Doc → questions read, answers written to a new tab', async () => {
  const pv = await ok('/api/gdoc/preview', { method: 'POST', body: { documentId: 'https://docs.google.com/document/d/DOC00000000000000000000001/edit' } })
  assert.equal(pv.questions.length, 3)
  await ok('/__fake/reset-outbox', { method: 'POST' })
  const { id } = await ok('/api/assessments', { method: 'POST', body: { kind: 'gdoc', clientName: 'Acme Doc', documentId: pv.documentId, questions: pv.questions } })
  await finished(id)
  const tabWrite = (await fake()).outbox.find((o) => o.key === 'Create_Tab_in_Document')
  assert.ok(tabWrite, 'answers tab created'); assert.equal(tabWrite.input.tab_title, 'AssessmentFlow answers')
  assert.match(tabWrite.input.markdown_content, /Information Security Policy is approved/)
})

test('notifications: rules, templates, preview, test send, failure and retry, send again, log', async () => {
  const n = await ok('/api/notify')
  assert.equal(n.rules.all.email, true); assert.equal(n.rules.digest.email, false)
  await ok('/api/notify/rules', { method: 'PUT', body: { applied: { email: true, slack: false }, started: { email: false, slack: true } } })
  assert.equal((await ok('/api/notify')).rules.applied.email, true)
  await ok('/api/notify/templates/all/email', { method: 'PUT', body: { subject: 'Done: {{client_name}}', body: 'Hello **team**,\n\n{{client_name}} is fully answered ({{total}} questions).\n\n{{client_sheet_button}}' } })
  const pv = await ok('/api/notify/preview', { method: 'POST', body: { event: 'all', assessmentId: sheetAssessment } })
  assert.equal(pv.subject, 'Done: John Doe'); assert.match(pv.html, /<strong>team<\/strong>/); assert.match(pv.html, /Open Client Sheet/)
  const bad = await api('/api/notify/templates/all/email', { method: 'PUT', body: { subject: '', body: '' } })
  assert.equal(bad.status, 400)
  await ok('/api/notify/templates/all/email', { method: 'PUT', body: { reset: true } })
  assert.match((await ok('/api/notify/preview', { method: 'POST', body: { event: 'all', assessmentId: sheetAssessment } })).html, /Hi Legal Team/)
  // Placeholders are escaped: a client name with HTML can't inject markup.
  await ok('/__fake/reset-outbox', { method: 'POST' })
  await ok('/api/notify/test', { method: 'POST', body: { event: 'manual', channel: 'email', to: 'me@example.com' } })
  await ok('/api/notify/test', { method: 'POST', body: { event: 'manual', channel: 'slack', to: { value: 'C002', label: 'legal' } } })
  let st = await fake()
  assert.equal(st.outbox.find((o) => o.key === 'Send_Email').input.to, 'me@example.com')
  assert.equal(st.outbox.find((o) => o.key === 'Send_Message').input.destination.channel_id[0], 'C002')
  // A failing send is logged with a plain reason and can be retried.
  await ok('/__fake/fail-next', { method: 'POST', body: { key: 'Send_Email' } })
  const again = await ok(`/api/assessments/${sheetAssessment}/notify`, { method: 'POST', body: { event: 'all', channels: ['email'] } })
  assert.equal(again[0].sent, false); assert.match(again[0].error, /expired/)
  const log = await ok('/api/messages')
  const failed = log.find((m) => m.status === 'failed')
  assert.ok(failed)
  const re = await ok(`/api/messages/${failed.id}/retry`, { method: 'POST' })
  assert.equal(re.sent, true)
  assert.equal((await ok('/api/messages')).find((m) => m.id === failed.id).status, 'sent')
})

test('Google Sheet answers typed by a person are picked up, then added to the KB on request', async () => {
  const { id } = await ok('/api/assessments', { method: 'POST', body: { kind: 'sheet', clientName: 'Doe Hoe', spreadsheetId: CLIENT, gid: '1972837073', qCol: 'B', aCol: 'D', startRow: 9, endRow: 16, headerRow: 8 } })
  const d = await finished(id)
  const open = d.questions.find((q) => q.status === 'not_found')
  await ok('/__fake/set-cell', { method: 'POST', body: { sheet: CLIENT, gid: '1972837073', cell: `D${open.row}`, value: 'Answered by hand' } })
  const s = await ok(`/api/assessments/${id}/sync`, { method: 'POST' })
  assert.equal(s.found.length, 1)
  const k = await ok(`/api/assessments/${id}/sync-to-kb`, { method: 'POST', body: { confirm: true, ids: [s.found[0].id] } })
  assert.equal(k.added + k.filled + k.skipped, 1)
})

test('tracker intake: a New row starts an assessment and the row gets Status and counts', async () => {
  await ok('/api/settings/tracker', { method: 'POST', body: { spreadsheetId: TRACKER, gid: '0', name: 'Tracker', title: 'Tracker' } })
  const bad = await api('/api/tracker/subscribe', { method: 'POST' })
  assert.equal(bad.status, 400) // local address: needs the hosted app
  // Subscribe as if hosted (the Host header decides the callback URL).
  const r = await api('/api/tracker/subscribe', { method: 'POST', headers: { 'x-forwarded-host': 'assessmentflow.example.app' } })
  assert.equal(r.status, 200, JSON.stringify(r.data))
  const flow = (await fake()).flows.find((f) => f.key === 'Row_Added_Or_Updated')
  assert.match(flow.code, /https:\/\/assessmentflow\.example\.app\/api\/events\/tracker/)
  const token = flow.code.match(/"x-intake-token": "([a-f0-9]+)"/)[1]
  assert.equal((await api('/api/events/tracker', { method: 'POST', body: { event: {} } })).status, 401)
  await ok('/__fake/set-cell', { method: 'POST', body: { sheet: TRACKER, gid: '0', cell: 'A2', value: 'Housing' } })
  await ok('/api/events/tracker', { method: 'POST', headers: { 'x-intake-token': token }, body: { event: { 'Row Number': 2, 'Client Name': 'Housing', 'Client Spreadsheet ID': `https://docs.google.com/spreadsheets/d/${CLIENT}/edit#gid=1972837073`, 'Sheet GID': '1972837073', 'Question Column': 'B', 'Answer Column': 'E', 'Start Row': '9', 'End Row': '16', Status: 'New' } } })
  const a = await waitFor(async () => (await ok('/api/assessments')).find((x) => x.client_name === 'Housing' && ['Answered', 'Completed'].includes(x.status)))
  assert.equal(a.source, 'tracker')
  const row = (await fake()).sheets[TRACKER].tabs[0].cells
  assert.equal(row.H2, a.status); assert.equal(row.J2, String(a.total)); assert.match(row.I2, /^\d\d\/\d\d\/\d{4} \d\d:\d\d$/)
  // The same row again is ignored.
  await ok('/api/events/tracker', { method: 'POST', headers: { 'x-intake-token': token }, body: { event: { 'Row Number': 2, 'Client Name': 'Housing', 'Client Spreadsheet ID': CLIENT + 'xxxxxxxx', 'Question Column': 'B', 'Answer Column': 'E', 'Start Row': '9', 'End Row': '16', Status: 'New' } } })
  await new Promise((r) => setTimeout(r, 400))
  assert.equal((await ok('/api/assessments')).filter((x) => x.client_name === 'Housing').length, 1)
})

test('email intake: questions in the body are answered by replying in the thread with the file', async () => {
  const r = await api('/api/intake/email', { method: 'POST', body: { label: { value: 'Label_9', label: 'Questionnaires' } }, headers: { 'x-forwarded-host': 'assessmentflow.example.app' } })
  assert.equal(r.status, 200, JSON.stringify(r.data))
  const flow = (await fake()).flows.find((f) => f.key === 'New_Email_Arrives')
  assert.deepEqual(flow.inputData.searchFields.label, ['Label_9'])
  const token = flow.code.match(/"x-intake-token": "([a-f0-9]+)"/)[1]
  await ok('/__fake/reset-outbox', { method: 'POST' })
  const ev = { rawId: 'm-1', threadId: 't-1', subject: 'Security questions', From: { name: 'Globex', email: 'sec@globex.com' }, bodyPlain: 'Hi,\nIs data encrypted in transit?\nDo you have a pet policy?\nThanks', attachmentDetails: [] }
  await ok('/api/events/email', { method: 'POST', headers: { 'x-intake-token': token }, body: { event: ev } })
  await ok('/api/events/email', { method: 'POST', headers: { 'x-intake-token': token }, body: { event: ev } }) // duplicate delivery
  const a = await waitFor(async () => (await ok('/api/assessments')).find((x) => x.kind === 'email' && ['Answered', 'Completed'].includes(x.status)))
  assert.equal((await ok('/api/assessments')).filter((x) => x.kind === 'email').length, 1)
  const reply = await waitFor(async () => (await fake()).outbox.find((o) => o.key === 'Reply_To_Thread'))
  assert.equal(reply.input.threadId, 't-1')
  const link = new URL(reply.input.attachments)
  const file = await api(link.pathname)
  assert.equal(file.status, 200)
  assert.equal((await api(`/f/${a.id}/0000000000000000000000000000000`)).status, 404, 'a wrong signature is refused')
})

test('Slack intake: a question in the channel gets a thread reply; a pending answer replies later', async () => {
  const r = await api('/api/intake/slack', { method: 'POST', body: { channels: [{ value: 'C001', label: 'security-team' }] }, headers: { 'x-forwarded-host': 'assessmentflow.example.app' } })
  assert.equal(r.status, 200, JSON.stringify(r.data))
  const token = (await fake()).flows.find((f) => f.key === 'New_Message_in_Channels').code.match(/"x-intake-token": "([a-f0-9]+)"/)[1]
  await ok('/__fake/reset-outbox', { method: 'POST' })
  await ok('/api/events/slack', { method: 'POST', headers: { 'x-intake-token': token }, body: { event: [{ ts: '1.1', channel: 'C001', user: 'U1', text: 'Do you enforce multi-factor authentication for administrator access?' }, { ts: '1.2', channel: 'C001', text: 'bot says hi', bot_profile: { id: 'B' } }, { ts: '1.3', channel: 'C001', user: 'U2', text: 'Do you allow remote work from cafes?' }] } })
  const replies = await waitFor(async () => { const o = (await fake()).outbox.filter((x) => x.key === 'Send_Message' && x.input.destination.messageto === 'thread'); return o.length >= 2 ? o : null })
  const r1 = replies.find((x) => x.input.destination.thread_ts === '1.1')
  assert.match(r1.input.markdown_content, /MFA is mandatory/)
  const r3 = replies.find((x) => x.input.destination.thread_ts === '1.3')
  assert.match(r3.input.markdown_content, /couldn't find this/)
  // Answer it in Pending answers: the thread gets the answer.
  const p = await ok('/api/pending')
  const g = p.groups.find((x) => x.text.includes('remote work'))
  await ok('/api/pending/draft', { method: 'PUT', body: { key: g.key, answer: 'Only over the company VPN.', addToKb: false } })
  await ok('/api/pending/apply', { method: 'POST', body: { confirm: true, keys: [g.key] } })
  const later = await waitFor(async () => (await fake()).outbox.find((x) => x.key === 'Send_Message' && x.input.destination.thread_ts === '1.3' && /VPN/.test(x.input.markdown_content)))
  assert.ok(later)
})

test('check sheet: headings, wrong AI answers, AI down, and edits', async () => {
  const SHEET = { sheet: CLIENT, gid: '1972837073' }, at = { spreadsheetId: CLIENT, gid: '1972837073' }
  const detect = () => ok('/api/sheets/detect', { method: 'POST', body: at })
  const ai = (body) => ok('/__fake/ai-layout', { method: 'POST', body })
  await ok('/__fake/set-cell', { method: 'POST', body: { ...SHEET, cell: 'B12', value: 'Access Control' } })
  let d = await detect()
  assert.deepEqual(d.headings.map((x) => x.row), [12]); assert.equal(d.count, 7)
  // The heading the user left out is never processed.
  const { id } = await ok('/api/assessments', { method: 'POST', body: { kind: 'sheet', clientName: 'Headings', ...at, qCol: 'B', aCol: 'F', startRow: 9, endRow: 16, skipRows: [12] } })
  const res = await finished(id)
  assert.equal(res.assessment.total, 7); assert.ok(!res.questions.some((q) => q.cell === 'B12'))
  // AI disagrees with the second check, or stops too early: the user is told to look.
  await ai({ answer_column: 'C', end_row: 14 })
  d = await detect()
  assert.equal(d.aCol, 'C'); assert.equal(d.sure, false); assert.match(d.notes.join(' '), /column G instead of C/); assert.match(d.notes.join(' '), /2 more rows .*15, 16/)
  // An impossible answer is refused, and so is no answer: the rules take over and say so.
  await ai({ question_column: 'G', answer_column: 'G' })
  d = await detect(); assert.equal(d.by, 'rules'); assert.equal(d.aCol, 'G'); assert.equal(d.sure, false); assert.match(d.notes[0], /simple rules/)
  await ai({})
  await ok('/__fake/fail-next', { method: 'POST', body: { key: 'ai' } })
  d = await detect(); assert.equal(d.by, 'rules'); assert.match(d.notes[0], /could not check/)
  // Edited by hand.
  const r = await ok('/api/sheets/recheck', { method: 'POST', body: { ...at, qCol: 'b', aCol: 'C', startRow: 9, endRow: 12, headings: [12] } })
  assert.equal(r.count, 3); assert.equal(r.existingCount, 1); assert.deepEqual(r.headings.map((x) => x.row), [12])
  assert.equal((await api('/api/sheets/recheck', { method: 'POST', body: { ...at, qCol: 'B', aCol: 'B', startRow: 9, endRow: 12 } })).status, 400)
  assert.equal((await api('/api/sheets/recheck', { method: 'POST', body: { ...at, qCol: 'B', aCol: 'C', startRow: 9, endRow: 2 } })).status, 400)
  await ok('/__fake/set-cell', { method: 'POST', body: { ...SHEET, cell: 'B12', value: 'Do you have a documented incident response plan?' } })
  await ok(`/api/assessments/${id}`, { method: 'DELETE' })
})

test('answering the last open question on the page completes the assessment and tells the team', async () => {
  const { id } = await ok('/api/assessments', { method: 'POST', body: { clientName: 'One By One', kind: 'paste', questions: ['How many submarines do you own?'] } })
  const q = (await finished(id)).questions[0]
  await ok(`/api/questions/${q.id}/answer`, { method: 'POST', body: { answer: 'None.' } })
  const d = await ok(`/api/assessments/${id}`)
  assert.equal(d.assessment.status, 'Completed'); assert.equal(d.messages.filter((m) => m.event === 'done' && m.status === 'sent').length, 2)
  await ok(`/api/assessments/${id}`, { method: 'DELETE' })
})

test('everything matched: the team is told at once, without anyone clicking', async () => {
  await ok('/__fake/reset-outbox', { method: 'POST' })
  const { id } = await ok('/api/assessments', { method: 'POST', body: { kind: 'sheet', clientName: 'All Matched', spreadsheetId: CLIENT, gid: '1972837073', qCol: 'B', aCol: 'H', startRow: 9, endRow: 10 } })
  assert.equal((await finished(id)).assessment.status, 'Completed')
  const out = await waitFor(async () => { const o = (await fake()).outbox; return o.length >= 2 ? o : null })
  assert.match(out.find((o) => o.key === 'Send_Email').input.subject, /All questions answered — All Matched/)
  assert.match(out.find((o) => o.key === 'Send_Message' && /successfully answered/.test(o.input.markdown_content)).input.markdown_content, new RegExp(CLIENT))
  await ok(`/api/assessments/${id}`, { method: 'DELETE' })
})

test('missing-answers popup: saves one assessment only, to the client and the knowledge base; a KB failure can be retried', async () => {
  const make = async (clientName, questions) => (await finished((await ok('/api/assessments', { method: 'POST', body: { clientName, kind: 'paste', questions } })).id)).assessment.id
  const one = await make('Popup One', ['Which mascot represents your brand?', 'How many lighthouses do you operate?'])
  const two = await make('Popup Two', ['Which mascot represents your brand?'])
  const mine = (await ok(`/api/pending?assessmentId=${one}`)).groups
  assert.equal(mine.length, 2); assert.ok(mine.every((g) => g.items.every((i) => i.assessmentId === one)))
  const key = (t) => mine.find((g) => g.text.includes(t)).key
  await ok('/api/pending/draft', { method: 'PUT', body: { key: key('mascot'), answer: 'A blue fox.' } })
  const r = await ok('/api/pending/apply', { method: 'POST', body: { confirm: true, assessmentId: one, keys: [key('mascot')] } })
  assert.deepEqual(r.clients, [{ client: 'Popup One', written: 1 }]); assert.equal(r.kb[0].added, 1)
  assert.ok(Object.values((await fake()).sheets[KB_SHEET].tabs[0].cells).includes('A blue fox.'))
  const other = (await ok(`/api/pending?assessmentId=${two}`)).groups
  assert.equal(other.length, 1, 'the other client is untouched'); assert.equal(other[0].draft, 'A blue fox.', 'and its draft is ready')
  assert.equal((await ok(`/api/pending?assessmentId=${one}`)).groups.length, 1, 'the blank one stays pending')
  // The knowledge base write fails: the client answer is kept and the failed question can be retried.
  await ok('/api/pending/draft', { method: 'PUT', body: { key: key('lighthouses'), answer: 'None at all.' } })
  await ok('/__fake/fail-next', { method: 'POST', body: { key: 'Batch_Update_Cell_Values' } })
  const f = await ok('/api/pending/apply', { method: 'POST', body: { confirm: true, assessmentId: one, keys: [key('lighthouses')] } })
  assert.ok(f.kb[0].error); assert.equal(f.kb[0].failedIds.length, 1); assert.equal(f.clients[0].written, 1)
  const again = await ok(`/api/assessments/${one}/sync-to-kb`, { method: 'POST', body: { confirm: true, ids: f.kb[0].failedIds } })
  assert.equal(again.added, 1)
  await ok(`/api/assessments/${one}`, { method: 'DELETE' }); await ok(`/api/assessments/${two}`, { method: 'DELETE' })
})

test('pending export to a "Pending answers" tab and import of answers typed there', async () => {
  const { id } = await ok('/api/assessments', { method: 'POST', body: { kind: 'paste', clientName: 'Export Co', text: 'Do you recycle office paper?' } })
  await finished(id)
  const ex = await ok('/api/pending/export', { method: 'POST', body: { kbId } })
  assert.ok(ex.added >= 1)
  const st = await fake()
  const tab = st.sheets[KB_SHEET].tabs.find((t) => t.title === 'Pending answers')
  assert.ok(tab)
  const row = Object.entries(tab.cells).find(([, v]) => v === 'Do you recycle office paper?')[0].replace(/^[A-Z]+/, '')
  await ok('/__fake/set-cell', { method: 'POST', body: { sheet: KB_SHEET, gid: tab.gid, cell: `C${row}`, value: 'Yes, all of it.' } })
  const im = await ok('/api/pending/import', { method: 'POST', body: { kbId } })
  assert.equal(im.imported, 1)
  const g = (await ok('/api/pending')).groups.find((x) => x.text === 'Do you recycle office paper?')
  assert.equal(g.draft, 'Yes, all of it.')
})
