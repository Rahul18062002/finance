import test from 'node:test'
import assert from 'node:assert/strict'
import { detectLayout, buildMaster, parseSheetLink, colToNum, numToCol, looksLikeQuestion } from '../server/sheets.js'
import { buildPrompt, MATCHING_PROMPT } from '../server/prompt.js'
import { validate } from '../server/engine.js'

const grid = (cols) => Object.fromEntries(Object.entries(cols).map(([c, rows]) => [c, new Map(Object.entries(rows).map(([r, v]) => [Number(r), v]))]))

test('link parsing', () => {
  assert.deepEqual(parseSheetLink('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit#gid=12345'), { spreadsheetId: '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789', gid: '12345' })
  assert.deepEqual(parseSheetLink('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/edit?usp=sharing'), { spreadsheetId: '1AbCdEfGhIjKlMnOpQrStUvWxYz0123456789', gid: null })
  assert.equal(parseSheetLink('hello'), null)
  assert.equal(colToNum('G'), 7); assert.equal(numToCol(27), 'AA'); assert.equal(colToNum('AA'), 27)
})

test('client layout like the real one: header block, questions B9–B81, answers in G', () => {
  const A = { 1: 'Vendor Name', 2: 'SPOC', 3: 'Email', 8: 'S.No' }, B = { 1: 'Acme Corp', 8: 'Question' }, C = { 8: 'Category' }, F = { 8: 'Client Comments' }, G = { 8: 'Vendor Response' }
  for (let r = 9; r <= 81; r++) {
    A[r] = String(r - 8)
    B[r] = r === 30 ? 'Physical Security' : `${r - 8}. Do you have control number ${r} in place for your systems?`
    C[r] = 'Security'
    if (r % 10 === 0) F[r] = 'please attach evidence'
  }
  G[15] = 'Yes, already answered'
  const L = detectLayout(grid({ A, B, C, F, G }), { maxRow: 100 })
  assert.equal(L.found, true)
  assert.equal(L.qCol, 'B'); assert.equal(L.aCol, 'G'); assert.equal(L.headerRow, 8)
  assert.equal(L.startRow, 9); assert.equal(L.endRow, 81)
  assert.equal(L.questions.length, 72) // 73 rows minus one section label
  assert.equal(L.skippedLabels, 1)
  assert.equal(L.existingCount, 1)
  assert.equal(L.sure, true)
})

test('no answer header: first mostly empty column to the right, flagged unsure', () => {
  const B = { 1: 'Security questions' }, C = {}, D = {}
  for (let r = 2; r <= 20; r++) { B[r] = `Is data number ${r} encrypted at rest?`; C[r] = 'note' }
  const L = detectLayout(grid({ B, C, D }), { maxRow: 30 })
  assert.equal(L.qCol, 'B'); assert.equal(L.aCol, 'D'); assert.equal(L.sure, false)
})

test('"<Company> Responses" header', () => {
  const B = { 3: 'Control', 4: 'Do you encrypt backups at rest?', 5: 'Is MFA enforced for admins?' }, E = { 3: 'Walkover Responses' }, C = { 3: 'Client notes', 4: 'x' }
  const L = detectLayout(grid({ B, C, E }), { maxRow: 10, companyNames: ['Walkover'] })
  assert.equal(L.qCol, 'B'); assert.equal(L.aCol, 'E'); assert.equal(L.sure, true)
})

test('master: section headers and blank rows dropped, empty answers kept', () => {
  const B = { 1: 'Questions', 2: 'ACCESS CONTROL', 3: 'Is MFA enforced?', 4: 'Do you have cyber insurance?', 6: 'Encryption' }
  const C = { 1: 'Remarks', 3: 'Yes, for all users.' }
  const m = buildMaster(grid({ B, C }), { qCol: 'B', aCol: 'C', headerRow: 1 })
  assert.deepEqual(m.map((e) => e.key), ['B3', 'B4'])
  assert.equal(m[1].answer, '')
})

test('question heuristics', () => {
  assert.equal(looksLikeQuestion('Please share the incident response policy'), true)
  assert.equal(looksLikeQuestion('Physical Security'), false)
})

test('prompt: filled word for word, letter swapped only where it names the master column', () => {
  const p = buildPrompt({ B9: 'Q $& one' }, { B2: 'M one' })
  assert.equal(p, MATCHING_PROMPT.replace('{{CLIENT_QUESTIONS_JSON}}', '{"B9":"Q $& one"}'.replace(/\$/g, '$$$$')).replace('{{MASTER_QUESTIONS_JSON}}', '{"B2":"M one"}'))
  assert.ok(p.includes('{"B9":"Q $& one"}'))
  const c = buildPrompt({ A1: 'q' }, { C2: 'm' }, 'C')
  assert.ok(c.includes('master cell with letter "C"') && c.includes('a master key (letter "C")') && c.includes('{"A4":"C95","A2":"Not Found","A16":"C110", ...}'))
  assert.equal(c.replaceAll('letter "C"', 'letter "B"').replace('"C95"', '"B95"').replace('"C110"', '"B110"'), buildPrompt({ A1: 'q' }, { C2: 'm' }))
})

test('validation: exact keys, real master keys or Not Found; anything else becomes Not Found', () => {
  const keys = ['B9', 'B10', 'B11'], master = new Set(['B2', 'B3'])
  assert.deepEqual(validate({ B9: 'B2', B10: 'Not Found', B11: 'B3' }, keys, master), { map: { B9: 'B2', B10: 'Not Found', B11: 'B3' }, invalid: 0, ok: true })
  const bad = validate({ B9: 'B99', B10: 'B2', X1: 'B3' }, keys, master) // invented key, missing key, extra key
  assert.deepEqual(bad.map, { B9: 'Not Found', B10: 'B2', B11: 'Not Found' }); assert.equal(bad.ok, false); assert.equal(bad.invalid, 2)
  assert.equal(validate('not json', keys, master).ok, false)
  assert.equal(validate(null, keys, master).map.B9, 'Not Found')
  assert.deepEqual(validate('{"B9":"B2","B10":"B3","B11":"Not Found"}', keys, master).ok, true)
})

test("the Testing Sheet layout: client 'Response' in C, our 'MSG91 Responses' in G", () => {
  const A = { 1: '#', 2: '1', 3: '2', 4: '3', 5: '4', 6: '5', 8: 'Domain' }
  const B = { 1: 'General', 2: 'Vendor Full Name', 3: 'Authorized SPOC Name', 4: 'Email Address', 5: 'Mobile No', 6: 'Product/Service Name', 8: 'Question' }
  const C = { 1: 'Vendor Response', 2: 'Walkover Web Solutions Pvt Ltd', 3: 'Hardik Menghani', 4: 'tiger@msg91.com', 5: '8889500122', 6: 'MSG91', 8: 'Response' }
  const D = { 8: 'Evidence' }, E = { 8: 'Comments' }, F = { 8: 'Leegality Questions' }, G = { 8: 'MSG91 Responses' }
  for (let r = 9; r <= 81; r++) {
    A[r] = 'Data Shared'
    B[r] = r === 10 ? 'Please specify the data that is collected by the vendor to provide its service from the options below.\n\n1. Personal information\n2. Financial data' : `How does the vendor handle control ${r}?`
    if (r % 3 === 0) C[r] = 'AWS'
    if (r % 5 === 0) F[r] = 'Please specify.'
  }
  const L = detectLayout(grid({ A, B, C, D, E, F, G }), { maxRow: 100 })
  assert.equal(L.qCol, 'B'); assert.equal(L.aCol, 'G'); assert.equal(L.headerRow, 8)
  assert.equal(L.startRow, 9); assert.equal(L.endRow, 81); assert.equal(L.questions.length, 73)
  assert.equal(L.sure, true)
  const withName = detectLayout(grid({ A, B, C, D, E, F, G }), { maxRow: 100, companyNames: 'Walkover, MSG91' })
  assert.equal(withName.aCol, 'G'); assert.equal(withName.sure, true)
})

test('two plain response columns: picks the emptier one and says it is unsure', () => {
  const B = { 2: 'Question' }, C = { 2: 'Response' }, D = { 2: 'Answer' }
  for (let r = 3; r <= 12; r++) { B[r] = `Do you rotate key ${r}?`; C[r] = 'client text' }
  const L = detectLayout(grid({ B, C, D }), { maxRow: 20 })
  assert.equal(L.aCol, 'D'); assert.equal(L.sure, false)
})
