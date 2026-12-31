import { CONNECTOR_ID_PATTERN, type ToolLoadingMode } from './config'
import type { ConnectorSource } from './custom-connector'
import type { ConnectorStatus } from './status'
import type { ConnectorToolPolicy } from './tool-policy'

export const SESSION_POLICY_VERSION = 1
export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/
export const MAX_SESSION_POLICIES = 1000

/** Shared tools exposed by `@deepseek-ai/dsh-mcp-resources` (never denied via `tools.restrict()`). */
export const MCP_RESOURCE_TOOL_NAMES: ReadonlySet<string> = new Set([
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
])

const FORBIDDEN_SESSION_IDS = new Set(['__proto__', 'constructor', 'prototype'])

export interface SessionPolicyEntry {
  disabledConnectors: string[]
  updatedAt: string
}

export interface SessionPolicyConfig {
  schemaVersion: 1
  sessions: Record<string, SessionPolicyEntry>
}

export interface SessionConnectorItem {
  id: string
  source?: ConnectorSource
  customName?: string | null
  enabledInSession: boolean
  globallyEnabled: boolean
  status: ConnectorStatus
  toolPolicy: ConnectorToolPolicy | null
  toolLoading?: ToolLoadingMode
  effectiveToolLoading?: ToolLoadingMode
  tools: string[]
  availableToolCount: number
  runtimeToolCount?: number
  gatewayToolCount?: number
}

export interface SessionConnectorsResponse {
  sessionId: string
  inheritedFrom: string | null
  connectors: SessionConnectorItem[]
  liveTools: string[] | null
}

export class SessionPolicyError extends Error {
  constructor(
    message: string,
    readonly code: 'invalid' | 'unsupported-version',
  ) {
    super(message)
    this.name = 'SessionPolicyError'
  }
}

export function emptySessionPolicyConfig(): SessionPolicyConfig {
  return { schemaVersion: SESSION_POLICY_VERSION, sessions: {} }
}

export function isValidSessionId(id: unknown): id is string {
  if (typeof id !== 'string' || !SESSION_ID_PATTERN.test(id)) return false
  if (id.includes('..') || FORBIDDEN_SESSION_IDS.has(id)) return false
  return true
}

export function validateSessionId(id: unknown, label = 'sessionId'): string {
  if (!isValidSessionId(id)) {
    throw new SessionPolicyError(`${label} must be a valid session identifier`, 'invalid')
  }
  return id
}

/** Own-property lookup that prevents prototype keys like "constructor" from matching. */
export function getSessionPolicy(
  sessions: Readonly<Record<string, SessionPolicyEntry>> | undefined,
  sessionId: string,
): SessionPolicyEntry | undefined {
  return sessions && Object.hasOwn(sessions, sessionId) ? sessions[sessionId] : undefined
}

/** Extract connector id from a DSH mcp-client public tool name (`mcp__<id>__<tool>`). */
export function extractConnectorIdFromToolName(toolName: string): string | null {
  const match = /^mcp__([a-z0-9-]+)__/.exec(toolName)
  if (!match) return null
  return CONNECTOR_ID_PATTERN.test(match[1]) ? match[1] : null
}

export function normalizeDisabledConnectors(ids: readonly string[], label = 'disabledConnectors'): string[] {
  const unique = new Set<string>()
  for (const id of ids) {
    if (typeof id !== 'string' || !CONNECTOR_ID_PATTERN.test(id)) {
      throw new SessionPolicyError(`${label}: invalid connector id`, 'invalid')
    }
    unique.add(id)
  }
  return [...unique].sort()
}

export function parseSessionPolicyConfig(value: unknown): SessionPolicyConfig {
  if (!isRecord(value)) throw invalid('session policy config must be an object')
  if (!Number.isInteger(value.schemaVersion) || Number(value.schemaVersion) < 0) {
    throw invalid('session policy config.schemaVersion must be a non-negative integer')
  }
  if (Number(value.schemaVersion) !== SESSION_POLICY_VERSION) {
    throw new SessionPolicyError(
      `Unsupported session policy schemaVersion ${String(value.schemaVersion)}`,
      'unsupported-version',
    )
  }
  if (!isRecord(value.sessions)) throw invalid('session policy config.sessions must be an object')

  const sessions: Record<string, SessionPolicyEntry> = {}
  for (const [sessionId, rawEntry] of Object.entries(value.sessions)) {
    const path = `config.sessions.${sessionId}`
    if (!isValidSessionId(sessionId)) throw invalid(`${path}: invalid session id`)
    if (!isRecord(rawEntry)) throw invalid(`${path} must be an object`)
    if (!Array.isArray(rawEntry.disabledConnectors)) {
      throw invalid(`${path}.disabledConnectors must be an array`)
    }
    if (typeof rawEntry.updatedAt !== 'string' || rawEntry.updatedAt.length === 0) {
      throw invalid(`${path}.updatedAt must be a non-empty string`)
    }
    sessions[sessionId] = {
      disabledConnectors: normalizeDisabledConnectors(rawEntry.disabledConnectors, `${path}.disabledConnectors`),
      updatedAt: rawEntry.updatedAt,
    }
  }
  return { schemaVersion: SESSION_POLICY_VERSION, sessions }
}

function invalid(message: string): SessionPolicyError {
  return new SessionPolicyError(message, 'invalid')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
