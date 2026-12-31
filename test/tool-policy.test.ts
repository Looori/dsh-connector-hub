import { describe, expect, it } from 'vitest'
import {
  classifyToolReadOnly,
  evaluateToolPolicy,
  hasActiveToolPolicy,
  MAX_DISABLED_TOOLS,
  normalizeToolPolicy,
  tokenizeToolName,
  validateToolPolicy,
} from '../packages/connector-hub/src/shared/tool-policy'

describe('tool policy normalization and validation', () => {
  it('omits empty policies and normalizes deduplicated sorted disabledTools', () => {
    expect(normalizeToolPolicy(undefined)).toBeUndefined()
    expect(normalizeToolPolicy({})).toBeUndefined()
    expect(normalizeToolPolicy({ readOnly: false, disabledTools: [], allowResources: true })).toBeUndefined()
    expect(hasActiveToolPolicy(undefined)).toBe(false)
    expect(hasActiveToolPolicy({ readOnly: false, disabledTools: [], allowResources: true })).toBe(false)
    expect(hasActiveToolPolicy({ allowResources: false })).toBe(true)

    const normalized = normalizeToolPolicy({
      readOnly: true,
      disabledTools: ['z_tool', 'a_tool', 'z_tool'],
      allowResources: false,
    })
    expect(normalized).toEqual({ readOnly: true, disabledTools: ['a_tool', 'z_tool'], allowResources: false })
    expect(hasActiveToolPolicy(normalized)).toBe(true)
    expect(normalizeToolPolicy({ allowResources: false })).toEqual({ allowResources: false })
    expect(normalizeToolPolicy({ allowResources: true })).toBeUndefined()
  })

  it('rejects malformed or oversized tool policies', () => {
    expect(() => validateToolPolicy('read-only', 'toolPolicy')).toThrow('must be an object')
    expect(() => validateToolPolicy({ readOnly: true, extra: 1 }, 'toolPolicy')).toThrow('unsupported field')
    expect(() => validateToolPolicy({ readOnly: 'yes' }, 'toolPolicy')).toThrow('must be a boolean')
    expect(() => validateToolPolicy({ allowResources: 'no' }, 'toolPolicy')).toThrow('must be a boolean')
    expect(() => validateToolPolicy({ disabledTools: 'delete' }, 'toolPolicy')).toThrow('must be an array')
    expect(() => validateToolPolicy({ disabledTools: [''] }, 'toolPolicy')).toThrow('non-empty tool name')
    expect(() => validateToolPolicy({ disabledTools: ['bad\nname'] }, 'toolPolicy')).toThrow('non-empty tool name')
    expect(() => validateToolPolicy({ disabledTools: ['bad\x07name'] }, 'toolPolicy')).toThrow('non-empty tool name')
    expect(() => validateToolPolicy({ disabledTools: [' delete_record '] }, 'toolPolicy')).toThrow('non-empty tool name')
    expect(() => validateToolPolicy({
      disabledTools: Array.from({ length: MAX_DISABLED_TOOLS + 1 }, (_, i) => `tool_${i}`),
    }, 'toolPolicy')).toThrow(`at most ${MAX_DISABLED_TOOLS}`)
  })
})

describe('fail-closed read-only tool classification', () => {
  it('tokenizes camelCase, snake_case, kebab-case, dotted and slash-separated names', () => {
    expect(tokenizeToolName('getUserMeetings')).toEqual(['get', 'user', 'meetings'])
    expect(tokenizeToolName('weiyun.list')).toEqual(['weiyun', 'list'])
    expect(tokenizeToolName('search-designs')).toEqual(['search', 'designs'])
    expect(tokenizeToolName('HTTPRequestGet')).toEqual(['http', 'request', 'get'])
  })

  it('respects MCP ToolAnnotations with destructiveHint taking precedence', () => {
    expect(classifyToolReadOnly({
      name: 'get_safe_name',
      annotations: { readOnlyHint: true, destructiveHint: true },
    })).toEqual({ readOnly: false, reason: 'annotation-destructive' })

    expect(classifyToolReadOnly({
      name: 'custom_opaque_op',
      annotations: { readOnlyHint: true },
    })).toEqual({ readOnly: true, reason: 'annotation-read-only' })

    expect(classifyToolReadOnly({
      name: 'get_user',
      annotations: { readOnlyHint: false },
    })).toEqual({ readOnly: false, reason: 'annotation-write' })
  })

  it('allows catalog-declared read-only probe tools unless annotated destructive', () => {
    const known = new Set(['custom.probe'])
    expect(classifyToolReadOnly({ name: 'custom.probe' }, { knownReadOnlyTools: known }))
      .toEqual({ readOnly: true, reason: 'catalog-probe' })
    expect(classifyToolReadOnly(
      { name: 'custom.probe', annotations: { destructiveHint: true } },
      { knownReadOnlyTools: known },
    )).toEqual({ readOnly: false, reason: 'annotation-destructive' })
  })

  it.each([
    'maps_weather',
    'map_geocode',
    'maps_direction_driving',
    'weiyun.list',
    'get_commit',
    'list_releases',
    'get_order_status',
    'read_comments',
    'get_user_meetings',
    'search-designs',
    'query_cloud_dir',
    'estimate_time',
    'get_security_indicators',
  ])('classifies real read-only MCP tool "%s" as read-only', name => {
    expect(classifyToolReadOnly({ name })).toEqual({ readOnly: true, reason: 'name-read-only' })
  })

  it.each([
    'manage_create_file_295888151e2a',
    'delete_record',
    'update_page',
    'send_message',
    'post_message',
    'weiyun.upload',
    'weiyun.share',
    'cancel_meeting',
    'run_query',
    'search_and_replace',
    'file_move',
    'commit_changes',
    'resolve_comment',
    'resolve_review_thread',
    'resolve_issue',
    'resolve_incident',
    'change_status',
    'alter_schema',
    'migrate_schema',
    'apply_schema',
    'erase_history',
    'increment_count',
    'amend_summary',
    'fill_details',
    'revert_history',
    'remind_me',
    'email_me',
    'dm_me',
    'track_event',
    'check_in',
    'check_out',
    'route_ticket',
    'get_and_share',
  ])('classifies mutating MCP tool "%s" as non-read-only', name => {
    expect(classifyToolReadOnly({ name }).readOnly).toBe(false)
  })

  it.each(['ambiguous_op', 'do_work', 'custom_action', 'foo', 'spam_list', 'nuke_get.v2', 'harm_list/v1', ''])('fails closed on ambiguous tool "%s"', name => {
    expect(classifyToolReadOnly({ name })).toEqual({ readOnly: false, reason: 'unknown-fail-closed' })
  })

  it('evaluates disabledTools, readOnly, and unverified undiscovered tools fail-closed', () => {
    expect(evaluateToolPolicy({ name: 'get_status' }, { disabledTools: ['get_status'] }))
      .toMatchObject({ allowed: false, blockedBy: 'disabled' })

    expect(evaluateToolPolicy(
      { name: 'get_status' },
      { readOnly: true },
      { discovered: false },
    )).toMatchObject({ allowed: false, blockedBy: 'unverified', readOnly: false })

    expect(evaluateToolPolicy(
      { name: 'weiyun.list' },
      { readOnly: true },
      { discovered: false, knownReadOnlyTools: new Set(['weiyun.list']) },
    )).toMatchObject({ allowed: true, blockedBy: null, readOnly: true })

    expect(evaluateToolPolicy(
      { name: 'delete_record' },
      { readOnly: true },
      { discovered: true },
    )).toMatchObject({ allowed: false, blockedBy: 'read-only' })
  })
})
