// DeepSeek Harness (dsh) plugin manager — host half.
//
// Provides a small HTTP API for the browser half (dsh/client.js) to:
//   - GET  /plugin-manager/list     -> enumerate loader entries (id, name,
//                                      enabled/disabled, managed/core)
//   - POST /plugin-manager/toggle   -> { id, enabled }  hot-toggle one plugin
//   - POST /plugin-manager/reset    -> re-enable everything we had persisted
//
// How toggling works (mirrors dsh-market's theme toggling):
//   - Bundle layers are in-memory; we flip `disabled` on the live loader entry
//     via `entry.update({ disabled })` (no file writes, no restart).
//   - Groups (`@deepseek-ai/cordis-plugin-group`) cannot be disabled directly,
//     so we toggle their child entries instead.
//   - The set of persisted-disabled ids lives in
//     <profile>/.plugin-manager/state.json and is replayed at boot + kept
//     off through a self-healing `internal/plugin` guard (same approach as
//     dsh-market's disabled themes).
//
// Host-side fingerprints: `name`, `inject`, `apply(ctx, config)` — a plain
// Cordis plugin, dependency-free (node builtins only).

import {
  existsSync,
  mkdirSync,
  readFileSync,
  lstatSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, relative, isAbsolute, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fromPanel } from './panel.js'

export const name = 'dsh-plugin-manager'
export const inject = []

/** The in-box bundles that make up the harness itself (never user plugins). */
const INBOX_BUNDLES = new Set([
  '@deepseek-ai/dsh-base',
  '@deepseek-ai/dsh-web-app',
  '@deepseek-ai/dsh-headless',
])

const SELF_ID = 'plugin-manager'
const SEP = ':'

// ---------------------------------------------------------------------------
// profile / state helpers
// ---------------------------------------------------------------------------

function argvProfile() {
  const argv = process.argv
  const flag = argv.indexOf('--profile')
  if (flag !== -1 && flag + 1 < argv.length && !argv[flag + 1].startsWith('-'))
    return argv[flag + 1]
  const inline = argv.find(arg => arg.startsWith('--profile='))
  if (inline) return inline.slice('--profile='.length)
  return argv[2] && !argv[2].startsWith('-') && !/[\\/]/.test(argv[2]) ? argv[2] : undefined
}

function resolveProfileDir(profile) {
  if (typeof profile !== 'string' || !/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,99}$/u.test(profile)
      || profile.endsWith('.') || profile.toLowerCase() === 'node_modules') throw new Error('配置名称无效。')
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  return join(home, 'profiles', profile)
}

function stateFileOf(dir) {
  return join(dir, '.plugin-manager', 'state.json')
}

const validId = id => typeof id === 'string' && /^[\w.-]{1,150}$/.test(id) &&
  !['__proto__', 'prototype', 'constructor'].includes(id)
const safePackage = value => typeof value === 'string' && /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/.test(value)

function checkStorage(dir) {
  const file = stateFileOf(dir)
  for (const path of [dir, dirname(file), file]) {
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink() || (path === file && stat && (!stat.isFile() || stat.size > 262144))) {
      throw new Error('状态文件异常。')
    }
  }
  return file
}

function readPersistedIds(dir, groups = new Map()) {
  const file = checkStorage(dir)
  if (!existsSync(file)) return new Set()
  const parsed = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(parsed?.disabled)) throw new Error('无法读取关闭记录。')
  const ids = new Set(parsed.disabled.filter(validId))
  for (const [id, children] of Object.entries(parsed.skipped ?? {})) {
    if (ids.has(id) && Array.isArray(children)) groups.set(id, children.filter(validId))
  }
  return ids
}

function writePersistedIds(dir, ids, groups) {
  const file = checkStorage(dir)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    const data = { disabled: [...ids].sort() }
    if (groups.size) data.skipped = Object.fromEntries(groups)
    writeFileSync(temp, JSON.stringify(data, null, 2) + '\n',
      { flag: 'wx', flush: true, mode: 0o600 })
    renameSync(temp, file)
  } finally {
    try { unlinkSync(temp) } catch {}
  }
}

// pnpm may link an entire package. Only trust files inside its resolved root.
function withinPackage(dir, file) {
  if (typeof file !== 'string' || isAbsolute(file) || file.includes(':') || file.split(/[\\/]/).includes('..')) return ''
  try {
    const target = realpathSync(join(dir, file))
    const rel = relative(realpathSync(dir), target)
    const info = lstatSync(target)
    if (isAbsolute(rel) || rel.startsWith('..') || !info.isFile() || info.size > 1048576) return ''
    return readFileSafe(target)
  } catch { return '' }
}

/** Read a file, returning '' on any failure (missing / unreadable). */
function readFileSafe(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

/**
 * Collect the entry ids a patch file inserts. Only simple `- id:` rows (the
 * shape dsh's own bundle layers use) are recognized — enough to tell which
 * loader entries belong to a user package. Mirrors dsh-market's parser.
 */
function collectInsertIds(patchText) {
  const ids = new Set()
  let insideInsert = false
  let indent = null
  for (const raw of patchText.split('\n')) {
    const line = raw.replace(/#.*$/, '').trimEnd()
    const trimmed = line.trim()
    if (trimmed === '') continue
    if (/^-\s*insert:\s*$/.test(trimmed)) {
      insideInsert = true
      indent = null
      continue
    }
    if (!insideInsert) continue
    if (line.startsWith(' ') || line.startsWith('\t')) {
      const idMatch = /^(\s+)-\s+id:\s*(['"]?)([\w.-]+)\2\s*$/.exec(line)
      if (idMatch) {
        indent ??= idMatch[1]
        if (idMatch[1] === indent && validId(idMatch[3])) ids.add(idMatch[3])
      }
      continue
    }
    // A non-indented, non-insert line ends the insert block.
    insideInsert = false
  }
  return ids
}

/**
 * Figure out which loader entries are "user plugins" worth managing:
 *   - ids inserted by profile `cordis.patch.yml` (e.g. user MCP bridges)
 *   - ids inserted by each dependencies' own bundle patch
 *   - any entry whose package name appears in `package.json` dependencies
 */
function computeUserOwned(dir) {
  const ids = new Set()
  const names = new Set()
  collectInsertIds(withinPackage(dir, 'cordis.patch.yml')).forEach((id) => ids.add(id))

  let manifest
  try {
    manifest = JSON.parse(withinPackage(dir, 'package.json'))
  } catch {
    return { ids, names }
  }
  const deps = manifest.dependencies ?? {}
  for (const depName of Object.keys(deps)) {
    if (!safePackage(depName) || INBOX_BUNDLES.has(depName) || depName.startsWith('@deepseek-ai/')) continue
    names.add(depName)
    const depDir = join(dir, 'node_modules', depName)
    if (!existsSync(join(depDir, 'package.json'))) continue
    let patchRel = 'cordis.patch.yml'
    try {
      const depManifest = JSON.parse(withinPackage(depDir, 'package.json'))
      if (depManifest?.dsh?.bundle?.patch) patchRel = depManifest.dsh.bundle.patch
    } catch {}
    collectInsertIds(withinPackage(depDir, patchRel)).forEach((id) => ids.add(id))
  }
  return { ids, names }
}

// ---------------------------------------------------------------------------
// loader helpers (live, hot)
// ---------------------------------------------------------------------------

function loadEntries(host) {
  return [...host.loader.entries()]
}

/**
 * True when a live loader entry is a top-level entry, not nested inside a
 * group. At runtime every entry id is prefixed by the root include entry
 * (`include:` via EntryTree.sep), so top-level ids look like
 * `include:desk-pet` (one separator), nested group children look like
 * `include:openviking-memory:openviking-memory-runtime` (two separators) and
 * the root include entry itself has no separator.
 */
function isTopLevelEntry(entry) {
  const full = entry.id
  if (typeof full !== 'string') return false
  const first = full.indexOf(SEP)
  if (first === -1) return false // the root include itself
  return full.indexOf(SEP, first + 1) === -1
}

/**
 * Resolve a top-level entry by its RAW options id (e.g. `desk-pet`, not the
 * runtime-prefixed `include:desk-pet`). A group root is returned as-is;
 * callers that want to disable must expand children (groups ignore
 * `disabled`).
 */
function findTopLevelEntry(host, id) {
  const matches = loadEntries(host).filter(entry => isTopLevelEntry(entry) && entry.options?.id === id)
  return matches.length === 1 ? matches[0] : null
}

/** The entries a toggle actually targets: group roots expand to children. */
function toggleTargets(host, id) {
  const entry = findTopLevelEntry(host, id)
  if (!entry) return []
  if (entry.options.group && entry.subtree) return [...entry.subtree.entries()]
  return [entry]
}

function permitted(entry, owned) {
  const id = entry?.options?.id
  const pkg = entry?.options?.name
  if (!validId(id) || id === SELF_ID || pkg === name || !safePackage(pkg)) return false
  if (pkg.startsWith('@deepseek-ai/') && !(entry.options.group && pkg === '@deepseek-ai/cordis-plugin-group')) return false
  return owned.ids.has(id) || owned.names.has(pkg)
}

// Current Cordis retains the disposed Fiber on its entry and clears uid.
// Older loaders clear the whole reference. A running row has neither marker.
function running(entry) {
  return entry.fiber != null && entry.fiber.uid !== null
}

// Keep the original option for each touched loader row. Roll back on partial
// group failure, loader refusal, or a failed state-file replacement.
async function changeEntries(host, changes, commit) {
  const undo = []
  try {
    for (const [id, disabled, skipped = []] of changes) {
      const targets = toggleTargets(host, id)
      if (!targets.length) throw new Error()
      for (const entry of targets) {
        if (!disabled && skipped.includes(entry.options?.id)) continue
        if (entry.options?.id === SELF_ID || entry.options?.name === name ||
            entry.options?.name?.startsWith('@deepseek-ai/')) throw new Error()
        const previous = entry.options?.disabled ?? null
        if (running(entry) !== disabled && Boolean(previous) === disabled) continue
        undo.push([entry, previous])
        await entry.update({ disabled: disabled || null }, false, true)
        if (!disabled) await entry.fiber?.await?.()
        if (running(entry) === disabled) throw new Error()
      }
    }
    commit()
  } catch {
    let restored = true
    for (const [entry, disabled] of undo.reverse()) {
      try {
        await entry.update({ disabled }, false, true)
        if (!disabled) await entry.fiber?.await?.()
        if (running(entry) === Boolean(disabled)) restored = false
      } catch { restored = false }
    }
    return restored ? '操作失败，已尝试恢复，请刷新并检查目录权限。' : '操作失败，部分状态未能恢复，请重启 DSH 后核对。'
  }
}

/** Current on/off state for one top-level entry (group => any child live). */
function entryEnabled(entry) {
  if (entry.options.group && entry.subtree) {
    return [...entry.subtree.entries()].some(running)
  }
  return running(entry)
}

/** Build the API-facing plugin list. */
function listPlugins(host, dir, persistedIds) {
  const owned = computeUserOwned(dir)
  const rows = []
  const entries = loadEntries(host).filter(isTopLevelEntry)
  const unique = new Map()
  for (const entry of entries) {
    const id = entry.options?.id
    unique.set(id, unique.has(id) ? null : entry)
  }
  for (const entry of entries) {
    const rawId = entry.options?.id
    if (!validId(rawId)) continue
    const enabled = entryEnabled(entry)
    const managed = permitted(entry, owned) && unique.get(rawId) === entry
    const core = !managed
    const protectedEntry = !managed
    rows.push({
      id: rawId,
      name: safePackage(entry.options?.name) ? entry.options.name : rawId,
      group: Boolean(entry.options?.group),
      enabled,
      disabled: !enabled,
      managed,
      core,
      protected: protectedEntry,
      persisted: persistedIds.has(rawId),
    })
  }
  // User plugins first, then the rest; within a group alphabetical by id.
  rows.sort((a, b) => {
    if (a.managed !== b.managed) return a.managed ? -1 : 1
    return a.id.localeCompare(b.id)
  })
  return rows
}

// ---------------------------------------------------------------------------
// HTTP routes
// ---------------------------------------------------------------------------

async function readJsonBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > 4096) throw new Error('request body too large')
    chunks.push(buffer)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function sendJson(response, status, payload) {
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
  })
  response.end(JSON.stringify(payload))
}

/** Register routes + boot-replay/self-heal; returns a disposer. */
function mount(host, dir, allowedOrigin) {
  let persisted, readOnly = false, groups = new Map()
  try { persisted = readPersistedIds(dir, groups) }
  catch { persisted = new Set(); readOnly = true }
  const disposers = []
  let disposed = false
  let busy = false
  let pending = false
  let timer

  function scheduleReplay() {
    if (disposed || !persisted.size || readOnly) return
    if (busy) { pending = true; return }
    if (timer) return
    timer = setTimeout(async () => {
      timer = undefined
      if (disposed) return
      if (busy) { pending = true; return }
      busy = true
      try {
        const owned = computeUserOwned(dir)
        for (const id of persisted) {
          if (disposed) break
          const entry = findTopLevelEntry(host, id)
          if (!permitted(entry, owned) || !entryEnabled(entry)) continue
          const failure = await changeEntries(host, [[id, true]], () => {})
          if (failure) host.logger?.warn?.('[plugin-manager] 无法恢复一个插件的关闭状态，请在设置中核对。')
        }
      } catch {
        host.logger?.warn?.('[plugin-manager] 暂时无法恢复插件状态。')
      } finally { busy = false; pending = false }
    }, 30)
  }
  scheduleReplay()
  const release = host.on?.('internal/plugin', scheduleReplay)

  function register(path, method, handle) {
    disposers.push(host.webServer.register({
      kind: 'exact', path: '/plugin-manager/' + path,
      handler: async (req, res) => {
        const reply = (code, data) => sendJson(res, code, data)
        if (req.method !== method) return reply(405, { error: '请求方法不正确。' })
        if (!fromPanel(req, name, allowedOrigin)) return reply(403, { error: '请在本机 DSH 设置页重试。' })
        if (disposed) return reply(503, { error: '管理器已关闭。' })
        const writing = method === 'POST'
        if (writing && readOnly) return reply(503, { error: '状态文件异常，请先备份并检查文件。' })
        if (writing && busy) return reply(409, { error: '另一项操作正在进行，请稍后重试。' })
        if (writing) busy = true
        try { await handle(req, reply) }
        catch { reply(500, { error: '插件管理操作失败，请刷新后重试。' }) }
        finally {
          if (writing) {
            busy = false
            if (pending) { pending = false; scheduleReplay() }
          }
        }
      },
    }))
  }

  register('list', 'GET', (_, reply) => reply(200, {
    self: SELF_ID, readOnly, plugins: listPlugins(host, dir, persisted),
  }))

  async function save(changes, next, reply) {
    // Remember children already off before this group was disabled. A reset
    // should never enable a component the user had disabled independently.
    const nextGroups = new Map(groups)
    const plan = changes.map(([id, disabled]) => {
      if (disabled && !persisted.has(id) && findTopLevelEntry(host, id)?.options?.group) {
        const skipped = toggleTargets(host, id).filter(e => e.options.disabled === true)
          .map(e => e.options.id).filter(validId)
        if (skipped.length) nextGroups.set(id, skipped)
      }
      return [id, disabled, groups.get(id)]
    })
    for (const id of nextGroups.keys()) if (!next.has(id)) nextGroups.delete(id)
    const error = await changeEntries(host, plan, () => {
      if (disposed) throw new Error()
      const observed = new Map()
      const disk = readPersistedIds(dir, observed)
      if (disk.size !== persisted.size || [...disk].some(id => !persisted.has(id)) ||
          JSON.stringify([...observed]) !== JSON.stringify([...groups])) throw new Error()
      writePersistedIds(dir, next, nextGroups)
      groups = nextGroups
      persisted = next
    })
    if (error) { reply(502, { error }); return false }
    return true
  }
  register('toggle', 'POST', async (req, reply) => {
    if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
      return reply(415, { error: '请选择插件后再试。' })
    }
    let body
    try { body = await readJsonBody(req) } catch {}
    if (!validId(body?.id) || typeof body?.enabled !== 'boolean') {
      return reply(400, { error: '插件名称或开关值不正确。' })
    }
    const { id, enabled } = body
    if (!permitted(findTopLevelEntry(host, id), computeUserOwned(dir))) {
      return reply(403, { error: '该组件不可切换。' })
    }
    const next = new Set(persisted)
    if (enabled) next.delete(id)
    else next.add(id)
    if (await save([[id, !enabled]], next, reply)) reply(200, { ok: true, plugin: { id, enabled } })
  })
  register('reset', 'POST', async (_, reply) => {
    const owned = computeUserOwned(dir)
    const changes = [...persisted]
      .filter(id => permitted(findTopLevelEntry(host, id), owned)).map(id => [id, false])
    if (await save(changes, new Set(), reply)) reply(200, { ok: true, cleared: true })
  })

  return () => {
    disposed = true
    clearTimeout(timer)
    if (typeof release === 'function') release()
    else host.off?.('internal/plugin', scheduleReplay)
    for (const dispose of disposers) {
      if (typeof dispose === 'function') dispose()
      else if (typeof dispose?.then === 'function') void dispose.then((d) => d?.())
    }
  }
}

// ---------------------------------------------------------------------------
// entry
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  const profile = config?.profile ?? argvProfile() ?? 'web'
  const dir = resolveProfileDir(profile)

  ctx.inject(['webServer', 'loader'], (hostContext) => {
    hostContext.effect(
      () => mount(hostContext, dir, config?.allowedOrigin),
      'dsh-plugin-manager: http routes',
    )
  })
}
