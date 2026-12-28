import { copyFileSync, cpSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { files, kit } from '../skills/jsk-swarm/scripts/kit.mjs'
import { check, digest } from '../skills/jsk-swarm/scripts/project.mjs'
import { discover, folderSnapshot, inside } from '../skills/jsk-swarm/scripts/skill-files.mjs'

check([3, 4].includes(process.argv.length), 'USAGE', 'node scripts/pin.mjs <新目录> [已选技能集合目录]')
const target = resolve(process.argv[2])
const collection = process.argv[3] && realpathSync(process.argv[3])
mkdirSync(dirname(target), { recursive: true })
mkdirSync(target)
try {
  const manifest = {}
  if (collection) {
    check(!inside(collection, realpathSync(target)), 'SOURCE_OVERLAP', collection)
    check(discover(collection).length, 'EMPTY_SOURCE', collection)
    const destination = join(target, 'vendor/skills')
    cpSync(collection, destination, {recursive: true, filter(path) {
      check(!lstatSync(path).isSymbolicLink(), 'UNSAFE_LINK', path)
      return !path.endsWith('/.git')
    }})
    const snapshot = folderSnapshot(collection)
    check(snapshot.computedHash === folderSnapshot(destination).computedHash, 'COPY_CHANGED', collection)
    for (const name of snapshot.files) manifest['vendor/skills/' + name] = digest(readFileSync(join(destination, name)))
  }
  for (const file of [...files, 'LICENSE', 'skills/jsk-setup/SKILL.md', 'skills/jsk-setup/agents/openai.yaml']) {
    const from = join(kit, file)
    const to = join(target, file)
    mkdirSync(dirname(to), { recursive: true })
    copyFileSync(from, to)
    manifest[file] = digest(readFileSync(from))
    check(digest(readFileSync(to)) === manifest[file], 'COPY_CHANGED', file)
  }
  const {packages} = JSON.parse(readFileSync(join(target, 'package-lock.json')))
  for (const [path, entry] of Object.entries(packages)) {
    if (!path) continue
    const source = join(kit, path)
    check(JSON.parse(readFileSync(join(source, 'package.json'))).version === entry.version, 'PACKAGE_VERSION', path)
    cpSync(source, join(target, path), {recursive: true})
  }
  console.log(JSON.stringify({target, digest: digest(JSON.stringify(manifest))}))
} catch (error) {
  rmSync(target, { recursive: true, force: true })
  throw error
}
