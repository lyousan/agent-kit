import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, digest } from './project.mjs'
import { rulesAt } from './rules.mjs'

export const kit = fileURLToPath(new URL('../../..', import.meta.url))
export const cliVersion = '0.3.0-rc.3'
const scripts = [
  'kit.mjs', 'runtime.mjs', 'project.mjs', 'frontier.mjs', 'claims.mjs', 'dispatch.mjs',
  'coordination.mjs', 'handoff.mjs', 'insighter.mjs', 'orca.mjs', 'worker.mjs', 'github.mjs',
  'store.mjs', 'recovery.mjs', 'checkpoint.mjs', 'comment.mjs', 'github-comment.mjs',
  'rules.mjs', 'setup.mjs', 'wave.mjs', 'candidate.mjs', 'findings.mjs', 'review.mjs',
  'pr.mjs', 'publication.mjs', 'spec.mjs', 'session.mjs', 'orca-handoff.mjs',
  'preview.mjs', 'install.mjs', 'skill-files.mjs', 'catalog.mjs', 'matt.json', 'hooks.mjs',
].map(name => 'skills/jsk-swarm/scripts/' + name)
const companions = ['jsk-review', 'jsk-spec', 'jsk-pr'].map(name => 'skills/' + name + '/SKILL.md')
const distribution = ['package.json', 'package-lock.json', 'bin/jsk.mjs']
const core = [
  ...scripts, 'skills/jsk-swarm/SKILL.md', 'skills/jsk-swarm/jsk.mjs',
  'skills/jsk-swarm/references/commands.md', 'skills/jsk-swarm/locate.mjs'
]

export const files = [...distribution, ...core, ...companions]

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
