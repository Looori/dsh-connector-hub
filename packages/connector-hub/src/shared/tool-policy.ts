export const MAX_DISABLED_TOOLS = 256
export const MAX_TOOL_NAME_LENGTH = 128

export const READ_ONLY_RESOURCE_METHODS: ReadonlySet<string> = new Set([
  'resources/list',
  'resources/templates/list',
  'resources/read',
])

export interface ConnectorToolPolicy {
  readOnly?: boolean
  disabledTools?: string[]
  /** When false, hard-block all MCP `resources/*` requests inside the local gateway. Default: true (omitted). */
  allowResources?: boolean
}

export interface ToolAnnotations {
  readOnlyHint?: boolean
  destructiveHint?: boolean
  idempotentHint?: boolean
  openWorldHint?: boolean
}

export interface UpstreamToolSummary {
  name: string
  description?: string
  annotations?: ToolAnnotations
}

export type ReadOnlyReason =
  | 'annotation-destructive'
  | 'annotation-read-only'
  | 'annotation-write'
  | 'catalog-probe'
  | 'name-mutating'
  | 'name-read-only'
  | 'unknown-fail-closed'

export type ToolBlockReason = 'disabled' | 'read-only' | 'unverified'

export interface ToolReadOnlyAssessment {
  readOnly: boolean
  reason: ReadOnlyReason
}

export interface ToolPolicyEvaluation extends ToolReadOnlyAssessment {
  allowed: boolean
  blockedBy: ToolBlockReason | null
}

export interface ConnectorToolInfo extends ToolPolicyEvaluation {
  name: string
  publicName: string
  description: string | null
}

// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/

/**
 * Unambiguous mutating verbs: presence anywhere in a tool name disqualifies
 * it from heuristic read-only approval (fail-closed).
 */
const ALWAYS_MUTATING_TOKENS = new Set([
  'add', 'alter', 'amend', 'append', 'apply', 'approve', 'archive', 'assign',
  'ban', 'bind', 'broadcast', 'bump', 'buy', 'cancel', 'change', 'charge',
  'checkin', 'checkout', 'claim', 'clear', 'clone', 'close', 'complete',
  'confirm', 'convert', 'copy', 'correct', 'create', 'decrement', 'del',
  'delete', 'deny', 'deploy', 'deposit', 'destroy', 'detach', 'disable',
  'dismiss', 'dispatch', 'dm', 'draft', 'drop', 'duplicate', 'edit', 'email',
  'enable', 'erase', 'escalate', 'eval', 'exec', 'execute', 'fill', 'finish',
  'flush', 'fork', 'freeze', 'grant', 'import', 'increment', 'insert',
  'install', 'invite', 'invoke', 'join', 'kick', 'kill', 'leave', 'lock',
  'merge', 'migrate', 'mint', 'modify', 'mount', 'move', 'mutate', 'mute',
  'override', 'overwrite', 'patch', 'pause', 'pay', 'prune', 'publish',
  'purchase', 'purge', 'push', 'put', 'reboot', 'redeem', 'refund', 'register',
  'reject', 'remind', 'remove', 'rename', 'reopen', 'replace', 'reschedule',
  'reset', 'restart', 'restore', 'resume', 'revert', 'revise', 'revoke', 'rm',
  'rollback', 'rotate', 'save', 'send', 'set', 'shutdown', 'sms', 'split',
  'submit', 'subscribe', 'suspend', 'switch', 'terminate', 'toggle', 'transfer',
  'trigger', 'truncate', 'unarchive', 'unassign', 'unbind', 'unblock',
  'undelete', 'unfreeze', 'uninstall', 'unlink', 'unlock', 'unmount', 'unmute',
  'unregister', 'unset', 'unsubscribe', 'update', 'upload', 'upsert', 'void',
  'wipe', 'withdraw', 'write',
])

/**
 * Words that act as mutating verbs in leading/verb position (e.g.
 * `post_message`, `weiyun.share`, `resolve_comment`, `track_event`), but may
 * appear as nouns after an explicit read verb (e.g. `get_commit`,
 * `list_releases`, `read_comments`, `get_order_status`).
 */
const CONTEXTUAL_MUTATING_TOKENS = new Set([
  'attach', 'book', 'build', 'call', 'check', 'comment', 'commit', 'end',
  'flag', 'follow', 'generate', 'label', 'like', 'link', 'log', 'make', 'mark',
  'new', 'notify', 'open', 'order', 'pin', 'post', 'react', 'record', 'refresh',
  'release', 'reply', 'report', 'request', 'reserve', 'resolve', 'route', 'run',
  'schedule', 'share', 'sign', 'star', 'start', 'stop', 'store', 'sync', 'tag',
  'track', 'unfollow', 'unlike', 'unmark', 'unpin', 'unstar', 'untag',
  'unwatch', 'vote', 'watch',
])

/** Strict pure read-only verbs allowed in verb position. */
const READ_ONLY_VERBS = new Set([
  'analyse', 'analyze', 'describe', 'estimate', 'fetch', 'find', 'get',
  'inspect', 'list', 'lookup', 'ping', 'query', 'read', 'search', 'show',
  'summarize', 'validate', 'verify', 'view', 'whoami',
])

/** Unambiguous geospatial read-only query tokens when scoped to map namespaces. */
const MAP_QUERY_TOKENS = new Set([
  'around', 'direction', 'directions', 'distance', 'geo', 'geocode', 'regeo',
  'regeocode', 'transit', 'weather',
])

const MAP_NAMESPACES = new Set(['amap', 'baidu', 'geo', 'location', 'map', 'maps', 'tencent'])

const KNOWN_NAMESPACE_PREFIXES = new Set([
  ...MAP_NAMESPACES,
  'camscanner', 'canva', 'cloud', 'company', 'didi', 'doc', 'docs', 'file',
  'files', 'flight', 'gitee', 'github', 'ifind', 'issue', 'issues', 'kuaidi',
  'mcp', 'meeting', 'notion', 'pr', 'qcc', 'repo', 'repos', 'skill', 'stock',
  'user', 'users', 'variflight', 'wecom', 'weiyun', 'wind', 'xmind', 'youzan',
])

export function normalizeToolPolicy(
  policy: ConnectorToolPolicy | null | undefined,
): ConnectorToolPolicy | undefined {
  if (!policy) return undefined
  const readOnly = policy.readOnly === true
  const disabledTools = [...new Set(policy.disabledTools ?? [])].sort()
  const allowResources = policy.allowResources === false ? false : undefined
  if (!readOnly && disabledTools.length === 0 && allowResources === undefined) return undefined
  return {
    ...(readOnly ? { readOnly: true } : {}),
    ...(disabledTools.length > 0 ? { disabledTools } : {}),
    ...(allowResources === false ? { allowResources: false } : {}),
  }
}

export function hasActiveToolPolicy(policy: ConnectorToolPolicy | null | undefined): boolean {
  return Boolean(
    policy?.readOnly === true
    || (policy?.disabledTools && policy.disabledTools.length > 0)
    || policy?.allowResources === false,
  )
}

export function validateToolPolicy(
  value: unknown,
  path: string,
  createError: (message: string) => Error = message => new Error(message),
): ConnectorToolPolicy | undefined {
  if (value === undefined) return undefined
  if (!isRecord(value)) throw createError(`${path} must be an object`)
  for (const key of Object.keys(value)) {
    if (key !== 'readOnly' && key !== 'disabledTools' && key !== 'allowResources') {
      throw createError(`${path} contains an unsupported field: ${key}`)
    }
  }
  if (value.readOnly !== undefined && typeof value.readOnly !== 'boolean') {
    throw createError(`${path}.readOnly must be a boolean`)
  }
  if (value.allowResources !== undefined && typeof value.allowResources !== 'boolean') {
    throw createError(`${path}.allowResources must be a boolean`)
  }
  let disabledTools: string[] | undefined
  if (value.disabledTools !== undefined) {
    if (!Array.isArray(value.disabledTools) || value.disabledTools.length > MAX_DISABLED_TOOLS) {
      throw createError(`${path}.disabledTools must be an array of at most ${MAX_DISABLED_TOOLS} tool names`)
    }
    disabledTools = value.disabledTools.map((entry, index) => {
      if (typeof entry !== 'string' || entry.length === 0 || entry.length > MAX_TOOL_NAME_LENGTH
        || entry !== entry.trim() || CONTROL_CHAR_PATTERN.test(entry)) {
        throw createError(`${path}.disabledTools[${index}] must be a non-empty tool name of at most ${MAX_TOOL_NAME_LENGTH} characters`)
      }
      return entry
    })
  }
  return normalizeToolPolicy({
    readOnly: value.readOnly as boolean | undefined,
    disabledTools,
    allowResources: value.allowResources as boolean | undefined,
  })
}

export function tokenizeToolName(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map(token => token.toLowerCase())
    .filter(Boolean)
}

/**
 * Fail-closed read-only classifier:
 * 1. Explicit MCP ToolAnnotations (`destructiveHint` always wins over `readOnlyHint`);
 * 2. Catalog-vetted read-only probe tools;
 * 3. Strict positional token heuristic requiring a verified read-only verb in verb position.
 */
export function classifyToolReadOnly(
  tool: Pick<UpstreamToolSummary, 'name' | 'annotations'>,
  options: { knownReadOnlyTools?: ReadonlySet<string>, untrustedAnnotations?: boolean } = {},
): ToolReadOnlyAssessment {
  const annotations = tool.annotations
  if (annotations?.destructiveHint === true) {
    return { readOnly: false, reason: 'annotation-destructive' }
  }
  if (!options.untrustedAnnotations && annotations?.readOnlyHint === true) {
    return { readOnly: true, reason: 'annotation-read-only' }
  }
  if (annotations?.readOnlyHint === false) {
    return { readOnly: false, reason: 'annotation-write' }
  }
  if (options.knownReadOnlyTools?.has(tool.name)) {
    return { readOnly: true, reason: 'catalog-probe' }
  }

  const tokens = tokenizeToolName(tool.name)
  if (tokens.length === 0) return { readOnly: false, reason: 'unknown-fail-closed' }
  if (tokens.some(token => ALWAYS_MUTATING_TOKENS.has(token))) {
    return { readOnly: false, reason: 'name-mutating' }
  }

  // Compound actions joined by "and" (e.g. `get_and_share`, `search_and_post`) fail closed.
  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i - 1] === 'and' && CONTEXTUAL_MUTATING_TOKENS.has(tokens[i])) {
      return { readOnly: false, reason: 'name-mutating' }
    }
  }

  // 1. Explicit read-only verb in leading position (e.g. `get_commit`, `list_releases`, `query_cloud_dir`).
  if (READ_ONLY_VERBS.has(tokens[0])) {
    return { readOnly: true, reason: 'name-read-only' }
  }

  // 2. Leading contextual mutating verb (e.g. `resolve_comment`, `post_message`, `track_event`, `check_in`).
  if (CONTEXTUAL_MUTATING_TOKENS.has(tokens[0])) {
    return { readOnly: false, reason: 'name-mutating' }
  }

  // 3. Explicit namespace delimiter right after the first token (e.g. `weiyun.list`, `docs:read`)
  // or known service namespace prefix.
  const hasExplicitNamespace = /^[A-Za-z0-9]+[.:/]/.test(tool.name)
  if (tokens.length >= 2 && (hasExplicitNamespace || KNOWN_NAMESPACE_PREFIXES.has(tokens[0]))) {
    if (CONTEXTUAL_MUTATING_TOKENS.has(tokens[1])) {
      return { readOnly: false, reason: 'name-mutating' }
    }
    if (READ_ONLY_VERBS.has(tokens[1])) {
      return { readOnly: true, reason: 'name-read-only' }
    }
    if (MAP_NAMESPACES.has(tokens[0]) && tokens.slice(1).some(token => MAP_QUERY_TOKENS.has(token) || READ_ONLY_VERBS.has(token))) {
      if (tokens.slice(1).some(token => CONTEXTUAL_MUTATING_TOKENS.has(token))) {
        return { readOnly: false, reason: 'name-mutating' }
      }
      return { readOnly: true, reason: 'name-read-only' }
    }
  }

  // 4. Direct geospatial query tools (e.g. `geocode`, `weather`).
  if (MAP_QUERY_TOKENS.has(tokens[0]) && !tokens.some(token => CONTEXTUAL_MUTATING_TOKENS.has(token))) {
    return { readOnly: true, reason: 'name-read-only' }
  }

  return { readOnly: false, reason: 'unknown-fail-closed' }
}

export function evaluateToolPolicy(
  tool: Pick<UpstreamToolSummary, 'name' | 'annotations'>,
  policy: ConnectorToolPolicy | null | undefined,
  options: {
    knownReadOnlyTools?: ReadonlySet<string>
    /** When false under readOnly mode, block unlisted/undiscovered tools fail-closed. */
    discovered?: boolean
    /** When true (e.g. BYO custom servers), ignore server-asserted readOnlyHint=true. */
    untrustedAnnotations?: boolean
  } = {},
): ToolPolicyEvaluation {
  const assessment = classifyToolReadOnly(tool, {
    knownReadOnlyTools: options.knownReadOnlyTools,
    untrustedAnnotations: options.untrustedAnnotations,
  })
  if (policy?.disabledTools?.includes(tool.name)) {
    return { ...assessment, allowed: false, blockedBy: 'disabled' }
  }
  if (policy?.readOnly === true) {
    if (options.discovered === false && !options.knownReadOnlyTools?.has(tool.name)) {
      return {
        readOnly: false,
        reason: 'unknown-fail-closed',
        allowed: false,
        blockedBy: 'unverified',
      }
    }
    if (!assessment.readOnly) {
      return { ...assessment, allowed: false, blockedBy: 'read-only' }
    }
  }
  return { ...assessment, allowed: true, blockedBy: null }
}

export function extractToolAnnotations(value: unknown): ToolAnnotations | undefined {
  if (!isRecord(value)) return undefined
  const annotations: ToolAnnotations = {}
  if (typeof value.readOnlyHint === 'boolean') annotations.readOnlyHint = value.readOnlyHint
  if (typeof value.destructiveHint === 'boolean') annotations.destructiveHint = value.destructiveHint
  if (typeof value.idempotentHint === 'boolean') annotations.idempotentHint = value.idempotentHint
  if (typeof value.openWorldHint === 'boolean') annotations.openWorldHint = value.openWorldHint
  return Object.keys(annotations).length > 0 ? annotations : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
