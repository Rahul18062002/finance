// SQLite store. On Embarko the file lives under DATA_DIR so it survives redeploys.
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'

const dir = process.env.DATA_DIR || path.resolve('data')
fs.mkdirSync(dir, { recursive: true })
export const db = new DatabaseSync(path.join(dir, 'assessmentflow.db'))
db.exec('PRAGMA journal_mode=WAL')
db.exec('PRAGMA foreign_keys=ON')

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS connections (
  app TEXT PRIMARY KEY,           -- google-sheets | gmail | slack
  auth_id TEXT NOT NULL,          -- server only
  script_id TEXT,                 -- server only: the enabled app
  label TEXT,
  connected_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS assessments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  client_name TEXT NOT NULL,
  spreadsheet_id TEXT NOT NULL,
  spreadsheet_name TEXT,
  sheet_gid TEXT NOT NULL,
  sheet_title TEXT,
  q_col TEXT NOT NULL,
  a_col TEXT NOT NULL,
  header_row INTEGER,
  start_row INTEGER NOT NULL,
  end_row INTEGER NOT NULL,
  existing_mode TEXT NOT NULL DEFAULT 'skip',
  status TEXT NOT NULL DEFAULT 'New',
  failure_reason TEXT,
  batch_size INTEGER NOT NULL DEFAULT 10,
  total INTEGER DEFAULT 0,
  answered INTEGER DEFAULT 0,
  not_found INTEGER DEFAULT 0,
  empty_master INTEGER DEFAULT 0,
  skipped_existing INTEGER DEFAULT 0,
  manual INTEGER DEFAULT 0,
  batches_total INTEGER DEFAULT 0,
  batches_done INTEGER DEFAULT 0,
  master_snapshot TEXT,
  source TEXT NOT NULL DEFAULT 'app',
  tracker_row INTEGER,
  created_at TEXT NOT NULL,
  processed_at TEXT,
  completed_at TEXT,
  kind TEXT NOT NULL DEFAULT 'sheet', -- sheet | xlsx | csv | docx | pdf | paste | gdoc | email | slack
  kb_id INTEGER,
  upload_id TEXT,
  meta TEXT,                      -- per kind: email thread, Slack thread, doc id, file sheet name…
  extra_emails TEXT               -- extra recipients for this assessment only
);

CREATE TABLE IF NOT EXISTS questions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  cell TEXT NOT NULL,
  row INTEGER NOT NULL,
  text TEXT NOT NULL,
  existing_answer TEXT,
  status TEXT NOT NULL DEFAULT 'pending', -- pending|answered|not_found|empty_master|skipped_existing|manual
  master_key TEXT,
  answer TEXT,
  batch_no INTEGER,
  master_action TEXT,             -- added | filled
  pending_exported_at TEXT,
  loc TEXT,                       -- where the question sits in a file (docx paragraph or table cell)
  applied_at TEXT,
  apply_error TEXT,
  kb_action_error TEXT,
  UNIQUE (assessment_id, cell)
);

CREATE TABLE IF NOT EXISTS batches (
  assessment_id INTEGER NOT NULL REFERENCES assessments(id) ON DELETE CASCADE,
  batch_no INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', -- pending|done|failed
  attempts INTEGER NOT NULL DEFAULT 0,
  ai_retried INTEGER NOT NULL DEFAULT 0,
  invalid_keys INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  done_at TEXT,
  PRIMARY KEY (assessment_id, batch_no)
);

CREATE TABLE IF NOT EXISTS notifications (
  key TEXT PRIMARY KEY,           -- <assessment>:<kind>:<channel>  (one send per assessment)
  assessment_id INTEGER NOT NULL,
  kind TEXT NOT NULL,
  channel TEXT NOT NULL,
  status TEXT NOT NULL,           -- sending|sent|failed
  error TEXT,
  at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS knowledge_bases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  spreadsheet_id TEXT NOT NULL,
  spreadsheet_name TEXT,
  gid TEXT NOT NULL,
  title TEXT,
  q_col TEXT NOT NULL,
  a_col TEXT NOT NULL,
  header_row INTEGER NOT NULL DEFAULT 0,
  is_default INTEGER NOT NULL DEFAULT 0,
  count INTEGER,
  with_answers INTEGER,
  checked_at TEXT,
  created_at TEXT NOT NULL
);

-- Every change AssessmentFlow makes to a knowledge-base sheet (the content itself stays in the sheet).
CREATE TABLE IF NOT EXISTS kb_changes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kb_id INTEGER NOT NULL,
  action TEXT NOT NULL,           -- add | fill | edit
  row INTEGER,
  question TEXT,
  before TEXT,
  after TEXT,
  source TEXT,                    -- manual | bulk | pending | assessment | ask
  at TEXT NOT NULL
);

-- Draft answers for pending questions, one per normalised question text.
CREATE TABLE IF NOT EXISTS drafts (
  key TEXT PRIMARY KEY,
  answer TEXT NOT NULL DEFAULT '',
  add_to_kb INTEGER NOT NULL DEFAULT 1,
  exported_at TEXT,
  updated_at TEXT NOT NULL
);

-- Every email and Slack message, automatic or manual. once_key makes automatic ones go out once.
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  once_key TEXT UNIQUE,
  assessment_id INTEGER,
  event TEXT NOT NULL,
  channel TEXT NOT NULL,          -- email | slack
  recipients TEXT,
  subject TEXT,
  status TEXT NOT NULL,           -- sending | sent | failed
  error TEXT,
  payload TEXT,                   -- what was sent, so a failed one can be retried as is
  test INTEGER NOT NULL DEFAULT 0,
  at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS uploads (
  id TEXT PRIMARY KEY,
  filename TEXT NOT NULL,
  kind TEXT NOT NULL,             -- xlsx | csv | docx | pdf
  size INTEGER,
  parsed TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS asks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  question TEXT NOT NULL,
  kb_id INTEGER,
  master_key TEXT,
  answer TEXT,
  status TEXT NOT NULL,           -- answered | not_found | empty_master
  at TEXT NOT NULL
);

-- Emails and Slack messages already turned into assessments (viaSocket may deliver one twice).
CREATE TABLE IF NOT EXISTS intake_seen (key TEXT PRIMARY KEY, at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS tracker_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at TEXT NOT NULL,
  row INTEGER,
  outcome TEXT
);
`
db.exec(SCHEMA)
reconcile()

/**
 * Brings every table to the shape in SCHEMA, whatever version created the database file (CREATE TABLE IF NOT
 * EXISTS leaves an older table as it was). An empty table that differs is recreated. A table with rows is
 * rebuilt with its rows copied; if that copy is impossible, the missing columns are added instead.
 */
function reconcile() {
  const ref = new DatabaseSync(':memory:')
  ref.exec(SCHEMA)
  const want = ref.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all()
  const cols = (d, t) => d.prepare(`PRAGMA table_info("${t}")`).all()
  db.exec('PRAGMA foreign_keys=OFF')
  try {
    for (const { name, sql } of want) {
      const have = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
      const body = (x) => x.replace(/^CREATE TABLE\s+"?\w+"?/i, '').trim()
      if (!have || body(have.sql) === body(sql)) continue
      const target = cols(ref, name), current = cols(db, name)
      const common = target.map((c) => c.name).filter((n) => current.some((c) => c.name === n))
      const rows = db.prepare(`SELECT COUNT(*) n FROM "${name}"`).get().n
      try {
        tx(() => {
          db.exec(`DROP TABLE IF EXISTS "_new_${name}"`)
          db.exec(sql.replace(/^CREATE TABLE\s+"?\w+"?/i, `CREATE TABLE "_new_${name}"`))
          if (rows && common.length) db.exec(`INSERT INTO "_new_${name}" (${common.map((c) => `"${c}"`).join(', ')}) SELECT ${common.map((c) => `"${c}"`).join(', ')} FROM "${name}"`)
          db.exec(`DROP TABLE "${name}"`)
          db.exec(`ALTER TABLE "_new_${name}" RENAME TO "${name}"`)
        })
        console.log(`[db] ${name}: updated to the current shape${rows ? ` (${rows} rows kept)` : ''}`)
      } catch (e) {
        // Rows that don't fit the new shape: keep them and add what is missing.
        for (const c of target) {
          if (current.some((x) => x.name === c.name)) continue
          db.exec(`ALTER TABLE "${name}" ADD COLUMN "${c.name}" ${c.type || 'TEXT'}${c.dflt_value != null ? ` DEFAULT ${c.dflt_value}` : ''}`)
        }
        console.warn(`[db] ${name}: could not rebuild (${e.message}); added missing columns`)
      }
    }
  } finally { db.exec('PRAGMA foreign_keys=ON'); ref.close() }
}

export const now = () => new Date().toISOString()

export function getSetting(key, fallback = null) {
  const r = db.prepare('SELECT value FROM settings WHERE key = ?').get(key)
  return r ? JSON.parse(r.value) : fallback
}
export function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value))
}

export function tx(fn) {
  db.exec('BEGIN')
  try { const r = fn(); db.exec('COMMIT'); return r } catch (e) { db.exec('ROLLBACK'); throw e }
}
