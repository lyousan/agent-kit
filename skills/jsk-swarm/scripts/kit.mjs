import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, digest } from './project.mjs'
import { skillVersion } from '../locate.mjs'
import { projectRoles, rulesAt } from './rules.mjs'

export const kit = fileURLToPath(new URL('../../..', import.meta.url))
export const cliVersion = '0.3.2'
const scripts = [
  'kit.mjs', 'runtime.mjs', 'project.mjs', 'frontier.mjs', 'claims.mjs', 'dispatch.mjs',
  'coordination.mjs', 'handoff.mjs', 'insighter.mjs', 'orca.mjs', 'worker.mjs', 'github.mjs',
  'store.mjs', 'recovery.mjs', 'checkpoint.mjs', 'comment.mjs', 'github-comment.mjs',
  'rules.mjs', 'setup.mjs', 'wave.mjs', 'candidate.mjs', 'findings.mjs', 'review.mjs',
  'pr.mjs', 'publication.mjs', 'spec.mjs', 'session.mjs', 'orca-handoff.mjs',
  'preview.mjs', 'install.mjs', 'skill-files.mjs', 'catalog.mjs', 'matt.json', 'hooks.mjs',
].map(name => 'skills/jsk-swarm/scripts/' + name)
const companionNames = ['jsk-review', 'jsk-spec', 'jsk-pr']
export const entries = ['jsk-swarm', 'jsk-setup', ...companionNames]
const companions = companionNames.map(name => 'skills/' + name + '/SKILL.md')
const distribution = ['package.json', 'package-lock.json', 'bin/jsk.mjs']
const roleFile = type => 'references/roles/' + type + '.md'
const roleFiles = projectRoles.filter(type => type !== 'reviewer').map(roleFile)
export const swarmFiles = ['references/commands.md', 'jsk.mjs', 'locate.mjs', ...roleFiles]
const core = [
  ...scripts, 'skills/jsk-swarm/SKILL.md', ...swarmFiles.map(file => 'skills/jsk-swarm/' + file)
]

export const files = [...distribution, ...core, ...companions]

export function roleGuide(name, documents) {
  const type = name.toLowerCase()
  const skill = type === 'reviewer' ? 'jsk-review/SKILL.md' : 'jsk-swarm/' + roleFile(type)
  const project = documents.filter(doc => doc.type === type).map(doc => doc.path)
  return {name, skill, project}
}

export function showGuide(guide) {
  const path = join(kit, 'skills', guide.skill)
  return ['角色 ' + guide.name, existsSync(path) ? path : '请核对缺失的 ' + path, ...guide.project].join(' · ')
}

export function checkVersions() {
  const mismatches = []
  for (const name of entries) {
    const path = join(kit, 'skills', name, 'SKILL.md')
    if (!existsSync(path) && name !== 'jsk-swarm') continue
    const required = existsSync(path) && skillVersion(readFileSync(path, 'utf8'))
    if (required !== cliVersion) mismatches.push({name, path, required})
  }
  check(!mismatches.length, 'CLI_VERSION', '请用 doctor --offline 核对版本，保留修改后按原来源续装或按锁恢复',
    {actual: cliVersion, mismatches})
}

export function materials(project, rules = rulesAt(project.root)) {
  // A skills add installation may contain only jsk-swarm.
  const fullKit = existsSync(join(kit, 'bin/jsk.mjs'))
  const selected = fullKit ? files
    : [...core, ...companions.filter(name => existsSync(join(kit, name)))]
  const versions = {}
  for (const name of selected) {
    const path = join(kit, name)
    check(existsSync(path), 'MATERIAL_MISMATCH', '缺少必读材料 ' + path)
    // Each worktree restores its own copy. Compare the same files by content.
    versions[fullKit ? path : name] = digest(readFileSync(path))
  }
  for (const doc of rules.documents) {
    if (doc.hash) versions[join(project.root, doc.path)] = doc.hash
  }
  return versions
}
