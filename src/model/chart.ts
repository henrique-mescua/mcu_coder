// Chart block (as a Stateflow chart): data, states and transitions, and the parser of its labels.
//
// State label:       name            Transition label:   events[condition]{condition_action}/transition_action
//                    en: x = 1;                          (events: e or e1 | e2, input or local events)
//                    du: x++;
//                    ex: y = 0;
//                    on e: n++;
// The actions are C: assignments (= += -= *= /= %= &= |= ^= <<= >>=, ++, --) of expressions with the C operators,
// and send(e); or e; which sends event e: an output event (it calls the Function-Call Subsystem of its line, or
// changes its edge output) or a local event (the chart runs with it at once; send(e, S): state S only).
// A state inside another (drawn inside its rectangle) is its child. The children of a state are exclusive (one
// active, given first by the default transition of the level) or parallel (all active, run in order). A box groups
// states without being one; junctions join transitions into decisions; a history junction makes a state enter
// again its last active child.

export type ChartScope = 'input' | 'output' | 'local' | 'event'

export interface ChartData {
  name: string
  scope: ChartScope // input: an input port; output: an output port; local: kept inside the chart; event: an event
  type: string // input: a type or inherit; output and local: a type
  init: string // output and local: initial value (physical)
  event?: EventScope // event: output (an output port, after the data outputs; the default), input (an element of the
  //                    trigger port) or local
  trigger?: EventTrigger // output event: function-call (the default) or either; input event: any of them
}
export type EventScope = 'input' | 'output' | 'local'
export type EventTrigger = 'function-call' | 'rising' | 'falling' | 'either'

const isEv = (d: ChartData, s: EventScope) => d.scope === 'event' && (d.event ?? 'output') === s
/** Output events, input events (in the order of the trigger port) or local events of a chart. */
export const chartEvents = (c: Chart | undefined, s: EventScope): ChartData[] => (c?.data ?? []).filter((d) => isEv(d, s))
export const triggerOfEvent = (d: ChartData): EventTrigger => d.trigger ?? 'function-call'
/** Output ports of a chart: its output data, then its output events. */
export const chartOutputs = (c: Chart | undefined): ChartData[] => [...(c?.data ?? []).filter((d) => d.scope === 'output'), ...chartEvents(c, 'output')]

export interface ChartState {
  id: string
  label: string // name on the first line, then the actions (a box: its name)
  x: number
  y: number
  w: number
  h: number
  box?: boolean // a box: groups states, has no activity nor actions
  and?: boolean // its children are parallel states
}

export interface ChartJunction {
  id: string
  history?: boolean // a history junction (otherwise a connective junction)
  x: number // center
  y: number
}

export const JUNCTION_R = 7

export interface ChartTrans {
  id: string
  src: string // source state or junction id; '' for a default transition
  dst: string // destination state or junction id
  label: string
  order: number // execution order among the transitions of the same source (1 = first)
  a?: [number, number] // where it leaves the source state: point of its border, as fractions of its width and height
  b?: [number, number] // where it enters the destination state
  l?: [number, number] // label offset from the middle of the line
}

export interface Chart {
  data: ChartData[]
  states: ChartState[]
  trans: ChartTrans[]
  junctions?: ChartJunction[]
  and?: boolean // the states of the chart are parallel
}

export const newChart = (): Chart => ({ data: [], states: [], trans: [] })

// ------------------------------------------------------------------------------------------------ hierarchy

interface ChartTree {
  parent: Map<string, string> // state or junction id -> its state ('' = the chart); boxes are skipped
  children: Map<string, ChartState[]> // state id ('' = the chart) -> its states (not boxes), in execution order
  inside: Map<string, string> // state, box or junction id -> the smallest state or box around it ('' = none)
  errors: string[]
}

/** Hierarchy, from the geometry: a state, box or junction belongs to the smallest state or box around it. */
export function chartTree(c: Chart): ChartTree {
  const errors: string[] = []
  const within = (a: ChartState, b: ChartState) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w && a.y + a.h <= b.y + b.h
  const overlap = (a: ChartState, b: ChartState) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h
  const smallest = (fits: (o: ChartState) => boolean) => {
    let best: ChartState | null = null
    for (const o of c.states) if (fits(o) && (!best || o.w * o.h < best.w * best.h)) best = o
    return best?.id ?? ''
  }
  const inside = new Map<string, string>()
  for (const s of c.states) {
    inside.set(s.id, smallest((o) => o !== s && within(s, o) && !within(o, s)))
    for (const o of c.states)
      if (o !== s && overlap(s, o) && !within(s, o) && !within(o, s) && s.id < o.id) errors.push(`${kindName(s)} and ${kindName(o)} overlap: put one inside the other or apart`)
  }
  for (const j of c.junctions ?? []) inside.set(j.id, smallest((o) => j.x > o.x && j.x < o.x + o.w && j.y > o.y && j.y < o.y + o.h))
  const byId = new Map(c.states.map((s) => [s.id, s]))
  const stateOf = (id: string) => {
    let p = inside.get(id) ?? ''
    while (p && byId.get(p)!.box) p = inside.get(p) ?? ''
    return p
  }
  const parent = new Map<string, string>()
  const children = new Map<string, ChartState[]>([['', []]])
  for (const s of c.states) if (!s.box) children.set(s.id, [])
  for (const id of inside.keys()) parent.set(id, stateOf(id))
  for (const s of c.states) if (!s.box) children.get(parent.get(s.id)!)!.push(s)
  // order: top to bottom, then left to right; the states of a box together, where the box is
  const key = (s: ChartState) => {
    const level = parent.get(s.id)!
    let top = s
    for (let p = inside.get(s.id) ?? ''; p && p !== level; p = inside.get(p) ?? '') top = byId.get(p)!
    return [top.y, top.x, s.y, s.x]
  }
  for (const list of children.values())
    list.sort((a, b) => {
      const ka = key(a)
      const kb = key(b)
      return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2] || ka[3] - kb[3]
    })
  return { parent, children, inside, errors }
}

const kindName = (s: ChartState) => `${s.box ? 'box' : 'state'} ${stateName(s)}`

/** Name of a state: the first word of its label. */
export const stateName = (s: ChartState) => /^\s*([A-Za-z_]\w*)/.exec(s.label)?.[1] ?? '(no name)'

// ------------------------------------------------------------------------------------------------ action language

export type BinOp = '+' | '-' | '*' | '/' | '%' | '<<' | '>>' | '&' | '|' | '^' | '<' | '<=' | '>' | '>=' | '==' | '!=' | '&&' | '||'
export type AExpr =
  | { k: 'num'; text: string; int: boolean; unsigned: boolean }
  | { k: 'id'; name: string }
  | { k: 'bool'; v: boolean }
  | { k: 'un'; o: '-' | '+' | '~' | '!'; x: AExpr }
  | { k: 'bin'; o: BinOp; a: AExpr; b: AExpr }
  | { k: 'call'; name: string; args: AExpr[] }
export type AssignOp = '=' | '+=' | '-=' | '*=' | '/=' | '%=' | '&=' | '|=' | '^=' | '<<=' | '>>=' | '++' | '--' | 'send'
export interface AStmt {
  lhs: string // the data written (send: the event)
  to?: string // send(e, S): the state that gets the local event (directed)
  o: AssignOp
  rhs: AExpr | null // null for ++, -- and send
  text: string // as written, for messages and comments
}

interface Tok {
  t: 'id' | 'num' | 'op' | 'nl' | 'end'
  v: string
  at: number
}

const OPS = ['<<=', '>>=', '&&', '||', '==', '!=', '~=', '<=', '>=', '<<', '>>', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '++', '--', ...'+-*/%<>=!~&|^()[]{};,:/']

function lex(s: string): Tok[] | string {
  const out: Tok[] = []
  let i = 0
  while (i < s.length) {
    const ch = s[i]
    if (ch === '\n') {
      out.push({ t: 'nl', v: '\n', at: i++ })
      continue
    }
    if (/\s/.test(ch)) {
      i++
      continue
    }
    if (s.startsWith('//', i)) {
      while (i < s.length && s[i] !== '\n') i++
      continue
    }
    if (s.startsWith('/*', i)) {
      const e = s.indexOf('*/', i + 2)
      if (e < 0) return 'comment /* without */'
      i = e + 2
      continue
    }
    const id = /^[A-Za-z_]\w*/.exec(s.slice(i))
    if (id) {
      out.push({ t: 'id', v: id[0], at: i })
      i += id[0].length
      continue
    }
    const num = /^(0[xX][0-9A-Fa-f]+[uU]?|(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?[fFuU]?)/.exec(s.slice(i))
    if (num) {
      out.push({ t: 'num', v: num[0], at: i })
      i += num[0].length
      continue
    }
    const op = OPS.find((o) => s.startsWith(o, i))
    if (!op) return `unexpected character "${ch}"`
    out.push({ t: 'op', v: op === '~=' ? '!=' : op, at: i })
    i += op.length
  }
  out.push({ t: 'end', v: '', at: s.length })
  return out
}

class ParseError extends Error {}

const PREC: Record<string, number> = { '||': 1, '&&': 2, '|': 3, '^': 4, '&': 5, '==': 6, '!=': 6, '<': 7, '<=': 7, '>': 7, '>=': 7, '<<': 8, '>>': 8, '+': 9, '-': 9, '*': 10, '/': 10, '%': 10 }
const ASSIGN = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>='])

class Parser {
  i = 0
  depth = 0 // inside ( ) or [ ]: a new line does not end the expression
  readonly toks: Tok[]
  readonly src: string
  constructor(toks: Tok[], src: string) {
    this.toks = toks
    this.src = src
  }
  get peek(): Tok {
    return this.toks[this.i]
  }
  fail(m: string): never {
    throw new ParseError(m)
  }
  is(v: string) {
    return this.peek.t === 'op' && this.peek.v === v
  }
  take(v: string) {
    if (!this.is(v)) this.fail(`expected "${v}"${this.peek.t === 'end' ? ' at the end' : ` before "${this.peek.v}"`}`)
    this.i++
  }
  skipNl() {
    while (this.peek.t === 'nl') this.i++
  }
  expr(min = 1): AExpr {
    let a = this.unary()
    for (;;) {
      if (this.depth) this.skipNl()
      const t = this.peek
      const p = t.t === 'op' ? PREC[t.v] : undefined
      if (p === undefined || p < min) return a
      this.i++
      this.skipNl()
      a = { k: 'bin', o: t.v as BinOp, a, b: this.expr(p + 1) }
    }
  }
  unary(): AExpr {
    this.skipNl()
    const t = this.peek
    if (t.t === 'op' && (t.v === '-' || t.v === '+' || t.v === '~' || t.v === '!')) {
      this.i++
      return { k: 'un', o: t.v, x: this.unary() }
    }
    if (t.t === 'op' && t.v === '(') {
      this.i++
      this.depth++
      const e = this.expr()
      this.skipNl()
      this.take(')')
      this.depth--
      return e
    }
    if (t.t === 'num') {
      this.i++
      const hex = /^0[xX]/.test(t.v)
      const unsigned = /[uU]$/.test(t.v)
      const int = hex || /^\d+[uU]?$/.test(t.v)
      return { k: 'num', text: t.v.replace(hex ? /[uU]$/ : /[fFuU]$/, ''), int, unsigned }
    }
    if (t.t === 'id') {
      this.i++
      if (t.v === 'true' || t.v === 'false') return { k: 'bool', v: t.v === 'true' }
      if (this.is('(')) {
        this.i++
        this.depth++
        const args: AExpr[] = []
        this.skipNl()
        if (!this.is(')'))
          for (;;) {
            args.push(this.expr())
            this.skipNl()
            if (!this.is(',')) break
            this.i++
          }
        this.take(')')
        this.depth--
        return { k: 'call', name: t.v, args }
      }
      return { k: 'id', name: t.v }
    }
    return this.fail(t.t === 'end' || t.t === 'nl' ? 'expression expected' : `unexpected "${t.v}"`)
  }
  /** Statements up to one of the stop tokens (or the end). */
  stmts(stop: (t: Tok) => boolean): AStmt[] {
    const out: AStmt[] = []
    for (;;) {
      while (this.peek.t === 'nl' || this.is(';') || this.is(',')) this.i++
      if (this.peek.t === 'end' || stop(this.peek)) return out
      const start = this.peek.at
      out.push(this.stmt())
      const nx: Tok = this.toks[this.i]
      out[out.length - 1].text = this.src.slice(start, nx.at).trim()
      if (!(nx.t === 'nl' || nx.t === 'end' || this.is(';') || this.is(',') || stop(nx))) this.fail(`expected ";" before "${nx.v}"`)
    }
  }
  stmt(): AStmt {
    const t = this.peek
    if (t.t === 'op' && (t.v === '++' || t.v === '--')) {
      this.i++
      const id = this.peek
      if (id.t !== 'id') this.fail(`${t.v} needs a data name`)
      this.i++
      return { lhs: id.v, o: t.v, rhs: null, text: '' }
    }
    if (t.t !== 'id') this.fail(`statement expected before "${t.v}"`)
    this.i++
    const o = this.peek
    if (t.v === 'send' && o.t === 'op' && o.v === '(') {
      this.i++
      const ev = this.peek
      if (ev.t !== 'id') this.fail('send(e): e is an event')
      this.i++
      let to: string | undefined
      if (this.is(',')) {
        this.i++
        const st = this.peek
        if (st.t !== 'id') this.fail('send(e, S): S is a state')
        this.i++
        to = st.v
      }
      this.take(')')
      return { lhs: ev.v, o: 'send', rhs: null, text: '', ...(to ? { to } : {}) }
    }
    if (o.t === 'nl' || o.t === 'end' || (o.t === 'op' && [';', ',', '}'].includes(o.v))) return { lhs: t.v, o: 'send', rhs: null, text: '' }
    if (o.t === 'op' && (o.v === '++' || o.v === '--')) {
      this.i++
      return { lhs: t.v, o: o.v, rhs: null, text: '' }
    }
    if (o.t !== 'op' || !ASSIGN.has(o.v)) this.fail(`"${t.v}": an assignment is expected (=, +=, ++ …)`)
    this.i++
    return { lhs: t.v, o: o.v as AssignOp, rhs: this.expr(), text: '' }
  }
}

const run = <R>(f: () => R): R | string => {
  try {
    return f()
  } catch (e) {
    if (e instanceof ParseError) return e.message
    throw e
  }
}

export interface StateLabel {
  name: string
  en: AStmt[]
  du: AStmt[]
  ex: AStmt[]
  on: { ev: string; acts: AStmt[] }[] // on e: actions run when the state is active and e is the event
}

const KEYS: Record<string, 'en' | 'du' | 'ex'> = { en: 'en', entry: 'en', du: 'du', during: 'du', ex: 'ex', exit: 'ex' }

/** Name and actions of a state. Statements after the name without a keyword are entry actions (as in Stateflow). */
export function parseStateLabel(label: string): StateLabel | string {
  const toks = lex(label)
  if (typeof toks === 'string') return toks
  const p = new Parser(toks, label)
  return run(() => {
    p.skipNl()
    const n = p.peek
    if (n.t !== 'id') p.fail('the label starts with the state name')
    p.i++
    if (p.is('/')) p.i++
    const r: StateLabel = { name: n.v, en: [], du: [], ex: [], on: [] }
    // a keyword list "en, du:" (or "on e:") at the start of a statement
    const keysAt = (): ('en' | 'du' | 'ex')[] | { ev: string } | null => {
      let j = p.i
      const ev = onAt(p)
      if (ev) {
        p.i = j + 3
        return { ev }
      }
      const ks: ('en' | 'du' | 'ex')[] = []
      for (;;) {
        const t = p.toks[j]
        if (t.t !== 'id' || !KEYS[t.v]) return null
        ks.push(KEYS[t.v])
        const sep = p.toks[j + 1]
        if (sep.t === 'op' && sep.v === ':') {
          p.i = j + 2
          return ks
        }
        if (!(sep.t === 'op' && sep.v === ',')) return null
        j += 2
      }
    }
    let cur: ('en' | 'du' | 'ex')[] | { ev: string } = ['en']
    for (;;) {
      while (p.peek.t === 'nl' || p.is(';') || p.is(',')) p.i++
      if (p.peek.t === 'end') return r
      const ks = keysAt()
      if (ks) {
        cur = ks
        if (!Array.isArray(ks)) r.on.push({ ev: ks.ev, acts: [] })
        continue
      }
      const list = p.stmts(() => isKeyStart(p))
      if (Array.isArray(cur)) for (const k of cur) r[k].push(...list)
      else r.on[r.on.length - 1].acts.push(...list)
    }
  })
}

/** The event of "on e:" at the position of p, without moving. */
function onAt(p: Parser): string | null {
  const [a, b, c] = [p.toks[p.i], p.toks[p.i + 1], p.toks[p.i + 2]]
  return a.t === 'id' && a.v === 'on' && b?.t === 'id' && c?.t === 'op' && c.v === ':' ? b.v : null
}

/** At a keyword list (en: / en, du: / on e:) without moving. */
function isKeyStart(p: Parser): boolean {
  if (onAt(p)) return true
  let j = p.i
  for (;;) {
    const t = p.toks[j]
    if (t.t !== 'id' || !KEYS[t.v]) return false
    const sep = p.toks[j + 1]
    if (sep.t === 'op' && sep.v === ':') return true
    if (!(sep.t === 'op' && sep.v === ',')) return false
    j += 2
  }
}

export interface TransLabel {
  events: string[] // e1 | e2 before the condition: taken only when one of them is the event
  cond: AExpr | null
  condText: string
  ca: AStmt[]
  ta: AStmt[]
}

/** [condition]{condition_action}/transition_action, each part optional. */
export function parseTransLabel(label: string): TransLabel | string {
  const toks = lex(label)
  if (typeof toks === 'string') return toks
  const p = new Parser(toks, label)
  return run(() => {
    const r: TransLabel = { events: [], cond: null, condText: '', ca: [], ta: [] }
    p.skipNl()
    while (p.peek.t === 'id') {
      r.events.push(p.peek.v)
      p.i++
      p.skipNl()
      if (!p.is('|')) break
      p.i++
      p.skipNl()
      if (p.peek.t !== 'id') p.fail('an event is expected after |')
    }
    if (r.events.length && p.peek.t === 'op' && !['[', '{', '/'].includes(p.peek.v)) p.fail(`unexpected "${p.peek.v}": a condition is written in [ ]`)
    if (p.is('[')) {
      p.i++
      p.depth++
      const start = p.peek.at
      r.cond = p.expr()
      r.condText = label.slice(start, p.peek.at).trim()
      p.skipNl()
      p.take(']')
      p.depth--
    }
    p.skipNl()
    if (p.is('{')) {
      p.i++
      r.ca = p.stmts((t) => t.t === 'op' && t.v === '}')
      p.take('}')
    }
    p.skipNl()
    if (p.is('/')) {
      p.i++
      r.ta = p.stmts(() => false)
    }
    p.skipNl()
    if (p.peek.t !== 'end') p.fail(`unexpected "${p.peek.v}"`)
    return r
  })
}

/** Data names that the statements and the condition write and read. */
function namesOf(stmts: AStmt[], cond: AExpr | null = null): { writes: string[]; reads: string[] } {
  const reads: string[] = []
  const walk = (e: AExpr) => {
    if (e.k === 'id') reads.push(e.name)
    else if (e.k === 'un') walk(e.x)
    else if (e.k === 'bin') {
      walk(e.a)
      walk(e.b)
    }
  }
  if (cond) walk(cond)
  const set = stmts.filter((s) => s.o !== 'send')
  for (const s of set) {
    if (s.o !== '=') reads.push(s.lhs)
    if (s.rhs) walk(s.rhs)
  }
  return { writes: set.map((s) => s.lhs), reads }
}

// ------------------------------------------------------------------------------------------------ checks

/** What is wrong in a chart, without the types of its expressions (the generator checks those). */
export function checkChart(c: Chart, parseType: (text: string) => string | null, isCal: (name: string) => boolean): string[] {
  const errors: string[] = []
  const names = new Map<string, ChartScope>()
  for (const d of c.data) {
    const at = `data ${d.name || '(no name)'}`
    if (!/^[A-Za-z]\w*$/.test(d.name)) errors.push(`${at}: not a valid C name (a letter, then letters, digits or _)`)
    else if (names.has(d.name)) errors.push(`${at}: two data with this name`)
    else if (/^(is|is_\w*|was_\w*|tc_\w*|ec_\w*|zc_\w*|t\d+)$/.test(d.name)) errors.push(`${at}: is…, was_…, tc_…, ec_…, zc_… and t1, t2 … are the names of the chart variables: choose another`)
    names.set(d.name, d.scope)
    if (d.scope === 'event') {
      const tr = triggerOfEvent(d)
      if (isEv(d, 'output') && tr !== 'function-call' && tr !== 'either') errors.push(`${at}: an output event is a function call or either edge`)
      continue
    }
    const inherit = d.type.trim() === 'inherit'
    if (inherit && d.scope !== 'input') errors.push(`${at}: only an input can inherit its type`)
    if (!inherit) {
      const e = parseType(d.type)
      if (e) errors.push(`${at}: ${e}`)
    }
    if (d.scope !== 'input' && !Number.isFinite(Number(String(d.init).trim() || '0'))) errors.push(`${at}: initial value "${d.init}" is not a number`)
  }
  const ins = chartEvents(c, 'input')
  if (new Set(ins.map((d) => triggerOfEvent(d) === 'function-call')).size > 1) errors.push('the input events are all function calls or all edges (rising, falling, either), as they come by one trigger port')
  const js = c.junctions ?? []
  const real = c.states.filter((s) => !s.box)
  if (!real.length && !js.length) errors.push('the chart has no state: double-click it to open it and draw them')
  const tree = chartTree(c)
  errors.push(...tree.errors)
  const known = (n: string) => names.has(n) || isCal(n)
  const use = (at: string, stmts: AStmt[], cond: AExpr | null = null) => {
    const { writes, reads } = namesOf(stmts, cond)
    for (const n of new Set([...writes, ...reads])) if (!known(n)) errors.push(`${at}: "${n}" is not a data of the chart (nor a scalar calibration)`)
    for (const n of new Set(writes)) if (names.get(n) === 'input' || (!names.has(n) && isCal(n))) errors.push(`${at}: "${n}" is ${names.has(n) ? 'an input' : 'a calibration'}: it cannot be written`)
    for (const n of new Set([...writes, ...reads])) if (names.get(n) === 'event') errors.push(`${at}: "${n}" is an event: send it with send(${n}); or ${n};`)
    for (const s of stmts) {
      if (s.o !== 'send') continue
      const d = c.data.find((x) => x.name === s.lhs)
      if (!d || d.scope !== 'event') errors.push(d ? `${at}: "${s.lhs}" is a data, not an event: write an assignment (${s.lhs} = …)` : `${at}: "${s.lhs}" is not an event of the chart (an assignment is written x = …)`)
      else if (isEv(d, 'input')) errors.push(`${at}: "${s.lhs}" is an input event: it comes from the trigger port, the chart cannot send it`)
      else if (s.to && !isEv(d, 'local')) errors.push(`${at}: send(${s.lhs}, ${s.to}): only a local event is sent to a state`)
      else if (s.to && !c.states.some((x) => !x.box && stateName(x) === s.to)) errors.push(`${at}: send(${s.lhs}, ${s.to}): no state ${s.to}`)
    }
  }
  /** e is an input or a local event (it can start a transition or an on e: action). */
  const trig = (at: string, e: string) => {
    const d = c.data.find((x) => x.name === e)
    if (!d || d.scope !== 'event') errors.push(`${at}: "${e}" is not an event of the chart${d ? '' : ' (a condition is written in [ ])'}`)
    else if (isEv(d, 'output')) errors.push(`${at}: "${e}" is an output event: only input and local events start transitions and actions`)
  }
  const stateNames = new Set<string>()
  const byId = new Map(c.states.map((s) => [s.id, s]))
  const jIndex = new Map(js.map((j, i) => [j.id, i + 1]))
  for (const s of c.states) {
    const l = parseStateLabel(s.label)
    if (typeof l === 'string') {
      errors.push(`${kindName(s)}: ${l}`)
      continue
    }
    if (stateNames.has(l.name)) errors.push(`two states or boxes named ${l.name}`)
    stateNames.add(l.name)
    if (s.box && (l.en.length || l.du.length || l.ex.length || l.on.length)) errors.push(`box ${l.name}: a box has only a name, no actions`)
    use(`state ${l.name}`, [...l.en, ...l.du, ...l.ex, ...l.on.flatMap((x) => x.acts)])
    for (const x of l.on) trig(`state ${l.name}, on ${x.ev}`, x.ev)
  }
  const levelName = (level: string) => (level ? `state ${stateName(byId.get(level)!)}` : 'the chart')
  const isAnd = (level: string) => (level ? !!byId.get(level)!.and : !!c.and)
  const endName = (id: string) => (byId.has(id) ? stateName(byId.get(id)!) : jIndex.has(id) ? `junction ${jIndex.get(id)}` : '?')
  const defaults = new Map<string, number>()
  for (const t of c.trans) {
    const ok = (id: string) => byId.has(id) || jIndex.has(id)
    if (!ok(t.dst) || (t.src && !ok(t.src))) {
      errors.push('a transition has no state or junction at one end')
      continue
    }
    const at = `transition ${t.src ? endName(t.src) : 'default'} -> ${endName(t.dst)}`
    if (byId.get(t.src)?.box || byId.get(t.dst)?.box) errors.push(`${at}: a box has no transitions (they go to the states inside it)`)
    if ([t.src, t.dst].some((id) => js.find((j) => j.id === id)?.history)) errors.push(`${at}: a history junction has no transitions`)
    const l = parseTransLabel(t.label)
    if (typeof l === 'string') {
      errors.push(`${at}: ${l}`)
      continue
    }
    use(at, [...l.ca, ...l.ta], l.cond)
    for (const e of l.events) trig(at, e)
    if (!t.src && l.events.length) errors.push(`${at}: a default transition has no event (put the events after a junction)`)
    if (!t.src) {
      const level = tree.parent.get(t.dst) ?? ''
      defaults.set(level, (defaults.get(level) ?? 0) + 1)
      if (l.cond) errors.push(`${at}: a default transition has no condition (put the conditions after a junction)`)
      if (isAnd(level)) errors.push(`${at}: parallel states have no default transition (all of them become active)`)
    }
  }
  for (const level of ['', ...real.map((s) => s.id)]) {
    const n = defaults.get(level) ?? 0
    const kids = (tree.children.get(level) ?? []).length
    if (kids && !isAnd(level) && n === 0) errors.push(`${levelName(level)}: no default transition (it says which state is active first)`)
    if (n > 1) errors.push(`${levelName(level)}: ${n} default transitions, one is needed`)
    if (!level && !real.length && js.length && n === 0) errors.push('the chart has no state: give it a default transition to a junction (a flow chart) or draw states')
  }
  const hist = new Map<string, number>()
  for (const j of js.filter((x) => x.history)) {
    const level = tree.parent.get(j.id) ?? ''
    hist.set(level, (hist.get(level) ?? 0) + 1)
    if (!level || !(tree.children.get(level) ?? []).length) errors.push('a history junction goes inside a state with states inside it')
    else if (isAnd(level)) errors.push(`${levelName(level)}: a history junction is for exclusive states, not parallel ones`)
  }
  for (const [level, n] of hist) if (n > 1) errors.push(`${levelName(level)}: ${n} history junctions, one is enough`)
  return errors
}
