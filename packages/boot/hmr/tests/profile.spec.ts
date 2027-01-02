/** Profile watches share HMR's queue and readiness barrier without waiting for package installation. */
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import Timer from '@deepseek-ai/cordis-plugin-timer'
import { boot, initProfile, readProfileManifest, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { FSWatcher } from 'chokidar'
import { expect, it, onTestFinished, vi } from 'vitest'
import Hmr from '../src/index.ts'

const watchers = vi.hoisted(() => [] as FSWatcher[])
vi.mock('chokidar', async (original) => {
  const native = await original<typeof import('chokidar')>()
  return { ...native, watch: () => {
    const watcher = new native.FSWatcher()
    watchers.push(watcher)
    queueMicrotask(() => watcher.emit('ready'))
    return watcher
  } }
})

/** An overlay file's content, or the empty home patch named directly or through a linked directory. */
type Overlay = string | { home: 'path' | 'link' }

/** Write each overlay beside the home patch. */
async function fixture(beforeWatch?: (profile: ProfileContext) => void, overlays: readonly Overlay[] = []) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'hmr-profile-')))
  const dir = join(home, 'profiles', 'test')
  initProfile(dir, [])
  writeFileSync(join(dir, 'cordis.yml'), '[]\n')
  const homePatch = join(home, 'cordis.patch.yml')
  const overlayPaths = overlays.map((overlay, index) => {
    if (typeof overlay === 'string') {
      const path = join(home, `overlay-${index}.yml`)
      writeFileSync(path, overlay)
      return path
    }
    writeFileSync(homePatch, '[]\n')
    if (overlay.home === 'path') return homePatch
    // A directory junction aliases the home patch on every platform without file-symlink privileges.
    const alias = join(home, `alias-${index}`)
    symlinkSync(home, alias, 'junction')
    return join(alias, 'cordis.patch.yml')
  })
  const profile: ProfileContext = {
    name: 'test', dir, patchPath: join(dir, 'cordis.patch.yml'), home, cwd: home,
    installAnchor: join(home, 'package.json'), startedBundles: [], overlayPaths, telemetryDisabledEnv: undefined,
  }
  const rows = [{ insert: [
    { id: 'timer', name: 'cordis:timer' },
    { id: 'hmr', name: 'cordis:hmr', config: { root: [] } },
    { id: 'probe', name: 'cordis:probe', config: { value: 'initial' } },
  ] }]
  writeFileSync(profile.patchPath, JSON.stringify(rows))
  let commit: (() => void) | undefined
  const trace: string[] = []
  const start = watchers.length
  const ctx = await boot('test', join(dir, 'cordis.yml'), readProfilePatches('test', profile), (host) => {
    beforeWatch?.(profile)
    host.provide('profileContext', profile)
    host.provide('profileTrace', trace)
    host.provide('appReady', { onReady(listener) { commit = listener; return () => { commit = undefined } } })
    host.loader.builtins.timer = Timer
    host.loader.builtins.hmr = Hmr
    host.loader.builtins.probe = { apply(ctx: Context, config: { value: string }) { ctx.provide('profileProbe', config.value) } }
  })
  onTestFinished(async () => { await ctx.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  // Profile, home, and overlay patch watches precede the manifest watch; the lockfile watcher follows it.
  const configWatches = watchers.slice(start, start + 3 + overlayPaths.length)
  const lockfileWatcher = watchers[start + 3 + overlayPaths.length]
  const lockfilePath = join(dir, 'pnpm-lock.yaml')
  const emit = (index: number, filename: string) => { configWatches[index]!.emit('change', filename) }
  const emitLockfile = () => { lockfileWatcher!.emit('change', lockfilePath) }
  const drain = () => ctx.hmr.runExclusive(async () => {})
  return { ctx, profile, dir, home, trace, lockfilePath, emit, emitLockfile, drain, commit: () => commit?.() }
}

it('waits for application readiness and applies profile, home and manifest changes', async () => {
  const f = await fixture()
  const patches = [{ insert: [
    { id: 'timer', name: 'cordis:timer' }, { id: 'hmr', name: 'cordis:hmr', config: { root: [] } },
    { id: 'probe', name: 'cordis:probe', config: { value: 'edited' } },
  ] }]
  writeFileSync(f.profile.patchPath, JSON.stringify(patches))
  f.emit(0, f.profile.patchPath)
  let completed = false
  const drained = f.drain().then(() => { completed = true })
  await Promise.resolve(undefined)
  expect(completed).toBe(false)
  expect(f.ctx.get('profileProbe')).toBe('initial')
  f.commit()
  await drained
  expect(f.ctx.get('profileProbe')).toBe('edited')
  const homePatch = join(f.home, 'cordis.patch.yml')
  writeFileSync(homePatch, '- id: probe\n  config: { value: home }\n')
  f.emit(1, homePatch)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('home')
  rmSync(homePatch)
  const manifest = join(f.dir, 'package.json')
  f.emit(1, homePatch)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('edited')
  f.emit(2, manifest)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('edited')
})

it('applies configuration while a CLI operation holds the package writer lock', async () => {
  const f = await fixture()
  f.commit()
  await withFileLock(join(f.dir, 'package.json'), async () => {
    const original = readFileSync(f.profile.patchPath, 'utf8')
    writeFileSync(f.profile.patchPath, original.replace('initial', 'during-install'))
    f.emit(0, f.profile.patchPath)
    await f.drain()
    expect(f.ctx.get('profileProbe')).toBe('during-install')
  })
})

it('reconciles dependency-only manifest and lockfile changes and reloads a changed bundle list', async () => {
  const f = await fixture()
  f.commit()
  const include = [...f.ctx.loader.entries()].find(entry => entry.id === 'include')!
  const update = vi.spyOn(include, 'update')
  onTestFinished(() => { update.mockRestore() })
  const manifestPath = join(f.dir, 'package.json')
  const manifest = readProfileManifest('test', f.dir)
  manifest.dependencies = { added: '1.0.0' }
  delete manifest.dsh!.profile!.bundles
  writeFileSync(manifestPath, JSON.stringify(manifest))
  f.emit(2, manifestPath)
  await f.drain()
  expect(update).toHaveBeenCalledTimes(1)
  writeFileSync(f.lockfilePath, 'lockfileVersion: 9\n')
  f.emitLockfile()
  await f.drain()
  expect(update).toHaveBeenCalledTimes(2)
  update.mockClear()
  const packageDir = join(f.dir, 'node_modules', 'added')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ name: 'added', dsh: { bundle: { patch: './cordis.patch.yml' } } }))
  writeFileSync(join(packageDir, 'cordis.patch.yml'), '- insert:\n    - id: bundled\n      name: cordis:probe\n      disabled: true\n')
  manifest.dsh!.profile!.bundles = ['added']
  writeFileSync(manifestPath, JSON.stringify(manifest))
  f.emit(2, manifestPath)
  await f.drain()
  expect(update).toHaveBeenCalledOnce()
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(update).toHaveBeenCalledOnce()
  expect([...f.ctx.loader.entries()].some(entry => entry.id === 'include:bundled')).toBe(true)
})

it('restarts a package plugin when its manifest changes after an external dependency update', async () => {
  const f = await fixture()
  f.commit()
  const packageDir = join(f.dir, 'node_modules', 'local-pkg')
  mkdirSync(packageDir, { recursive: true })
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
    name: 'local-pkg', type: 'module', imports: { '#value': './v1.mjs' },
  }))
  writeFileSync(join(packageDir, 'v1.mjs'), "export const value = 'v1'\n")
  writeFileSync(join(packageDir, 'index.mjs'), [
    "import { value } from '#value'",
    'export function apply(ctx) {',
    "  ctx.get('profileTrace').push('start:' + value)",
    "  ctx.effect(() => () => { ctx.get('profileTrace').push('stop:' + value) })",
    "  ctx.provide('localProbe', value)",
    '}',
    '',
  ].join('\n'))
  const patch = JSON.parse(readFileSync(f.profile.patchPath, 'utf8')) as { insert: { id: string; name: string }[] }[]
  patch[0]!.insert.push({ id: 'local', name: './node_modules/local-pkg/index.mjs' })
  writeFileSync(f.profile.patchPath, JSON.stringify(patch))
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(f.ctx.get('localProbe')).toBe('v1')
  expect(f.trace).toEqual(['start:v1'])

  const manifestPath = join(f.dir, 'package.json')
  const manifest = readProfileManifest('test', f.dir)
  // A configuration-only manifest edit invalidates Node's manifest cache without restarting the plugin.
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
    name: 'local-pkg', type: 'module', imports: { '#value': './v1.mjs' }, description: 'configuration only',
  }))
  manifest.dependencies = { 'local-pkg': '1.0.1' }
  writeFileSync(manifestPath, JSON.stringify(manifest))
  f.emit(2, manifestPath)
  await f.drain()
  expect(f.ctx.get('localProbe')).toBe('v1')
  expect(f.trace).toEqual(['start:v1'])

  // A resolver-field manifest change arrives with the profile dependency update.
  writeFileSync(join(packageDir, 'v2.mjs'), "export const value = 'v2'\n")
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({
    name: 'local-pkg', type: 'module', imports: { '#value': './v2.mjs' }, description: 'updated manifest payload',
  }))
  manifest.dependencies = { 'local-pkg': '2.0.0' }
  writeFileSync(manifestPath, JSON.stringify(manifest))
  f.emit(2, manifestPath)
  await f.drain()
  expect(f.ctx.get('localProbe')).toBe('v2')
  expect(f.trace).toEqual(['start:v1', 'stop:v1', 'start:v2'])

  // A lockfile-only trigger picks up a changed loaded module without a manifest change.
  writeFileSync(join(packageDir, 'v2.mjs'), "export const value = 'v2-updated-longer'\n")
  writeFileSync(f.lockfilePath, 'lockfileVersion: 9\nimporters: {}\n')
  f.emitLockfile()
  await f.drain()
  expect(f.ctx.get('localProbe')).toBe('v2-updated-longer')
  expect(f.trace).toEqual(['start:v1', 'stop:v1', 'start:v2', 'stop:v2', 'start:v2-updated-longer'])
})

it('reloads a linked package rebuild without a profile manifest change', async () => {
  const f = await fixture()
  f.commit()
  const linkedTarget = join(f.home, 'linked-pkg')
  mkdirSync(join(linkedTarget, 'lib'), { recursive: true })
  writeFileSync(join(linkedTarget, 'package.json'), JSON.stringify({
    name: 'linked-pkg', type: 'module', exports: './index.mjs',
  }))
  writeFileSync(join(linkedTarget, 'lib', 'value.mjs'), "export const value = 'linked-v1'\n")
  writeFileSync(join(linkedTarget, 'index.mjs'), "import { value } from './lib/value.mjs'\nexport function apply(ctx) { ctx.provide('linkedProbe', value) }\n")
  mkdirSync(join(f.dir, 'node_modules'), { recursive: true })
  symlinkSync(linkedTarget, join(f.dir, 'node_modules', 'linked-pkg'), process.platform === 'win32' ? 'junction' : 'dir')
  const patch = JSON.parse(readFileSync(f.profile.patchPath, 'utf8')) as { insert: { id: string; name: string }[] }[]
  patch[0]!.insert.push({ id: 'linked', name: 'linked-pkg' })
  writeFileSync(f.profile.patchPath, JSON.stringify(patch))
  const beforeLinkedWatch = watchers.length
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(f.ctx.get('linkedProbe')).toBe('linked-v1')
  expect(watchers.length).toBe(beforeLinkedWatch + 1)
  const linkedWatcher = watchers.at(-1)!
  writeFileSync(join(linkedTarget, 'lib', 'value.mjs'), "export const value = 'linked-v2-rebuilt'\n")
  await f.ctx.hmr.runExclusive(async () => { linkedWatcher.emit('change', 'lib/value.mjs') })
  await vi.waitFor(() => { expect(f.ctx.get('linkedProbe')).toBe('linked-v2-rebuilt') }, { timeout: 2000, interval: 25 })
  await f.drain()
  expect(f.ctx.get('linkedProbe')).toBe('linked-v2-rebuilt')
})

it('restarts a profile-local plugin when the profile manifest resolver fields change', async () => {
  const f = await fixture()
  f.commit()
  writeFileSync(join(f.dir, 'v1.mjs'), "export const value = 'profile-v1'\n")
  writeFileSync(join(f.dir, 'v2.mjs'), "export const value = 'profile-v2'\n")
  writeFileSync(join(f.dir, 'local.mjs'), [
    "import { value } from '#local'",
    'export function apply(ctx) {',
    "  ctx.get('profileTrace').push('start:' + value)",
    "  ctx.effect(() => () => { ctx.get('profileTrace').push('stop:' + value) })",
    "  ctx.provide('profileLocalProbe', value)",
    '}',
    '',
  ].join('\n'))
  const manifestPath = join(f.dir, 'package.json')
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>
  manifest.imports = { '#local': './v1.mjs' }
  writeFileSync(manifestPath, JSON.stringify(manifest))
  const patch = JSON.parse(readFileSync(f.profile.patchPath, 'utf8')) as { insert: { id: string; name: string }[] }[]
  patch[0]!.insert.push({ id: 'local', name: './local.mjs' })
  writeFileSync(f.profile.patchPath, JSON.stringify(patch))
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(f.ctx.get('profileLocalProbe')).toBe('profile-v1')
  expect(f.trace).toEqual(['start:profile-v1'])

  manifest.imports = { '#local': './v2.mjs' }
  writeFileSync(manifestPath, JSON.stringify(manifest))
  f.emit(2, manifestPath)
  await f.drain()
  expect(f.ctx.get('profileLocalProbe')).toBe('profile-v2')
  expect(f.trace).toEqual(['start:profile-v1', 'stop:profile-v1', 'start:profile-v2'])
})

it('cancels queued reloads when the application exits before readiness', async () => {
  const f = await fixture()
  f.emit(0, f.profile.patchPath)
  await f.ctx.fiber.dispose()
  f.commit()
  expect(f.ctx.get('hmr')).toBeUndefined()
})

it('reports unreadable inputs and recovers after the file is corrected', async () => {
  const f = await fixture()
  f.commit()
  const warn = vi.spyOn(f.ctx.logger, 'warn').mockImplementation(() => {})
  onTestFinished(() => { warn.mockRestore() })
  const original = readFileSync(f.profile.patchPath, 'utf8')
  rmSync(f.profile.patchPath)
  mkdirSync(f.profile.patchPath)
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(warn).toHaveBeenCalled()
  rmSync(f.profile.patchPath, { recursive: true })
  writeFileSync(f.profile.patchPath, original)
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(readFileSync(f.profile.patchPath, 'utf8')).toBe(original)
})

it('rejects a profile launcher that omits application readiness', async () => {
  const ctx = new Context()
  ctx.baseUrl = pathToFileURL(process.cwd() + '/').href
  onTestFinished(() => ctx.fiber.dispose())
  await ctx.plugin(Loader)
  await ctx.plugin(Timer)
  ctx.provide('profileContext', {} as ProfileContext)
  await expect(ctx.plugin(Hmr, { root: [], ignored: [], debounce: 0 })).rejects.toThrow('Profile HMR requires application readiness')
})

it('cancels a queued module notification when startup is interrupted', async () => {
  const f = await fixture()
  const queued = Promise.withResolvers<undefined>()
  const hmr = f.ctx.hmr
  const run = hmr.runExclusive.bind(hmr)
  vi.spyOn(hmr, 'runExclusive').mockImplementation((operation) => { queued.resolve(undefined); return run(operation) })
  watchers.at(-1)!.emit('change', 'pending.mjs')
  await queued.promise
  await f.ctx.fiber.dispose()
  expect(f.ctx.get('hmr')).toBeUndefined()
})

it('logs unchanged inactive entries while applying an unrelated file edit', async () => {
  const f = await fixture()
  f.commit()
  const warn = vi.spyOn(f.ctx.logger, 'warn').mockImplementation(() => {})
  onTestFinished(() => { warn.mockRestore() })
  const initial = readFileSync(f.profile.patchPath, 'utf8')
  const rows = JSON.parse(initial) as { insert: { id: string; name: string }[] }[]
  rows[0]!.insert.push({ id: 'missing', name: './missing.mjs' })
  writeFileSync(f.profile.patchPath, JSON.stringify(rows))
  f.emit(0, f.profile.patchPath)
  await f.drain()
  warn.mockClear()
  writeFileSync(f.profile.patchPath, JSON.stringify(rows).replace('initial', 'edited'))
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('edited')
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('missing ('))
})

it('applies a patch edited after boot parsing but before watcher registration', async () => {
  const f = await fixture((profile) => {
    const original = readFileSync(profile.patchPath, 'utf8')
    writeFileSync(profile.patchPath, original.replace('initial', 'edited-during-boot'))
  })
  expect(f.ctx.get('profileProbe')).toBe('initial')
  f.commit()
  f.emit(0, f.profile.patchPath)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('edited-during-boot')
})

it('applies edited --patch overlays above profile and home patches in argv order', async () => {
  const f = await fixture(undefined, ['- id: probe\n  config: { value: first }\n', '[]\n'])
  f.commit()
  expect(f.ctx.get('profileProbe')).toBe('first')
  const [first, second] = f.profile.overlayPaths
  writeFileSync(second!, '- id: probe\n  config: { value: second }\n')
  f.emit(3, second!)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('second')
  writeFileSync(join(f.home, 'cordis.patch.yml'), '- id: probe\n  config: { value: home }\n')
  writeFileSync(second!, '[]\n')
  f.emit(1, join(f.home, 'cordis.patch.yml'))
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('first')
  writeFileSync(first!, '[]\n')
  f.emit(2, first!)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('home')
})

it('keeps the running configuration when an overlay file disappears and recovers when it returns', async () => {
  const f = await fixture(undefined, ['- id: probe\n  config: { value: overlay }\n'])
  f.commit()
  const warn = vi.spyOn(f.ctx.logger, 'warn').mockImplementation(() => {})
  onTestFinished(() => { warn.mockRestore() })
  const [overlay] = f.profile.overlayPaths
  rmSync(overlay!)
  f.emit(2, overlay!)
  await f.drain()
  expect(warn.mock.calls.some(([reason]) => reason instanceof Error && reason.message.includes(`failed to read overlay ${overlay}`))).toBe(true)
  expect(f.ctx.get('profileProbe')).toBe('overlay')
  writeFileSync(overlay!, '- id: probe\n  config: { value: restored }\n')
  f.emit(2, overlay!)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('restored')
})

it('watches a home patch also named by repeated or linked-directory overlays once', async () => {
  const f = await fixture(undefined, [{ home: 'path' }, { home: 'path' }, { home: 'link' }])
  f.commit()
  const homePatch = join(f.home, 'cordis.patch.yml')
  writeFileSync(homePatch, '- id: probe\n  config: { value: home }\n')
  f.emit(1, homePatch)
  await f.drain()
  expect(f.ctx.get('profileProbe')).toBe('home')
})
