// Database files made by earlier releases must be brought to the current shape on start
// (CREATE TABLE IF NOT EXISTS alone leaves an older table as it was).
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const dbModule = path.resolve('server/db.js')
/** Opens the database in a fresh process (db.js reads DATA_DIR once) and returns what it reports. */
const start = (dir) => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
  const { db } = await import(${JSON.stringify(dbModule)})
  const cols = (t) => db.prepare('PRAGMA table_info(' + t + ')').all().map((c) => c.name)
  console.log(JSON.stringify({
    q: cols('questions'), a: cols('assessments'),
    rows: db.prepare('SELECT id, client_name, kind FROM assessments').all(),
    questions: db.prepare('SELECT cell, text, status FROM questions').all(),
    settings: db.prepare('SELECT COUNT(*) n FROM settings').get().n,
    unique: db.prepare("SELECT COUNT(*) n FROM pragma_index_list('questions') WHERE \\"unique\\" = 1").get().n
  }))`], { env: { ...process.env, DATA_DIR: dir }, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split('\n').pop())
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'af-mig-'))

test('migration: an early empty schema (no master_key, an extra NOT NULL column) is recreated, settings kept', () => {
  const dir = tmp()
  const d = new DatabaseSync(path.join(dir, 'assessmentflow.db'))
  d.exec(`CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL); INSERT INTO settings VALUES ('keep', '1');
    CREATE TABLE assessments (id INTEGER PRIMARY KEY AUTOINCREMENT, client_name TEXT NOT NULL, sheet_url TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE questions (id INTEGER PRIMARY KEY AUTOINCREMENT, assessment_id INTEGER NOT NULL, cell TEXT NOT NULL, row INTEGER NOT NULL, text TEXT NOT NULL, master_cell TEXT NOT NULL);`)
  d.close()
  const r = start(dir)
  for (const c of ['master_key', 'apply_error', 'loc', 'status']) assert.ok(r.q.includes(c), c)
  assert.ok(!r.q.includes('master_cell'))
  assert.ok(!r.a.includes('sheet_url'))
  assert.equal(r.unique, 1)
  assert.equal(r.settings, 1)
  fs.rmSync(dir, { recursive: true, force: true })
})

test('migration: a previous release with rows keeps every row and gains the new columns; a second start changes nothing', () => {
  const dir = tmp()
  const d = new DatabaseSync(path.join(dir, 'assessmentflow.db'))
  d.exec(`CREATE TABLE assessments (id INTEGER PRIMARY KEY AUTOINCREMENT, client_name TEXT NOT NULL, spreadsheet_id TEXT NOT NULL, sheet_gid TEXT NOT NULL,
      q_col TEXT NOT NULL, a_col TEXT NOT NULL, start_row INTEGER NOT NULL, end_row INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'New', created_at TEXT NOT NULL);
    INSERT INTO assessments (client_name, spreadsheet_id, sheet_gid, q_col, a_col, start_row, end_row, status, created_at) VALUES ('OldClient', 'S1', '0', 'B', 'C', 2, 3, 'Answered', '2026-01-01');
    CREATE TABLE questions (id INTEGER PRIMARY KEY AUTOINCREMENT, assessment_id INTEGER NOT NULL, cell TEXT NOT NULL, row INTEGER NOT NULL, text TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', master_key TEXT, answer TEXT, UNIQUE (assessment_id, cell));
    INSERT INTO questions (assessment_id, cell, row, text, status) VALUES (1, 'B2', 2, 'Old question?', 'not_found');`)
  d.close()
  const r = start(dir)
  assert.deepEqual(r.rows, [{ id: 1, client_name: 'OldClient', kind: 'sheet' }])
  assert.deepEqual(r.questions, [{ cell: 'B2', text: 'Old question?', status: 'not_found' }])
  for (const c of ['kind', 'kb_id', 'meta', 'extra_emails']) assert.ok(r.a.includes(c), c)
  const before = new DatabaseSync(path.join(dir, 'assessmentflow.db')).prepare("SELECT sql FROM sqlite_master WHERE name = 'questions'").get().sql
  start(dir)
  const after = new DatabaseSync(path.join(dir, 'assessmentflow.db')).prepare("SELECT sql FROM sqlite_master WHERE name = 'questions'").get().sql
  assert.equal(after, before)
  fs.rmSync(dir, { recursive: true, force: true })
})
