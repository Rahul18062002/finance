// Knowledge bases. The questions and answers live only in the team's own Google Sheets: this module reads them
// when needed (kept in memory for a minute, never stored) and writes to them only on an explicit add/fill/edit.
import { db, now, getSetting } from './db.js'
import { UserError } from './viasocket.js'
import { listTabs, readGrid, readColumn, batchUpdate, appendRows, buildMaster, sheetUrl } from './sheets.js'

const CACHE_MS = 60_000
const cache = new Map() // kb id -> { at, entries, lastRow, rows }

export const kbView = (k) => k && ({
  id: k.id, name: k.name, spreadsheetId: k.spreadsheet_id, spreadsheetName: k.spreadsheet_name, gid: k.gid, title: k.title,
  qCol: k.q_col, aCol: k.a_col, headerRow: k.header_row, isDefault: !!k.is_default, count: k.count, withAnswers: k.with_answers,
  checkedAt: k.checked_at, url: sheetUrl(k.spreadsheet_id, k.gid)
})
export const listKbs = () => db.prepare('SELECT * FROM knowledge_bases ORDER BY is_default DESC, name').all()
export const getKb = (id) => db.prepare('SELECT * FROM knowledge_bases WHERE id = ?').get(Number(id)) || null
export const defaultKb = () => db.prepare('SELECT * FROM knowledge_bases ORDER BY is_default DESC, id LIMIT 1').get() || null
export function kbFor(id) {
  const k = id ? getKb(id) : defaultKb()
  if (!k) throw new UserError(id ? 'That knowledge base was removed. Pick another one.' : 'Connect a knowledge base first (Knowledge base page).')
  return k
}

/** The first release kept one "master sheet" in settings: it becomes the default knowledge base. */
export function migrateMaster() {
  const m = getSetting('master', null)
  if (!m || db.prepare('SELECT COUNT(*) n FROM knowledge_bases').get().n) return
  db.prepare(`INSERT INTO knowledge_bases (name, spreadsheet_id, spreadsheet_name, gid, title, q_col, a_col, header_row, is_default, count, with_answers, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`).run(m.name || 'Master sheet', m.spreadsheetId, m.name || null, String(m.gid), m.title || null, m.qCol, m.aCol, m.headerRow || 0, m.count ?? null, m.withAnswers ?? null, now())
}

export function saveKb(x, id = null) {
  if (!x.spreadsheetId || x.gid == null) throw new UserError('Pick the spreadsheet and tab.')
  if (!/^[A-Z]{1,2}$/.test(x.qCol || '') || !/^[A-Z]{1,2}$/.test(x.aCol || '') || x.qCol === x.aCol) throw new UserError('Choose two different columns for questions and answers.')
  const name = String(x.name || x.spreadsheetName || 'Knowledge base').trim().slice(0, 80)
  const first = !db.prepare('SELECT COUNT(*) n FROM knowledge_bases').get().n
  if (id) {
    db.prepare('UPDATE knowledge_bases SET name = ?, spreadsheet_id = ?, spreadsheet_name = ?, gid = ?, title = ?, q_col = ?, a_col = ?, header_row = ? WHERE id = ?')
      .run(name, x.spreadsheetId, x.spreadsheetName || null, String(x.gid), x.title || null, x.qCol, x.aCol, Number(x.headerRow) || 0, id)
    cache.delete(Number(id))
    return Number(id)
  }
  const r = db.prepare(`INSERT INTO knowledge_bases (name, spreadsheet_id, spreadsheet_name, gid, title, q_col, a_col, header_row, is_default, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(name, x.spreadsheetId, x.spreadsheetName || null, String(x.gid), x.title || null, x.qCol, x.aCol, Number(x.headerRow) || 0, first ? 1 : 0, now())
  return Number(r.lastInsertRowid)
}
export function setDefaultKb(id) {
  if (!getKb(id)) throw new UserError('That knowledge base no longer exists.')
  db.exec('UPDATE knowledge_bases SET is_default = 0')
  db.prepare('UPDATE knowledge_bases SET is_default = 1 WHERE id = ?').run(Number(id))
}
export function removeKb(id) {
  const k = getKb(id)
  if (!k) return
  const used = db.prepare("SELECT COUNT(*) n FROM assessments WHERE kb_id = ? AND status IN ('New','In Progress')").get(k.id).n
  if (used) throw new UserError('An assessment is using this knowledge base right now. Try again when it has finished.')
  db.prepare('DELETE FROM knowledge_bases WHERE id = ?').run(k.id)
  cache.delete(k.id)
  if (k.is_default) { const next = defaultKb(); if (next) setDefaultKb(next.id) }
}

/** Reads a knowledge base from its sheet. Section headers and blank rows are dropped (buildMaster). */
export async function readKb(k, { fresh = false } = {}) {
  const hit = cache.get(k.id)
  if (!fresh && hit && Date.now() - hit.at < CACHE_MS) return hit
  const tabs = await listTabs(k.spreadsheet_id)
  const tab = tabs.find((t) => t.gid === String(k.gid))
  if (!tab) throw new UserError(`We couldn't find the tab of the knowledge base “${k.name}”. Check it on the Knowledge base page.`)
  const maxRow = Math.min(tab.rows, 10000)
  const grid = await readGrid(k.spreadsheet_id, k.gid, [k.q_col, k.a_col], 1, maxRow)
  const entries = buildMaster(grid, { qCol: k.q_col, aCol: k.a_col, headerRow: k.header_row })
  const used = [...grid[k.q_col].keys(), ...grid[k.a_col].keys()]
  const out = { at: Date.now(), entries, lastRow: used.length ? Math.max(...used) : (k.header_row || 0), rows: tab.rows }
  cache.set(k.id, out)
  db.prepare('UPDATE knowledge_bases SET count = ?, with_answers = ?, checked_at = ? WHERE id = ?').run(entries.length, entries.filter((e) => e.answer).length, now(), k.id)
  return out
}
export const forget = (id) => cache.delete(Number(id))

// ---------- similarity (no AI: shared words) ----------
const STOP = new Set('a an the and or of to in for on with by is are do does you your we our any have has be been as at from that this it its which what how there their they will can if all per such other please provide describe'.split(' '))
export const norm = (s) => String(s || '').toLowerCase().replace(/^\s*[\d.)\-]+\s*/, '').replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim()
export const words = (s) => new Set(norm(s).split(' ').filter((w) => w.length > 2 && !STOP.has(w)))
export function similarity(a, b) {
  const x = a instanceof Set ? a : words(a), y = b instanceof Set ? b : words(b)
  if (!x.size || !y.size) return 0
  let inter = 0
  for (const w of x) if (y.has(w)) inter++
  return (2 * inter) / (x.size + y.size)
}
/** Closest entries to a question. */
export function similar(entries, question, { limit = 5, min = 0.3, withAnswer = false } = {}) {
  const q = words(question)
  return entries.filter((e) => !withAnswer || e.answer)
    .map((e) => ({ ...e, score: similarity(q, e.question) }))
    .filter((e) => e.score >= min).sort((a, b) => b.score - a.score).slice(0, limit)
}
/** For big knowledge bases: the entries most related to a batch of questions, so one AI message stays small. */
export function shortlist(entries, questions, cap = 150) {
  if (entries.length <= cap) return entries
  const ws = entries.map((e) => ({ e, w: words(e.question) }))
  const pick = new Map()
  const per = Math.max(10, Math.floor(cap / Math.max(1, questions.length)))
  for (const q of questions) {
    const qw = words(q)
    ws.map((x) => ({ e: x.e, s: similarity(qw, x.w) })).sort((a, b) => b.s - a.s).slice(0, per).forEach((x) => pick.set(x.e.key, x.e))
  }
  return [...pick.values()].sort((a, b) => a.row - b.row).slice(0, cap)
}
/** Groups of entries whose question text is the same after normalising. */
export function duplicateKeys(entries) {
  const seen = new Map(), dup = new Set()
  for (const e of entries) {
    const n = norm(e.question)
    if (seen.has(n)) { dup.add(e.key); dup.add(seen.get(n)) } else seen.set(n, e.key)
  }
  return dup
}

const log = (k, action, row, question, before, after, source) =>
  db.prepare('INSERT INTO kb_changes (kb_id, action, row, question, before, after, source, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(k.id, action, row ?? null, question ?? null, before ?? null, after ?? null, source || 'manual', now())

/**
 * Adds question/answer rows below the last used row. A question already in the knowledge base (same text) is
 * skipped and reported. Writes in one request.
 */
export async function addEntries(k, items, source = 'manual') {
  const clean = items.map((x) => ({ question: String(x.question || '').trim(), answer: String(x.answer || '').trim() })).filter((x) => x.question)
  if (!clean.length) throw new UserError('Write a question first.')
  const kb = await readKb(k, { fresh: true })
  const have = new Map(kb.entries.map((e) => [norm(e.question), e]))
  const added = [], skipped = []
  const fresh = []
  for (const x of clean) {
    const ex = have.get(norm(x.question))
    if (ex) { skipped.push({ question: x.question, row: ex.row, hasAnswer: !!ex.answer }); continue }
    have.set(norm(x.question), { row: 0 })
    fresh.push(x)
  }
  if (fresh.length) {
    const start = kb.lastRow + 1
    if (start + fresh.length - 1 <= kb.rows) {
      const cells = []
      fresh.forEach((x, i) => {
        cells.push({ cell: `${k.q_col}${start + i}`, value: x.question })
        if (x.answer) cells.push({ cell: `${k.a_col}${start + i}`, value: x.answer })
      })
      await batchUpdate(k.spreadsheet_id, k.gid, cells)
      fresh.forEach((x, i) => added.push({ ...x, row: start + i }))
    } else {
      // The tab is full: append (the sheet grows), keyed by the header names of the two columns.
      const hdr = await headerNames(k)
      await appendRows(k.spreadsheet_id, k.gid, fresh.map((x) => ({ [hdr.q]: x.question, [hdr.a]: x.answer })))
      fresh.forEach((x) => added.push({ ...x, row: null }))
    }
    for (const x of added) log(k, 'add', x.row, x.question, null, x.answer, source)
  }
  forget(k.id)
  return { added, skipped }
}
async function headerNames(k) {
  if (!k.header_row) return { q: k.q_col, a: k.a_col }
  const [q, a] = await Promise.all([k.q_col, k.a_col].map((c) => readColumn(k.spreadsheet_id, k.gid, c, k.header_row, k.header_row)))
  return { q: q.get(k.header_row) || k.q_col, a: a.get(k.header_row) || k.a_col }
}

/**
 * Writes answers into existing rows. With onlyIfEmpty (filling a missing answer) a cell that has text now is left
 * alone and reported. One read and one write for all rows.
 */
export async function setAnswers(k, items, { onlyIfEmpty = true, source = 'manual' } = {}) {
  const list = items.filter((x) => x.row && String(x.answer || '').trim())
  if (!list.length) return { written: [], skipped: [] }
  const rows = list.map((x) => x.row)
  const current = await readColumn(k.spreadsheet_id, k.gid, k.a_col, Math.min(...rows), Math.max(...rows))
  const written = [], skipped = []
  const cells = []
  for (const x of list) {
    const before = (current.get(x.row) || '').trim()
    if (onlyIfEmpty && before) { skipped.push({ ...x, current: before }); continue }
    cells.push({ cell: `${k.a_col}${x.row}`, value: String(x.answer).trim() })
    written.push({ ...x, before })
  }
  await batchUpdate(k.spreadsheet_id, k.gid, cells)
  for (const x of written) log(k, x.before ? 'edit' : 'fill', x.row, x.question || null, x.before || null, String(x.answer).trim(), source)
  forget(k.id)
  return { written, skipped }
}

export const changes = (kbId, limit = 100) => db.prepare('SELECT * FROM kb_changes WHERE kb_id = ? ORDER BY id DESC LIMIT ?').all(Number(kbId), limit)

/** Parses pasted rows or a CSV for bulk add: "question<TAB or ;>answer" or two CSV columns. */
export function parseBulk(text) {
  const out = []
  const lines = String(text || '').replace(/\r/g, '').split('\n')
  const csvish = lines.some((l) => /^".*",|^[^\t]*,"/.test(l))
  if (csvish) return parseCsv(text).filter((r) => (r[0] || '').trim()).map((r) => ({ question: r[0].trim(), answer: (r[1] || '').trim() }))
  for (const l of lines) {
    if (!l.trim()) continue
    const [q, ...rest] = l.includes('\t') ? l.split('\t') : l.split(/\s*;;\s*|\s+\|\s+/)
    out.push({ question: q.trim(), answer: rest.join(' ').trim() })
  }
  return out
}
export function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false
  const s = String(text || '').replace(/^\uFEFF/, '')
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (q) {
      if (c === '"' && s[i + 1] === '"') { cell += '"'; i++ } else if (c === '"') q = false; else cell += c
    } else if (c === '"') q = true
    else if (c === ',') { row.push(cell); cell = '' }
    else if (c === '\n' || c === '\r') { if (c === '\r' && s[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = '' }
    else cell += c
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row) }
  return rows
}
