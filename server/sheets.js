// Google Sheets through viaSocket actions, plus layout detection (pure functions, unit-tested).
import { ACT, run, UserError } from './viasocket.js'

export const colToNum = (c) => c.toUpperCase().split('').reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0)
export const numToCol = (n) => { let s = ''; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26) } return s }

/** Reads the spreadsheet id and the tab gid from a pasted Google Sheets link (or a bare id). */
export function parseSheetLink(input) {
  const s = String(input || '').trim()
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]{20,})/)
  const id = m ? m[1] : (/^[a-zA-Z0-9-_]{30,}$/.test(s) ? s : null)
  if (!id) return null
  const g = s.match(/[#&?]gid=(\d+)/)
  return { spreadsheetId: id, gid: g ? g[1] : null }
}
export const sheetUrl = (id, gid) => `https://docs.google.com/spreadsheets/d/${id}/edit${gid != null ? `#gid=${gid}` : ''}`

export async function listTabs(spreadsheetId) {
  const r = await run(ACT.listTabs, { spreadSheet_id: spreadsheetId })
  const sheets = r?.sheets || r?.data?.sheets || []
  return sheets.map((s) => {
    const p = s.properties || s
    return { gid: String(p.sheetId), title: p.title, index: p.index, rows: p.gridProperties?.rowCount || 1000, cols: p.gridProperties?.columnCount || 26 }
  })
}

/**
 * Reads one column. Get_Rows_From_Range keys every row by the header in row 1 of its column, so a single-column
 * range has exactly one value key per row, whatever row 1 holds: no two columns can collide.
 * Returns Map(rowNumber -> text).
 */
export async function readColumn(spreadsheetId, gid, col, fromRow, toRow) {
  let r
  try {
    r = await run(ACT.readRange, { spreadsheet_Id: spreadsheetId, grid_Id: String(gid), range: `${col}${fromRow}:${col}${toRow}` })
  } catch (e) {
    // An empty range answers an error; that is an empty column for us.
    if (/empty|no data|no rows|not contain/i.test(String(e?.cause?.message || ''))) return new Map()
    throw e
  }
  const rows = Array.isArray(r) ? r : (r?.data || [])
  const out = new Map()
  for (const row of rows) {
    const n = Number(row['Row Number'] ?? row._rowNumber ?? row.row_number)
    if (!n) continue
    const keys = Object.keys(row).filter((k) => !['Row Number', '_rowNumber', 'row_number'].includes(k))
    const v = keys.length ? row[keys[0]] : ''
    const text = v == null ? '' : String(v)
    if (text.trim() !== '') out.set(n, text)
  }
  return out
}

/** Reads several columns (a few at a time) into { [col]: Map(row -> text) }. */
export async function readGrid(spreadsheetId, gid, cols, fromRow, toRow) {
  const grid = {}
  const queue = [...cols]
  const worker = async () => {
    while (queue.length) {
      const c = queue.shift()
      grid[c] = await readColumn(spreadsheetId, gid, c, fromRow, toRow)
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, cols.length) }, worker))
  return grid
}

export async function batchUpdate(spreadsheetId, gid, cells) {
  if (!cells.length) return null
  return run(ACT.batchUpdate, {
    spreadSheet_id: spreadsheetId,
    sheet_id: String(gid),
    value_input_option: 'RAW',
    updates: cells.map((c) => ({ range: c.cell, values: c.value, major_dimension: 'ROWS' }))
  })
}

export async function appendRows(spreadsheetId, gid, rows) {
  return run(ACT.addRows, { spreadSheet_Id: spreadsheetId, sheet_id: String(gid), use_json_rows: true, rows_json: JSON.stringify(rows) })
}

export async function ensureTab(spreadsheetId, title, columns) {
  const tabs = await listTabs(spreadsheetId)
  const found = tabs.find((t) => t.title.trim().toLowerCase() === title.toLowerCase())
  if (found) return found.gid
  const r = await run(ACT.createTab, { spreadsheet_Id: spreadsheetId, sheet_title: title, column_names: columns.join(',') })
  const gid = r?.sheetId ?? r?.data?.sheetId
  if (gid == null) throw new UserError(`We couldn't create the "${title}" tab.`)
  return String(gid)
}

// ---------- layout detection (no I/O) ----------

const Q_HEADER = /\b(questions?|query|queries|control(s)?( description)?|requirements?|criteria|description of control)\b/i
const A_HEADER = /\b(responses?|answers?|remarks|vendor response|comments? by vendor|vendor comments?|supplier response|compliance status)\b/i
const QUESTION_START = /^(\d+[.)]\s*)?(do|does|did|is|are|was|were|has|have|had|can|could|will|would|should|shall|may|how|what|which|who|whom|whose|where|when|why|please|describe|explain|provide|list|confirm|indicate|specify|share|state|attach)\b/i

export function looksLikeQuestion(text) {
  const t = String(text || '').trim()
  if (t.length < 8) return false
  if (t.includes('?')) return true
  return QUESTION_START.test(t) && t.split(/\s+/).length >= 4
}

/** A section label: short, no question mark, not phrased as a request. */
export function looksLikeSection(text) {
  const t = String(text || '').trim()
  if (!t) return true
  if (/^[\d.\s)-]+$/.test(t)) return true
  if (looksLikeQuestion(t)) return false
  return t.split(/\s+/).length <= 6
}

/**
 * grid: { [col]: Map(row -> text) } covering rows 1..maxRow.
 * Returns the detected layout with a `sure` flag and plain-language notes on what was unsure.
 */
export function detectLayout(grid, { maxRow, companyName = '' } = {}) {
  const cols = Object.keys(grid).sort((a, b) => colToNum(a) - colToNum(b))
  const notes = []
  const company = String(companyName || '').trim()
  const aHeader = company ? new RegExp(`${A_HEADER.source}|${company.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}.{0,20}respons`, 'i') : A_HEADER

  // 1. Header row: the first row (top 40) with a question-like header, best when it also has an answer-like header.
  let header = null
  for (let r = 1; r <= Math.min(40, maxRow); r++) {
    let q = null, a = null
    for (const c of cols) {
      const v = (grid[c].get(r) || '').trim()
      if (!v || v.length > 60) continue
      if (!q && Q_HEADER.test(v) && !A_HEADER.test(v)) q = c
      else if (aHeader.test(v) && (!q || colToNum(c) > colToNum(q))) a = a || c
    }
    if (q) { const score = a ? 2 : 1; if (!header || score > header.score) header = { row: r, q, a, score } }
    if (header?.score === 2) break
  }

  // 2. Question column: header match, else the column with the most question-like cells.
  const qCount = (c, from) => [...grid[c].entries()].filter(([r, v]) => r > from && looksLikeQuestion(v)).length
  let qCol = header?.q || null
  if (qCol && qCount(qCol, header.row) < 1) qCol = null
  if (!qCol) {
    const best = cols.map((c) => [c, qCount(c, 0)]).sort((x, y) => y[1] - x[1])[0]
    qCol = best && best[1] > 0 ? best[0] : null
    if (qCol) notes.push(`We didn't find a "Question" header, so we picked column ${qCol} because it holds the most questions.`)
  }
  if (!qCol) return { found: false, sure: false, notes: ['We could not find any questions on this tab.'] }
  const headerRow = header && header.q === qCol ? header.row : (header?.row || 0)

  // 3. Start and end rows: first and last question-like cell below the header.
  const qRows = [...grid[qCol].entries()].filter(([r, v]) => r > headerRow && !looksLikeSection(v)).map(([r]) => r).sort((a, b) => a - b)
  if (!qRows.length) return { found: false, sure: false, notes: ['We could not find any questions on this tab.'] }
  const startRow = qRows[0]
  const endRow = qRows[qRows.length - 1]

  // 4. Answer column: header match right of the questions, else the first mostly empty column to the right.
  let aCol = header && header.a && colToNum(header.a) > colToNum(qCol) ? header.a : null
  if (!aCol && headerRow) {
    for (const c of cols) {
      if (colToNum(c) <= colToNum(qCol)) continue
      const v = (grid[c].get(headerRow) || '').trim()
      if (v && aHeader.test(v)) { aCol = c; break }
    }
  }
  if (!aCol) {
    const right = cols.filter((c) => colToNum(c) > colToNum(qCol))
    for (const c of right) {
      const filled = qRows.filter((r) => (grid[c].get(r) || '').trim()).length
      const hdr = headerRow ? (grid[c].get(headerRow) || '').trim() : ''
      if (filled / qRows.length <= 0.2 && !hdr) { aCol = c; break }
    }
    if (!aCol) aCol = numToCol((right.length ? colToNum(right[right.length - 1]) : colToNum(qCol)) + 1)
    notes.push(`We didn't find a "Response" header, so answers will go in the first mostly empty column to the right (column ${aCol}).`)
  }

  const questions = qRows.map((r) => ({ row: r, cell: `${qCol}${r}`, text: grid[qCol].get(r).trim(), existing: (grid[aCol]?.get(r) || '').trim() }))
  const skippedLabels = [...grid[qCol].entries()].filter(([r, v]) => r > headerRow && r >= startRow && r <= endRow && looksLikeSection(v)).length
  const sure = !!(header && header.q === qCol && header.a === aCol)
  if (!header) notes.push("We couldn't find the table's header row.")
  return {
    found: true, sure, notes, headerRow: headerRow || null, qCol, aCol, startRow, endRow,
    questions, existingCount: questions.filter((q) => q.existing).length, skippedLabels,
    headers: headerRow ? Object.fromEntries(cols.map((c) => [c, (grid[c].get(headerRow) || '').trim()])) : {}
  }
}

/** Master sheet: question rows keyed "<col><row>", section headers and blank rows dropped. */
export function buildMaster(grid, layout) {
  const entries = []
  for (const [r, text] of grid[layout.qCol].entries()) {
    if (r <= (layout.headerRow || 0)) continue
    const answer = (grid[layout.aCol]?.get(r) || '').trim()
    const t = text.trim()
    if (!t) continue
    if (!answer && looksLikeSection(t)) continue // a section header
    entries.push({ key: `${layout.qCol}${r}`, row: r, question: t, answer })
  }
  entries.sort((a, b) => a.row - b.row)
  return entries
}
