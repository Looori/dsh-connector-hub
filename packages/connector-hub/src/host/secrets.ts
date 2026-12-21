import { createHash, randomBytes } from 'node:crypto'
import { Entry } from '@napi-rs/keyring'
import { CONNECTOR_ID_PATTERN } from '../shared/config'
import { withFileLock } from './atomic-file'

export const KEYCHAIN_SERVICE = 'dsh-connector-hub'
export const SECRET_VERSION = 1
/** Safe chunk ceiling below Windows Credential Manager's 2,560-byte CredentialBlob limit. */
export const DEFAULT_MAX_KEYRING_ENTRY_BYTES = 2_048
/** Covers worst-case JSON-escaped 16 KiB API keys (up to ~96 chunks) and large OAuth JWT bundles. */
export const MAX_SECRET_CHUNKS = 128

const MIN_MAX_ENTRY_BYTES = 512
const MAX_MAX_ENTRY_BYTES = 16_384
const CHUNK_GEN_PATTERN = /^[a-f0-9]{16}$/
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/
const MAX_READ_RETRIES = 2

export interface OAuthTokens {
  access_token: string
  refresh_token?: string
  /** Unix epoch milliseconds. */
  expires_at: number
  scope?: string
}

export interface OAuthSecret {
  v: 1
  tokens: OAuthTokens
  account?: Record<string, unknown>
}

export interface ApiKeySecret {
  v: 1
  apiKey: string
}

export type ConnectorSecret = OAuthSecret | ApiKeySecret

export interface SecretStore {
  read(id: string): Promise<ConnectorSecret | null>
  write(id: string, secret: ConnectorSecret): Promise<void>
  delete(id: string): Promise<boolean>
}

export class SecretFormatError extends Error {
  constructor(message: string, readonly code: 'invalid' | 'unsupported-version') {
    super(message)
    this.name = 'SecretFormatError'
  }
}

export class KeyringUnavailableError extends Error {
  constructor(message: string) {
    super(message.startsWith('OS keyring unavailable:') ? message : `OS keyring unavailable: ${message}`)
    this.name = 'KeyringUnavailableError'
  }
}

interface ChunkRef {
  gen: string
  count: number
}

interface ChunkManifest extends ChunkRef {
  v: 1
  chunked: true
  sha256: string
}

export function encodeSecret(secret: ConnectorSecret): string {
  return JSON.stringify(normalizeSecret(secret))
}

export function decodeSecret(serialized: string): ConnectorSecret {
  let value: unknown
  try {
    value = JSON.parse(serialized)
  } catch {
    throw new SecretFormatError('Stored credential is not valid JSON', 'invalid')
  }
  return normalizeSecret(value)
}

/** Return true when `text` fits within `maxBytes` under both UTF-16LE (Windows) and UTF-8 limits. */
export function fitsInKeyringEntry(text: string, maxBytes: number): boolean {
  return text.length * 2 <= maxBytes && Buffer.byteLength(text, 'utf8') <= maxBytes
}

/** Split a string on Unicode code-point boundaries so every chunk fits both UTF-16LE and UTF-8 byte caps. */
export function splitSecretPayload(text: string, maxBytes: number): string[] {
  if (!Number.isInteger(maxBytes) || maxBytes < MIN_MAX_ENTRY_BYTES || maxBytes > MAX_MAX_ENTRY_BYTES) {
    throw new RangeError(`maxEntryBytes must be an integer between ${MIN_MAX_ENTRY_BYTES} and ${MAX_MAX_ENTRY_BYTES}`)
  }
  if (fitsInKeyringEntry(text, maxBytes)) return [text]
  const chunks: string[] = []
  let start = 0
  let utf16Bytes = 0
  let utf8Bytes = 0
  let index = 0

  while (index < text.length) {
    const codePoint = text.codePointAt(index)!
    const step = codePoint > 0xFFFF ? 2 : 1
    const nextUtf16 = step * 2
    const nextUtf8 = codePoint <= 0x7F ? 1 : codePoint <= 0x7FF ? 2 : codePoint <= 0xFFFF ? 3 : 4
    if (index > start && (utf16Bytes + nextUtf16 > maxBytes || utf8Bytes + nextUtf8 > maxBytes)) {
      chunks.push(text.slice(start, index))
      start = index
      utf16Bytes = 0
      utf8Bytes = 0
    }
    utf16Bytes += nextUtf16
    utf8Bytes += nextUtf8
    index += step
  }
  if (start < text.length) chunks.push(text.slice(start))
  return chunks
}

/** In-memory implementation stores serialized values to exercise the same codec boundary. */
export class MemorySecretStore implements SecretStore {
  private readonly values = new Map<string, string>()

  async read(id: string): Promise<ConnectorSecret | null> {
    assertConnectorId(id)
    const value = this.values.get(id)
    return value === undefined ? null : decodeSecret(value)
  }

  async write(id: string, secret: ConnectorSecret): Promise<void> {
    assertConnectorId(id)
    this.values.set(id, encodeSecret(secret))
  }

  async delete(id: string): Promise<boolean> {
    assertConnectorId(id)
    return this.values.delete(id)
  }
}

export interface KeyringEntry {
  setPassword(password: string): void
  getPassword(): string | null | undefined
  deleteCredential(): boolean
}

export interface KeychainSecretStoreOptions {
  /** Per-entry byte cap applied to both UTF-16LE and UTF-8 encodings (defaults to 2048). */
  maxEntryBytes?: number
  /** Optional directory for cross-process advisory locks (`keyring_<id>`). */
  lockDirectory?: string
}

type EntryFactory = (service: string, account: string) => KeyringEntry

/**
 * Cross-platform OS keychain store (macOS Keychain, Windows Credential Manager, Linux Secret Service).
 * Small credentials persist as a single plain JSON entry (compatible with v0.1.0-v0.7.0); payloads
 * exceeding `maxEntryBytes` transparently split into generation-stamped, SHA-256-verified chunks.
 * Lock ordering is strictly outer (`<id>` in OAuthTokenRefresher) -> inner (`keyring_<id>`).
 * Tests inject an Entry factory and never touch real OS credentials.
 */
export class KeychainSecretStore implements SecretStore {
  private readonly maxEntryBytes: number
  private readonly lockDirectory?: string

  constructor(
    private readonly entryFactory: EntryFactory = (service, account) => new Entry(service, account),
    options: KeychainSecretStoreOptions = {},
  ) {
    const maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_KEYRING_ENTRY_BYTES
    if (!Number.isInteger(maxEntryBytes) || maxEntryBytes < MIN_MAX_ENTRY_BYTES || maxEntryBytes > MAX_MAX_ENTRY_BYTES) {
      throw new RangeError(`maxEntryBytes must be an integer between ${MIN_MAX_ENTRY_BYTES} and ${MAX_MAX_ENTRY_BYTES}`)
    }
    this.maxEntryBytes = maxEntryBytes
    this.lockDirectory = options.lockDirectory
  }

  async read(id: string): Promise<ConnectorSecret | null> {
    assertConnectorId(id)
    for (let attempt = 0; attempt <= MAX_READ_RETRIES; attempt += 1) {
      const raw = this.readRaw(id)
      if (raw === null) return null

      const parsed = parseJsonObjectOrThrow(raw)
      if (!Object.hasOwn(parsed, 'chunked')) return normalizeSecret(parsed)

      const manifest = normalizeChunkManifest(parsed)
      const parts: string[] = []
      let missingChunk = false
      for (let i = 0; i < manifest.count; i += 1) {
        const part = this.readRaw(chunkAccount(id, manifest.gen, i))
        if (part === null) {
          missingChunk = true
          break
        }
        parts.push(part)
      }

      if (missingChunk) {
        if (attempt < MAX_READ_RETRIES) {
          const currentRaw = this.readRaw(id)
          if (currentRaw === null) return null
          const currentManifest = tryParseChunkManifest(currentRaw)
          if (!currentManifest || currentManifest.gen !== manifest.gen) continue
        }
        throw new SecretFormatError('Stored credential chunk is missing', 'invalid')
      }

      const payload = parts.join('')
      if (sha256Hex(payload) !== manifest.sha256) {
        if (attempt < MAX_READ_RETRIES) {
          const currentRaw = this.readRaw(id)
          if (currentRaw === null) return null
          const currentManifest = tryParseChunkManifest(currentRaw)
          if (!currentManifest || currentManifest.gen !== manifest.gen) continue
        }
        throw new SecretFormatError('Stored credential checksum verification failed', 'invalid')
      }

      return decodeSecret(payload)
    }
    /* v8 ignore next */
    throw new SecretFormatError('Stored credential changed while reading', 'invalid')
  }

  write(id: string, secret: ConnectorSecret): Promise<void> {
    assertConnectorId(id)
    return this.withKeyringLock(id, async () => {
      const payload = encodeSecret(secret)
      const previousRef = this.readExistingChunkRefForCleanup(id)

      if (fitsInKeyringEntry(payload, this.maxEntryBytes)) {
        this.writeRaw(id, payload)
        if (previousRef) this.cleanupChunkRefBestEffort(id, previousRef)
        return
      }

      const chunks = splitSecretPayload(payload, this.maxEntryBytes)
      if (chunks.length > MAX_SECRET_CHUNKS) {
        throw new SecretFormatError('Credential exceeds maximum supported chunk count', 'invalid')
      }

      let gen = randomBytes(8).toString('hex')
      if (previousRef && gen === previousRef.gen) {
        gen = randomBytes(8).toString('hex')
      }
      const manifest: ChunkManifest = {
        v: SECRET_VERSION,
        chunked: true,
        gen,
        count: chunks.length,
        sha256: sha256Hex(payload),
      }
      const manifestText = JSON.stringify(manifest)
      if (!fitsInKeyringEntry(manifestText, this.maxEntryBytes)) {
        throw new SecretFormatError('Credential manifest exceeds keyring entry size limit', 'invalid')
      }

      let written = 0
      try {
        for (let i = 0; i < chunks.length; i += 1) {
          this.writeRaw(chunkAccount(id, gen, i), chunks[i])
          written += 1
        }
        this.writeRaw(id, manifestText)
      } catch (error) {
        this.deleteChunkRangeBestEffort(id, gen, written)
        throw error
      }

      if (previousRef) this.cleanupChunkRefBestEffort(id, previousRef)
    })
  }

  delete(id: string): Promise<boolean> {
    assertConnectorId(id)
    return this.withKeyringLock(id, async () => {
      const chunkRef = this.readExistingChunkRefForCleanup(id)
      let deleted: boolean
      try {
        deleted = this.entryFactory(KEYCHAIN_SERVICE, id).deleteCredential()
      } catch (error) {
        if (isMissingEntryError(error)) deleted = false
        else throw wrapKeyringError(error)
      }
      if (chunkRef) this.cleanupChunkRefBestEffort(id, chunkRef)
      return deleted
    })
  }

  private withKeyringLock<T>(id: string, operation: () => Promise<T>): Promise<T> {
    if (!this.lockDirectory) return operation()
    // Underscore prefix is strictly disjoint from CONNECTOR_ID_PATTERN (`^[a-z0-9-]{1,24}$`).
    return withFileLock(this.lockDirectory, `keyring_${id}`, operation)
  }

  private readRaw(account: string): string | null {
    try {
      const value = this.entryFactory(KEYCHAIN_SERVICE, account).getPassword()
      return value === null || value === undefined ? null : value
    } catch (error) {
      if (isMissingEntryError(error)) return null
      throw wrapKeyringError(error)
    }
  }

  private writeRaw(account: string, value: string): void {
    try {
      this.entryFactory(KEYCHAIN_SERVICE, account).setPassword(value)
    } catch (error) {
      throw wrapKeyringError(error)
    }
  }

  private readExistingChunkRefForCleanup(id: string): ChunkRef | null {
    const raw = this.readRaw(id)
    if (raw === null) return null
    return tryParseChunkRef(raw)
  }

  private cleanupChunkRefBestEffort(id: string, ref: ChunkRef): void {
    this.deleteChunkRangeBestEffort(id, ref.gen, ref.count)
  }

  private deleteChunkRangeBestEffort(id: string, gen: string, count: number): void {
    for (let i = 0; i < count; i += 1) {
      try {
        this.entryFactory(KEYCHAIN_SERVICE, chunkAccount(id, gen, i)).deleteCredential()
      } catch {
        // Best-effort cleanup; never overwrite an active write error or committed secret.
      }
    }
  }
}

function chunkAccount(id: string, gen: string, index: number): string {
  return `${id}.c.${gen}.${index}`
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function parseJsonObjectOrThrow(serialized: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(serialized)
  } catch {
    throw new SecretFormatError('Stored credential is not valid JSON', 'invalid')
  }
  if (!isRecord(value)) throw new SecretFormatError('Stored credential must be an object', 'invalid')
  return value
}

/** Extract bounded `gen` + `count` even if `sha256` or `v` was corrupted, so delete/overwrite can clean chunks. */
function tryParseChunkRef(serialized: string): ChunkRef | null {
  try {
    const parsed = JSON.parse(serialized)
    if (!isRecord(parsed) || !Object.hasOwn(parsed, 'chunked')) return null
    if (typeof parsed.gen !== 'string' || !CHUNK_GEN_PATTERN.test(parsed.gen)) return null
    if (typeof parsed.count !== 'number' || !Number.isInteger(parsed.count)
      || parsed.count < 1 || parsed.count > MAX_SECRET_CHUNKS) {
      return null
    }
    return { gen: parsed.gen, count: parsed.count }
  } catch {
    return null
  }
}

function tryParseChunkManifest(serialized: string): ChunkManifest | null {
  try {
    const parsed = JSON.parse(serialized)
    if (!isRecord(parsed) || !Object.hasOwn(parsed, 'chunked')) return null
    return normalizeChunkManifest(parsed)
  } catch {
    return null
  }
}

function normalizeChunkManifest(value: Record<string, unknown>): ChunkManifest {
  if (value.v !== SECRET_VERSION) {
    throw new SecretFormatError('Unsupported credential version', 'unsupported-version')
  }
  if (Object.hasOwn(value, 'apiKey') || Object.hasOwn(value, 'tokens')) {
    throw new SecretFormatError('Chunk manifest must not contain inline credential fields', 'invalid')
  }
  if (value.chunked !== true) {
    throw new SecretFormatError('Invalid credential chunk manifest flag', 'invalid')
  }
  if (typeof value.gen !== 'string' || !CHUNK_GEN_PATTERN.test(value.gen)) {
    throw new SecretFormatError('Invalid credential chunk generation', 'invalid')
  }
  if (typeof value.count !== 'number' || !Number.isInteger(value.count)
    || value.count < 1 || value.count > MAX_SECRET_CHUNKS) {
    throw new SecretFormatError('Invalid credential chunk count', 'invalid')
  }
  if (typeof value.sha256 !== 'string' || !SHA256_HEX_PATTERN.test(value.sha256)) {
    throw new SecretFormatError('Invalid credential chunk checksum', 'invalid')
  }
  return {
    v: SECRET_VERSION,
    chunked: true,
    gen: value.gen,
    count: value.count,
    sha256: value.sha256,
  }
}

function normalizeSecret(value: unknown): ConnectorSecret {
  if (!isRecord(value)) throw new SecretFormatError('Stored credential must be an object', 'invalid')
  if (value.v !== SECRET_VERSION) {
    throw new SecretFormatError('Unsupported credential version', 'unsupported-version')
  }
  if (Object.hasOwn(value, 'chunked')) {
    throw new SecretFormatError('Chunk manifest must not be decoded as a raw credential', 'invalid')
  }

  if (Object.hasOwn(value, 'apiKey')) {
    if (typeof value.apiKey !== 'string' || value.apiKey.length === 0) {
      throw new SecretFormatError('API Key credential requires a non-empty apiKey', 'invalid')
    }
    return { v: SECRET_VERSION, apiKey: value.apiKey }
  }

  if (!isRecord(value.tokens)) throw new SecretFormatError('OAuth credential requires tokens', 'invalid')
  const tokens = value.tokens
  if (typeof tokens.access_token !== 'string' || tokens.access_token.length === 0) {
    throw new SecretFormatError('OAuth credential requires access_token', 'invalid')
  }
  if (tokens.refresh_token !== undefined && typeof tokens.refresh_token !== 'string') {
    throw new SecretFormatError('OAuth refresh_token must be a string', 'invalid')
  }
  if (typeof tokens.expires_at !== 'number' || !Number.isFinite(tokens.expires_at)) {
    throw new SecretFormatError('OAuth expires_at must be a finite Unix millisecond timestamp', 'invalid')
  }
  if (tokens.scope !== undefined && typeof tokens.scope !== 'string') {
    throw new SecretFormatError('OAuth scope must be a string', 'invalid')
  }
  if (value.account !== undefined && !isRecord(value.account)) {
    throw new SecretFormatError('OAuth account must be an object', 'invalid')
  }

  return {
    v: SECRET_VERSION,
    tokens: {
      access_token: tokens.access_token,
      ...(tokens.refresh_token === undefined ? {} : { refresh_token: tokens.refresh_token }),
      expires_at: tokens.expires_at,
      ...(tokens.scope === undefined ? {} : { scope: tokens.scope }),
    },
    ...(value.account === undefined ? {} : { account: structuredClone(value.account) }),
  }
}

function assertConnectorId(id: string): void {
  if (!CONNECTOR_ID_PATTERN.test(id)) throw new Error('Invalid connector id for credential storage')
}

const UNAMBIGUOUS_MISSING_PATTERN = /\b(?:noentry|errsecitemnotfound|error_not_found|1168)\b|-25300|no entry found|no matching entry/i
const AMBIGUOUS_MISSING_PATTERN = /not found|does not exist/i

export function isMissingEntryError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  if (UNAMBIGUOUS_MISSING_PATTERN.test(message)) return true
  if (isKeyringUnavailableError(error)) return false
  return AMBIGUOUS_MISSING_PATTERN.test(message)
}

export function isKeyringUnavailableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /keychain is locked|keyring.{0,20}locked|collection.{0,20}locked|org\.freedesktop\.secrets|\bdbus\b|serviceunknown|secret service.{0,40}(?:unavailable|not found|does not exist|locked|failed|error|disconnected|unknown|missing)|credential manager.{0,40}(?:unavailable|locked|failed|error|access|denied|inaccessible)|user interaction is not allowed|prompt dismissed|no such logon session|error_no_such_logon_session|\b1312\b|keyutils|platformfailure|platform failure|access is denied|access denied|keychain.{0,20}(?:file )?(?:does not exist|not found|unavailable)/i.test(message)
}

export function isEntryTooLargeError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /stub received bad data|error_bad_length|\b1783\b|too ?long|exceeds.{0,20}(?:limit|size)/i.test(message)
}

/**
 * Emit category-sanitized keyring errors without echoing arbitrary backend text,
 * which could otherwise contain raw credential fragments or mid-string chunk slices.
 */
function wrapKeyringError(error: unknown): Error {
  if (error instanceof SecretFormatError || error instanceof KeyringUnavailableError) return error
  const message = error instanceof Error ? error.message : String(error)
  if (isEntryTooLargeError(error)) {
    return new KeyringUnavailableError('OS keyring entry exceeds platform size limit')
  }
  if (/keychain is locked|keyring.{0,20}locked|collection.{0,20}locked/i.test(message)) {
    return new KeyringUnavailableError('Keychain is locked')
  }
  if (/org\.freedesktop\.secrets|\bdbus\b|serviceunknown|secret service/i.test(message)) {
    return new KeyringUnavailableError('Linux Secret Service / D-Bus is unavailable')
  }
  if (/user interaction is not allowed|prompt dismissed|access is denied|access denied/i.test(message)) {
    return new KeyringUnavailableError('OS keyring denied access')
  }
  if (/no such logon session|error_no_such_logon_session|\b1312\b/i.test(message)) {
    return new KeyringUnavailableError('Windows logon session is unavailable for Credential Manager')
  }
  if (isKeyringUnavailableError(error)) {
    return new KeyringUnavailableError('OS keyring backend failure')
  }
  const codeMatch = message.match(/\b(?:ERROR_[A-Z0-9_]{2,48}|OSStatus\s*-?\d+|-?\d{4,6})\b/)
  return new Error(codeMatch ? `OS keyring operation failed (${codeMatch[0]})` : 'OS keyring operation failed')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
