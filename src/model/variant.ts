// Variant controls: integer macros of the C code (defined by the project, e.g. -DBUILD_TRANS=1) that choose the
// active choice of each Variant Subsystem, and the variant control expressions of the choices (C preprocessor
// syntax: names, integers, == != < <= > >=, && || ! and parentheses; or (default)).

export interface VariantControl {
  name: string
  value: number // used by the simulation; the C code takes the value of the macro
  desc: string
}

export const DEFAULT_CHOICE = '(default)'

export type VExpr =
  | { k: 'n'; v: number }
  | { k: 'id'; name: string }
  | { k: 'not'; a: VExpr }
  | { k: 'bin'; o: '==' | '!=' | '<' | '<=' | '>' | '>=' | '&&' | '||'; a: VExpr; b: VExpr }

const LEVELS: string[][] = [['||'], ['&&'], ['==', '!='], ['<', '<=', '>', '>=']]

/** Parses a variant control expression; a string is the error. */
function parseVariant(text: string): VExpr | string {
  const toks = text.match(/\s*(\d+|[A-Za-z_]\w*|==|!=|<=|>=|&&|\|\||[<>!()]|\S)/g)?.map((t) => t.trim()) ?? []
  let i = 0
  const peek = () => toks[i]
  const level = (l: number): VExpr | string => {
    if (l === LEVELS.length) return unary()
    let a = level(l + 1)
    while (typeof a !== 'string' && LEVELS[l].includes(peek())) {
      const o = toks[i++] as Extract<VExpr, { k: 'bin' }>['o']
      const b = level(l + 1)
      if (typeof b === 'string') return b
      a = { k: 'bin', o, a, b }
    }
    return a
  }
  const unary = (): VExpr | string => {
    const t = toks[i++]
    if (t === undefined) return 'incomplete expression'
    if (t === '!') {
      const a = unary()
      return typeof a === 'string' ? a : { k: 'not', a }
    }
    if (t === '(') {
      const a = level(0)
      if (typeof a === 'string') return a
      if (toks[i++] !== ')') return 'missing )'
      return a
    }
    if (/^\d+$/.test(t)) return { k: 'n', v: Number(t) }
    if (/^[A-Za-z_]\w*$/.test(t)) return { k: 'id', name: t }
    return `unexpected "${t}"`
  }
  if (!toks.length) return 'write a condition, e.g. BUILD_TRANS == 1, or (default)'
  const e = level(0)
  if (typeof e === 'string') return e
  return i < toks.length ? `unexpected "${toks[i]}"` : e
}

/** Variant control of a choice: its condition, null for (default), or the error. */
export function choiceCond(b: { params: Record<string, unknown> }): VExpr | null | string {
  const text = String(b.params.variant ?? '').trim()
  return text === DEFAULT_CHOICE ? null : parseVariant(text)
}

export function variantNames(e: VExpr, out = new Set<string>()): Set<string> {
  if (e.k === 'id') out.add(e.name)
  else if (e.k === 'not') variantNames(e.a, out)
  else if (e.k === 'bin') (variantNames(e.a, out), variantNames(e.b, out))
  return out
}

/** Value of the expression, as the C preprocessor computes it (true: 1). */
export function evalVariant(e: VExpr, values: Map<string, number>): number {
  switch (e.k) {
    case 'n':
      return e.v
    case 'id':
      return values.get(e.name) ?? 0
    case 'not':
      return evalVariant(e.a, values) ? 0 : 1
    case 'bin': {
      const a = evalVariant(e.a, values)
      if (e.o === '&&') return a && evalVariant(e.b, values) ? 1 : 0
      if (e.o === '||') return a || evalVariant(e.b, values) ? 1 : 0
      const b = evalVariant(e.b, values)
      const r = { '==': a === b, '!=': a !== b, '<': a < b, '<=': a <= b, '>': a > b, '>=': a >= b }[e.o]
      return r ? 1 : 0
    }
  }
}

/** C text of the expression, with parentheses around each operation. */
export function variantC(e: VExpr, top = true): string {
  switch (e.k) {
    case 'n':
      return String(e.v)
    case 'id':
      return e.name
    case 'not':
      return `!${variantC(e.a, false)}`
    case 'bin': {
      const s = `${variantC(e.a, false)} ${e.o} ${variantC(e.b, false)}`
      return top ? s : `(${s})`
    }
  }
}
