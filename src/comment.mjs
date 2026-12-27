import { randomUUID } from 'node:crypto'
import { closeSync, fchmodSync, fsyncSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { check, digest } from './project.mjs'
import { loadTasks } from './frontier.mjs'

function readTarget(project, target) {
  const path = join(project.root, target)
  check(realpathSync(path) === path, 'TARGET_CHANGED', '请核对原票路径 ' + target)
  const file = statSync(path)
  check(file.isFile() && file.nlink === 1, 'TARGET_CHANGED', '请核对原票和链接 ' + target)
  const bytes = readFileSync(path)
  const text = bytes.toString('utf8')
  check(Buffer.from(text).equals(bytes), 'INVALID_MARKDOWN', '请核对 UTF-8 编码')
  return {path, text, mode: file.mode & 0o777, hash: digest(bytes)}
}

// Locate the end of the one real Comments section, skipping fenced examples.
function section(text) {
  let start
  let end
  let fence
  for (const match of text.matchAll(/^.*$/gm)) {
    const line = match[0]
    const marker = line.match(/^ {0,3}(\x60{3,}|~{3,})/)?.[1]
    if (fence) {
      if (marker?.startsWith(fence)) fence = undefined
      continue
    }
    if (marker) {
      fence = marker
      continue
    }
    if (/^##\s+Comments\s*$/i.test(line)) {
      check(start === undefined, 'AMBIGUOUS_SECTION', '多个 Comments 区块')
      start = match.index
    } else if (start !== undefined && /^#{1,2}\s+/.test(line)) {
      end ??= match.index
    }
  }
  check(!fence || end !== undefined, 'AMBIGUOUS_SECTION', '未闭合的代码区块')
  return {start, end: end ?? text.length}
}

function render(text, id, message) {
  const {start, end} = section(text)
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const prefix = text.slice(0, end)
  const separator = prefix.endsWith('\n') ? eol : eol + eol
  const heading = start === undefined ? '## Comments' + eol + eol : ''
  const quoted = message.split(/\r\n?|\n/).map(line => '> ' + line).join(eol)
  const marker = '<!-- jsk:' + id + ' -->'
  const block = marker + eol + quoted + eol + '<!-- /jsk:' + id + ' -->'
  const output = prefix + separator + heading + block + eol + eol + text.slice(end)
  check(output.split(marker).length === 2, 'DUPLICATE_MARKER', marker)
  return {output, block, marker}
}

export function planComment(project, task, id, message) {
  check(!task.github && /\.md$/i.test(task.file), 'LOCAL_ONLY', '仅允许当前本地 Markdown 票')
  const file = readTarget(project, task.file)
  check(file.hash === (task.sourceVersion || task.version), 'TASK_CHANGED', task.file)
  const {output, block, marker} = render(file.text, id, message)
  // Predict the exact graph version so a later read cannot silently adopt changed dependencies.
  const expected = loadTasks(project, task.file, task.only, {expectedBytes: Buffer.from(output)}).task
  return {
    target: task.file, version: task.version, baseline: file.hash, section: 'Comments',
    marker, blockHash: digest(block), expectedHash: digest(output), expectedVersion: expected.version
  }
}

export function observeComment(project, op) {
  try {
    const {text, hash} = readTarget(project, op.target)
    const matches = text.split(op.marker).length - 1
    const found = {hash, matches}
    if (matches > 1) return {...found, state: 'conflict', reason: 'MULTIPLE_MATCHES'}
    if (hash === op.baseline) return {...found, state: 'unchanged'}
    if (!matches) return {...found, state: 'conflict', reason: 'BASELINE_CHANGED'}
    const {start, end} = section(text)
    const offset = text.indexOf(op.marker)
    const close = '<!-- /jsk:' + op.id + ' -->'
    const last = text.indexOf(close, offset)
    if (start === undefined || offset < start || last < offset || last + close.length > end) {
      return {...found, state: 'conflict', reason: 'WRONG_SECTION'}
    }
    const blockHash = digest(text.slice(offset, last + close.length))
    if (blockHash !== op.blockHash || hash !== op.expectedHash) {
      return {...found, blockHash, state: 'conflict', reason: blockHash !== op.blockHash ? 'BLOCK_CHANGED' : 'FILE_CHANGED'}
    }
    return {...found, blockHash, state: 'applied'}
  } catch (error) {
    return {state: 'conflict', reason: error.code || 'READ_FAILED', target: op.target}
  }
}

export function replaceComment(project, op, verify) {
  const file = readTarget(project, op.target)
  check(file.hash === op.baseline, 'TASK_CHANGED', op.target)
  const {output} = render(file.text, op.id, op.message)
  check(digest(output) === op.expectedHash, 'CONTENT_CHANGED', op.target)
  const temporary = join(dirname(file.path), '.jsk-' + randomUUID() + '.tmp')
  const fd = openSync(temporary, 'wx', 0o600)
  try {
    try {
      writeFileSync(fd, output)
      fchmodSync(fd, file.mode)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    verify()
    check(readTarget(project, op.target).hash === op.baseline, 'TASK_CHANGED', op.target)
    renameSync(temporary, file.path)
  } finally {
    rmSync(temporary, {force: true})
  }
}
