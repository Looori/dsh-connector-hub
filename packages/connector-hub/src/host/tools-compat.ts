import { createHash } from 'node:crypto'

export interface ToolSchemaLike {
  name: string
}

export interface ToolRuntimeCompat {
  schemas?(scope?: unknown): ReadonlyArray<ToolSchemaLike>
  getAll?(scope?: unknown): ReadonlyArray<ToolSchemaLike>
  restrict(filter: { allow?: readonly string[], deny?: readonly string[] }): () => void
  guard?(guard: (exec: { name: string, arguments?: unknown }) => string | undefined): () => void
}

/**
 * List tool names registered on a DSH `ToolsService` across both `0.2.1`/`0.2.2`
 * (`schemas`) and `0.2.3+` (`getAll`), returning `null` when the service is absent or
 * its selected root throws `TOOL_REGISTRY_UNAVAILABLE`.
 */
export function tryListRegisteredToolNames(
  runtime: Pick<ToolRuntimeCompat, 'schemas' | 'getAll'> | undefined,
  scope?: unknown,
): string[] | null {
  if (!runtime) return null
  try {
    if (typeof runtime.schemas === 'function') {
      return runtime.schemas(scope).map(entry => entry.name)
    }
    if (typeof runtime.getAll === 'function') {
      return runtime.getAll(scope).map(entry => entry.name)
    }
    return []
  } catch (error) {
    if (isToolRegistryUnavailableError(error)) return null
    throw error
  }
}

export function isToolRegistryUnavailableError(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const candidate = error as { code?: unknown, name?: unknown }
  return candidate.code === 'TOOL_REGISTRY_UNAVAILABLE' || candidate.name === 'ToolRegistryUnavailableError'
}

/**
 * On DSH `0.2.3+` (`getAll` without `schemas`), `tools.restrict({ deny })`
 * accepts any name (including bindings hidden under a PTC root), whereas on
 * `0.2.1` (`schemas`), `restrict({ deny })` rejects names not yet registered.
 */
export function supportsArbitraryDeny(
  runtime: Pick<ToolRuntimeCompat, 'schemas' | 'getAll'> | undefined,
): boolean {
  return Boolean(runtime && typeof runtime.schemas !== 'function' && typeof runtime.getAll === 'function')
}

const MAX_PUBLIC_NAME_LENGTH = 64
const INVALID_NAME_CHARS = /[^A-Za-z0-9_-]/g
const HASH_LENGTH = 12

/** Mirrors @deepseek-ai/dsh-mcp-client `publicToolName` naming invariants. */
export function publicToolName(serverName: string, rawName: string): string {
  const joined = `mcp__${serverName}__${rawName}`
  const normalized = joined.replace(INVALID_NAME_CHARS, '_')
  if (normalized === joined && normalized.length <= MAX_PUBLIC_NAME_LENGTH) return normalized
  const hash = createHash('sha256').update(`${serverName}\0${rawName}`).digest('hex').slice(0, HASH_LENGTH)
  return `${normalized.slice(0, MAX_PUBLIC_NAME_LENGTH - HASH_LENGTH - 1)}_${hash}`
}
