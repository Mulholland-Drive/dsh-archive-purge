/**
 * Permanent deletion of archived DeepSeek Harness sessions.
 *
 * DSH archives a session by adding its id to the workspace registry's
 * `archivedSessionIds` set; the log, its projection checkpoint, and its
 * workspace slot all stay on disk. Neither `dsh-workspace` nor
 * `dsh-session-persistence` offers a delete API — both document deletion as
 * out-of-band maintenance — so a purge clears the three places a session id
 * occupies:
 *
 *  1. the JSONL provider's log directory, `<home>/sessions/<project>/<id>/`,
 *  2. the projection-cache row, `<home>/storages/session_projcache/sessions/<id>.json`,
 *  3. the workspace registry: the archive set and every workspace's accounting.
 *
 * Three ordering facts shape the implementation, each found the hard way:
 *
 *  - The log goes before its cache row. The cache's cold-read path rebuilds a
 *    missing row from the log, so deleting the row first lets the sidebar
 *    re-list the session immediately.
 *  - A live session must leave the store too. `sessionQuery.listSessions()`
 *    merges persisted records with `ctx.sessions.list()`, so an in-memory
 *    session survives every file delete and lingers as an ungrouped stray.
 *  - The browser pulls `sessions.list` as a snapshot, then keeps it. A delete
 *    stays invisible until the page re-pulls, which the UI half triggers.
 *
 * @module dsh-archive-purge
 */

import { readdir, rm, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'archive-purge'
export const inject = ['tools', 'workspaceRegistry']

/** The shared session-layout vocabulary under the DSH home. */
const SESSIONS_DIRNAME = 'sessions'
/** The storage stack roots its domains at `dshHomePath('storages')`. */
const STORAGES_DIRNAME = 'storages'
const PROJCACHE_DIRNAME = 'session_projcache'
const PROJCACHE_SESSIONS_DIRNAME = 'sessions'

/**
 * A business failure the Client distinguishes by `code`. The Host gateway folds
 * a thrown error's `code` into the Remote failure it returns.
 */
class PurgeError extends Error {
  /**
   * @param code - stable failure code surfaced to the Client.
   * @param message - human-readable reason.
   */
  constructor(code, message) {
    super(message)
    this.name = 'PurgeError'
    this.code = code
  }
}

/**
 * Resolve the DeepSeek Harness home the way `@deepseek-ai/dsh-home-paths` does:
 * a non-blank `$DSH_HOME` wins, otherwise `~/.dsh`.
 * @returns the absolute DSH home directory.
 */
function resolveDshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim().length > 0) return configured.trim()
  return join(homedir(), '.dsh')
}

/**
 * The JSONL provider groups sessions by a lossy encoding of their working
 * directory, so a session's directory cannot be derived from its id alone; it
 * is discovered by scanning the session root.
 * @param sessionId - the session whose directory to find.
 * @returns absolute log-directory paths; empty when the session has no log.
 */
async function findSessionDirs(sessionId) {
  const root = join(resolveDshHome(), SESSIONS_DIRNAME)
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  const found = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const candidate = join(root, entry.name, sessionId)
    try {
      if ((await stat(candidate)).isDirectory()) found.push(candidate)
    } catch {
      // Not in this project directory.
    }
  }
  return found
}

/**
 * The projection-cache row directory.
 * @returns the absolute cache-sessions directory.
 */
function projcacheSessionsDir() {
  return join(resolveDshHome(), STORAGES_DIRNAME, PROJCACHE_DIRNAME, PROJCACHE_SESSIONS_DIRNAME)
}

/**
 * Snapshot one session's on-disk footprint.
 * @param sessionId - the session to locate.
 * @returns its log directories and cache row, either possibly absent.
 */
async function snapshotArtifacts(sessionId) {
  const cacheFile = join(projcacheSessionsDir(), `${sessionId}.json`)
  let cachePresent = false
  try {
    cachePresent = (await stat(cacheFile)).isFile()
  } catch {
    cachePresent = false
  }
  return {
    id: sessionId,
    logDirs: await findSessionDirs(sessionId),
    cacheFile: cachePresent ? cacheFile : undefined,
  }
}

/**
 * Drop a session id from the registry: the archive set and every workspace's
 * accounting. Archiving is what a purge acts on, so the id leaves the archive
 * set rather than lingering as an unarchived phantom.
 * @param registry - the workspace registry service.
 * @param sessionId - the session to forget.
 */
async function forgetInRegistry(registry, sessionId) {
  if (registry.archivedSessionIds.some(id => String(id) === sessionId)) {
    await registry.unarchiveSession(sessionId)
  }
  for (const workspace of registry.list()) {
    if (workspace.sessionIds.some(id => String(id) === sessionId)) {
      await workspace.detachSession(sessionId)
    }
  }
}

/**
 * Evict a session that is still live in this process.
 *
 * `sessionQuery.listSessions()` merges persisted records with
 * `ctx.sessions.list()`, so an in-memory session keeps appearing in the sidebar
 * (as an ungrouped stray once its workspace accounting is gone) no matter which
 * files were deleted.
 *
 * The session service exposes no public removal API — `enter()` returns the only
 * detach capability and it belongs to the creating caller — so the live store
 * map is reached directly. `store` is a plain instance field that TypeScript
 * types as private and the build keeps as an ordinary property.
 *
 * @param ctx - the plugin context.
 * @param sessionId - the session to evict.
 * @returns true when a live entry was removed.
 */
function evictLiveSession(ctx, sessionId) {
  const sessions = ctx.get('sessions')
  if (sessions === undefined || sessions.get(sessionId) === undefined) return false
  const store = sessions.store
  if (!(store instanceof Map)) return false
  return store.delete(sessionId)
}

/**
 * Remove one session's durable artifacts, log first.
 *
 * The log must go before the cache row: the cache rebuilds a missing row from
 * the log on the next cold read, so deleting the row first lets the sidebar
 * re-list the session right after. With the log already gone the rebuild has
 * nothing to fold, and the row delete sticks.
 *
 * @param snapshot - one session's on-disk footprint.
 * @returns what was removed and what failed.
 */
async function removeArtifacts(snapshot) {
  const removed = []
  const failures = []
  const targets = [
    ...snapshot.logDirs.map(dir => ({ path: dir, recursive: true })),
    ...snapshot.cacheFile === undefined ? [] : [{ path: snapshot.cacheFile, recursive: false }],
  ]
  for (const target of targets) {
    try {
      await rm(target.path, { recursive: target.recursive, force: true })
      removed.push(target.path)
    } catch (error) {
      failures.push({ path: target.path, error: String(error?.message ?? error) })
    }
  }
  return { removed, failures }
}

/**
 * Remove cache rows whose session has no stored log. A row without a log can
 * only re-list a deleted session as an ungrouped ghost — the residue of an
 * interrupted purge or an older buggy one.
 * @param keep - session ids to leave alone (the currently live sessions).
 * @returns the orphaned session ids whose rows were removed.
 */
async function sweepOrphanCacheRows(keep) {
  const cacheDir = projcacheSessionsDir()
  let entries
  try {
    entries = await readdir(cacheDir, { withFileTypes: true })
  } catch {
    return []
  }
  const removed = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue
    const id = entry.name.slice(0, -'.json'.length)
    if (keep.has(id)) continue
    if ((await findSessionDirs(id)).length > 0) continue // still has a log
    try {
      await rm(join(cacheDir, entry.name), { force: true })
      removed.push(id)
    } catch {
      // A locked row is retried by the next purge.
    }
  }
  return removed
}

/**
 * The purge operation shared by the agent tool and the page action.
 * @param ctx - the plugin context.
 * @returns the purge surface.
 */
function createService(ctx) {
  const registry = ctx.workspaceRegistry
  const liveIds = () => new Set(ctx.get('sessions')?.list().map(s => String(s.id)) ?? [])

  /**
   * Permanently delete archived sessions.
   * @param options - `ids` limits the purge to a subset; default is every archived session.
   * @param options.dryRun - report the plan without deleting anything.
   * @returns the plan and, unless dry-run, the deletion outcome.
   */
  async function purge(options = {}) {
    const dryRun = options.dryRun === true
    const requested = Array.isArray(options.ids) && options.ids.length > 0
      ? options.ids.map(String)
      : undefined
    const archived = new Set([...registry.archivedSessionIds].map(String))

    if (requested !== undefined) {
      const notArchived = requested.filter(id => !archived.has(id))
      if (notArchived.length > 0) return { ok: false, reason: 'not-archived', notArchived }
    }

    const targets = requested ?? [...archived]
    if (targets.length === 0) return { ok: true, dryRun, purged: [], sessions: [], swept: [] }

    const snapshots = []
    for (const id of targets) snapshots.push(await snapshotArtifacts(id))

    if (dryRun) return { ok: true, dryRun: true, sessions: snapshots, purged: [], swept: [] }

    const purged = []
    for (const snapshot of snapshots) {
      const id = String(snapshot.id)
      // Registry first: no surface may re-attach the id while it is removed.
      await forgetInRegistry(registry, id)
      // Then the live store, before the files it would rewrite.
      evictLiveSession(ctx, id)
      const { removed, failures } = await removeArtifacts(snapshot)
      purged.push({ id: snapshot.id, removed, failures })
    }

    const swept = await sweepOrphanCacheRows(liveIds())
    ctx.logger?.info?.('archive-purge: purged %d session(s), swept %d orphan row(s)', purged.length, swept.length)
    return { ok: true, dryRun: false, sessions: snapshots, purged, swept }
  }

  return { purge }
}

/**
 * Render a purge result as model-facing text.
 * @param result - the {@link createService} purge outcome.
 * @returns the rendered summary.
 */
function renderPurge(result) {
  if (result.ok !== true) {
    return `Refused: not archived — ${result.notArchived.join(', ')}. `
      + 'Only archived sessions can be permanently deleted.'
  }
  if (result.dryRun) {
    const n = result.sessions.length
    if (n === 0) return 'No archived sessions to purge.'
    const lines = result.sessions.map(session => '  - ' + session.id + ': '
      + (session.logDirs.length === 0 ? 'no stored log' : `${session.logDirs.length} log dir(s)`)
      + ', ' + (session.cacheFile === undefined ? 'no cache record' : 'cache record'))
    return `Dry run: ${n} archived session(s) would be permanently deleted.\n${lines.join('\n')}`
  }
  const n = result.purged.length
  if (n === 0 && result.swept.length === 0) return 'No archived sessions to purge.'
  const failures = result.purged.flatMap(item => item.failures)
  let head = `Permanently deleted ${n} archived session(s).`
  if (result.swept.length > 0) head += ` Cleared ${result.swept.length} orphaned cache row(s).`
  if (failures.length === 0) return head
  return `${head} ${failures.length} path(s) failed and remain on disk:\n`
    + failures.map(f => `  - ${f.path}: ${f.error}`).join('\n')
}

/**
 * The Remote descriptor key the Typert gateway reads from a service prototype;
 * declaring it by hand is the source form of the `@Remote` decorator.
 */
const REMOTE_METHOD_DESCRIPTOR = '@deepseek-ai/dsh-typert-protocol/remote-methods'

/**
 * Build the Client-callable service. The web page invokes
 * `archivePurge/purge` over the Typert Remote channel.
 * @param ctx - the plugin context.
 * @param service - the shared purge implementation.
 */
function installRemote(ctx, service) {
  const View = class ArchivePurgeRemote {
    constructor(host) {
      this.ctx = host
    }

    /**
     * Permanently delete one archived session.
     * @param request - the archived session id.
     * @returns the deletion outcome.
     * @throws {PurgeError} when the id is not archived.
     */
    async purge(request) {
      const result = await service.purge({
        ids: request?.sessionId === undefined ? undefined : [String(request.sessionId)],
      })
      if (result.ok !== true) {
        throw new PurgeError(
          'archive-purge/not-archived',
          'Only archived sessions can be permanently deleted',
        )
      }
      return {
        purged: result.purged.length,
        removed: result.purged.reduce((sum, item) => sum + item.removed.length, 0),
        swept: result.swept.length,
        failures: result.purged.flatMap(item => item.failures),
      }
    }
  }

  Object.defineProperty(View.prototype, REMOTE_METHOD_DESCRIPTOR, {
    configurable: true,
    value: Object.freeze({
      version: 1,
      methods: Object.freeze([{ method: 'purge', invocation: Object.freeze({ kind: 'direct' }) }]),
    }),
  })

  const instance = new View(ctx)
  Object.defineProperty(instance, 'typertRemote', {
    enumerable: true,
    value: Object.freeze({ service: instance, serviceKey: 'archivePurge', namespace: 'archivePurge' }),
  })
  ctx.provide('archivePurge', instance)
}

/**
 * Register the `archive_purge` tool and the Client-callable purge endpoint.
 * @param ctx - the plugin context.
 */
export function apply(ctx) {
  const service = createService(ctx)
  installRemote(ctx, service)

  ctx.tools.register({
    name: 'archive_purge',
    description:
      'Permanently delete archived sessions, or preview what a purge would remove. '
      + 'A purge removes the stored conversation log, the projection cache record, and the '
      + 'workspace archive entry; it cannot be undone. Only archived sessions qualify — an '
      + 'unarchived session is refused. Prefer `dryRun: true` first, and confirm with the user '
      + 'before deleting.',
    parameters: {
      dryRun: {
        type: 'boolean',
        description: 'Report what would be deleted without deleting anything.',
      },
      ids: {
        type: 'array',
        description: 'Archived session ids to purge. Omit to purge every archived session.',
        items: { type: 'string' },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute(args) {
      const result = await service.purge({
        dryRun: args.dryRun === true,
        ids: Array.isArray(args.ids) ? args.ids : undefined,
      })
      return { text: renderPurge(result) }
    },
    presentCall: args => ({
      card: 'generic',
      title: args.dryRun === true ? 'Preview archived session purge' : 'Permanently delete archived sessions',
      kind: 'other',
      rawInput: args,
    }),
  })
}
