import type { ContextMenuParams, MenuItemConstructorOptions } from 'electron'

export type ContextMenuFacts = Pick<ContextMenuParams, 'isEditable' | 'selectionText' | 'misspelledWord' | 'dictionarySuggestions'> & {
  editFlags: Pick<ContextMenuParams['editFlags'], 'canCut' | 'canCopy' | 'canPaste' | 'canSelectAll'>
}

/** The right-click menu a browser shows: spelling and editing in text fields, Copy for selected text. Empty means no menu. */
export function contextMenuItems(facts: ContextMenuFacts, replaceMisspelling: (word: string) => void): MenuItemConstructorOptions[] {
  const { editFlags } = facts
  if (!facts.isEditable) return facts.selectionText.trim() ? [{ role: 'copy', enabled: editFlags.canCopy }] : []
  const suggestions: MenuItemConstructorOptions[] = facts.misspelledWord
    ? facts.dictionarySuggestions.slice(0, 5).map((word) => ({ label: word, click: () => replaceMisspelling(word) }))
    : []
  return [
    ...suggestions,
    ...(suggestions.length ? [{ type: 'separator' } as const] : []),
    { role: 'cut', enabled: editFlags.canCut },
    { role: 'copy', enabled: editFlags.canCopy },
    { role: 'paste', enabled: editFlags.canPaste },
    { type: 'separator' },
    { role: 'selectAll', enabled: editFlags.canSelectAll },
  ]
}
