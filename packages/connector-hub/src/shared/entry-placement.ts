export type EntryPlacement = 'plugins' | 'sidebar'

export const DEFAULT_ENTRY_PLACEMENT: EntryPlacement = 'plugins'

export function isEntryPlacement(value: unknown): value is EntryPlacement {
  return value === 'plugins' || value === 'sidebar'
}
