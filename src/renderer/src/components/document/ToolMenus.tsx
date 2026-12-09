import { type KeyboardEvent, useRef, useState, useSyncExternalStore } from 'react'

import { MIcon, type MaterialIconName } from '../ui/MaterialIcon'
import { Menu, MenuPopup, MenuTrigger } from '../ui/menu'
import { MenuRows, type Item } from '../ui/MenuPanel'
import { Tip } from '../ui/tooltip'
import type { ListKind } from './ToolMenuPanels'

/*
 * Docs' menus for the toolbar's align, line spacing and list tools. They are
 * costume (owner decision S5): picks move the checks and the align glyph but
 * change nothing in the document. Geometry is in tool-menus.css.
 */

type Panels = typeof import('./ToolMenuPanels')

/*
 * The menus' insides (align palette, list grids) load on first hover or focus
 * of a tool; see ToolMenuPanels.tsx. Once loaded, the module is kept here so
 * every later open renders it at once.
 */
let panels: Panels | undefined
let loading: Promise<Panels> | undefined

/** Loads the panels once. A failed load is forgotten, so the next hover or open tries again. */
function loadPanels(): Promise<Panels> {
  loading ??= import('./ToolMenuPanels').then(
    (module) => (panels = module),
    (error: unknown) => {
      loading = undefined
      throw error
    },
  )
  return loading
}

/** Warms the panels on hover or focus. A failure here is retried when the menu opens. */
function preload() {
  loadPanels().catch(() => undefined)
}

/**
 * Open state and trigger handlers for a menu drawn from the panels. An open
 * that beats the load waits for it, so the popup never shows empty and Base
 * UI still finds the items, which lets a keyboard open focus the first one.
 * The wait is dropped if Escape is pressed or focus moves before the load
 * lands, so a late load never pops a menu the user has left.
 */
function usePanelMenu() {
  const [open, setOpen] = useState(false)
  // Bumped by every open change and by Escape, so a pending open can tell it was superseded.
  const request = useRef(0)
  const onOpenChange = (next: boolean) => {
    const id = ++request.current
    if (!next || panels) {
      setOpen(next)
      return
    }
    const focused = document.activeElement
    loadPanels().then(
      () => {
        if (request.current === id && document.activeElement === focused) setOpen(true)
      },
      (error: unknown) => console.error('Toolbar menu failed to load', error),
    )
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') request.current += 1
  }
  return {
    root: { open, onOpenChange },
    trigger: { onPointerEnter: preload, onFocus: preload, onKeyDown },
  }
}

type Align = 'left' | 'center' | 'right' | 'justify'
type Spacing = 'single' | '1.15' | '1.5' | 'double'
type Flow = 'keep-with-next' | 'keep-lines' | 'widow' | 'page-break'

/** The paragraph settings the menus show: Docs' defaults for a new document. */
type Paragraph = { align: Align; spacing: Spacing; flow: ReadonlySet<Flow> }

/*
 * The pill and the ⋮ row each draw these tools, and the same tool must show the
 * same pick in both, so the settings live here rather than in either copy.
 */
let paragraph: Paragraph = { align: 'left', spacing: '1.15', flow: new Set(['widow']) }
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function setParagraph(change: Partial<Paragraph>) {
  paragraph = { ...paragraph, ...change }
  for (const listener of listeners) listener()
}

function useParagraph(): Paragraph {
  return useSyncExternalStore(subscribe, () => paragraph)
}

const ALIGNS: ReadonlyArray<{
  value: Align
  icon: MaterialIconName
  name: string
  keys: string
  shortcut: string
}> = [
  { value: 'left', icon: 'format_align_left', name: 'Left align', keys: '⌘⇧L', shortcut: 'Meta+Shift+L' },
  { value: 'center', icon: 'format_align_center', name: 'Center align', keys: '⌘⇧E', shortcut: 'Meta+Shift+E' },
  { value: 'right', icon: 'format_align_right', name: 'Right align', keys: '⌘⇧R', shortcut: 'Meta+Shift+R' },
  { value: 'justify', icon: 'format_align_justify', name: 'Justify', keys: '⌘⇧J', shortcut: 'Meta+Shift+J' },
]

/** Picks an align by its palette value. */
function pickAlign(value: string) {
  const option = ALIGNS.find((item) => item.value === value)
  if (option) setParagraph({ align: option.value })
}

/** "Align & indent ▾": Docs' palette of four align buttons under the tool. */
export function AlignMenu() {
  const { align } = useParagraph()
  const current = ALIGNS.find((option) => option.value === align) ?? ALIGNS[0]
  const menu = usePanelMenu()
  return (
    <Menu modal={false} orientation="horizontal" {...menu.root}>
      <Tip label="Align & indent">
        <MenuTrigger
          className="toolbar-icon tb-menu with-caret fold-align"
          aria-label="Align & indent"
          data-testid="tool-align"
          {...menu.trigger}
        >
          <MIcon name={current.icon} />
          <MIcon name="arrow_drop_down" className="tb-caret" />
        </MenuTrigger>
      </Tip>
      <MenuPopup className="tool-menu align-menu" sideOffset={0}>
        {panels ? <panels.AlignPalette options={ALIGNS} value={align} onPick={pickAlign} /> : null}
      </MenuPopup>
    </Menu>
  )
}

const SPACINGS: ReadonlyArray<readonly [Spacing, string]> = [
  ['single', 'Single'],
  ['1.15', '1.15'],
  ['1.5', '1.5'],
  ['double', 'Double'],
]

const FLOWS: ReadonlyArray<readonly [Flow, string]> = [
  ['keep-with-next', 'Keep with next'],
  ['keep-lines', 'Keep lines together'],
  ['widow', 'Prevent single lines'],
  ['page-break', 'Add page break before'],
]

/** "Line & paragraph spacing": Docs' rows; the spacing and pagination rows check, the rest do nothing. */
export function SpacingMenu() {
  const { spacing, flow } = useParagraph()
  const toggle = (id: Flow) => {
    const next = new Set(flow)
    if (!next.delete(id)) next.add(id)
    setParagraph({ flow: next })
  }
  const items: Item[] = [
    ...SPACINGS.map(([id, label]) => ({
      id,
      label,
      checked: id === spacing,
      run: () => setParagraph({ spacing: id }),
    })),
    { id: 'space-before', label: 'Add space before paragraph', divider: true },
    { id: 'space-after', label: 'Add space after paragraph' },
    { id: 'custom', label: 'Custom spacing', divider: true },
    ...FLOWS.map(([id, label], index) => ({
      id,
      label,
      divider: index === 0,
      checked: flow.has(id),
      run: () => toggle(id),
    })),
  ]
  return (
    <Menu modal={false}>
      <Tip label="Line & paragraph spacing">
        <MenuTrigger
          className="toolbar-icon tb-menu fold-spacing"
          aria-label="Line & paragraph spacing"
          data-testid="tool-spacing"
        >
          <MIcon name="format_line_spacing" />
        </MenuTrigger>
      </Tip>
      <MenuPopup className="tool-menu spacing-menu" sideOffset={0}>
        <MenuRows items={items} itemPrefix="spacing" />
      </MenuPopup>
    </Menu>
  )
}

const LIST_TOOLS: Record<ListKind, { icon: MaterialIconName; name: string; keys: string; menu: string }> = {
  checklist: { icon: 'checklist', name: 'Checklist', keys: '⌘⇧9', menu: 'Checklist menu' },
  bullets: { icon: 'format_list_bulleted', name: 'Bulleted list', keys: '⌘⇧8', menu: 'Bulleted list menu' },
  numbered: { icon: 'format_list_numbered', name: 'Numbered list', keys: '⌘⇧7', menu: 'Numbered list menu' },
}

/**
 * A list tool: Docs' split button, the glyph on the left (costume) and a
 * caret on the right opening the preset grid. The grid hangs from the
 * tool's left edge, 30px left of the caret.
 */
export function ListTool({ kind }: { kind: ListKind }) {
  const tool = LIST_TOOLS[kind]
  const menu = usePanelMenu()
  return (
    <span className={`toolbar-icon tb-split with-caret fold-${kind}`}>
      <Tip label={`${tool.name} (${tool.keys})`}>
        <MIcon name={tool.icon} className="tb-split-icon" />
      </Tip>
      <Menu modal={false} {...menu.root}>
        <Tip label={tool.menu}>
          <MenuTrigger className="tb-caret" aria-label={tool.menu} data-testid={`tool-${kind}`} {...menu.trigger}>
            <MIcon name="arrow_drop_down" />
          </MenuTrigger>
        </Tip>
        <MenuPopup className={`tool-menu ${kind}-menu`} sideOffset={0} alignOffset={-30}>
          {panels ? <panels.ListGrid kind={kind} /> : null}
        </MenuPopup>
      </Menu>
    </span>
  )
}
