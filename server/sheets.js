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
export function detectLayout(grid, { maxRow, companyNames = [] } = {}) {
  const cols = Object.keys(grid).sort((a, b) => colToNum(a) - colToNum(b))
  const notes = []
  const names = (Array.isArray(companyNames) ? companyNames : String(companyNames || '').split(','))
    .map((n) => n.trim()).filter(Boolean).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const ours = names.length ? new RegExp(`\\b(${names.join('|')})\\b`, 'i') : null
  const isAnswerHeader = (v) => A_HEADER.test(v) || (ours && ours.test(v) && /respons|answer|remark/i.test(v))
  // How strongly a header says "our answers go here": our company/product name > "<Name> Responses" > plain "Response".
  const answerScore = (v) => {
    if (ours && ours.test(v)) return 3
    const m = v.match(/^\s*([A-Za-z0-9&.\- ]+?)['’]?s?\s+(responses?|answers?|remarks)\s*$/i)
    if (m && !/^(vendor|client|supplier|your|the|customer|third[- ]party)$/i.test(m[1].trim())) return 2
    return 1
  }

  // 1. Header row: the first row (top 40) with a question-like header, best when it also has an answer-like header.
  let header = null
  for (let r = 1; r <= Math.min(40, maxRow); r++) {
    let q = null, a = false
    for (const c of cols) {
      const v = (grid[c].get(r) || '').trim()
      if (!v || v.length > 60) continue
      if (!q && Q_HEADER.test(v) && !A_HEADER.test(v)) q = c
      else if (q && isAnswerHeader(v)) a = true
    }
    if (q) { const score = a ? 2 : 1; if (!header || score > header.score) header = { row: r, q, score } }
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
  const filledShare = (c) => qRows.filter((r) => (grid[c]?.get(r) || '').trim()).length / qRows.length

  // 4. Answer column: the best answer-like header right of the questions (ties go to the emptier column),
  //    else the first mostly empty column to the right.
  let aCol = null, aSure = false
  if (headerRow) {
    const cands = cols.filter((c) => colToNum(c) > colToNum(qCol))
      .map((c) => ({ c, v: (grid[c].get(headerRow) || '').trim() }))
      .filter((x) => x.v && isAnswerHeader(x.v))
      .map((x) => ({ ...x, score: answerScore(x.v), filled: filledShare(x.c) }))
      .sort((x, y) => y.score - x.score || x.filled - y.filled || colToNum(x.c) - colToNum(y.c))
    if (cands.length) {
      aCol = cands[0].c
      const runnerUp = cands[1]
      aSure = cands[0].score === 3 || !runnerUp || cands[0].score > runnerUp.score
      if (!aSure) notes.push(`More than one column looks like a response column (${cands.map((x) => `${x.c} “${x.v}”`).join(', ')}). We picked ${aCol}; please check. Adding your company or product name in Settings makes this certain.`)
      else if (runnerUp) notes.push(`Column ${runnerUp.c} (“${runnerUp.v}”) looks like the client's own response column, so we left it alone.`)
    }
  }
  if (!aCol) {
    const right = cols.filter((c) => colToNum(c) > colToNum(qCol))
    for (const c of right) {
      const hdr = headerRow ? (grid[c].get(headerRow) || '').trim() : ''
      if (filledShare(c) <= 0.2 && !hdr) { aCol = c; break }
    }
    if (!aCol) aCol = numToCol((right.length ? colToNum(right[right.length - 1]) : colToNum(qCol)) + 1)
    notes.push(`We didn't find a "Response" header, so answers will go in the first mostly empty column to the right (column ${aCol}).`)
  }

  const questions = qRows.map((r) => ({ row: r, cell: `${qCol}${r}`, text: grid[qCol].get(r).trim(), existing: (grid[aCol]?.get(r) || '').trim() }))
  const headings = [...grid[qCol].entries()].filter(([r, v]) => r > headerRow && r >= startRow && r <= endRow && looksLikeSection(v)).map(([row, v]) => ({ row, text: v.trim().slice(0, 120) }))
  const sure = !!(header && header.q === qCol && aSure)
  if (!header) notes.push("We couldn't find the table's header row.")
  return {
    found: true, sure, notes, headerRow: headerRow || null, qCol, aCol, startRow, endRow,
    questions, existingCount: questions.filter((q) => q.existing).length, headings, skippedLabels: headings.length,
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

/** Detects the layout of a tab: reads columns A.. (up to 26) for the first rows. */
export async function readTab(spreadsheetId, gid) {
  const tabs = await listTabs(spreadsheetId)
  const tab = tabs.find((t) => t.gid === String(gid))
  if (!tab) throw new UserError("We couldn't find that tab in the spreadsheet.")
  const maxRow = Math.min(tab.rows, 1000)
  const cols = Array.from({ length: Math.min(tab.cols, 26) }, (_, i) => numToCol(i + 1))
  const grid = await readGrid(spreadsheetId, gid, cols, 1, maxRow)
  const used = cols.filter((c) => grid[c].size > 0)
  const lastUsed = used.length ? colToNum(used[used.length - 1]) : 1
  for (const c of cols) if (colToNum(c) > lastUsed + 1) delete grid[c]
  return { tab, grid, maxRow }
}
export async function detectTab(spreadsheetId, gid, { companyNames } = {}) {
  const { tab, grid, maxRow } = await readTab(spreadsheetId, gid)
  return { tab, layout: detectLayout(grid, { maxRow, companyNames }) }
}
