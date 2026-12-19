// Questions from files and text: Excel, CSV, Word, PDF, pasted lists, Google Docs and emails.
// Reading finds the questions; writing puts the answers back in the same file (or a filled Excel copy).
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import ExcelJS from 'exceljs'
import JSZip from 'jszip'
import { db, now, getSetting } from './db.js'
import { orgUser, UserError } from './viasocket.js'
import { detectLayout, numToCol, colToNum, looksLikeQuestion, looksLikeSection } from './sheets.js'
import { parseCsv } from './kb.js'

const DIR = path.join(process.env.DATA_DIR || path.resolve('data'), 'uploads')
fs.mkdirSync(DIR, { recursive: true })
const KEEP_DAYS = 7
export const MAX_UPLOAD = 15 * 1024 * 1024
const KINDS = { xlsx: 'xlsx', xlsm: 'xlsx', csv: 'csv', docx: 'docx', pdf: 'pdf' }

export const uploadPath = (id) => path.join(DIR, `${id}.bin`)
export const getUpload = (id) => db.prepare('SELECT * FROM uploads WHERE id = ?').get(String(id)) || null

/** Stores an uploaded file for KEEP_DAYS and reads its questions. */
export async function saveUpload(filename, buf) {
  const ext = String(filename || '').toLowerCase().split('.').pop()
  const kind = KINDS[ext]
  if (!kind) throw new UserError('Upload an Excel (.xlsx), CSV, Word (.docx) or PDF file.')
  if (!buf?.length) throw new UserError('The file is empty.')
  if (buf.length > MAX_UPLOAD) throw new UserError('The file is larger than 15 MB.')
  const parsed = await parseFile(kind, buf)
  const id = crypto.randomBytes(12).toString('hex')
  fs.writeFileSync(uploadPath(id), buf)
  const exp = new Date(Date.now() + KEEP_DAYS * 864e5).toISOString()
  db.prepare('INSERT INTO uploads (id, filename, kind, size, parsed, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, String(filename).slice(0, 200), kind, buf.length, JSON.stringify(parsed), now(), exp)
  return { id, filename, kind, ...parsed }
}

/** Deletes uploads older than KEEP_DAYS (the assessment keeps its answers; only the file goes). */
export function sweepUploads() {
  for (const u of db.prepare('SELECT id FROM uploads WHERE expires_at < ?').all(now())) {
    try { fs.unlinkSync(uploadPath(u.id)) } catch { /* already gone */ }
    db.prepare('DELETE FROM uploads WHERE id = ?').run(u.id)
  }
}

export async function parseFile(kind, buf, { companyNames = getSetting('companyNames', []) } = {}) {
  if (kind === 'xlsx' || kind === 'csv') {
    const sheets = kind === 'xlsx' ? await xlsxGrids(buf) : [{ name: 'CSV', grid: csvGrid(buf.toString('utf8')) }]
    const out = sheets.map((s) => {
      const L = detectLayout(s.grid.grid, { maxRow: s.grid.maxRow, companyNames })
      return {
        name: s.name, found: L.found, sure: L.sure, notes: L.notes, qCol: L.qCol, aCol: L.aCol, headerRow: L.headerRow, startRow: L.startRow, endRow: L.endRow,
        count: L.questions?.length || 0, existingCount: L.existingCount || 0, skippedLabels: L.skippedLabels || 0, headers: L.headers || {},
        sample: (L.questions || []).slice(0, 5).map((q) => ({ cell: q.cell, text: q.text.slice(0, 200), existing: q.existing.slice(0, 80) }))
      }
    })
    const best = out.filter((s) => s.found).sort((a, b) => b.count - a.count)[0]
    return { sheets: out, sheet: best?.name || out[0]?.name || null }
  }
  if (kind === 'docx') {
    const { questions } = await docxQuestions(buf, companyNames)
    return { questions }
  }
  if (kind === 'pdf') {
    const text = await pdfText(buf)
    if (!text.trim()) throw new UserError('This PDF has no text we can read (it may be a scanned image).')
    const questions = await extractQuestions(text)
    return { questions: questions.map((t) => ({ text: t })) }
  }
  throw new UserError('Unsupported file.')
}

// ---------- Excel / CSV ----------
const cellText = (c) => {
  if (c == null || c.value == null) return ''
  try { return String(c.text ?? '').trim() } catch { return '' }
}
async function xlsxGrids(buf) {
  const wb = new ExcelJS.Workbook()
  try { await wb.xlsx.load(buf) } catch { throw new UserError("We couldn't open this Excel file. Save it as .xlsx and try again.") }
  return wb.worksheets.filter((ws) => ws.state !== 'hidden').map((ws) => ({ name: ws.name, grid: wsGrid(ws) }))
}
function wsGrid(ws) {
  const maxRow = Math.min(ws.rowCount || 0, 3000)
  const maxCol = Math.min(ws.columnCount || 0, 26)
  const grid = {}
  for (let c = 1; c <= Math.max(1, maxCol); c++) grid[numToCol(c)] = new Map()
  for (let r = 1; r <= maxRow; r++) {
    const row = ws.getRow(r)
    for (let c = 1; c <= maxCol; c++) {
      const t = cellText(row.getCell(c))
      if (t) grid[numToCol(c)].set(r, t)
    }
  }
  return { grid, maxRow: Math.max(1, maxRow) }
}
function csvGrid(text) {
  const rows = parseCsv(text).slice(0, 3000)
  const maxCol = Math.min(26, Math.max(1, ...rows.map((r) => r.length)))
  const grid = {}
  for (let c = 1; c <= maxCol; c++) grid[numToCol(c)] = new Map()
  rows.forEach((r, i) => r.slice(0, maxCol).forEach((v, j) => { if (String(v).trim()) grid[numToCol(j + 1)].set(i + 1, String(v).trim()) }))
  return { grid, maxRow: Math.max(1, rows.length) }
}

/** Questions of a spreadsheet file, for the chosen sheet, columns and rows. */
export async function fileSheetQuestions(upload, { sheet, qCol, aCol, startRow, endRow }) {
  const buf = fs.readFileSync(uploadPath(upload.id))
  let g
  if (upload.kind === 'csv') g = csvGrid(buf.toString('utf8')).grid
  else {
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(buf)
    const ws = wb.getWorksheet(sheet) || wb.worksheets[0]
    if (!ws) throw new UserError('That sheet is not in the file.')
    g = wsGrid(ws).grid
  }
  const out = []
  for (let r = startRow; r <= endRow; r++) {
    const t = (g[qCol]?.get(r) || '').trim()
    if (!t || looksLikeSection(t)) continue
    out.push({ cell: `${qCol}${r}`, row: r, text: t, existing: (g[aCol]?.get(r) || '').trim() })
  }
  return out
}

// ---------- Word (.docx) ----------
const xmlText = (xml) => {
  const paras = xml.split(/<\/w:p>/)
  return paras.map((p) => [...p.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:br\/>/g)].map((m) => m[1] != null ? decode(m[1]) : (m[0] === '<w:tab/>' ? '\t' : '\n')).join('')).join('\n').replace(/\n+$/, '').trim()
}
const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
const encode = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** Direct children of an XML fragment: [{ name, start, end }] (depth-counted, so nested tables are fine). */
export function children(xml, from = 0, to = xml.length) {
  const out = []
  let i = from
  while (i < to) {
    const lt = xml.indexOf('<', i)
    if (lt < 0 || lt >= to) break
    if (xml[lt + 1] === '/' || xml[lt + 1] === '?' || xml[lt + 1] === '!') { i = lt + 1; continue }
    const m = /^<([\w:.-]+)/.exec(xml.slice(lt, lt + 80))
    if (!m) { i = lt + 1; continue }
    const name = m[1]
    const gt = xml.indexOf('>', lt)
    if (xml[gt - 1] === '/') { out.push({ name, start: lt, end: gt + 1 }); i = gt + 1; continue }
    let depth = 1, j = gt + 1
    const re = new RegExp(`<(/?)${name.replace(/[.:]/g, '\\$&')}(?=[\\s>/])[^>]*?(/?)>`, 'g')
    re.lastIndex = j
    let t
    while (depth && (t = re.exec(xml))) {
      if (t[1]) depth--
      else if (!t[2]) depth++
      j = re.lastIndex
    }
    out.push({ name, start: lt, end: j })
    i = j
  }
  return out
}
const inner = (xml, el) => ({ from: xml.indexOf('>', el.start) + 1, to: xml.lastIndexOf('</', el.end - 1) })

function docBody(xml) {
  const bs = xml.indexOf('<w:body>')
  const be = xml.lastIndexOf('</w:body>')
  if (bs < 0 || be < 0) throw new UserError("We couldn't read this Word file.")
  return { from: bs + '<w:body>'.length, to: be }
}
function tableCells(xml, tbl) {
  const rows = []
  const ti = inner(xml, tbl)
  for (const tr of children(xml, ti.from, ti.to).filter((e) => e.name === 'w:tr')) {
    const ri = inner(xml, tr)
    rows.push(children(xml, ri.from, ri.to).filter((e) => e.name === 'w:tc'))
  }
  return rows
}

/** Finds questions in a Word file: in tables (question and answer columns, like a sheet) and in plain paragraphs. */
export async function docxQuestions(buf, companyNames = []) {
  let zip
  try { zip = await JSZip.loadAsync(buf) } catch { throw new UserError("We couldn't open this Word file. Save it as .docx and try again.") }
  const xml = await zip.file('word/document.xml')?.async('string')
  if (!xml) throw new UserError("We couldn't read this Word file.")
  const body = docBody(xml)
  const top = children(xml, body.from, body.to)
  const questions = []
  let p = 0, t = 0
  for (const el of top) {
    if (el.name === 'w:p') {
      const text = xmlText(xml.slice(el.start, el.end))
      if (looksLikeQuestion(text)) questions.push({ text, loc: { p } })
      p++
    } else if (el.name === 'w:tbl') {
      const rows = tableCells(xml, el)
      const grid = {}
      const width = Math.min(26, Math.max(0, ...rows.map((r) => r.length)))
      for (let c = 1; c <= width; c++) grid[numToCol(c)] = new Map()
      rows.forEach((r, ri) => r.slice(0, width).forEach((tc, ci) => { const v = xmlText(xml.slice(tc.start, tc.end)); if (v) grid[numToCol(ci + 1)].set(ri + 1, v) }))
      if (width >= 2) {
        const L = detectLayout(grid, { maxRow: rows.length, companyNames })
        if (L.found && colToNum(L.aCol) <= width) {
          for (const q of L.questions) questions.push({ text: q.text, existing: q.existing, loc: { t, r: q.row - 1, c: colToNum(L.aCol) - 1, qc: colToNum(L.qCol) - 1 } })
        }
      }
      t++
    }
  }
  return { questions }
}

const answerPara = (text) => String(text).split('\n').map((line, i) => `<w:p><w:r><w:rPr><w:color w:val="1F4E79"/></w:rPr><w:t xml:space="preserve">${encode((i === 0 ? 'Answer: ' : '') + line)}</w:t></w:r></w:p>`).join('')
const cellParas = (text) => String(text).split('\n').map((line) => `<w:p><w:r><w:t xml:space="preserve">${encode(line)}</w:t></w:r></w:p>`).join('')

/** Writes answers into a copy of the Word file. answers: [{ loc, value, overwrite }] */
export async function fillDocx(buf, answers) {
  const zip = await JSZip.loadAsync(buf)
  let xml = await zip.file('word/document.xml').async('string')
  const body = docBody(xml)
  const top = children(xml, body.from, body.to)
  const edits = [] // { start, end, text } applied from the end
  let p = 0, t = 0
  const byPara = new Map(answers.filter((a) => a.loc?.p != null).map((a) => [a.loc.p, a]))
  const byTable = new Map()
  for (const a of answers.filter((a) => a.loc?.t != null)) { const k = a.loc.t; byTable.set(k, [...(byTable.get(k) || []), a]) }
  for (const el of top) {
    if (el.name === 'w:p') {
      const a = byPara.get(p)
      if (a) edits.push({ start: el.end, end: el.end, text: answerPara(a.value) })
      p++
    } else if (el.name === 'w:tbl') {
      const list = byTable.get(t)
      if (list) {
        const rows = tableCells(xml, el)
        for (const a of list) {
          const tc = rows[a.loc.r]?.[a.loc.c]
          if (!tc) continue
          const ci = inner(xml, tc)
          const props = children(xml, ci.from, ci.to).find((e) => e.name === 'w:tcPr')
          const existing = xmlText(xml.slice(tc.start, tc.end))
          if (existing && !a.overwrite) continue
          const from = props ? props.end : ci.from
          edits.push({ start: from, end: ci.to, text: cellParas(a.value) })
        }
      }
      t++
    }
  }
  edits.sort((a, b) => b.start - a.start)
  for (const e of edits) xml = xml.slice(0, e.start) + e.text + xml.slice(e.end)
  zip.file('word/document.xml', xml)
  return zip.generateAsync({ type: 'nodebuffer' })
}

// ---------- PDF and free text ----------
export async function pdfText(buf) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  let doc
  try { doc = await pdfjs.getDocument({ data: new Uint8Array(buf), useSystemFonts: true, isEvalSupported: false }).promise } catch { throw new UserError("We couldn't open this PDF.") }
  const pages = []
  for (let i = 1; i <= Math.min(doc.numPages, 200); i++) {
    const c = await (await doc.getPage(i)).getTextContent()
    pages.push(c.items.map((it) => it.str + (it.hasEOL ? '\n' : '')).join(''))
  }
  return pages.join('\n\n')
}

const EXTRACT_PROMPT = `You extract questions from a vendor security / risk / compliance questionnaire.
Return every question or requirement the vendor is asked to answer, in the order they appear, copied word for word
(fix only broken line wraps). Include statements that ask for confirmation or evidence ("Confirm that…", "Provide…").
Do not include section titles, instructions to the reader, answer options (Yes/No/N/A), or text that is not asked of the vendor.
Return JSON: {"questions": ["…", "…"]}. If there are none, return {"questions": []}.

TEXT:
`
/** Uses AI to find the questions in free text (PDF, email body, Google Doc). Long text is read in parts. */
export async function extractQuestions(text) {
  const s = String(text || '').replace(/\r/g, '')
  const parts = []
  for (let i = 0; i < s.length && parts.length < 8; i += 30000) parts.push(s.slice(i, i + 30000))
  const all = []
  for (const [i, part] of parts.entries()) {
    let r
    try {
      r = await orgUser().ai.send({
        threadId: `extract-${Date.now().toString(36)}-${i}`, message: EXTRACT_PROMPT + part,
        service: getSetting('service', 'openai'), model: getSetting('model', 'gpt-5.6-luna'), responseType: 'json_schema',
        jsonSchema: { name: 'questions', strict: true, schema: { type: 'object', additionalProperties: false, required: ['questions'], properties: { questions: { type: 'array', items: { type: 'string' } } } } }
      })
    } catch (e) {
      console.error('[extract] AI failed:', e?.status, String(e?.message || e).slice(0, 200))
      if (e?.status === 402) throw new UserError('The viaSocket plan has no AI credits left.')
      throw new UserError("AI couldn't read the questions from this text. Try again.")
    }
    let c = r?.content
    if (typeof c === 'string') { try { c = JSON.parse(c) } catch { c = null } }
    for (const q of c?.questions || []) if (String(q).trim().length > 5) all.push(String(q).replace(/\s+/g, ' ').trim())
  }
  const seen = new Set()
  return all.filter((q) => { const k = q.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true }).slice(0, 500)
}

/** A pasted list: one question per line (numbering kept as part of the text). Blank lines and headers skipped. */
export function pastedQuestions(text) {
  return String(text || '').replace(/\r/g, '').split('\n').map((l) => l.trim()).filter((l) => l.length > 3 && !(looksLikeSection(l) && l.split(/\s+/).length <= 3)).slice(0, 500)
}

// ---------- output files ----------
/** A filled copy of the uploaded file, or (PDF, pasted list, email, Google Doc) an Excel file with the answers. */
export async function buildOutput(a, questions, { markers = {} } = {}) {
  const val = (q) => q.answer || (q.status === 'not_found' ? markers.notFound : q.status === 'empty_master' ? markers.empty : '') || ''
  const upload = a.upload_id ? getUpload(a.upload_id) : null
  const base = String(upload?.filename || a.client_name || 'answers').replace(/\.[^.]+$/, '').replace(/[^\w\- ]+/g, '').slice(0, 60) || 'answers'
  const hasFile = upload && fs.existsSync(uploadPath(upload.id))
  if (hasFile && upload.kind === 'xlsx') {
    const wb = new ExcelJS.Workbook(); await wb.xlsx.load(fs.readFileSync(uploadPath(upload.id)))
    const meta = JSON.parse(a.meta || '{}')
    const ws = wb.getWorksheet(meta.sheet) || wb.worksheets[0]
    for (const q of questions) {
      const v = val(q)
      if (!v || q.status === 'skipped_existing') continue
      const c = ws.getCell(`${a.a_col}${q.row}`)
      c.value = v
      c.alignment = { ...(c.alignment || {}), wrapText: true, vertical: 'top' }
    }
    return { name: `${base} (answered).xlsx`, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buf: Buffer.from(await wb.xlsx.writeBuffer()) }
  }
  if (hasFile && upload.kind === 'csv') {
    const rows = parseCsv(fs.readFileSync(uploadPath(upload.id), 'utf8'))
    const ai = colToNum(a.a_col) - 1
    for (const q of questions) {
      const v = val(q)
      if (!v || q.status === 'skipped_existing') continue
      const r = rows[q.row - 1]; if (!r) continue
      while (r.length <= ai) r.push('')
      r[ai] = v
    }
    const csv = rows.map((r) => r.map((x) => /[",\n]/.test(x) ? `"${String(x).replace(/"/g, '""')}"` : x).join(',')).join('\r\n')
    return { name: `${base} (answered).csv`, type: 'text/csv', buf: Buffer.from('\uFEFF' + csv) }
  }
  if (hasFile && upload.kind === 'docx') {
    const answers = questions.filter((q) => val(q) && q.loc && q.status !== 'skipped_existing').map((q) => ({ loc: JSON.parse(q.loc), value: val(q), overwrite: a.existing_mode === 'overwrite' }))
    const buf = await fillDocx(fs.readFileSync(uploadPath(upload.id)), answers)
    return { name: `${base} (answered).docx`, type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buf }
  }
  // Everything else: a tidy Excel sheet with the answers.
  const wb = new ExcelJS.Workbook()
  const ws = wb.addWorksheet('Answers')
  ws.columns = [{ header: '#', width: 6 }, { header: 'Question', width: 70 }, { header: 'Answer', width: 70 }, { header: 'Status', width: 18 }]
  const label = { answered: 'Answered', manual: 'Answered by reviewer', not_found: 'Not Found', empty_master: 'Empty in knowledge base', skipped_existing: 'Already answered', pending: 'Waiting' }
  questions.forEach((q, i) => ws.addRow([i + 1, q.text, val(q) || q.existing_answer || '', label[q.status] || q.status]))
  ws.getRow(1).font = { bold: true }
  ws.eachRow((r) => { r.alignment = { wrapText: true, vertical: 'top' } })
  return { name: `${base} (answered).xlsx`, type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buf: Buffer.from(await wb.xlsx.writeBuffer()) }
}

/** Downloads a file from a link viaSocket gave us (an email attachment). Only https, max 15 MB. */
export async function fetchFile(url) {
  if (!/^https:\/\//i.test(String(url))) throw new UserError('Attachment link is not https.')
  const r = await fetch(url, { redirect: 'follow' })
  if (!r.ok) throw new UserError(`We couldn't download the attachment (${r.status}).`)
  const len = Number(r.headers.get('content-length') || 0)
  if (len > MAX_UPLOAD) throw new UserError('The attachment is larger than 15 MB.')
  const buf = Buffer.from(await r.arrayBuffer())
  if (buf.length > MAX_UPLOAD) throw new UserError('The attachment is larger than 15 MB.')
  return buf
}
