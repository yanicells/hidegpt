// The edit-flags logic (which rows apply to the right-clicked target) is adapted from
// T3 Code (apps/desktop/src/window/DesktopWindow.ts, the context-menu handler, and
// apps/web/src/contextMenuFallback.ts, including giving focus back on close) at commit 5c6f2f12.
// Copyright (c) 2026 T3 Tools Inc. MIT License.

import { Menu as MenuPrimitive } from '@base-ui/react/menu'
import { useMemo } from 'react'

import { platform } from '../../session-bridge'
import { shortcutLabel } from '../../shortcutLabel'
import type { Shortcut } from '../../shortcuts'
import { Menu } from '../ui/menu'
import { MenuRows, type Item } from '../ui/MenuPanel'
import { renderClosingPositioner } from '../ui/closing-positioner'
import type { Press } from './DocContextMenu'

/** What the right click landed on. */
type Target = {
  x: number
  y: number
  /** The selected text, in the page or in the writing line. */
  text: string
  /** The writing line and its selection, when the click was in it: the one place Cut and Delete apply. */
  field: { element: HTMLTextAreaElement | HTMLInputElement; start: number; end: number } | null
  /** The word Define would look up, if any. */
  word: string | null
  /** The address of a link under the pointer. */
  link: string | null
  /** The writing line, where "Help me write" goes; absent while a long document still opens. */
  composer: HTMLTextAreaElement | null
}

const WORD = /^[\p{L}\p{N}][\p{L}\p{N}'’-]*$/u
const WORD_CHAR = /[\p{L}\p{N}'’-]/u
const MAX_WORD = 40

// TODO(stealth): use `isStealthy` from src/shared/stealth.ts when the ARCH chain lands on this base,
// and drop this copy of its banned words (and with it this second vendor-name literal).
const HIDDEN = new Set(
  'ai assistant agent model prompt llm token bot mcp sdk cli subagent provider claude codex opencode chatgpt anthropic openai gpt copilot hidegpt'.split(
    ' ',
  ),
)

/** Whether Define may quote `word` on the page: not when any letter run of it, or that run less a plural "s", is a hidden word. */
function quotable(word: string): boolean {
  return !word
    .toLowerCase()
    .split(/[^\p{L}]+/u)
    .some((part) => HIDDEN.has(part) || (part.endsWith('s') && HIDDEN.has(part.slice(0, -1))))
}

/** The word around a point in the page text, the way Docs' caret picks it for Define. */
function wordAt(x: number, y: number): string | null {
  const position = document.caretPositionFromPoint?.(x, y)
  const node = position?.offsetNode
  if (!position || node?.nodeType !== Node.TEXT_NODE) return null
  const text = node.textContent ?? ''
  let start = position.offset
  let end = position.offset
  while (start > 0 && WORD_CHAR.test(text[start - 1]!)) start--
  while (end < text.length && WORD_CHAR.test(text[end]!)) end++
  return text.slice(start, end)
}

/** The word Define names: a lone selected word, else the word under the pointer, if the page may show it. */
function defineWord(selected: string, x: number, y: number): string | null {
  const trimmed = selected.trim()
  const word = trimmed ? trimmed : (wordAt(x, y) ?? '')
  return WORD.test(word) && word.length <= MAX_WORD && quotable(word) ? word : null
}

/** Reads what a right click in the page landed on. */
function readTarget({ x, y, page, element, range }: Press): Target {
  const composer = page.querySelector<HTMLTextAreaElement>('[data-testid="composer"]')
  const href = element?.closest('a[href]')?.getAttribute('href') ?? null
  const link = href && page.contains(element) ? href : null
  const field = element?.closest<HTMLTextAreaElement | HTMLInputElement>('textarea, input') ?? null
  if (field) {
    const start = field.selectionStart ?? 0
    const end = field.selectionEnd ?? start
    return {
      x,
      y,
      text: field.value.slice(start, end),
      field: { element: field, start, end },
      word: null,
      link,
      composer,
    }
  }
  const text = range && page.contains(range.startContainer) ? range.toString() : ''
  return { x, y, text, field: null, word: defineWord(text, x, y), link, composer }
}

/** Puts the writing line's selection back and deletes it the way typing would, so React sees the input. */
function deleteInField(target: Target): void {
  const field = target.field
  if (!field?.element.isConnected) return
  field.element.focus()
  field.element.setSelectionRange(field.start, field.end)
  document.execCommand('delete')
}

const copy = (text: string) => void navigator.clipboard?.writeText(text).catch(() => undefined)

/**
 * Where focus goes when the menu closes: back to `before` while focus is still
 * in the menu (a row, Escape), and left alone once the person moved it (a
 * click elsewhere, or a row that focused something), as T3 Code's menu does.
 */
function giveFocusBack(before: HTMLElement | null): HTMLElement | false {
  const active = document.activeElement
  const inMenu = !active || active === document.body || Boolean(active.closest('.doc-context-menu'))
  return inMenu && before?.isConnected ? before : false
}

/**
 * The rows of Docs' right-click menu for `target`, at the pointer. The page is
 * read-only output, so rows that would change it are disabled, as Docs
 * disables rows that cannot apply: Copy works on a selection, and Cut and
 * Delete only in the writing line. Paste stays disabled because the window may
 * not read the clipboard (window.ts); Cmd+V still pastes. "Help me write" goes
 * to the writing line. Loaded on the first right click by DocContextMenu.
 */
export function DocContextPopup({
  press,
  open,
  onOpenChange,
}: {
  press: Press
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const target = useMemo(() => readTarget(press), [press])
  const os = platform()
  const keys = (shortcut: Shortcut) => shortcutLabel(shortcut, os)
  const hasText = Boolean(target.text)
  const editable = Boolean(target.field) && hasText

  const items: Item[] = [
    {
      id: 'cut',
      label: 'Cut',
      icon: 'content_cut',
      shortcut: keys({ key: 'x', mod: true }),
      disabled: !editable,
      run: () => {
        copy(target.text)
        deleteInField(target)
      },
    },
    {
      id: 'copy',
      label: 'Copy',
      icon: 'content_copy',
      shortcut: keys({ key: 'c', mod: true }),
      disabled: !hasText,
      run: () => copy(target.text),
    },
    { id: 'paste', label: 'Paste', icon: 'content_paste', shortcut: keys({ key: 'v', mod: true }), disabled: true },
    {
      id: 'paste-plain',
      label: 'Paste without formatting',
      icon: 'content_paste_go',
      shortcut: keys({ key: 'v', mod: true, shift: true }),
      disabled: true,
    },
    {
      id: 'delete',
      label: 'Delete',
      icon: 'delete',
      disabled: !editable,
      run: () => deleteInField(target),
    },
    {
      id: 'help-me-write',
      label: 'Help me write',
      icon: 'edit',
      badge: 'New',
      divider: true,
      disabled: !target.composer?.isConnected,
      run: () => target.composer?.focus(),
    },
    {
      id: 'comment',
      label: 'Comment',
      icon: 'add_comment',
      shortcut: keys({ key: 'm', mod: true, alt: true }),
      divider: true,
      disabled: true,
    },
    { id: 'suggest', label: 'Suggest edits', icon: 'rate_review', disabled: true },
    { id: 'emoji', label: 'Insert emoji reaction', icon: 'mood', divider: true, disabled: true },
    { id: 'link', label: 'Insert link', icon: 'link', shortcut: keys({ key: 'k', mod: true }), disabled: true },
    ...((target.link
      ? [{ id: 'copy-link', label: 'Copy link', icon: 'content_copy', run: () => copy(target.link ?? '') }]
      : []) satisfies Item[]),
    {
      id: 'define',
      label: target.word ? `Define '${target.word}'` : 'Define',
      icon: 'person_book',
      shortcut: keys({ key: 'y', mod: true, shift: true }),
      divider: true,
      disabled: true,
    },
    { id: 'format', label: 'Format options', icon: 'text_fields', divider: true, disabled: true, submenu: [] },
    {
      id: 'clear',
      label: 'Clear formatting',
      icon: 'format_clear',
      shortcut: keys({ key: '\\', mod: true }),
      disabled: true,
    },
  ]

  // A zero-size box at the pointer, so the menu's top-left corner sits where the click was.
  const anchor = {
    getBoundingClientRect: () => DOMRect.fromRect({ x: target.x, y: target.y, width: 0, height: 0 }),
  }

  return (
    <Menu open={open} onOpenChange={onOpenChange} modal={false}>
      <MenuPrimitive.Portal>
        <MenuPrimitive.Positioner
          anchor={anchor}
          side="bottom"
          align="start"
          sideOffset={0}
          collisionPadding={8}
          className="menu-positioner"
          render={renderClosingPositioner}
        >
          <MenuPrimitive.Popup
            className="menu-panel doc-context-menu"
            data-testid="doc-context-menu"
            finalFocus={() => giveFocusBack(press.focus)}
          >
            <MenuRows items={items} itemPrefix="context" />
          </MenuPrimitive.Popup>
        </MenuPrimitive.Positioner>
      </MenuPrimitive.Portal>
    </Menu>
  )
}
