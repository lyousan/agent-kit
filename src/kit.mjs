import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { check, digest } from './project.mjs'
import { rulesAt } from './rules.mjs'

export const kit = fileURLToPath(new URL('..', import.meta.url))
export const files = [
  'package.json', 'package-lock.json', 'bin/jsk.mjs', 'src/kit.mjs', 'src/runtime.mjs',
  'src/project.mjs', 'src/frontier.mjs', 'src/claims.mjs', 'src/dispatch.mjs', 'src/coordination.mjs', 'src/handoff.mjs', 'src/insighter.mjs', 'src/orca.mjs', 'src/worker.mjs', 'src/github.mjs', 'src/store.mjs', 'src/recovery.mjs',
  'src/checkpoint.mjs', 'src/comment.mjs', 'src/github-comment.mjs', 'src/rules.mjs', 'src/setup.mjs', 'src/wave.mjs',
  'src/candidate.mjs', 'src/findings.mjs', 'src/review.mjs', 'skills/jsk-review/SKILL.md',
  'src/pr.mjs', 'skills/jsk-pr/SKILL.md',
  'src/publication.mjs', 'src/spec.mjs', 'skills/jsk-spec/SKILL.md',
  'src/session.mjs', 'src/orca-handoff.mjs',
  'src/preview.mjs', 'src/install.mjs', 'src/skill-files.mjs', 'src/catalog.mjs', 'src/matt.json',
  'skills/jsk-swarm/SKILL.md', 'skills/jsk-swarm/jsk.mjs',
  'skills/jsk-swarm/references/commands.md', 'skills/jsk-swarm/locate.mjs'
]

export function materials(project, rules = rulesAt(project.root)) {
  const paths = files.map(name => join(kit, name))
  const versions = {}
  for (const path of paths) {
    check(existsSync(path), 'MATERIAL_MISMATCH', '缺少必读材料 ' + path)
    versions[path] = digest(readFileSync(path))
  }
  for (const doc of rules.documents) {
    if (doc.hash) versions[join(project.root, doc.path)] = doc.hash
  }
  return versions
}
