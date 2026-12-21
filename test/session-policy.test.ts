import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  emptySessionPolicyConfig,
  extractConnectorIdFromToolName,
  getSessionPolicy,
  isValidSessionId,
  normalizeDisabledConnectors,
  parseSessionPolicyConfig,
  SESSION_POLICY_VERSION,
  SessionPolicyError,
  validateSessionId,
} from '../packages/connector-hub/src/shared/session-policy'
import { SessionPolicyStore } from '../packages/connector-hub/src/host/session-store'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

describe('session-policy shared helpers', () => {
  it('validates session IDs and blocks prototype/traversal inputs', () => {
    expect(isValidSessionId('550e8400-e29b-41d4-a716-446655440000')).toBe(true)
    expect(isValidSessionId('sess_abc:1.0@node')).toBe(true)
    for (const bad of ['', '   ', 'a/b', 'a\\b', 'a..b', 'constructor', '__proto__', 'prototype', '-leading', 'x'.repeat(129), null, 42]) {
      expect(isValidSessionId(bad)).toBe(false)
      expect(() => validateSessionId(bad)).toThrow(SessionPolicyError)
    }
  })

  it('extracts connector IDs safely from mcp__ public tool names', () => {
    expect(extractConnectorIdFromToolName('mcp__github__list_issues')).toBe('github')
    expect(extractConnectorIdFromToolName('mcp__tencent-docs__create_file')).toBe('tencent-docs')
    expect(extractConnectorIdFromToolName('mcp__bad_id__tool')).toBeNull()
    expect(extractConnectorIdFromToolName('bash')).toBeNull()
    expect(extractConnectorIdFromToolName('mcp__too-long-connector-id-over-24__x')).toBeNull()
  })

  it('parses and validates session policy configs and guards Object.hasOwn lookups', () => {
    const parsed = parseSessionPolicyConfig({
      schemaVersion: SESSION_POLICY_VERSION,
      sessions: {
        'sess-1': {
          disabledConnectors: ['github', 'amap', 'github'],
          updatedAt: '2026-12-12T00:00:00.000Z',
        },
      },
    })
    expect(parsed.sessions['sess-1'].disabledConnectors).toEqual(['amap', 'github'])
    expect(getSessionPolicy(parsed.sessions, 'sess-1')?.disabledConnectors).toEqual(['amap', 'github'])
    expect(getSessionPolicy(parsed.sessions, 'constructor')).toBeUndefined()
    expect(getSessionPolicy(parsed.sessions, 'toString')).toBeUndefined()

    expect(() => parseSessionPolicyConfig({ schemaVersion: 2, sessions: {} })).toThrow(/Unsupported session policy schemaVersion/)
    expect(() => parseSessionPolicyConfig({ schemaVersion: 1, sessions: { '../bad': {} } })).toThrow(/invalid session id/)
    expect(() => normalizeDisabledConnectors(['UPPER_CASE'])).toThrow(/invalid connector id/)
  })
})

describe('SessionPolicyStore', () => {
  it('persists atomically with mode 0600, reloads cross-process changes, and preserves snapshot on corruption', async () => {
    const home = await mkdtemp(join(tmpdir(), 'connector-session-store-'))
    cleanups.push(() => rm(home, { recursive: true, force: true }))
    const store = new SessionPolicyStore(home, () => new Date('2026-12-12T01:00:00.000Z'))
    const peerStore = new SessionPolicyStore(home, () => new Date('2026-12-12T01:01:00.000Z'))

    expect(await store.read()).toEqual(emptySessionPolicyConfig())
    await store.setConnectorEnabled('sess-1', 'github', false)
    const info = await stat(store.filePath)
    if (process.platform !== 'win32') {
      expect(info.mode & 0o777).toBe(0o600)
    }

    expect(await peerStore.reloadIfChanged()).toMatchObject({
      changed: true,
      config: {
        schemaVersion: 1,
        sessions: {
          'sess-1': { disabledConnectors: ['github'] },
        },
      },
    })
    expect((await peerStore.reloadIfChanged()).changed).toBe(false)

    // Toggling back on prunes empty top-level entry
    await store.setConnectorEnabled('sess-1', 'github', true)
    expect(JSON.parse(await readFile(store.filePath, 'utf8')).sessions).toEqual({})

    // Explicit keepEmptyOverride retains empty array for subagent override
    await store.setConnectorEnabled('sub-1', 'github', true, { seedDisabled: ['github'], keepEmptyOverride: true })
    expect(JSON.parse(await readFile(store.filePath, 'utf8')).sessions['sub-1'].disabledConnectors).toEqual([])

    // Seed fork once and clean up removed connector everywhere
    expect(await store.seedSessionIfAbsent('fork-1', ['amap', 'github'])).toBe(true)
    expect(await store.seedSessionIfAbsent('fork-1', ['notion'])).toBe(false)
    expect(await store.removeConnectorEverywhere('github')).toBe(true)
    const afterRemove = await store.read()
    expect(afterRemove.sessions['fork-1'].disabledConnectors).toEqual(['amap'])

    // Corrupt disk file preserves last valid snapshot
    await writeFile(store.filePath, '{corrupt', 'utf8')
    await expect(store.reloadIfChanged()).rejects.toThrow(/not valid JSON/)
    expect(store.snapshot()?.sessions['fork-1'].disabledConnectors).toEqual(['amap'])
  })

  it('serializes concurrent multi-store writes, preserves subagent empty overrides on delete, and caps total entries', async () => {
    const home = await mkdtemp(join(tmpdir(), 'connector-session-lock-'))
    cleanups.push(() => rm(home, { recursive: true, force: true }))
    let tick = 0
    const nextDate = () => new Date(Date.parse('2026-12-12T03:00:00.000Z') + (++tick) * 1000)
    const storeA = new SessionPolicyStore(home, nextDate, 3)
    const storeB = new SessionPolicyStore(home, nextDate, 3)

    // Parallel updates from two independent stores targeting distinct sessions must not overwrite each other
    await Promise.all([
      storeA.setConnectorEnabled('sess-a', 'amap', false),
      storeB.setConnectorEnabled('sess-b', 'github', false),
    ])
    const merged = await storeA.read()
    expect(Object.keys(merged.sessions).sort()).toEqual(['sess-a', 'sess-b'])

    // Synchronous guard reload picks up external write immediately
    await storeB.setConnectorEnabled('sess-sync', 'notion', false)
    expect(storeA.reloadIfChangedSyncBestEffort()).toEqual({ changed: true })
    expect(storeA.snapshot()?.sessions['sess-sync'].disabledConnectors).toEqual(['notion'])
    expect(storeA.reloadIfChangedSyncBestEffort()).toEqual({ changed: false })

    // Subagent explicit override with another disabled connector keeps empty override when that connector is deleted
    await storeA.setConnectorEnabled('sub-override', 'beta', false, { seedDisabled: ['alpha', 'beta'], keepEmptyOverride: true })
    await storeA.setConnectorEnabled('sub-override', 'alpha', true, { seedDisabled: ['alpha', 'beta'], keepEmptyOverride: true })
    await storeA.setConnectorEnabled('plain-sess', 'beta', false)
    // Add one more to exceed maxSessions=3 and prune oldest non-protected entry (sess-a)
    const capped = await storeA.read()
    expect(Object.keys(capped.sessions).length).toBeLessThanOrEqual(3)

    // Remove beta while preserving empty override for subagent only
    await storeA.setConnectorEnabled('sub-override', 'beta', false, { keepEmptyOverride: true })
    await storeA.setConnectorEnabled('plain-sess', 'beta', false)
    await storeA.removeConnectorEverywhere('beta', {
      shouldKeepEmpty: id => id === 'sub-override',
    })
    const afterRemove = await storeA.read()
    expect(afterRemove.sessions['sub-override']?.disabledConnectors).toEqual([])
    expect(afterRemove.sessions['plain-sess']).toBeUndefined()
  })
})
