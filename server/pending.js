// Pending answers: every Not Found / Empty-in-knowledge-base question from finished assessments, grouped by
// question text across clients. Drafts are saved here; "apply" writes them to the clients and the knowledge base.
import { db, now, tx, getSetting } from './db.js'
import { UserError } from './viasocket.js'
import { readColumn, batchUpdate, ensureTab, appendRows, listTabs, sheetUrl, numToCol } from './sheets.js'
import { getKb, kbFor, readKb, addEntries, setAnswers, norm, similar } from './kb.js'
import { recount, getAssessment, complete } from './engine.js'
import { notifyEvent, mirrorTracker, trackerTime } from './notify.js'
import { deliver } from './deliver.js'

const OPEN = "('not_found','empty_master')"

/** Open questions of finished assessments, grouped by normalised text. Filters: client, type, assessment. */
export function groups({ client, type, assessmentId, search } = {}) {
  const rows = db.prepare(`SELECT q.id, q.assessment_id, q.cell, q.row, q.text, q.status, q.master_key, q.apply_error, a.client_name, a.kind, a.kb_id, a.a_col, a.processed_at
    FROM questions q JOIN assessments a ON a.id = q.assessment_id
    WHERE q.status IN ${OPEN} AND a.status IN ('Answered','Completed') ORDER BY a.processed_at DESC, q.row`).all()
  const drafts = new Map(db.prepare('SELECT * FROM drafts').all().map((d) => [d.key, d]))
  const map = new Map()
  for (const r of rows) {
    if (assessmentId && r.assessment_id !== Number(assessmentId)) continue
    const key = norm(r.text)
    const g = map.get(key) || { key, text: r.text, items: [], clients: new Set(), types: new Set() }
    g.items.push({ id: r.id, assessmentId: r.assessment_id, client: r.client_name, kind: r.kind, cell: r.cell, row: r.row, status: r.status, masterKey: r.master_key, kbId: r.kb_id, answerCell: r.kind === 'sheet' || r.kind === 'xlsx' || r.kind === 'csv' ? `${r.a_col}${r.row}` : null, error: r.apply_error })
    g.clients.add(r.client_name); g.types.add(r.status)
    map.set(key, g)
  }
  let out = [...map.values()].map((g) => {
    const d = drafts.get(g.key)
    return { key: g.key, text: g.text, items: g.items, clients: [...g.clients], types: [...g.types], draft: d?.answer || '', addToKb: d ? !!d.add_to_kb : true, updatedAt: d?.updated_at || null }
  })
  if (client) out = out.filter((g) => g.clients.includes(client))
  if (type) out = out.filter((g) => g.types.includes(type))
  if (search) { const s = String(search).toLowerCase(); out = out.filter((g) => g.text.toLowerCase().includes(s)) }
  return out.sort((a, b) => b.clients.length - a.clients.length || a.text.localeCompare(b.text))
}

export function saveDraft(key, answer, addToKb = true) {
  if (!key) throw new UserError('Unknown question.')
  db.prepare(`INSERT INTO drafts (key, answer, add_to_kb, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET answer = excluded.answer, add_to_kb = excluded.add_to_kb, updated_at = excluded.updated_at`).run(key, String(answer || ''), addToKb ? 1 : 0, now())
}

/** Suggestions for a pending question from its knowledge base (answers only). */
export async function suggestions(key) {
  const g = groups().find((x) => x.key === key)
  if (!g) return []
  const kb = kbFor(g.items[0].kbId)
  const { entries } = await readKb(kb)
  return similar(entries, g.text, { limit: 4, withAnswer: true }).map((e) => ({ key: e.key, row: e.row, question: e.question, answer: e.answer, kb: kb.name }))
}

/** What "apply" would do, for the confirmation screen. Reads the client cells again to find conflicts. */
export async function plan(keys, { assessmentId } = {}) {
  const all = groups({ assessmentId }) // one assessment only (its popup), or every client (the Pending answers page)
  const chosen = all.filter((g) => (keys?.length ? keys.includes(g.key) : true) && g.draft.trim())
  if (!chosen.length) throw new UserError('Write at least one answer first.')
  const byAssessment = new Map()
  const kbAdds = new Map(), kbFills = new Map()
  for (const g of chosen) {
    for (const it of g.items) {
      const l = byAssessment.get(it.assessmentId) || { assessmentId: it.assessmentId, client: it.client, kind: it.kind, items: [] }
      l.items.push({ ...it, key: g.key, answer: g.draft.trim(), text: g.text })
      byAssessment.set(it.assessmentId, l)
    }
    if (g.addToKb) {
      // Per knowledge base: fill the empty row when the match was "empty in KB", else add a new row (once).
      for (const it of g.items) {
        const kbId = it.kbId
        if (it.status === 'empty_master' && it.masterKey) {
          const k = `${kbId}:${it.masterKey}`
          if (!kbFills.has(k)) kbFills.set(k, { kbId, row: Number(it.masterKey.replace(/^[A-Z]+/, '')), question: g.text, answer: g.draft.trim(), key: g.key })
        } else {
          const k = `${kbId}:${g.key}`
          if (!kbAdds.has(k)) kbAdds.set(k, { kbId, question: g.text, answer: g.draft.trim(), key: g.key })
        }
      }
    }
  }
  // Conflicts: a Google Sheet cell that has text now (someone typed there since processing).
  const conflicts = []
  for (const l of byAssessment.values()) {
    if (l.kind !== 'sheet') continue
    const a = getAssessment(l.assessmentId)
    const rows = l.items.map((x) => x.row)
    let cur
    try { cur = await readColumn(a.spreadsheet_id, a.sheet_gid, a.a_col, Math.min(...rows), Math.max(...rows)) } catch (e) { l.error = e.userMessage; continue }
    for (const it of l.items) {
      const v = (cur.get(it.row) || '').trim()
      const s = getSettingMarkers()
      if (v && v !== s.notFound && v !== s.empty) { it.current = v; conflicts.push({ id: it.id, client: l.client, cell: `${a.a_col}${it.row}`, current: v, answer: it.answer }) }
    }
  }
  const kbs = new Map()
  for (const x of [...kbAdds.values(), ...kbFills.values()]) {
    const k = getKb(x.kbId)
    const s = kbs.get(x.kbId) || { kbId: x.kbId, name: k?.name || 'Knowledge base', add: 0, fill: 0 }
    if ('row' in x) s.fill++; else s.add++
    kbs.set(x.kbId, s)
  }
  return {
    answers: chosen.length,
    clients: [...byAssessment.values()].map((l) => ({ assessmentId: l.assessmentId, client: l.client, kind: l.kind, cells: l.items.length, error: l.error || null })),
    kb: [...kbs.values()], conflicts,
    _internal: { byAssessment: [...byAssessment.values()], kbAdds: [...kbAdds.values()], kbFills: [...kbFills.values()], chosen }
  }
}
const getSettingMarkers = () => ({ notFound: getSetting('markerNotFound', ''), empty: getSetting('markerEmpty', '') })

/**
 * Applies drafts: writes each client (one request per sheet), then the knowledge bases (one fill request and
 * one add request each). overwrite: question ids whose non-empty client cell may be replaced.
 */
export async function apply(keys, { overwrite = [], assessmentId } = {}) {
  const p = await plan(keys, { assessmentId })
  const { byAssessment, kbAdds, kbFills, chosen } = p._internal
  const conflictIds = new Set(p.conflicts.map((c) => c.id))
  const results = { clients: [], kb: [], skipped: [] }
  const appliedByAssessment = new Map()

  for (const l of byAssessment) {
    const a = getAssessment(l.assessmentId)
    const items = l.items.filter((it) => !conflictIds.has(it.id) || overwrite.includes(it.id))
    for (const it of l.items) if (conflictIds.has(it.id) && !overwrite.includes(it.id)) results.skipped.push({ client: l.client, cell: it.answerCell, reason: 'The cell already has text.' })
    if (!items.length) continue
    try {
      if (a.kind === 'sheet') await batchUpdate(a.spreadsheet_id, a.sheet_gid, items.map((it) => ({ cell: `${a.a_col}${it.row}`, value: it.answer })))
      tx(() => {
        const up = db.prepare("UPDATE questions SET status = 'manual', answer = ?, applied_at = ?, apply_error = NULL WHERE id = ?")
        for (const it of items) up.run(it.answer, now(), it.id)
      })
      recount(a.id)
      appliedByAssessment.set(a.id, items.map((it) => ({ text: it.text, answer: it.answer })))
      results.clients.push({ client: l.client, written: items.length })
    } catch (e) {
      const msg = e.userMessage || 'Writing failed.'
      db.prepare(`UPDATE questions SET apply_error = ? WHERE id IN (${items.map(() => '?').join(',')})`).run(msg, ...items.map((i) => i.id))
      results.clients.push({ client: l.client, written: 0, error: msg })
    }
  }

  // Knowledge bases.
  const kbIds = [...new Set([...kbAdds, ...kbFills].map((x) => x.kbId))]
  for (const kbId of kbIds) {
    const k = getKb(kbId)
    if (!k) { results.kb.push({ kbId, error: 'This knowledge base was removed.' }); continue }
    const r = { kbId, name: k.name, added: 0, filled: 0, skipped: [] }
    try {
      const fills = kbFills.filter((x) => x.kbId === kbId)
      if (fills.length) {
        const f = await setAnswers(k, fills, { onlyIfEmpty: true, source: 'pending' })
        r.filled = f.written.length
        for (const s of f.skipped) r.skipped.push(`Row ${s.row} already has an answer.`)
        markKb(fills.filter((x) => f.written.some((w) => w.row === x.row)), 'filled', chosen)
      }
      const adds = kbAdds.filter((x) => x.kbId === kbId)
      if (adds.length) {
        const ad = await addEntries(k, adds, 'pending')
        r.added = ad.added.length
        for (const s of ad.skipped) r.skipped.push(`“${s.question.slice(0, 60)}” is already in row ${s.row}.`)
        markKb(adds.filter((x) => ad.added.some((w) => w.question === x.question)), 'added', chosen)
      }
    } catch (e) {
      r.error = e.userMessage || 'Writing to the knowledge base failed.'
      // The questions whose answer still has to reach this knowledge base, so the screen can offer a retry.
      const failed = new Set([...kbFills, ...kbAdds].filter((x) => x.kbId === kbId).map((x) => x.key))
      r.failedIds = chosen.filter((g) => failed.has(g.key)).flatMap((g) => g.items.filter((i) => i.kbId === kbId).map((i) => i.id))
    }
    results.kb.push(r)
  }

  // Drafts that were fully applied go away; afterwards: counts, tracker, deliveries, notifications, completion.
  // A draft another client still waits for is kept.
  const open = new Set(groups().map((g) => g.key))
  for (const g of chosen) {
    if (!open.has(g.key)) db.prepare('DELETE FROM drafts WHERE key = ?').run(g.key)
  }
  for (const [id, applied] of appliedByAssessment) {
    const a = getAssessment(id)
    await mirrorTracker(a)
    await deliver(a, 'manual', applied).catch((e) => console.error('[deliver]', id, e?.userMessage || e?.message))
    const left = db.prepare(`SELECT COUNT(*) n FROM questions WHERE assessment_id = ? AND status IN ${OPEN}`).get(id).n
    if (!left) await complete(id) // sends "Assessment processed", which lists the manual answers
    else await notifyEvent(a, 'applied', { once: false, applied }).catch(() => {})
  }
  return results
}
function markKb(list, action, chosen) {
  const keys = new Set(list.map((x) => x.key))
  for (const g of chosen) if (keys.has(g.key)) {
    const up = db.prepare('UPDATE questions SET master_action = ? WHERE id = ? AND master_action IS NULL')
    for (const it of g.items) up.run(action, it.id)
  }
}

// ---------- the Pending answers tab (for teams that answer in Google Sheets) ----------
const TAB = 'Pending answers'
const COLS = ['Questions', 'Comment', 'Answer', 'Key']
/** Adds the open questions (not yet exported) to a "Pending answers" tab in the knowledge base's spreadsheet. */
export async function exportTab(kbId) {
  const k = kbFor(kbId)
  const list = groups().filter((g) => !db.prepare('SELECT exported_at FROM drafts WHERE key = ? AND exported_at IS NOT NULL').get(g.key))
  const gid = await ensureTab(k.spreadsheet_id, TAB, COLS)
  if (list.length) {
    await appendRows(k.spreadsheet_id, gid, list.map((g) => ({ Questions: g.text, Comment: g.clients.join(', '), Answer: g.draft || '', Key: g.key })))
    const stamp = now()
    for (const g of list) db.prepare(`INSERT INTO drafts (key, answer, add_to_kb, exported_at, updated_at) VALUES (?, ?, 1, ?, ?)
      ON CONFLICT(key) DO UPDATE SET exported_at = excluded.exported_at`).run(g.key, g.draft || '', stamp, stamp)
  }
  return { added: list.length, url: sheetUrl(k.spreadsheet_id, gid) }
}
/** Reads answers typed in the "Pending answers" tab back into drafts (nothing is written to any client yet). */
export async function importTab(kbId) {
  const k = kbFor(kbId)
  const tabs = await listTabs(k.spreadsheet_id)
  const tab = tabs.find((t) => t.title.trim().toLowerCase() === TAB.toLowerCase())
  if (!tab) throw new UserError('There is no “Pending answers” tab yet. Export first.')
  const max = Math.min(tab.rows, 5000)
  const header = {}
  for (let c = 1; c <= Math.min(tab.cols, 10); c++) {
    const col = numToCol(c)
    const v = (await readColumn(k.spreadsheet_id, tab.gid, col, 1, 1)).get(1)
    if (v) header[v.trim().toLowerCase()] = col
  }
  if (!header.questions || !header.answer) throw new UserError('The “Pending answers” tab needs “Questions” and “Answer” columns in row 1.')
  const [qs, as, ks] = await Promise.all([header.questions, header.answer, header.key].map((c) => (c ? readColumn(k.spreadsheet_id, tab.gid, c, 2, max) : new Map())))
  const open = new Map(groups().map((g) => [g.key, g]))
  let n = 0
  for (const [r, ans] of as) {
    const key = (ks.get(r) || '').trim() || norm(qs.get(r) || '')
    if (!ans.trim() || !open.has(key)) continue
    const d = db.prepare('SELECT add_to_kb FROM drafts WHERE key = ?').get(key)
    saveDraft(key, ans.trim(), d ? !!d.add_to_kb : true)
    n++
  }
  return { imported: n }
}

/** "Check client sheet for answers": answers typed straight into the client sheet are picked up. */
export async function syncFromSheet(id) {
  const a = getAssessment(Number(id))
  if (!a || a.kind !== 'sheet') throw new UserError('Only a Google Sheet assessment can be checked.')
  const qs = db.prepare(`SELECT * FROM questions WHERE assessment_id = ? AND status IN ${OPEN}`).all(a.id)
  if (!qs.length) return { found: [] }
  const rows = qs.map((q) => q.row)
  const cur = await readColumn(a.spreadsheet_id, a.sheet_gid, a.a_col, Math.min(...rows), Math.max(...rows))
  const m = getSettingMarkers()
  const found = []
  tx(() => {
    for (const q of qs) {
      const v = (cur.get(q.row) || '').trim()
      if (!v || v === m.notFound || v === m.empty) continue
      db.prepare("UPDATE questions SET status = 'manual', answer = ?, applied_at = ? WHERE id = ?").run(v, now(), q.id)
      found.push({ id: q.id, cell: `${a.a_col}${q.row}`, text: q.text, answer: v, status: q.status, masterKey: q.master_key })
    }
  })
  recount(a.id)
  await mirrorTracker(getAssessment(a.id))
  const left = db.prepare(`SELECT COUNT(*) n FROM questions WHERE assessment_id = ? AND status IN ${OPEN}`).get(a.id).n
  if (found.length && !left) await complete(a.id)
  return { found }
}

/** Adds answers found in a client sheet to the knowledge base (explicit choice after syncFromSheet). */
export async function addFoundToKb(assessmentId, ids) {
  const a = getAssessment(Number(assessmentId))
  const k = kbFor(a.kb_id)
  const qs = db.prepare(`SELECT * FROM questions WHERE assessment_id = ? AND status = 'manual' AND master_action IS NULL AND id IN (${ids.map(() => '?').join(',') || 'NULL'})`).all(a.id, ...ids)
  const fills = qs.filter((q) => q.master_key).map((q) => ({ row: Number(q.master_key.replace(/^[A-Z]+/, '')), question: q.text, answer: q.answer, id: q.id }))
  const adds = qs.filter((q) => !q.master_key).map((q) => ({ question: q.text, answer: q.answer, id: q.id }))
  const f = fills.length ? await setAnswers(k, fills, { source: 'assessment' }) : { written: [], skipped: [] }
  const ad = adds.length ? await addEntries(k, adds, 'assessment') : { added: [], skipped: [] }
  for (const w of f.written) db.prepare("UPDATE questions SET master_action = 'filled' WHERE id = ?").run(w.id)
  for (const x of adds) if (ad.added.some((w) => w.question === x.question)) db.prepare("UPDATE questions SET master_action = 'added' WHERE id = ?").run(x.id)
  return { filled: f.written.length, added: ad.added.length, skipped: f.skipped.length + ad.skipped.length }
}

export const stamp = () => trackerTime(now())
