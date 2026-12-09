import { readdirSync, readFileSync } from 'node:fs'
import { join, relative } from 'node:path'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

import { opticalSize } from './MaterialIcon'
import { SYMBOLS } from './symbols'

const RENDERER = join(import.meta.dirname, '../..')
const MATERIAL_ICON = 'components/ui/MaterialIcon.tsx'

/**
 * Components that pass one of their own props straight to MIcon (`<MIcon name={name} />`),
 * per file: component -> prop. The names come from that prop on the component's JSX tags
 * (`<Decor name="..." />`). A name read from an object's `icon` field (`option.icon`)
 * needs no entry: every `icon:` property and `icon=` attribute is collected where written.
 */
const FORWARDERS: Record<string, Record<string, string>> = {
  'components/layout/AccountMenu.tsx': { AccountAction: 'icon' },
  'components/document/ToolbarTools.tsx': { MarkToggle: 'name', Decor: 'name', ToolButton: 'name' },
}
const FORWARDED_PROPS = new Map(Object.values(FORWARDERS).flatMap((components) => Object.entries(components)))

/** The file each component that reaches MIcon is defined in: MIcon itself and the forwarders. */
const HOMES = new Map<string, string>([
  ['MIcon', MATERIAL_ICON],
  ...Object.entries(FORWARDERS).flatMap(([file, components]) =>
    Object.keys(components).map((name): [string, string] => [name, file]),
  ),
])

/** Module specifiers that resolve to one of those files ('../ui/MaterialIcon', './ToolbarTools.js'). */
const homeModule = new RegExp(
  `(^|/)(${[...new Set(HOMES.values())].map((file) => file.replace(/^.*\//, '').replace(/\.tsx$/, '')).join('|')})(\\.[jt]sx?)?$`,
)

/** A property key's text: `icon`, `'icon'` or `['icon']`; undefined for a computed key that isn't a literal. */
function keyText(name: ts.Node): string | undefined {
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name)) return name.text
  return ts.isComputedPropertyName(name) ? keyText(name.expression) : undefined
}

/** Whether an assignment target is an `icon` field: `x.icon` or `x['icon']`. */
const isIconField = (node: ts.Node) =>
  (ts.isPropertyAccessExpression(node) && node.name.text === 'icon') ||
  (ts.isElementAccessExpression(node) && keyText(node.argumentExpression) === 'icon')

const isAssignment = (kind: ts.SyntaxKind) =>
  kind >= ts.SyntaxKind.FirstAssignment && kind <= ts.SyntaxKind.LastAssignment

/**
 * Whether an expression is written to: an assignment's target, also inside a
 * destructuring pattern and through parens, `as`, `!` or `satisfies`
 * (`[row.icon] = [...]`, `(row.icon as T) = ...`), a for-of or for-in head, or `++`/`--`.
 */
function written(node: ts.Node): boolean {
  let child = node
  let parent = node.parent
  while (
    ts.isParenthesizedExpression(parent) ||
    ts.isAsExpression(parent) ||
    ts.isTypeAssertionExpression(parent) ||
    ts.isNonNullExpression(parent) ||
    ts.isSatisfiesExpression(parent) ||
    ts.isArrayLiteralExpression(parent) ||
    ts.isObjectLiteralExpression(parent) ||
    ts.isSpreadElement(parent) ||
    ts.isSpreadAssignment(parent) ||
    (ts.isPropertyAssignment(parent) && parent.initializer === child)
  ) {
    child = parent
    parent = parent.parent
  }
  if (ts.isBinaryExpression(parent)) return parent.left === child && isAssignment(parent.operatorToken.kind)
  if (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) return parent.initializer === child
  return (
    (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
    [ts.SyntaxKind.PlusPlusToken, ts.SyntaxKind.MinusMinusToken].includes(parent.operator)
  )
}

/**
 * Whether an `'icon'` string sits where it is only a key or a type: `x['icon']`,
 * `{ ['icon']: ... }`, `{ 'icon': ... }` or the type `'icon'`. Anywhere else it may
 * name a field reflectively (`Reflect.set(row, 'icon', ...)`, `Object.fromEntries`).
 */
function keyPosition(node: ts.StringLiteralLike): boolean {
  const parent = node.parent
  return (
    (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) ||
    ts.isComputedPropertyName(parent) ||
    ts.isLiteralTypeNode(parent) ||
    ('name' in parent && parent.name === node)
  )
}

/**
 * Splits a name expression into the string literals it can evaluate to and the
 * other expressions it reads (`a ? 'x' : b` gives ['x'] and [b]).
 */
function leaves(node: ts.Node): { names: string[]; reads: ts.Node[] } {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return { names: [node.text], reads: [] }
  if ((ts.isParenthesizedExpression(node) || ts.isJsxExpression(node)) && node.expression) {
    return leaves(node.expression)
  }
  const both = (a: ts.Node, b: ts.Node) => {
    const [x, y] = [leaves(a), leaves(b)]
    return { names: [...x.names, ...y.names], reads: [...x.reads, ...y.reads] }
  }
  if (ts.isConditionalExpression(node)) return both(node.whenTrue, node.whenFalse)
  if (
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
      node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    return both(node.left, node.right)
  }
  return { names: [], reads: [node] }
}

/** Reading an object's `icon` (`option.icon`) adds no names: every `icon:` property is collected where it is written. */
const readsIconField = (node: ts.Node) => ts.isPropertyAccessExpression(node) && node.name.text === 'icon'

/**
 * Where MIcon and the forwarders may appear: a JSX tag, an import under their own
 * name, or their definition in their own file. Anything else (an alias, a variable,
 * `createElement(MIcon)`) could draw names the scan never sees.
 */
function plainUse(node: ts.Identifier, file: string): boolean {
  const parent = node.parent
  if (ts.isJsxOpeningElement(parent) || ts.isJsxSelfClosingElement(parent) || ts.isJsxClosingElement(parent)) {
    return parent.tagName === node
  }
  if (ts.isFunctionDeclaration(parent)) return parent.name === node && file === HOMES.get(node.text)
  return ts.isImportSpecifier(parent) && !parent.propertyName
}

/** Whether a module specifier is a plain named import (`import { MIcon } from ...`), the only way in. */
function namedImport(specifier: ts.StringLiteral): boolean {
  const clause = ts.isImportDeclaration(specifier.parent) ? specifier.parent.importClause : undefined
  return !!clause && !clause.name && !!clause.namedBindings && ts.isNamedImports(clause.namedBindings)
}

/** Every identifier inside a node (the targets of an assignment). */
function identifiers(node: ts.Node): string[] {
  return ts.isIdentifier(node) ? [node.text] : node.getChildren().flatMap(identifiers)
}

/**
 * Whether `name` is declared in `fn` only once, by one of its parameters, with no
 * default and never assigned: then a read of it is the prop as the caller passed it.
 */
function boundOnlyByParameter(fn: ts.FunctionDeclaration, name: string): boolean {
  const declarations: ts.Node[] = []
  let assigned = false
  const visit = (node: ts.Node) => {
    if (
      (ts.isVariableDeclaration(node) ||
        ts.isBindingElement(node) ||
        ts.isParameter(node) ||
        ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node)) &&
      node.name &&
      ts.isIdentifier(node.name) &&
      node.name.text === name
    ) {
      declarations.push(node)
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      node.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
      identifiers(node.left).includes(name)
    ) {
      assigned = true
    }
    ts.forEachChild(node, visit)
  }
  ts.forEachChild(fn, visit)
  const [only] = declarations
  return (
    declarations.length === 1 &&
    !assigned &&
    !((ts.isParameter(only) || ts.isBindingElement(only)) && only.initializer) &&
    fn.parameters.some((param) => param.pos <= only.pos && only.end <= param.end)
  )
}

/** Whether a non-literal MIcon name is a listed forwarder's own prop, read as passed. */
function isForward(read: ts.Node, file: string): boolean {
  let fn: ts.Node | undefined = read.parent
  while (fn && !ts.isFunctionLike(fn)) fn = fn.parent
  if (!fn || !ts.isFunctionDeclaration(fn) || !fn.name || !ts.isIdentifier(read)) return false
  return FORWARDERS[file]?.[fn.name.text] === read.text && boundOnlyByParameter(fn, read.text)
}

/**
 * Every Material Symbol the given sources draw, as `name@opsz`, read from the source:
 * each `<MIcon>`'s name and size, plus the names forwarded through props and `icon`
 * fields. The real run passes every renderer file under `src/renderer/src`; `src/shared`
 * has no `icon` fields today, so it is not scanned. `unresolved` lists the sites the scan
 * can't evaluate. An `icon` field may be written only as a property (`icon:`, `'icon':`,
 * `['icon']:`), as the plain target of an assignment (`x.icon =`, `x['icon'] ??=`) or as
 * an `icon=` attribute. Other writes it recognises are flagged: destructuring targets and
 * their defaults, spread and rest targets, for-in and for-of heads, `++` and `--`, class
 * members, and an `icon` binding or export. Any `'icon'` string outside a key or literal
 * type position is flagged too, so `Reflect.set(x, 'icon', v)` and `k === 'icon'` both
 * fail. It is a syntactic scan, so two things stay out of its sight: icon values from
 * data (`JSON.parse(...) as Item[]`, or any object cast to a typed one) and non-literal
 * computed keys (`const K = 'icon'; { [K]: ... }`). Neither exists in the renderer today.
 */
function scan(sources: Array<{ file: string; text: string }>) {
  const drawn = new Set<string>()
  const forwarded = new Set<string>()
  const forwardedSizes = new Set<number>()
  const unresolved: string[] = []

  for (const { file, text } of sources) {
    const source = ts.createSourceFile(
      file,
      text,
      ts.ScriptTarget.Latest,
      true,
      file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    )
    const where = (node: ts.Node) => `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`

    /** Collects a forwarded name expression: literals, or reads of another `icon` field. */
    const forward = (node: ts.Node, label: string) => {
      const { names, reads } = leaves(node)
      names.forEach((name) => forwarded.add(name))
      if (!reads.every(readsIconField)) unresolved.push(`${where(node)} ${label}`)
    }

    const visit = (node: ts.Node) => {
      // A written `icon` field must be the direct target of an assignment (handled below).
      if (
        isIconField(node) &&
        written(node) &&
        !(ts.isBinaryExpression(node.parent) && node.parent.left === node && !written(node.parent))
      ) {
        unresolved.push(`${where(node)} icon written indirectly`)
      }
      if (ts.isStringLiteralLike(node) && node.text === 'icon' && !keyPosition(node)) {
        unresolved.push(`${where(node)} icon named by a string`)
      }
      if ((ts.isVariableDeclaration(node) || ts.isExportSpecifier(node)) && keyText(node.name) === 'icon') {
        unresolved.push(`${where(node)} icon binding`)
      }
      if (ts.isIdentifier(node) && HOMES.has(node.text) && !plainUse(node, file)) {
        unresolved.push(`${where(node)} ${node.text} used outside a JSX tag`)
      }
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && HOMES.has(node.text)) {
        unresolved.push(`${where(node)} ${node.text} looked up by name`)
      }
      if (ts.isStringLiteral(node) && homeModule.test(node.text) && !namedImport(node)) {
        unresolved.push(`${where(node)} ${node.text} reached other than by a named import`)
      }
      if (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) {
        const tag = node.tagName.getText(source)
        const attrs = new Map<string, ts.JsxAttribute>()
        for (const attr of node.attributes.properties) {
          if (ts.isJsxAttribute(attr)) attrs.set(attr.name.getText(source), attr)
          else if (HOMES.has(tag)) unresolved.push(`${where(attr)} spread props`)
        }
        if (tag === 'MIcon') {
          const size = attrs.get('size')?.initializer
          const sizeValue = size && ts.isJsxExpression(size) ? size.expression : undefined
          let opsz = 20
          if (size) {
            if (sizeValue && ts.isNumericLiteral(sizeValue)) opsz = opticalSize(Number(sizeValue.text))
            else unresolved.push(`${where(node)} size`)
          }
          const name = attrs.get('name')?.initializer
          const { names, reads } = name ? leaves(name) : { names: [], reads: [node] }
          for (const icon of names) drawn.add(`${icon}@${opsz}`)
          for (const read of reads) {
            if (readsIconField(read) || isForward(read, file)) forwardedSizes.add(opsz)
            else unresolved.push(`${where(node)} name`)
          }
        } else {
          const own = FORWARDED_PROPS.get(tag)
          for (const prop of own && own !== 'icon' ? ['icon', own] : ['icon']) {
            const value = attrs.get(prop)?.initializer
            if (!value) continue
            // An element (`icon={<MIcon ... />}`) is scanned as its own MIcon.
            const inner = ts.isJsxExpression(value) ? value.expression : undefined
            if (inner && (ts.isJsxElement(inner) || ts.isJsxSelfClosingElement(inner))) continue
            forward(value, prop)
          }
        }
      } else if (ts.isPropertyAssignment(node) && keyText(node.name) === 'icon') {
        forward(node.initializer, 'icon')
      } else if (ts.isBinaryExpression(node) && isIconField(node.left)) {
        const kind = node.operatorToken.kind
        const plain = [
          ts.SyntaxKind.EqualsToken,
          ts.SyntaxKind.QuestionQuestionEqualsToken,
          ts.SyntaxKind.BarBarEqualsToken,
        ].includes(kind)
        if (plain) forward(node.right, 'icon')
        else if (isAssignment(kind)) {
          unresolved.push(`${where(node)} icon`)
        }
      } else if (
        (ts.isShorthandPropertyAssignment(node) ||
          ts.isPropertyDeclaration(node) ||
          ts.isAccessor(node) ||
          ts.isMethodDeclaration(node)) &&
        keyText(node.name) === 'icon'
      ) {
        unresolved.push(`${where(node)} icon`)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }

  for (const name of forwarded) for (const opsz of forwardedSizes) drawn.add(`${name}@${opsz}`)
  return { drawn: [...drawn].sort(), unresolved }
}

function rendererSources(dir = RENDERER): Array<{ file: string; text: string }> {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return rendererSources(path)
    if (!/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name) || entry.name === 'symbols.ts') return []
    return [{ file: relative(RENDERER, path), text: readFileSync(path, 'utf8') }]
  })
}

describe('Material Symbols', () => {
  it('ship exactly the icons and optical sizes the renderer draws', () => {
    const { drawn, unresolved } = scan(rendererSources())
    // A site the scan can't read: use a literal name and size, an `icon` field, or a FORWARDERS entry.
    expect(unresolved).toEqual([])
    const shipped = Object.entries(SYMBOLS)
      .flatMap(([name, cuts]) => Object.keys(cuts).map((opsz) => `${name}@${opsz}`))
      .sort()
    // A mismatch: edit OPSZ in scripts/material-symbols.py and regenerate symbols.ts.
    expect(shipped).toEqual(drawn)
  })

  it('draw up to 20px from the 20px cut and larger sizes from the 24px cut', () => {
    expect([14.4, 18, 20, 20.5, 24, 36].map(opticalSize)).toEqual([20, 20, 20, 24, 24, 24])
  })
})

describe('the icon scan', () => {
  const one = (file: string, text: string) => scan([{ file, text }])

  it('reads names from icon fields through a .map arrow', () => {
    const result = one(
      'components/document/Palette.tsx',
      `import { MIcon } from '../ui/MaterialIcon'
       const OPTIONS = [{ icon: 'apps' }, { icon: 'menu' }]
       export const List = () => OPTIONS.map((option) => <MIcon name={option.icon} size={24} />)`,
    )
    expect(result).toEqual({ drawn: ['apps@24', 'menu@24'], unresolved: [] })
  })

  it('rejects a forwarded prop with a default', () => {
    const result = one(
      'components/layout/AccountMenu.tsx',
      `import { MIcon } from '../ui/MaterialIcon'
       function AccountAction({ icon = 'apps' }: { icon?: 'apps' }) {
         return <MIcon name={icon} />
       }`,
    )
    expect(result.unresolved).toEqual(['components/layout/AccountMenu.tsx:3 name'])
  })

  it('rejects spread props on a forwarder', () => {
    const result = one(
      'components/document/Toolbar.tsx',
      `import { ToolButton } from './ToolbarTools'
       const SPELL = { name: 'apps', label: 'Spelling' } as const
       export const Tools = () => <ToolButton {...SPELL} onClick={() => {}} />`,
    )
    expect(result.unresolved).toEqual(['components/document/Toolbar.tsx:3 spread props'])
  })

  // Each form writes 'apps' into an `icon` field that an MIcon reads.
  const READ = `export const R = (x: { icon: 'apps' }) => <MIcon name={x.icon} />`
  it.each([
    ['an assignment', `declare const x: { icon: string }; if (x) x.icon = 'apps'`],
    ['an element assignment', `declare const x: { icon: string }; x['icon'] ??= 'apps'`],
    ['a quoted key', `export const row = { 'icon': 'apps' }`],
    ['a computed key', `export const row = { ['icon']: 'apps' }`],
    ['a ||= assignment', `declare const x: { icon: string }; x.icon ||= 'apps'`],
    ['a || fallback', `declare const x: { icon: string }; export const row = { icon: x.icon || 'apps' }`],
    ['a template literal', 'export const row = { icon: `apps` }'],
  ])('collects icon names written as %s', (_, code) => {
    expect(one('components/document/Rows.tsx', `${code}; ${READ}`)).toEqual({ drawn: ['apps@20'], unresolved: [] })
  })

  // One line each, so every site is on line 1.
  it.each([
    [
      'a reassigned forwarded prop',
      'document/ToolbarTools',
      `function Decor({ name }: P) { name = 'apps'; return <MIcon name={name} /> }`,
      'name',
    ],
    [
      'a shadowed forwarded prop',
      'document/ToolbarTools',
      `function Decor({ name }: P) { { const name = 'apps'; return <MIcon name={name} /> } }`,
      'name',
    ],
    [
      'a prop of a function not in FORWARDERS',
      'document/ToolbarTools',
      `function Stray({ name }: P) { return <MIcon name={name} /> }`,
      'name',
    ],
    ['an alias of a forwarder', 'document/Toolbar', `const B = ToolButton`, 'ToolButton used outside a JSX tag'],
    [
      'export * from a forwarder module',
      'document/Toolbar',
      `export * from './ToolbarTools'`,
      './ToolbarTools reached other than by a named import',
    ],
    [
      'import() of MaterialIcon.js',
      'home/Glyphs',
      `const m = import('../ui/MaterialIcon.js')`,
      '../ui/MaterialIcon.js reached other than by a named import',
    ],
    [
      'a namespace import of a forwarder module',
      'document/Toolbar',
      `import * as T from './ToolbarTools'`,
      './ToolbarTools reached other than by a named import',
    ],
    ['a forwarder looked up by name', 'document/Toolbar', `const key = 'ToolButton'`, 'ToolButton looked up by name'],
    ['an icon shorthand', 'home/Rows', `const icon = 'apps'; export const row = { icon }`, ['icon binding', 'icon']],
    [
      'a local in a forwarder',
      'document/ToolbarTools',
      `function Decor({ label }: P) { const name = 'apps'; return <MIcon name={name} /> }`,
      'name',
    ],
    ['an icon destructured into', 'home/Rows', `[row.icon] = ['videocam']`, 'icon written indirectly'],
    [
      'an icon object-destructured into',
      'home/Rows',
      `({ glyph: row.icon } = { glyph: 'videocam' })`,
      'icon written indirectly',
    ],
    ['an icon as a for-of target', 'home/Rows', `for (row.icon of ['videocam']) break`, 'icon written indirectly'],
    [
      'an icon assigned through a cast',
      'home/Rows',
      `(row.icon as MaterialIconName) = 'videocam'`,
      'icon written indirectly',
    ],
    ['an icon set by Reflect.set', 'home/Rows', `Reflect.set(row, 'icon', 'videocam')`, 'icon named by a string'],
    [
      'an icon from Object.fromEntries',
      'home/Rows',
      `export const row = Object.fromEntries([['icon', 'videocam']])`,
      'icon named by a string',
    ],
    ['an exported icon binding', 'home/Rows', `export const icon = 'videocam'`, 'icon binding'],
    ['an icon export specifier', 'home/Rows', `const v = 'videocam'; export { v as icon }`, 'icon binding'],
    ['an icon class field', 'home/Rows', `class Row { readonly icon = 'apps' }`, 'icon'],
    ['an icon getter', 'home/Rows', `export const row = { get icon() { return 'apps' } }`, 'icon'],
    ['a compound icon assignment', 'home/Rows', `declare const x: { icon: string }; x.icon += 's'`, 'icon'],
    [
      'an aliased MIcon import',
      'home/Rows',
      `import { MIcon as Glyph } from '../ui/MaterialIcon'`,
      'MIcon used outside a JSX tag',
    ],
    [
      'an MIcon defined outside MaterialIcon.tsx',
      'home/Rows',
      `function MIcon() { return null }`,
      'MIcon used outside a JSX tag',
    ],
    ['an icon value that is not a literal', 'home/Rows', `export const row = { icon: pick() }`, 'icon'],
    ['a size that is not a literal', 'home/Rows', `export const G = () => <MIcon name="apps" size={s} />`, 'size'],
  ])('rejects %s', (_, dir, code, reasons) => {
    const file = `components/${dir}.tsx`
    expect(one(file, code).unresolved).toEqual([reasons].flat().map((reason) => `${file}:1 ${reason}`))
  })

  it('rejects a namespace import of MaterialIcon', () => {
    const result = one(
      'components/home/Glyphs.tsx',
      `import * as UI from '../ui/MaterialIcon'
       export const G = () => <UI.MIcon name="apps" />`,
    )
    expect(result.unresolved).toEqual([
      'components/home/Glyphs.tsx:1 ../ui/MaterialIcon reached other than by a named import',
      'components/home/Glyphs.tsx:2 MIcon used outside a JSX tag',
    ])
  })
})

describe('icon field writes', () => {
  it.each([
    ['array default', `[row.icon = 'apps'] = [v]`],
    ['object default', `({ g: row.icon = 'apps' } = v)`],
    ['non-null wrap', `(row.icon!) = 'videocam'`],
    ['satisfies', `(row.icon satisfies string) = 'videocam'`],
    ['array rest', `[...row.icon] = 'videocam'`],
    ['object rest', `({ ...row.icon } = v)`],
    ['for-in', `for (row.icon in v) break`],
    ['postfix ++', `row.icon++`],
    ['prefix --', `--row.icon`],
  ])('rejects %s', (_, code) => {
    expect(scan([{ file: 'components/home/Rows.tsx', text: code }]).unresolved).toEqual([
      'components/home/Rows.tsx:1 icon written indirectly',
    ])
  })
  it('reads an icon on the right of an assignment or in a comparison without flagging it', () => {
    const code = `declare let label: string; declare const row: { icon: 'apps' }; label = row.icon; export const same = row.icon === 'apps'; export const R = () => <MIcon name={row.icon} />; export const o = { icon: 'apps' }`
    expect(scan([{ file: 'components/home/Rows.tsx', text: code }])).toEqual({ drawn: ['apps@20'], unresolved: [] })
  })
})
