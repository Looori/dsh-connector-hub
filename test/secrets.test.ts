import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  decodeSecret,
  DEFAULT_MAX_KEYRING_ENTRY_BYTES,
  encodeSecret,
  fitsInKeyringEntry,
  isEntryTooLargeError,
  isKeyringUnavailableError,
  isMissingEntryError,
  KEYCHAIN_SERVICE,
  KeychainSecretStore,
  KeyringUnavailableError,
  MAX_SECRET_CHUNKS,
  MemorySecretStore,
  SecretFormatError,
  splitSecretPayload,
} from '../packages/connector-hub/src/host/secrets'
import {
  redactSensitiveText,
  redactUrl,
  safeErrorMessage,
} from '../packages/connector-hub/src/host/redact'

const oauth = {
  v: 1,
  tokens: {
    access_token: 'access-value',
    refresh_token: 'refresh-value',
    expires_at: 1_800_000_000_000,
    scope: 'openid mcp:connect',
  },
  account: { name: 'Test User', workspace: 'Example' },
}
const apiKey = { v: 1, apiKey: 'api-key-value' }

describe('credential codec', () => {
  it('round-trips OAuth and API Key credentials', () => {
    expect(decodeSecret(encodeSecret(oauth))).toEqual(oauth)
    expect(decodeSecret(encodeSecret(apiKey))).toEqual(apiKey)
  })

  it('drops unknown fields when normalizing stored data', () => {
    const decoded = decodeSecret(JSON.stringify({
      ...oauth,
      unexpected: 'discard-me',
      tokens: { ...oauth.tokens, token_type: 'Bearer' },
    }))
    expect(decoded).toEqual(oauth)
  })

  it('rejects malformed JSON, unknown versions and missing fields', () => {
    expect(() => decodeSecret('{broken')).toThrowError(SecretFormatError)
    expect(() => decodeSecret(JSON.stringify({ ...apiKey, v: 2 }))).toThrowError(
      expect.objectContaining({ code: 'unsupported-version' }),
    )
    expect(() => decodeSecret(JSON.stringify({ v: 1, apiKey: '' }))).toThrow('non-empty apiKey')
    expect(() => decodeSecret(JSON.stringify({ v: 1, tokens: { access_token: 'x' } }))).toThrow('expires_at')
  })
})

describe('MemorySecretStore', () => {
  it('supports isolated read, overwrite, delete and missing-entry behavior', async () => {
    const store = new MemorySecretStore()
    expect(await store.read('notion')).toBeNull()
    await store.write('notion', oauth)
    await store.write('amap', apiKey)
    expect(await store.read('notion')).toEqual(oauth)
    expect(await store.read('amap')).toEqual(apiKey)

    await store.write('notion', { ...oauth, tokens: { ...oauth.tokens, access_token: 'replacement' } })
    expect((await store.read('notion')).tokens.access_token).toBe('replacement')
    expect(await store.delete('notion')).toBe(true)
    expect(await store.delete('notion')).toBe(false)
    expect(await store.read('notion')).toBeNull()
    expect(await store.read('amap')).toEqual(apiKey)
  })

  it('rejects invalid connector ids for every operation', async () => {
    const store = new MemorySecretStore()
    await expect(store.read('../notion')).rejects.toThrow('Invalid connector id')
    await expect(store.write('../notion', apiKey)).rejects.toThrow('Invalid connector id')
    await expect(store.delete('../notion')).rejects.toThrow('Invalid connector id')
  })
})

describe('KeychainSecretStore', () => {
  it('uses the fixed service and connector id as account', async () => {
    const entries = new Map()
    const calls = []
    const store = new KeychainSecretStore((service, account) => {
      calls.push({ service, account })
      const key = `${service}/${account}`
      if (!entries.has(key)) {
        entries.set(key, {
          value: null,
          setPassword(password) { this.value = password },
          getPassword() { return this.value },
          deleteCredential() {
            const existed = this.value !== null
            this.value = null
            return existed
          },
        })
      }
      return entries.get(key)
    })

    await store.write('notion', oauth)
    expect(await store.read('notion')).toEqual(oauth)
    expect(await store.delete('notion')).toBe(true)
    expect(await store.read('notion')).toBeNull()
    expect(calls.every(call => call.service === KEYCHAIN_SERVICE && call.account === 'notion')).toBe(true)
  })

  it('maps only NoEntry errors to missing credentials', async () => {
    const missing = new KeychainSecretStore(() => ({
      setPassword() {},
      getPassword() { throw new Error('NoEntry') },
      deleteCredential() { throw new Error('No entry found') },
    }))
    expect(await missing.read('notion')).toBeNull()
    expect(await missing.delete('notion')).toBe(false)

    const locked = new KeychainSecretStore(() => ({
      setPassword() {},
      getPassword() { throw new Error('Keychain is locked') },
      deleteCredential() { throw new Error('Keychain is locked') },
    }))
    await expect(locked.read('notion')).rejects.toBeInstanceOf(KeyringUnavailableError)
    await expect(locked.read('notion')).rejects.toThrow('Keychain is locked')
    await expect(locked.delete('notion')).rejects.toThrow('Keychain is locked')
  })

  it('recognizes cross-platform missing, locked/unavailable, and oversized keyring errors', () => {
    for (const msg of ['NoEntry', 'No entry found', 'errSecItemNotFound (-25300)', 'ERROR_NOT_FOUND 1168', 'Secret does not exist']) {
      expect(isMissingEntryError(new Error(msg))).toBe(true)
    }
    expect(isMissingEntryError(new Error('Keychain is locked'))).toBe(false)

    for (const msg of [
      'Keychain is locked',
      'User interaction is not allowed',
      'org.freedesktop.secrets service unknown',
      'DBus session bus error',
      'Secret Service collection is locked',
      'ERROR_NO_SUCH_LOGON_SESSION (1312)',
      'Windows Credential Manager access is denied',
      'PlatformFailure(keyutils error)',
    ]) {
      expect(isKeyringUnavailableError(new Error(msg))).toBe(true)
    }
    expect(isEntryTooLargeError(new Error('Windows ERROR_BAD_LENGTH (1783): The stub received bad data'))).toBe(true)
    expect(isEntryTooLargeError(new Error('Credential TooLong'))).toBe(true)
  })
})

describe('cross-platform credential chunking', () => {
  function cappedKeyring(maxBytes = 2_560, options: { failWriteAt?: (account: string) => Error | null } = {}) {
    const entries = new Map<string, string>()
    const factory = (service: string, account: string) => {
      const key = `${service}/${account}`
      return {
        setPassword(password: string) {
          const injected = options.failWriteAt?.(account) ?? null
          if (injected) throw injected
          if (!fitsInKeyringEntry(password, maxBytes)) {
            throw new Error('Windows ERROR_BAD_LENGTH (1783): The stub received bad data')
          }
          entries.set(key, password)
        },
        getPassword() {
          return entries.get(key) ?? null
        },
        deleteCredential() {
          return entries.delete(key)
        },
      }
    }
    return { entries, factory }
  }

  it('keeps small credentials in a plain single entry compatible with v0.1.0-v0.7.0', async () => {
    const ring = cappedKeyring(2_560)
    const store = new KeychainSecretStore(ring.factory)
    await store.write('notion', oauth)
    expect([...ring.entries.keys()]).toEqual([`${KEYCHAIN_SERVICE}/notion`])
    expect(JSON.parse(ring.entries.get(`${KEYCHAIN_SERVICE}/notion`)!)).toEqual(oauth)
    expect(await store.read('notion')).toEqual(oauth)
  })

  it('chunks large OAuth JWTs, CJK, and emoji payloads under both UTF-16LE and UTF-8 caps without splitting surrogates', async () => {
    const payload = {
      v: 1 as const,
      tokens: {
        access_token: `eyJ.${'a'.repeat(1_800)}.sig`,
        refresh_token: `ref.${'b'.repeat(1_800)}.sig`,
        expires_at: 1_800_000_000_000,
        scope: 'openid mcp:connect offline_access',
      },
      account: {
        name: `${'工作区'.repeat(250)}${'🚀'.repeat(200)}`,
      },
    }
    const ring = cappedKeyring(2_560)
    const store = new KeychainSecretStore(ring.factory)
    await store.write('notion', payload)

    expect(ring.entries.size).toBeGreaterThan(3)
    for (const [key, value] of ring.entries) {
      expect(fitsInKeyringEntry(value, DEFAULT_MAX_KEYRING_ENTRY_BYTES)).toBe(true)
      expect(fitsInKeyringEntry(value, 2_560)).toBe(true)
      expect(value).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
      if (key === `${KEYCHAIN_SERVICE}/notion`) {
        const manifest = JSON.parse(value)
        expect(manifest).toMatchObject({ v: 1, chunked: true })
        expect(value).not.toContain('eyJ.')
        expect(value).not.toContain('ref.')
      }
    }
    expect(await store.read('notion')).toEqual(payload)

    // Verify 16 KiB API Key fits within MAX_SECRET_CHUNKS and round-trips cleanly.
    const largeKey = { v: 1 as const, apiKey: 'k'.repeat(16 * 1024) }
    const chunks = splitSecretPayload(encodeSecret(largeKey), DEFAULT_MAX_KEYRING_ENTRY_BYTES)
    expect(chunks.length).toBeLessThanOrEqual(MAX_SECRET_CHUNKS)
    await store.write('amap', largeKey)
    expect(await store.read('amap')).toEqual(largeKey)
  })

  it('rolls back partial chunk writes and manifest failures without corrupting the previous generation', async () => {
    const first = {
      v: 1 as const,
      tokens: {
        access_token: `old-access-${'1'.repeat(1_500)}`,
        refresh_token: `old-refresh-${'1'.repeat(1_500)}`,
        expires_at: 1_800_000_000_000,
      },
    }
    const second = {
      v: 1 as const,
      tokens: {
        access_token: `new-access-${'2'.repeat(1_800)}`,
        refresh_token: `new-refresh-${'2'.repeat(1_800)}`,
        expires_at: 1_900_000_000_000,
      },
    }

    let failCount = 0
    const ring = cappedKeyring(2_560, {
      failWriteAt: account => {
        if (failCount === 1 && account.endsWith('.2')) {
          failCount = 2
          return new Error('Secret Service collection is locked')
        }
        return null
      },
    })
    const store = new KeychainSecretStore(ring.factory)
    await store.write('notion', first)
    const keysAfterFirst = [...ring.entries.keys()].sort()
    expect(keysAfterFirst.length).toBeGreaterThan(2)

    failCount = 1
    await expect(store.write('notion', second)).rejects.toBeInstanceOf(KeyringUnavailableError)
    expect([...ring.entries.keys()].sort()).toEqual(keysAfterFirst)
    expect(await store.read('notion')).toEqual(first)

    // Manifest commit failure also leaves the old generation untouched and cleans up new chunks.
    let failManifest = false
    const manifestFailRing = cappedKeyring(2_560, {
      failWriteAt: account => failManifest && account === 'notion' ? new Error('Keychain is locked') : null,
    })
    const manifestStore = new KeychainSecretStore(manifestFailRing.factory)
    await manifestStore.write('notion', first)
    const baselineKeys = [...manifestFailRing.entries.keys()].sort()
    failManifest = true
    await expect(manifestStore.write('notion', second)).rejects.toBeInstanceOf(KeyringUnavailableError)
    expect([...manifestFailRing.entries.keys()].sort()).toEqual(baselineKeys)
    expect(await manifestStore.read('notion')).toEqual(first)
  })

  it('cleans up old generation chunks on rotation, shrink to single entry, and delete', async () => {
    const ring = cappedKeyring(2_560)
    const store = new KeychainSecretStore(ring.factory)
    const large1 = { v: 1 as const, apiKey: 'a'.repeat(3_500) }
    const large2 = { v: 1 as const, apiKey: 'b'.repeat(2_800) }
    await store.write('notion', large1)
    const gen1Keys = [...ring.entries.keys()].filter(k => k.includes('.c.'))
    expect(gen1Keys.length).toBeGreaterThan(0)

    await store.write('notion', large2)
    expect(await store.read('notion')).toEqual(large2)
    for (const key of gen1Keys) expect(ring.entries.has(key)).toBe(false)

    // Shrink back to single unchunked entry: all chunks must be removed.
    await store.write('notion', apiKey)
    expect([...ring.entries.keys()]).toEqual([`${KEYCHAIN_SERVICE}/notion`])
    expect(await store.read('notion')).toEqual(apiKey)

    // Chunked delete removes manifest and every chunk even if one chunk already vanished.
    await store.write('notion', large1)
    const chunkKey = [...ring.entries.keys()].find(k => k.includes('.c.'))!
    ring.entries.delete(chunkKey)
    expect(await store.delete('notion')).toBe(true)
    expect(ring.entries.size).toBe(0)
    expect(await store.delete('notion')).toBe(false)
  })

  it('reads legacy oversized single entries and upgrades them to chunks on the next write', async () => {
    const ring = cappedKeyring(2_560)
    const legacy = { v: 1 as const, apiKey: 'legacy-'.padEnd(3_200, 'x') }
    ring.entries.set(`${KEYCHAIN_SERVICE}/notion`, encodeSecret(legacy))
    const store = new KeychainSecretStore(ring.factory)
    expect(await store.read('notion')).toEqual(legacy)

    await store.write('notion', legacy)
    expect(ring.entries.size).toBeGreaterThan(2)
    expect(await store.read('notion')).toEqual(legacy)
  })

  it('retries reads on concurrent generation rotation and fails closed on corruption or tampering', async () => {
    const entries = new Map<string, string>()
    const rotated = { v: 1 as const, apiKey: 'rotated-secret-value' }
    let simulateRace = true
    const store = new KeychainSecretStore((_service, account) => ({
      setPassword(value) { entries.set(account, value) },
      getPassword() {
        if (simulateRace && account.startsWith('notion.c.0123456789abcdef.')) {
          simulateRace = false
          entries.set('notion', encodeSecret(rotated))
          return null
        }
        return entries.get(account) ?? null
      },
      deleteCredential() { return entries.delete(account) },
    }))
    entries.set('notion', JSON.stringify({
      v: 1,
      chunked: true,
      gen: '0123456789abcdef',
      count: 2,
      sha256: createHash('sha256').update('unused', 'utf8').digest('hex'),
    }))
    expect(await store.read('notion')).toEqual(rotated)

    // Mixed inline + chunked, bad gen, oversized count, missing chunk, and bad checksum all fail closed.
    const validHash = createHash('sha256').update(encodeSecret(apiKey), 'utf8').digest('hex')
    for (const badManifest of [
      { v: 1, chunked: true, gen: '0123456789abcdef', count: 1, sha256: validHash, apiKey: 'smuggled' },
      { v: 1, chunked: true, gen: '../bad', count: 1, sha256: validHash },
      { v: 1, chunked: true, gen: '0123456789abcdef', count: MAX_SECRET_CHUNKS + 1, sha256: validHash },
      { v: 1, chunked: true, gen: '0123456789abcdef', count: 0, sha256: validHash },
      { v: 1, chunked: true, gen: '0123456789abcdef', count: 1, sha256: 'not-hex' },
    ]) {
      entries.clear()
      entries.set('notion', JSON.stringify(badManifest))
      await expect(store.read('notion')).rejects.toBeInstanceOf(SecretFormatError)
    }

    // Missing chunk without manifest change must throw SecretFormatError (not null).
    entries.clear()
    entries.set('notion', JSON.stringify({ v: 1, chunked: true, gen: 'fedcba9876543210', count: 1, sha256: validHash }))
    await expect(store.read('notion')).rejects.toThrow('chunk is missing')

    // Corrupted chunk content fails SHA-256 verification.
    entries.set('notion.c.fedcba9876543210.0', encodeSecret({ v: 1, apiKey: 'tampered' }))
    await expect(store.read('notion')).rejects.toThrow('checksum verification failed')

    // Invalid maxEntryBytes fails loudly.
    expect(() => new KeychainSecretStore(undefined, { maxEntryBytes: 128 })).toThrow(RangeError)
    expect(() => splitSecretPayload('abc', 128)).toThrow(RangeError)
  })

  it('distinguishes Linux/Windows/macOS unavailable errors containing "not found" from genuine missing entries', async () => {
    for (const msg of ['Secret Service: NoEntry', 'Windows Credential Manager: ERROR_NOT_FOUND (1168)']) {
      expect(isMissingEntryError(new Error(msg))).toBe(true)
      const missingStore = new KeychainSecretStore(() => ({
        setPassword() {},
        getPassword() { throw new Error(msg) },
        deleteCredential() { throw new Error(msg) },
      }))
      expect(await missingStore.read('notion')).toBeNull()
      expect(await missingStore.delete('notion')).toBe(false)
    }

    for (const msg of [
      'org.freedesktop.secrets was not found',
      'DBus session bus not found',
      'Secret Service collection does not exist',
      'Keychain file does not exist',
    ]) {
      expect(isMissingEntryError(new Error(msg))).toBe(false)
      const unavailableStore = new KeychainSecretStore(() => ({
        setPassword() {},
        getPassword() { throw new Error(msg) },
        deleteCredential() { throw new Error(msg) },
      }))
      await expect(unavailableStore.read('notion')).rejects.toBeInstanceOf(KeyringUnavailableError)
      await expect(unavailableStore.delete('notion')).rejects.toBeInstanceOf(KeyringUnavailableError)
    }
  })

  it('scrubs backend error messages that echo raw mid-chunk secrets and cleans corrupt-sha256 manifest chunks on delete', async () => {
    const secretFragment = 'RAW_CHUNK_FRAGMENT_987654'
    const leakyStore = new KeychainSecretStore(() => ({
      setPassword() { throw new Error(`Windows Credential Manager failed while saving ${secretFragment}`) },
      getPassword() { return null },
      deleteCredential() { return false },
    }))
    await expect(leakyStore.write('notion', { v: 1, apiKey: secretFragment }))
      .rejects.toThrow(expect.not.objectContaining({
        message: expect.stringContaining(secretFragment),
      }))

    const unrecognizedLeaky = new KeychainSecretStore(() => ({
      setPassword() { throw new Error(`WeirdBackend ${secretFragment}`) },
      getPassword() { return null },
      deleteCredential() { return false },
    }))
    await expect(unrecognizedLeaky.write('notion', { v: 1, apiKey: secretFragment }))
      .rejects.toThrow('OS keyring operation failed')
    await expect(unrecognizedLeaky.write('notion', { v: 1, apiKey: secretFragment }))
      .rejects.toThrow(expect.not.objectContaining({
        message: expect.stringContaining(secretFragment),
      }))

    // Corrupt sha256/v manifest still deletes its referenced bounded chunks on delete().
    const entries = new Map<string, string>()
    entries.set('notion', JSON.stringify({ v: 99, chunked: true, gen: '0123456789abcdef', count: 2, sha256: 'corrupt' }))
    entries.set('notion.c.0123456789abcdef.0', 'part0')
    entries.set('notion.c.0123456789abcdef.1', 'part1')
    const store = new KeychainSecretStore((_service, account) => ({
      setPassword(value) { entries.set(account, value) },
      getPassword() { return entries.get(account) ?? null },
      deleteCredential() { return entries.delete(account) },
    }))
    expect(await store.delete('notion')).toBe(true)
    expect(entries.size).toBe(0)
  })

  it('serializes concurrent chunked write/delete operations via keyring_<id> advisory lock without orphaning chunks', async () => {
    const lockDir = await mkdtemp(join(tmpdir(), 'connector-hub-keyring-lock-'))
    try {
      const entries = new Map<string, string>()
      const factory = (_service: string, account: string) => ({
        setPassword(value: string) { entries.set(account, value) },
        getPassword() { return entries.get(account) ?? null },
        deleteCredential() { return entries.delete(account) },
      })
      const writerA = new KeychainSecretStore(factory, { lockDirectory: lockDir })
      const writerB = new KeychainSecretStore(factory, { lockDirectory: lockDir })
      const largeA = { v: 1 as const, apiKey: 'a'.repeat(3_500) }
      const largeB = { v: 1 as const, apiKey: 'b'.repeat(3_500) }

      await Promise.all([
        writerA.write('notion', largeA),
        writerB.write('notion', largeB),
      ])
      const surviving = await writerA.read('notion')
      expect([largeA, largeB]).toContainEqual(surviving)
      const manifest = JSON.parse(entries.get('notion')!)
      const activeChunkCount = [...entries.keys()].filter(k => k.startsWith(`notion.c.${manifest.gen}.`)).length
      const orphanChunkCount = [...entries.keys()].filter(k => k.startsWith('notion.c.') && !k.startsWith(`notion.c.${manifest.gen}.`)).length
      expect(activeChunkCount).toBe(manifest.count)
      expect(orphanChunkCount).toBe(0)

      await Promise.all([
        writerA.write('notion', largeA),
        writerB.delete('notion'),
      ])
      const finalValue = await writerA.read('notion')
      if (finalValue === null) {
        expect([...entries.keys()].filter(k => k.startsWith('notion.c.'))).toEqual([])
        expect(entries.size).toBe(0)
      } else {
        const finalManifest = JSON.parse(entries.get('notion')!)
        expect([...entries.keys()].filter(k => k.startsWith('notion.c.') && !k.startsWith(`notion.c.${finalManifest.gen}.`))).toEqual([])
      }
    } finally {
      await rm(lockDir, { recursive: true, force: true })
    }
  })
})

describe('sensitive data redaction', () => {
  it('redacts sensitive URL credentials and preserves non-sensitive location data', () => {
    const result = redactUrl('https://user:password@mcp.example.com/mcp?key=secret&org=1&access_token=token&ak=another#token=fragment')
    expect(result).toContain('https://REDACTED:REDACTED@mcp.example.com/mcp?')
    expect(result).toContain('org=1')
    expect(result).toContain('key=REDACTED')
    expect(result).toContain('access_token=REDACTED')
    expect(result).toContain('ak=REDACTED')
    expect(result).not.toContain('password')
    expect(result).not.toContain('secret')
    expect(result).not.toContain('token=token')
    expect(result).not.toContain('fragment')
  })

  it('does not return malformed input that may contain a credential', () => {
    expect(redactUrl('not a URL?key=secret')).toBe('REDACTED_INVALID_URL')
  })

  it('redacts bearer tokens, query parameters and JSON token fields in errors', () => {
    const message = 'fetch https://example.com/mcp?key=query-secret failed: Bearer bearer-secret {"access_token":"json-secret"}'
    const result = safeErrorMessage(new Error(message))
    expect(result).toContain('key=REDACTED')
    expect(result).toContain('Bearer REDACTED')
    expect(result).toContain('"access_token":"REDACTED"')
    expect(result).not.toContain('query-secret')
    expect(result).not.toContain('bearer-secret')
    expect(result).not.toContain('json-secret')
  })

  it('redacts custom Token headers and token fields reflected by upstream tools', () => {
    const result = safeErrorMessage(new Error('GetToken not found, token:reflected-secret; mcp_token=header-secret {"token":"json-secret"}'))
    expect(result).toContain('token:REDACTED')
    expect(result).toContain('mcp_token=REDACTED')
    expect(result).toContain('"token":"REDACTED"')
    expect(result).not.toContain('reflected-secret')
    expect(result).not.toContain('header-secret')
    expect(result).not.toContain('json-secret')
  })

  it('includes nested causes without exposing their credentials', () => {
    const error = new Error('MCP mount failed', {
      cause: new Error('upstream rejected Bearer cause-secret', {
        cause: new Error('{"access_token":"nested-secret"}'),
      }),
    })
    const result = safeErrorMessage(error)
    expect(result).toContain('MCP mount failed')
    expect(result).toContain('Bearer REDACTED')
    expect(result).toContain('"access_token":"REDACTED"')
    expect(result).not.toContain('cause-secret')
    expect(result).not.toContain('nested-secret')
  })

  it('includes structured HTTP status in safe upstream error summaries', () => {
    const error = Object.assign(new Error('Error POSTing to endpoint: '), { status: 403, statusText: 'Forbidden' })
    expect(safeErrorMessage(error)).toBe('Error POSTing to endpoint:  (HTTP 403 Forbidden)')
  })

  it('bounds safe error summaries and leaves ordinary errors readable', () => {
    expect(safeErrorMessage(new Error('Connection refused'))).toBe('Connection refused')
    expect(safeErrorMessage('x'.repeat(400), 100)).toHaveLength(101)
    expect(redactSensitiveText('ordinary message')).toBe('ordinary message')
  })
})
