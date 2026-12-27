// Independent audit fixture. Run with Node in a disposable directory.
// The fixture starts and terminates its own test processes. See ../audit.md.
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  rmSync,
  realpathSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const [, script, mode, target, argument] = process.argv
const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
for (const key of Object.keys(gitEnv)) {
  if (/^GIT_(DIR|COMMON_DIR|INDEX_FILE|WORK_TREE|OBJECT_DIRECTORY|CONFIG_COUNT)$/.test(key))
    delete gitEnv[key]
}

function git(root, ...args) {
  const result = spawnSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: root,
    env: gitEnv,
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout.trim()
}

function commonDb(root) {
  const common = git(root, 'rev-parse', '--path-format=absolute', '--git-common-dir')
  return join(realpathSync(common), 'audit.db')
}

function openDb(file, timeout = 2000) {
  const db = new DatabaseSync(file, { timeout })
  db.exec('PRAGMA synchronous=EXTRA; PRAGMA foreign_keys=ON')
  return db
}

function count(db, query, ...params) {
  return db.prepare('SELECT count(*) AS n FROM ' + query).get(...params).n
}

function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = fn()
    db.exec('COMMIT')
    return value
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function contend() {
  const db = openDb(commonDb(target))
  process.send('ready')
  process.once('message', () => {
    const grant = transaction(
      db,
      () => db.prepare('INSERT OR IGNORE INTO claims VALUES (?,?)').run('01', argument).changes,
    )
    db.close()
    process.send(grant)
    process.disconnect()
  })
}

function crash() {
  const db = openDb(target)
  db.exec("BEGIN IMMEDIATE; INSERT INTO ops VALUES ('O1','prepared'); INSERT INTO events VALUES ('intent')")
  if (argument !== 'before-commit') db.exec('COMMIT')
  if (['claimed', 'sent', 'returned'].includes(argument)) {
    db.exec("UPDATE ops SET stage='claimed'")
  }
  // A separate file stands in for the observable destination.
  if (['sent', 'returned'].includes(argument)) appendFileSync(target + '.sink', 'O1\n')
  if (argument === 'returned') db.exec("UPDATE ops SET stage='succeeded'")
  process.kill(process.pid, 'SIGKILL')
}

function verifyCrashes(root) {
  const results = []
  for (const point of ['before-commit', 'prepared', 'claimed', 'sent', 'returned']) {
    const file = join(root, point + '.db')
    const initial = openDb(file)
    initial.exec('CREATE TABLE ops (id TEXT PRIMARY KEY, stage TEXT); CREATE TABLE events (kind TEXT)')
    initial.close()
    writeFileSync(file + '.sink', '')
    const child = spawnSync(process.execPath, ['--no-warnings', script, 'crash', file, point], {
      timeout: 10000,
      encoding: 'utf8',
    })
    assert.equal(child.signal, 'SIGKILL', child.stderr)
    const db = openDb(file)
    const observed = db.prepare('SELECT stage FROM ops').get()?.stage ?? 'absent'
    const destination = () =>
      readFileSync(file + '.sink', 'utf8')
        .split('\n')
        .filter(Boolean)
    const sent = destination().length
    const expected = {
      'before-commit': ['absent', 0],
      prepared: ['prepared', 0],
      claimed: ['claimed', 0],
      sent: ['claimed', 1],
      returned: ['succeeded', 1],
    }
    assert.deepEqual([observed, sent], expected[point])
    assert.equal(count(db, 'events'), point === 'before-commit' ? 0 : 1)
    for (let pass = 0; pass < 2; pass++) {
      const granted = db.prepare("UPDATE ops SET stage='claimed' WHERE stage='prepared'").run().changes
      if (granted) appendFileSync(file + '.sink', 'O1\n')
      if (destination().includes('O1')) db.exec("UPDATE ops SET stage='succeeded' WHERE stage='claimed'")
    }
    assert.equal(destination().length, ['before-commit', 'claimed'].includes(point) ? 0 : 1)
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    results.push([point, observed, sent, db.prepare('SELECT stage FROM ops').get()?.stage ?? 'absent'])
    db.close()
  }
  console.log('P03 crash / observed / calls / recovered', JSON.stringify(results))
}

async function race(root) {
  const peer = join(root, '工作树 B')
  git(root, 'init', '-q')
  git(
    root,
    '-c',
    'user.name=audit',
    '-c',
    'user.email=audit@example.org',
    'commit',
    '-q',
    '--allow-empty',
    '-m',
    'fixture',
  )
  git(root, 'worktree', 'add', '-q', '--detach', peer, 'HEAD')
  const file = commonDb(root)
  assert.equal(commonDb(peer), file)
  const db = openDb(file)
  db.exec('PRAGMA journal_mode=DELETE; CREATE TABLE claims(ticket TEXT PRIMARY KEY, owner TEXT)')
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete')
  assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 3)
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
  const second = openDb(file, 100)
  db.exec('BEGIN IMMEDIATE')
  assert.throws(
    () => second.exec('BEGIN IMMEDIATE'),
    (error) => error.errcode === 5,
  )
  db.exec('ROLLBACK')
  second.close()
  console.log('P01 SQLite modes / writer contention OK')
  const children = Array.from({ length: 8 }, (_, i) =>
    spawn(process.execPath, ['--no-warnings', resolve(script), 'contend', i % 2 ? peer : root, 'W' + i], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      timeout: 12000,
    }),
  )
  const exits = children.map((c) => once(c, 'exit'))
  const ready = await Promise.all(children.map((c) => once(c, 'message')))
  assert(ready.every(([value]) => value === 'ready'))
  const results = children.map((c) => once(c, 'message'))
  for (const child of children) child.send('go')
  const grants = (await Promise.all(results)).flat()
  assert.equal(grants.filter(Boolean).length, 1)
  for (const [code] of await Promise.all(exits)) assert.equal(code, 0)
  assert.equal(count(db, 'claims'), 1)
  db.close()
  console.log('P02 two linked worktrees / eight contenders / one grant')
}

function messages(root) {
  const file = join(root, 'inbox.db')
  let db = openDb(file)
  db.exec(`
    CREATE TABLE members(name TEXT PRIMARY KEY, role TEXT, uses TEXT);
    INSERT INTO members VALUES ('a','worker','csv'),('b','worker','csv'),('c','worker','web'),
      ('lead','coordinator',NULL),('r','reviewer',NULL);
    CREATE TABLE messages(id TEXT PRIMARY KEY, audience TEXT, kind TEXT, body TEXT);
    CREATE TABLE inbox(recipient TEXT, msg TEXT, ack INTEGER DEFAULT 0, PRIMARY KEY(recipient,msg));
    CREATE TABLE context(rev INTEGER, paused INTEGER, epoch INTEGER);
    INSERT INTO context VALUES(12,0,3);
    CREATE TABLE waiting(id TEXT PRIMARY KEY, wanted TEXT);
    CREATE TABLE signals(id TEXT PRIMARY KEY);
    CREATE TABLE wake(waitId TEXT PRIMARY KEY);
  `)
  const inbox = (who) =>
    db
      .prepare('SELECT msg FROM inbox WHERE recipient=? AND ack=0 ORDER BY msg')
      .all(who)
      .map((row) => row.msg)
  const board = (who) =>
    db
      .prepare(
        `
    SELECT id FROM messages JOIN members ON members.name=?
    WHERE audience=members.name OR (audience='impl' AND role='worker')
    ORDER BY id`,
      )
      .all(who)
      .map((row) => row.id)
  for (let i = 0; i < 2; i++)
    transaction(db, () => {
      db.exec(`
      INSERT OR IGNORE INTO messages VALUES ('M1','impl','chat','please ask B');
      INSERT OR IGNORE INTO messages VALUES ('M2','a','chat','private');
      INSERT OR IGNORE INTO inbox(recipient,msg) VALUES ('b','M1'),('a','M2');
    `)
    })
  assert.deepEqual(board('c'), ['M1'])
  assert.deepEqual(board('r'), [])
  assert.deepEqual(inbox('c'), [])
  assert.deepEqual(inbox('b'), ['M1'])
  assert.deepEqual(inbox('a'), ['M2'])
  assert.equal(count(db, 'inbox'), 2)
  console.log('P04 board visibility / directed notifications / private mail / redelivery OK')

  // No input channel. The Runtime cannot distinguish these two worlds.
  const receivedByWorker = ['keep CSV', 'also support Excel']
  const view = () => JSON.stringify(db.prepare('SELECT * FROM messages ORDER BY id').all())
  const views = receivedByWorker.map((text) => {
    writeFileSync(join(root, 'host-private.txt'), text)
    return view()
  })
  assert.equal(views[0], views[1])
  db.exec("INSERT INTO messages VALUES ('M3','a','chat','approved: change the contract')")
  assert.equal(db.prepare('SELECT rev FROM context').get().rev, 12)
  assert.deepEqual(inbox('lead'), [])
  console.log('P05 negative control: unobserved user instruction invisible, chat changes no authority')

  transaction(db, () => {
    db.exec("INSERT INTO messages VALUES ('P1','lead','proposal','change CSV contract')")
    db.exec("INSERT INTO inbox(recipient,msg) VALUES ('lead','P1')")
  })
  assert.deepEqual(inbox('lead'), ['P1'])
  const approve = (who) =>
    transaction(db, () => {
      const ok = db
        .prepare(
          `UPDATE context SET rev=13 WHERE rev=12 AND paused=0
      AND EXISTS(SELECT 1 FROM members WHERE name=? AND role='coordinator')`,
        )
        .run(who).changes
      if (ok)
        db.exec(`
      INSERT INTO messages VALUES ('D1','impl','decision','CSV changed');
      INSERT INTO inbox(recipient,msg) SELECT name,'D1' FROM members WHERE uses='csv';
    `)
      return ok
    })
  assert.equal(approve('a'), 0)
  assert.equal(approve('lead'), 1)
  assert.equal(approve('lead'), 0)
  assert.deepEqual(inbox('a'), ['D1', 'M2'])
  assert.deepEqual(inbox('b'), ['D1', 'M1'])
  assert.deepEqual(inbox('c'), [])
  console.log('P06 scoped decision and inbox in one transaction OK')
  db.close()
  db = openDb(file)
  assert.deepEqual(inbox('b'), ['D1', 'M1'])
  assert.deepEqual(inbox('b'), ['D1', 'M1'])
  db.exec("UPDATE inbox SET ack=1 WHERE recipient='b' AND msg='D1'")
  assert.deepEqual(inbox('b'), ['M1'])
  assert(inbox('a').includes('D1'))
  console.log('P07 reopen / unacknowledged reread / independent acknowledgement OK')
  for (const order of [
    ['signal', 'wait'],
    ['wait', 'signal'],
  ]) {
    const key = order[0]
    for (const action of [...order, 'signal', 'wait']) {
      transaction(db, () => {
        if (action === 'signal') db.prepare('INSERT OR IGNORE INTO signals VALUES (?)').run(key)
        else db.prepare('INSERT OR IGNORE INTO waiting VALUES (?,?)').run(key, key)
        db.exec(`INSERT OR IGNORE INTO wake
          SELECT waiting.id FROM waiting JOIN signals ON signals.id=waiting.wanted`)
      })
    }
    assert.equal(count(db, 'wake WHERE waitId=?', key), 1)
  }
  console.log('P08 early / late / duplicate signal => one durable wake per wait')

  db.exec(`
    CREATE TABLE bindings(name TEXT PRIMARY KEY, confirmed INTEGER, recovery INTEGER, grantEpoch INTEGER);
    INSERT INTO bindings VALUES ('a',13,0,2),('b',13,0,2);
  `)
  const mayProceed = (who, epoch = 2) =>
    count(
      db,
      `bindings,context WHERE name=? AND confirmed=rev
    AND recovery=0 AND paused=0 AND grantEpoch=?`,
      who,
      epoch,
    )
  assert.equal(mayProceed('a'), 1)
  db.exec("UPDATE bindings SET recovery=1 WHERE name='a'")
  assert.equal(mayProceed('a'), 0)
  assert.equal(mayProceed('b'), 1)
  db.exec('UPDATE context SET rev=14')
  const confirm = db.prepare(`UPDATE bindings SET recovery=0,confirmed=? WHERE name='a'
    AND ?=(SELECT rev FROM context)`)
  assert.equal(confirm.run(13, 13).changes, 0)
  assert.equal(confirm.run(14, 14).changes, 1)
  assert.equal(mayProceed('a'), 1)
  assert.equal(mayProceed('a', 1), 0)
  console.log('P09 synthetic compaction / stale recovery / stale grant rejected')
  db.exec('UPDATE context SET paused=1')
  const transfer = db.prepare('UPDATE context SET epoch=epoch+1 WHERE epoch=3 AND paused=0')
  assert.equal(transfer.run().changes, 0)
  assert.equal(mayProceed('a'), 0)
  const nativeFile = join(root, 'outside-runtime.txt')
  const native = spawnSync(process.execPath, [
    '-e',
    "require('node:fs').writeFileSync(process.argv[1], 'edited')",
    nativeFile,
  ])
  assert.equal(native.status, 0)
  assert.equal(readFileSync(nativeFile, 'utf8'), 'edited')
  assert.equal(mayProceed('a'), 0)
  console.log('P16 negative control: native file edit succeeds while controlled gate denies')
  db.exec('UPDATE context SET paused=0')
  assert.equal(transfer.run().changes, 1)
  assert.equal(transfer.run().changes, 0)
  assert.equal(mayProceed('a'), 1)
  console.log('P10 pause / coordination epoch change independent of worker epoch OK')
  db.close()
}

function dependencyAndAccess(root) {
  const db = openDb(join(root, 'gates.db'))
  db.exec(`
    CREATE TABLE edges(child TEXT, parent TEXT);
    CREATE TABLE tickets(id TEXT PRIMARY KEY, done INTEGER);
    INSERT INTO edges VALUES ('03','01'), ('03','02');
    INSERT INTO tickets VALUES ('01',0),('02',0),('03',0);
    CREATE TABLE checks(name TEXT PRIMARY KEY, candidate TEXT, passed INTEGER, pending INTEGER);
    INSERT INTO checks VALUES ('unit','C1',1,0),('preflight','C1',1,1);
    CREATE TABLE context(actor TEXT, constraintText TEXT, mandatory INTEGER);
    INSERT INTO context VALUES ('all','stop at PR',1),('reviewer','review C1',1),
      ('worker','my private notes',0),('all','optional details',0);
  `)
  const next = () =>
    db
      .prepare(
        `SELECT id FROM tickets t WHERE done=0 AND NOT EXISTS(
    SELECT 1 FROM edges e LEFT JOIN tickets p ON p.id=e.parent
    WHERE e.child=t.id AND COALESCE(p.done,0)=0
  ) ORDER BY id`,
      )
      .all()
      .map((row) => row.id)
  assert.deepEqual(next(), ['01', '02'])
  db.exec("UPDATE tickets SET done=1 WHERE id='01'")
  assert.deepEqual(next(), ['02'])
  db.exec("UPDATE tickets SET done=1 WHERE id='02'")
  assert.deepEqual(next(), ['03'])
  db.exec("UPDATE tickets SET done=0; INSERT INTO edges VALUES ('01','03')")
  const cycle = db
    .prepare(
      `WITH RECURSIVE reachable(start, target) AS (
    SELECT child,parent FROM edges UNION
    SELECT r.start, e.parent FROM reachable r JOIN edges e ON r.target=e.child
  ) SELECT start FROM reachable WHERE start=target ORDER BY start`,
    )
    .all()
  assert.deepEqual(
    cycle.map((row) => row.start),
    ['01', '03'],
  )
  console.log('P12 declared frontier / dependency cycle OK')

  const gate = (candidate) =>
    count(db, 'checks WHERE passed=1 AND pending=0 AND candidate=?', candidate) === 2
  assert.equal(gate('C1'), false)
  db.exec("UPDATE checks SET pending=0 WHERE name='preflight'")
  assert.equal(gate('C1'), true)
  assert.equal(gate('C2'), false)
  console.log('P13 pending validation and different candidate blocked')

  const pack = (maxBytes) => {
    const items = db
      .prepare(
        `SELECT * FROM context WHERE actor IN ('all','reviewer')
      ORDER BY mandatory DESC, rowid`,
      )
      .all()
    const accepted = []
    let used = 0
    for (const item of items) {
      const bytes = Buffer.byteLength(item.constraintText)
      if (used + bytes > maxBytes) {
        if (item.mandatory) throw Error('needs expansion')
        continue
      }
      accepted.push(item.constraintText)
      used += bytes
    }
    return accepted
  }
  assert.throws(() => pack(5), /needs expansion/)
  assert.deepEqual(pack(20), ['stop at PR', 'review C1'])
  assert(!pack(100).includes('my private notes'))
  console.log('P14 mandatory overflow / reviewer filtering OK')

  // Registration or notification conditions can fail independently of transport.
  db.exec(`CREATE TABLE commands(id TEXT PRIMARY KEY);
    CREATE TABLE outbox(msg TEXT PRIMARY KEY);
    CREATE TABLE applied(id TEXT PRIMARY KEY);`)
  assert.throws(
    () =>
      transaction(db, () => {
        db.exec("INSERT INTO commands VALUES ('cmd'); INSERT INTO outbox VALUES ('msg')")
        throw Error('abort')
      }),
    /abort/,
  )
  assert.equal(count(db, 'commands'), 0)
  assert.equal(count(db, 'outbox'), 0)
  transaction(db, () => db.exec("INSERT INTO commands VALUES ('cmd'); INSERT INTO outbox VALUES ('msg')"))
  let attempts = 0
  function deliver(loseAck) {
    for (const row of db.prepare('SELECT * FROM outbox').all()) {
      attempts++
      db.prepare('INSERT OR IGNORE INTO applied VALUES (?)').run(row.msg)
      if (!loseAck) db.prepare('DELETE FROM outbox WHERE msg=?').run(row.msg)
    }
  }
  deliver(true)
  assert.equal(count(db, 'outbox'), 1)
  deliver(false)
  assert.equal(attempts, 2)
  assert.equal(count(db, 'applied'), 1)
  assert.equal(count(db, 'outbox'), 0)
  console.log('P15 atomic outbox rollback / lost acknowledgement / two attempts / one local effect')
  db.close()
}

function skills(root, cli) {
  const source = join(root, 'vendor/skills/demo')
  const clean = join(root, '新目录 A')
  const preload = join(root, 'deny-net.cjs')
  mkdirSync(source, { recursive: true })
  mkdirSync(clean)
  writeFileSync(join(source, 'SKILL.md'), '---\nname: demo\ndescription: demo fixture\n---\nRead guide.md\n')
  writeFileSync(join(source, 'guide.md'), 'example')
  writeFileSync(
    preload,
    `function deny() {
    require('node:fs').writeFileSync(require('node:path').join(__dirname,'attempt'), 'network')
    throw Error('no network')
  }
  global.fetch = deny
  require('node:net').Socket.prototype.connect = deny`,
  )
  const run = (cwd, args) =>
    spawnSync(
      process.execPath,
      ['--require', preload, cli, ...args, '--agent', 'universal', '--no-config', '--no-telemetry'],
      {
        cwd,
        timeout: 15000,
        encoding: 'utf8',
        env: { CI: '1', PATH: dirname(process.execPath) },
      },
    )
  const add = run(root, ['add', './vendor/skills', '--skill', 'demo', '--copy', '--yes'])
  assert.equal(add.status, 0, add.stdout + add.stderr)
  const lock = readFileSync(join(root, 'skills-lock.json'), 'utf8')
  assert.equal(JSON.parse(lock).skills.demo.source, './vendor/skills')
  cpSync(join(root, 'vendor'), join(clean, 'vendor'), { recursive: true })
  writeFileSync(join(clean, 'skills-lock.json'), lock)
  const frozen = () => run(clean, ['install', '--frozen-lockfile'])
  const restored = frozen()
  assert.equal(restored.status, 0, restored.stderr)
  const guide = join(clean, '.agents/skills/demo/guide.md')
  assert.equal(readFileSync(guide, 'utf8'), 'example')
  assert.equal(frozen().status, 0)
  writeFileSync(guide, 'local edit')
  assert.equal(frozen().status, 0)
  const drift = readFileSync(guide, 'utf8')
  assert.equal(readFileSync(join(clean, 'skills-lock.json'), 'utf8'), lock)
  assert.equal(existsSync(join(root, 'attempt')), false)
  assert.equal(drift, 'example')
  console.log('P11 local frozen restore OK / changed installed file after restore:', JSON.stringify(drift))
}

// Kill the coordinator after the two dispatch records commit. Its next
// scheduling decision must disappear. The workers are represented by rows.
function stopCoordinator() {
  const db = openDb(target)
  db.exec(`
    CREATE TABLE jobs(ticket TEXT PRIMARY KEY, owner TEXT, state TEXT, candidate TEXT);
    CREATE TABLE inputs(id TEXT PRIMARY KEY, status TEXT);
    CREATE TABLE notices(recipient TEXT, event TEXT, PRIMARY KEY(recipient,event));
    BEGIN IMMEDIATE;
    INSERT INTO jobs VALUES ('01','W1','claimed',NULL),('02','W2','running',NULL);
    COMMIT;
    BEGIN IMMEDIATE;
    INSERT INTO jobs VALUES ('03','W3','running',NULL);
  `)
  process.kill(process.pid, 'SIGKILL')
}

function verifyInputCoverage(root) {
  for (const source of ['host', 'worker', 'neither']) {
    const file = join(root, source + '.db')
    const child = spawnSync(process.execPath, ['--no-warnings', script, 'stop-coordinator', file], {
      timeout: 10000,
    })
    assert.equal(child.signal, 'SIGKILL')
    writeFileSync(file + '.candidate', 'C1')
    writeFileSync(file + '.private', 'The two importers should share validation')
    const host = openDb(file)
    // An observable input is not yet a decision. No NLP is simulated here.
    if (source === 'host') host.exec("INSERT INTO inputs VALUES ('I1','unclassified')")
    if (source === 'worker') host.exec("INSERT INTO inputs VALUES ('I1','proposed')")
    host.close()
    const db = openDb(file)
    for (let pass = 0; pass < 2; pass++) {
      transaction(db, () => {
        db.prepare("UPDATE jobs SET candidate=?,state='uncertain' WHERE ticket='01' AND state='claimed'")
          .run(readFileSync(file + '.candidate', 'utf8'))
        db.exec(`
          INSERT OR IGNORE INTO notices
          SELECT CASE status WHEN 'proposed' THEN 'coordinator' ELSE 'W1' END,id FROM inputs;
        `)
      })
    }
    assert.equal(count(db, 'jobs'), 2)
    assert.equal(count(db, "jobs WHERE ticket='01' AND state='uncertain' AND candidate='C1'"), 1)
    assert.equal(count(db, "jobs WHERE owner='W2' AND state='running'"), 1)
    const recipients = db.prepare('SELECT recipient FROM notices').all().map(row => row.recipient)
    const expected = { host: ['W1'], worker: ['coordinator'], neither: [] }
    assert.deepEqual(recipients, expected[source])
    console.log('P17', source, 'notification:', recipients[0] ?? 'none')
    db.close()
  }
}

if (mode === 'stop-coordinator') stopCoordinator()
else if (mode === 'crash') crash()
else if (mode === 'contend') contend()
else {
  const root = mkdtempSync(join(tmpdir(), 'runtime-audit-'))
  try {
    console.log('Node', process.version, 'SQLite', process.versions.sqlite, process.platform, process.arch)
    await race(root)
    verifyCrashes(root)
    messages(root)
    if (mode === '--skills') skills(root, resolve(target))
    dependencyAndAccess(root)
    verifyInputCoverage(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}
