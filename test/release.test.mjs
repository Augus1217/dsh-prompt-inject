/**
 * Release-shape checks that need no build: the files people read must agree on
 * this package's version. `scripts/build-dist.mjs` checks the same thing again
 * against the packed archives, so a stale README tgz name fails both `npm test`
 * and the build.
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { eq, isMain, ok, suite } from './harness.mjs'

const { test, run } = suite('release')

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = name => readFileSync(join(root, name), 'utf8')
const pkg = JSON.parse(read('package.json'))

test('package.json carries a plain semver version', () => {
  eq(pkg.name, 'dsh-prompt-inject')
  ok(/^\d+\.\d+\.\d+$/.test(pkg.version), 'version is plain semver: ' + pkg.version)
})

test('README and DIST-README only quote this version\'s tgz', () => {
  const expected = pkg.name + '-' + pkg.version + '.tgz'
  const quoted = new RegExp(pkg.name + '-\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z.]+)?\\.tgz', 'g')
  for (const name of ['README.md', 'DIST-README.md']) {
    const found = [...new Set(read(name).match(quoted) ?? [])]
    ok(found.length > 0, name + ' names the archive at least once')
    for (const file of found) eq(file, expected, name + ' quotes a stale archive')
  }
})

test('DIST-README names the version and the CHANGELOG has a heading for it', () => {
  ok(read('DIST-README.md').includes(pkg.name + ' ' + pkg.version), 'DIST-README title carries ' + pkg.version)
  const headings = read('CHANGELOG.md').split('\n').filter(line => line.startsWith('## ') && line.includes(pkg.version))
  ok(headings.length > 0, 'CHANGELOG entry for ' + pkg.version)
})

test('the installers no longer default to the desktop profile', () => {
  for (const name of ['install.sh', 'uninstall.sh']) {
    const text = read(name)
    ok(!/\$\{DSH_PROFILE:-desktop/.test(text), name + ' must not default DSH_PROFILE to desktop')
    ok(!/^DSH_PROFILE=desktop\s*$/m.test(text.split('\n').slice(0, 12).join('\n')), name + ' must not assign desktop before the profile check')
    ok(/\[ -z "\$\{DSH_PROFILE:-\}" \]/.test(text), name + ' only picks a profile when none was given')
    ok(/DSH_PROFILE=web\b/.test(text), name + ' prefers web when both profiles exist')
  }
  for (const name of ['install.ps1', 'uninstall.ps1']) {
    const text = read(name)
    ok(!/\[string\]\$Profile\s*=\s*['"]desktop['"]/i.test(text), name + ' must not declare desktop as its default')
    ok(/\$Profile\s*=\s*\$\(if\s*\(\s*\$env:DSH_PROFILE\s*\)/.test(text), name + ' reads $env:DSH_PROFILE before picking one')
    ok(/elseif\s*\(\s*\$hasWeb\s*\)\s*\{\s*\$Profile\s*=\s*'web'\s*\}/.test(text), name + ' prefers web when both profiles exist')
  }
})

export async function main() {
  await run()
}

if (isMain(import.meta.url)) await main()
