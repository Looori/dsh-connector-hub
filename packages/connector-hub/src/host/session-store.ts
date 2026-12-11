import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { CONNECTOR_ID_PATTERN } from '../shared/config'
import {
  emptySessionPolicyConfig,
  getSessionPolicy,
  MAX_SESSION_POLICIES,
  normalizeDisabledConnectors,
  parseSessionPolicyConfig,
  SessionPolicyError,
  validateSessionId,
  type SessionPolicyConfig,
} from '../shared/session-policy'
import {
  fingerprintFile,
  fingerprintFileSync,
  isErrorCode,
  readConfigFile,
  sameFingerprint,
  withFileLock,
  writeAtomically,
  type FileFingerprint,
} from './atomic-file'

interface CacheEntry {
  config: SessionPolicyConfig
  fingerprint: FileFingerprint | null
}

export interface SessionPolicyReloadResult {
  config: SessionPolicyConfig
  changed: boolean
}

export interface SetSessionConnectorOptions {
  seedDisabled?: readonly string[]
  keepEmptyOverride?: boolean
  protectedSessionIds?: readonly string[]
}

export interface RemoveConnectorOptions {
  shouldKeepEmpty?: (sessionId: string) => boolean
  protectedSessionIds?: readonly string[]
}

/** Atomic cross-process persistence for per-session connector toggles. */
export class SessionPolicyStore {
  readonly filePath: string
  private readonly lockDirectory: string
  private readonly now: () => Date
  private readonly maxSessions: number
  private queue: Promise<void> = Promise.resolve()
  private cache: CacheEntry | undefined

  constructor(
    dshHome: string,
    now: () => Date = () => new Date(),
    maxSessions = MAX_SESSION_POLICIES,
  ) {
    this.filePath = resolve(dshHome, 'connector-hub', 'session-policies.json')
    this.lockDirectory = resolve(dshHome, 'connector-hub', 'locks')
    this.now = now
    this.maxSessions = Math.max(1, maxSessions)
  }

  read(): Promise<SessionPolicyConfig> {
    return this.enqueue(async () => {
      const entry = await this.readDisk()
      this.cache = entry
      return structuredClone(entry.config)
    })
  }

  reloadIfChanged(): Promise<SessionPolicyReloadResult> {
    return this.enqueue(async () => {
      const fingerprint = await fingerprintFile(this.filePath)
      if (this.cache && sameFingerprint(this.cache.fingerprint, fingerprint)) {
        return { config: structuredClone(this.cache.config), changed: false }
      }
      const entry = await this.readDisk()
      const changed = !this.cache || JSON.stringify(this.cache.config) !== JSON.stringify(entry.config)
      this.cache = entry
      return { config: structuredClone(entry.config), changed }
    })
  }

  /**
   * Synchronous fast-path refresh for `tools.guard()` so a sibling Host process writing
   * `session-policies.json` takes effect before a single guarded `tools/call` executes.
   */
  reloadIfChangedSyncBestEffort(): { changed: boolean } {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const fingerprint = fingerprintFileSync(this.filePath)
        if (this.cache && sameFingerprint(this.cache.fingerprint, fingerprint)) {
          return { changed: false }
        }
        if (fingerprint === null) {
          const empty = emptySessionPolicyConfig()
          const changed = !this.cache || Object.keys(this.cache.config.sessions).length > 0
          this.cache = { config: empty, fingerprint: null }
          return { changed }
        }
        const text = readFileSync(this.filePath, 'utf8')
        const after = fingerprintFileSync(this.filePath)
        if (!sameFingerprint(fingerprint, after)) continue
        const config = parseSessionPolicyConfig(JSON.parse(text))
        const changed = !this.cache || JSON.stringify(this.cache.config) !== JSON.stringify(config)
        this.cache = { config, fingerprint: after }
        return { changed }
      } catch (error) {
        if (isErrorCode(error, 'ENOENT')) {
          const changed = !this.cache || Object.keys(this.cache.config.sessions).length > 0
          this.cache = { config: emptySessionPolicyConfig(), fingerprint: null }
          return { changed }
        }
        return { changed: false }
      }
    }
    return { changed: false }
  }

  snapshot(): SessionPolicyConfig | undefined {
    return this.cache ? structuredClone(this.cache.config) : undefined
  }

  update(
    mutator: (config: SessionPolicyConfig) => void | Promise<void>,
    protectedSessionIds: readonly string[] = [],
  ): Promise<SessionPolicyConfig> {
    return this.enqueue(() => withFileLock(this.lockDirectory, 'session-policies', async () => {
      const current = await this.readDisk()
      const draft = structuredClone(current.config)
      await mutator(draft)
      pruneExcessSessions(draft, this.maxSessions, protectedSessionIds)
      const next = structuredClone(parseSessionPolicyConfig(draft))
      await this.writeDisk(next)
      return structuredClone(next)
    }))
  }

  async setConnectorEnabled(
    rawSessionId: string,
    connectorId: string,
    enabled: boolean,
    options: SetSessionConnectorOptions = {},
  ): Promise<SessionPolicyConfig> {
    const sessionId = validateSessionId(rawSessionId)
    if (!CONNECTOR_ID_PATTERN.test(connectorId)) {
      throw new SessionPolicyError('Invalid connector id', 'invalid')
    }
    return this.update(draft => {
      const existing = getSessionPolicy(draft.sessions, sessionId)
      const disabled = new Set(existing?.disabledConnectors ?? options.seedDisabled ?? [])
      if (enabled) disabled.delete(connectorId)
      else disabled.add(connectorId)

      if (disabled.size === 0 && !options.keepEmptyOverride) {
        if (Object.hasOwn(draft.sessions, sessionId)) delete draft.sessions[sessionId]
        return
      }
      draft.sessions[sessionId] = {
        disabledConnectors: normalizeDisabledConnectors([...disabled]),
        updatedAt: this.now().toISOString(),
      }
    }, [sessionId, ...(options.protectedSessionIds ?? [])])
  }

  async seedSessionIfAbsent(
    rawSessionId: string,
    disabledConnectors: readonly string[],
    protectedSessionIds: readonly string[] = [],
  ): Promise<boolean> {
    const sessionId = validateSessionId(rawSessionId)
    const normalized = normalizeDisabledConnectors(disabledConnectors)
    if (normalized.length === 0) return false
    let seeded = false
    await this.update(draft => {
      if (getSessionPolicy(draft.sessions, sessionId)) return
      draft.sessions[sessionId] = {
        disabledConnectors: normalized,
        updatedAt: this.now().toISOString(),
      }
      seeded = true
    }, [sessionId, ...protectedSessionIds])
    return seeded
  }

  async removeConnectorEverywhere(
    connectorId: string,
    options: RemoveConnectorOptions = {},
  ): Promise<boolean> {
    if (!CONNECTOR_ID_PATTERN.test(connectorId)) return false
    let changed = false
    await this.update(draft => {
      for (const [sessionId, entry] of Object.entries(draft.sessions)) {
        if (!entry.disabledConnectors.includes(connectorId)) continue
        changed = true
        const remaining = entry.disabledConnectors.filter(id => id !== connectorId)
        if (remaining.length === 0 && options.shouldKeepEmpty?.(sessionId) !== true) {
          delete draft.sessions[sessionId]
        } else {
          draft.sessions[sessionId] = {
            disabledConnectors: remaining,
            updatedAt: this.now().toISOString(),
          }
        }
      }
    }, options.protectedSessionIds ?? [])
    return changed
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation)
    this.queue = result.then(() => undefined, () => undefined)
    return result
  }

  private readDisk(): Promise<CacheEntry> {
    return readConfigFile({
      filePath: this.filePath,
      empty: emptySessionPolicyConfig,
      parse: parseSessionPolicyConfig,
      invalidJsonError: () => new SessionPolicyError('session policy config is not valid JSON', 'invalid'),
      changedError: () => new SessionPolicyError('session policy config changed while reading; retry on the next reconciliation', 'invalid'),
    })
  }

  private async writeDisk(config: SessionPolicyConfig): Promise<void> {
    await writeAtomically(this.filePath, `${JSON.stringify(config, null, 2)}\n`)
    const fingerprint = await fingerprintFile(this.filePath)
    if (fingerprint === null) throw new Error('session policy config disappeared after atomic rename')
    this.cache = { config: structuredClone(config), fingerprint }
  }
}

function pruneExcessSessions(
  draft: SessionPolicyConfig,
  maxSessions: number,
  protectedIds: readonly string[],
): void {
  const keys = Object.keys(draft.sessions)
  if (keys.length <= maxSessions) return
  const protectedSet = new Set(protectedIds)
  const candidates = keys
    .filter(id => !protectedSet.has(id))
    .sort((left, right) => {
      const leftTime = Date.parse(draft.sessions[left]?.updatedAt ?? '')
      const rightTime = Date.parse(draft.sessions[right]?.updatedAt ?? '')
      const safeLeft = Number.isFinite(leftTime) ? leftTime : 0
      const safeRight = Number.isFinite(rightTime) ? rightTime : 0
      return safeLeft - safeRight
    })
  let excess = keys.length - maxSessions
  for (const id of candidates) {
    if (excess <= 0) break
    delete draft.sessions[id]
    excess -= 1
  }
}
