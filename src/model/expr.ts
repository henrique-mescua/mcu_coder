// Conditions of the If blocks, written as in Simulink: u1 … un, physical numbers, true / false,
// < <= > >= == ~= (or !=), && || ~ (or !), parentheses. Example: u1 > 3000 && ~u2
//
// parseExpr checks the text; lowerExpr turns it into comparisons on stored values (see compile.ts), where each
// number becomes a constant in the type of the input it is compared with.

export type Rel = '<' | '<=' | '>' | '>=' | '==' | '!='
export type Term = { u: number } | { num: number } | { bool: boolean }
export type Expr = { k: 'or' | 'and'; a: Expr; b: Expr } | { k: 'not'; a: Expr } | { k: 'rel'; rel: Rel; a: Term; b: Term } | { k: 'term'; a: Term }

/** Expression tree, or an error text. nInputs: how many u inputs the block has. */
export function parseExpr(text: string, nInputs: number): Expr | string {
  const toks = text.match(/\s*(\d+\.?\d*(?:[eE][+-]?\d+)?|\.\d+(?:[eE][+-]?\d+)?|[A-Za-z_]\w*|&&|\|\||<=|>=|==|~=|!=|[<>()~!-]|\S)/g)
  if (!toks) return 'empty expression'
  const t = toks.map((s) => s.trim())
  let i = 0
  const peek = () => t[i]
  const fail = (m: string): never => {
    throw new Error(m)
  }
  const term = (): Term => {
    let s = t[i++]
    if (s === undefined) return fail('expression ends too early')
    let neg = false
    if (s === '-') {
      neg = true
      s = t[i++]
      if (s === undefined || !/^[\d.]/.test(s)) return fail('a number is expected after -')
    }
    if (/^[\d.]/.test(s)) {
      const v = Number(s)
      if (!Number.isFinite(v)) return fail(`bad number "${s}"`)
      return { num: neg ? -v : v }
    }
    if (s === 'true' || s === 'false') return { bool: s === 'true' }
    const m = /^u(\d+)$/.exec(s)
    if (m) {
      const k = Number(m[1])
      if (k < 1 || k > nInputs) return fail(`u${k} does not exist: the block has ${nInputs} input${nInputs > 1 ? 's' : ''} (u1${nInputs > 1 ? ' … u' + nInputs : ''})`)
      return { u: k }
    }
    return fail(`unknown "${s}": use u1 … u${nInputs}, numbers, true / false`)
  }
  const unary = (): Expr => {
    const s = peek()
    if (s === '~' || s === '!') {
      i++
      return { k: 'not', a: unary() }
    }
    if (s === '(') {
      i++
      const e = or()
      if (t[i++] !== ')') fail('missing )')
      return e
    }
    const a = term()
    const r = peek()
    if (r === '<' || r === '<=' || r === '>' || r === '>=' || r === '==' || r === '~=' || r === '!=') {
      i++
      return { k: 'rel', rel: r === '~=' ? '!=' : r, a, b: term() }
    }
    return { k: 'term', a }
  }
  const and = (): Expr => {
    let e = unary()
    while (peek() === '&&') {
      i++
      e = { k: 'and', a: e, b: unary() }
    }
    return e
  }
  const or = (): Expr => {
    let e = and()
    while (peek() === '||') {
      i++
      e = { k: 'or', a: e, b: and() }
    }
    return e
  }
  try {
    const e = or()
    if (i < t.length) fail(`unexpected "${t[i]}"`)
    return e
  } catch (err) {
    return (err as Error).message
  }
}

/** The expressions of an If block: the If expression, then the Elseif expressions (comma separated). */
export function blockExprs(ifText: string, elseifText: string): string[] {
  const elseifs = elseifText.trim() === '' ? [] : elseifText.split(',').map((s) => s.trim())
  return [ifText.trim(), ...elseifs]
}
