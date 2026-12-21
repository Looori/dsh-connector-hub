import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'

export interface FileFingerprint {
  mtimeMs: number
  ctimeMs: number
  size: number
  ino: number
}

export interface StableReadOptions<T> {
  filePath: string
  empty: () => T
  parse: (value: unknown) => T
  invalidJsonError: () => Error
  changedError: () => Error
  maxAttempts?: number
}

const LOCK_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const WINDOWS_RETRYABLE_RENAME_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])

export async function renameWithRetry(
  from: string,
  to: string,
  options: {
    platform?: NodeJS.Platform
    renameImpl?: (source: string, target: string) => Promise<void>
    maxAttempts?: number
    baseDelayMs?: number
  } = {},
): Promise<void> {
  const platform = options.platform ?? process.platform
  const renameImpl = options.renameImpl ?? rename
  const maxAttempts = platform === 'win32' ? Math.max(1, options.maxAttempts ?? 4) : 1
  const baseDelayMs = options.baseDelayMs ?? 15

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      await renameImpl(from, to)
      return
    } catch (error) {
      const retryable = platform === 'win32' && attempt + 1 < maxAttempts
        && [...WINDOWS_RETRYABLE_RENAME_CODES].some(code => isErrorCode(error, code))
      if (!retryable) throw error
      await new Promise(resolveDelay => setTimeout(resolveDelay, baseDelayMs * (2 ** attempt)))
    }
  }
}

export async function writeAtomically(path: string, contents: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    const handle = await open(temporary, 'wx', 0o600)
    try {
      await handle.writeFile(contents, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await renameWithRetry(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

export async function fingerprintFile(path: string): Promise<FileFingerprint | null> {
  try {
    return fingerprintFromStats(await stat(path))
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return null
    throw error
  }
}

export function fingerprintFileSync(path: string): FileFingerprint | null {
  try {
    return fingerprintFromStats(statSync(path))
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return null
    throw error
  }
}

function fingerprintFromStats(info: {
  mtimeMs: number
  ctimeMs: number
  size: number
  ino: number
}): FileFingerprint {
  return { mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, size: info.size, ino: info.ino }
}

export function sameFingerprint(left: FileFingerprint | null, right: FileFingerprint | null): boolean {
  if (left === null || right === null) return left === right
  return left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs
    && left.size === right.size && left.ino === right.ino
}

export async function readConfigFile<T>(options: StableReadOptions<T>): Promise<{
  config: T
  fingerprint: FileFingerprint | null
}> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 5)
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const before = await fingerprintFile(options.filePath)
    if (before === null) return { config: options.empty(), fingerprint: null }

    let text: string
    try {
      text = await readFile(options.filePath, 'utf8')
    } catch (error) {
      if (isErrorCode(error, 'ENOENT')) {
        return { config: options.empty(), fingerprint: null }
      }
      throw error
    }

    const after = await fingerprintFile(options.filePath)
    if (!sameFingerprint(before, after)) {
      if (attempt + 1 < maxAttempts) {
        await new Promise(resolveDelay => setTimeout(resolveDelay, 10))
        continue
      }
      throw options.changedError()
    }

    let value: unknown
    try {
      value = JSON.parse(text)
    } catch {
      throw options.invalidJsonError()
    }
    return { config: options.parse(value), fingerprint: after }
  }
  /* v8 ignore next */
  throw options.changedError()
}

export async function withFileLock<T>(
  directory: string,
  id: string,
  operation: () => Promise<T>,
  staleMs = 30_000,
): Promise<T> {
  if (!LOCK_ID_PATTERN.test(id)) {
    throw new Error('Lock identifier must contain only ASCII letters, digits, hyphens, or underscores')
  }
  await mkdir(directory, { recursive: true })
  const path = resolve(directory, `${id}.lock`)
  let handle
  while (!handle) {
    try {
      handle = await open(path, 'wx', 0o600)
      await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }), 'utf8')
    } catch (error) {
      if (!isErrorCode(error, 'EEXIST')) {
        await handle?.close().catch(() => {})
        throw error
      }
      const info = await stat(path).catch(statError => {
        if (isErrorCode(statError, 'ENOENT')) return null
        throw statError
      })
      if (info && Date.now() - info.mtimeMs > staleMs) await unlink(path).catch(() => {})
      else await new Promise(resolveDelay => setTimeout(resolveDelay, 25))
    }
  }
  try {
    return await operation()
  } finally {
    await handle.close()
    await unlink(path).catch(() => {})
  }
}

export function isErrorCode(error: unknown, code: string): boolean {
  return error !== null && typeof error === 'object' && 'code' in error && error.code === code
}
