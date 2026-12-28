import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { check } from './project.mjs'

const schema = `
  CREATE TABLE metadata(instance TEXT PRIMARY KEY, project TEXT NOT NULL);
  CREATE TABLE runs(id TEXT PRIMARY KEY, task TEXT NOT NULL, root TEXT NOT NULL,
                    held INTEGER NOT NULL, state TEXT NOT NULL);
  CREATE UNIQUE INDEX claim_task ON runs(task) WHERE held = 1;
  CREATE UNIQUE INDEX claim_tree ON runs(root) WHERE held = 1;
  CREATE TABLE requests(key TEXT PRIMARY KEY, payload TEXT NOT NULL,
                        run TEXT NOT NULL REFERENCES runs(id), receipt TEXT NOT NULL);
  PRAGMA user_version = 1;
`

function configure(db, writable, hook) {
  db.exec(hook ? 'PRAGMA busy_timeout=100' : 'PRAGMA busy_timeout=2000')
  db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=EXTRA')
  if (writable) db.exec('PRAGMA journal_mode=DELETE')
  else db.exec('PRAGMA query_only=ON')
  for (const [name, expected] of Object.entries({ journal_mode: 'delete', synchronous: 3, foreign_keys: 1 })) {
    const actual = db.prepare('PRAGMA ' + name).get()[name]
    check(actual === expected, 'STORE_CONFIG', name + ' = ' + actual)
  }
}

function markInstance(marker, instance) {
  const temporary = marker + '.' + randomUUID()
  writeFileSync(temporary, instance, {flag: 'wx', flush: true})
  try {
    linkSync(temporary, marker)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    check(readFileSync(marker, 'utf8') === instance, 'STORE_IDENTITY', marker)
  } finally {
    unlinkSync(temporary)
  }
}

// The adjacent identity survives removal or replacement of the database.
export function withStore(project, command, action) {
  const writable = command !== 'status' && command !== 'hook'
  check(!project.reviewOnly || !writable, 'READ_ONLY', '审查入口仅供读取')
  const database = join(project.storage, 'runtime.db')
  const marker = join(project.storage, 'instance')
  const create = command === 'accept' || command === 'refresh'
  if (!existsSync(database)) {
    check(!existsSync(marker), 'STORE_MISSING', database)
    if (!writable) return { database, candidates: [] }
    check(create, 'STORE_MISSING', database)
    mkdirSync(project.storage, { recursive: true })
  }
  // SQLite may need to roll back pages spilled before SIGKILL. The application
  // still runs only SELECTs on this connection, including during recovery.
  const journal = existsSync(database + '-journal')
  check(!project.reviewOnly || !journal, 'RECOVERY_REQUIRED', '请由持权人核实原库回滚日志')
  const db = new DatabaseSync(database, {readOnly: !writable && !journal})
  try {
    configure(db, writable, command === 'hook')
    db.exec(writable ? 'BEGIN IMMEDIATE' : 'BEGIN')
    const {user_version: version} = db.prepare('PRAGMA user_version').get()
    if (version === 0 && !existsSync(marker)) {
      check(!db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get(), 'STORE_FORMAT', database)
      if (!writable) return {database, candidates: []}
      check(create, 'STORE_MISSING', database)
      db.exec(schema)
      db.prepare('INSERT INTO metadata VALUES (?, ?)').run(randomUUID(), project.project)
    } else {
      check(version === 1, 'STORE_FORMAT', database)
    }
    const metadata = db.prepare('SELECT * FROM metadata LIMIT 2').all()
    const [meta] = metadata
    check(metadata.length === 1 && meta.project === project.project && meta.instance, 'STORE_IDENTITY', database)
    const marked = existsSync(marker)
    if (marked) check(readFileSync(marker, 'utf8') === meta.instance, 'STORE_IDENTITY', database)
    // A v0.1 CLI can still open this store but cannot compare write scopes.
    // Guard new legacy claims only. Existing runs must be able to stop and release.
    if (command === 'accept' && project.gitDir) {
      // A legacy cancellation must not drop a live worker's scope.
      db.exec(`CREATE TRIGGER IF NOT EXISTS guard_dispatch_release BEFORE UPDATE OF held ON runs
        WHEN NEW.held=0 AND EXISTS (
          SELECT 1 FROM json_each(NEW.state, '$.dispatches')
          WHERE json_extract(value, '$.state') NOT IN ('closed','cancelled'))
        BEGIN
          SELECT RAISE(ABORT, 'OPEN_DISPATCH: verify all workers before release');
        END`)
      // Older clients cannot see reserved steps inside a coordinator Run.
      db.exec(`CREATE TRIGGER IF NOT EXISTS guard_dispatch_claim AFTER INSERT ON runs
        WHEN NEW.held=1 AND json_extract(NEW.state, '$.claimFormat') IS NULL
          AND EXISTS (SELECT 1 FROM runs WHERE held=1 AND json_type(state, '$.dispatches')='array')
        BEGIN
          SELECT RAISE(ABORT, 'OCCUPIED: use a dispatch-aware jsk version');
        END`)
      db.exec(`CREATE TRIGGER IF NOT EXISTS guard_legacy_claim AFTER INSERT ON runs
        WHEN NEW.held=1 AND json_extract(NEW.state, '$.write') IS NULL
          AND EXISTS (SELECT 1 FROM runs WHERE held=1 AND json_extract(state, '$.write') IS NOT NULL)
        BEGIN
          SELECT RAISE(ABORT, 'OCCUPIED: use the same jsk version for concurrent worktrees');
        END`)
    }
    const result = action(db, meta.instance)
    db.exec('COMMIT')
    if (writable && !marked) markInstance(marker, meta.instance)
    return { database, instance: meta.instance, ...result }
  } catch (error) {
    const primary = error.errcode & 0xff
    if (primary === 5 || primary === 6) {
      check(false, 'STORE_BUSY', '库繁忙，以原请求重试 ' + database)
    }
    if (primary === 13 || error.code === 'ENOSPC') {
      check(false, 'STORE_FULL', '存储空间不足，请恢复空间并核对原请求 ' + database)
    }
    if (primary === 11 || primary === 26) {
      check(false, 'STORE_CORRUPT', '无法读取原库，请保留现场并核对数据库 ' + database)
    }
    throw error
  } finally {
    db.close()
  }
}

export function findRun(db, id) {
  const row = db.prepare('SELECT state FROM runs WHERE id=?').get(id)
  check(row, 'RUN_UNKNOWN', '请核对项目、原库及 Run ' + id)
  return JSON.parse(row.state)
}

export function saveRun(db, run) {
  db.prepare(`INSERT INTO runs VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET held=excluded.held, state=excluded.state`)
    .run(run.id, run.task.ref, run.root, Number(run.held), JSON.stringify(run))
}
