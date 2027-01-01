// Chart -> operations, with the execution of a Stateflow chart: in the first step the default transitions enter
// the states; then, each step, the active state of each level checks its transitions in order (the first one whose
// condition is true is taken: condition action, exit of the states left, transition action, entry of the states
// entered), and when none is taken it runs its during action and then its active child does the same.
//
// The actions are C (see CX): each operation is computed in the type C gives it, int being 32 bits. A statement
// with fixed point data, or with a real number, is one sum, product or quotient computed directly in the type of
// the data it assigns, with one rounding (as the blocks); comparisons with fixed point data are on the real values.

import { type AExpr, type AStmt, type BinOp, chartEvents, type ChartTrans, chartTree, checkChart, parseStateLabel, parseTransLabel, type StateLabel, triggerOfEvent, type TransLabel } from './chart'
import {
  C_WORDS,
  checkLin,
  compareConst,
  CompileError,
  type Cond,
  convert,
  type CT,
  type CX,
  FLIP,
  type Fn,
  type IntT,
  type Op,
  type Operand,
  type Ovf,
  product,
  quotient,
  relHolds,
  type Rnd,
  type T,
  toT,
} from './compile'
import { INT_INFO, type IntBase, parseType, quantizeValue, typeLabel } from './dtype'
import type { Rel } from './expr'
import type { Block } from './project'
import { add, div, fromNumber, lcmDen, mul, type Rat, rat, scaleInt, sub, toNumber } from './rational'

interface ChartEnv {
  at: string // for messages: "fn › sub › chart"
  note: string // for comments: "sub › chart"
  base: string // prefix of the chart variables
  inputs: Operand[] // value of each input data, in order
  typeOf: (a: Operand) => T
  cal: (name: string) => Operand | null // a scalar calibration
  types: Map<string, T>
  states: Fn['states']
  ops: Op[]
  send: (event: string) => Op[] // the operations of the Function-Call Subsystem (or chart) called by an output event
  sub: (name: string, note: string, build: () => Op[]) => Op[] // a subroutine (made by build at the first call)
  trigger: Operand[] // edge-triggered input events: the elements of the trigger port, one per event
}

/** A chart with function-call input events: its operations when it is called with input event k (others: in env.ops). */
export interface ChartRun {
  run: (k: number) => Op[]
}

/** Variable of a chart data (output or local). */
export const chartVar = (base: string, name: string) => `${base}__${name}`

type TV = { x: CX; t: CT }
interface V {
  op: Operand
  t: T
  ro: string | null // why it cannot be written (input, calibration)
}

const U8 = toT({ k: 'fix', base: 'u8', slope: 1, bias: 0 })
const BOOL_T = toT({ k: 'bool' })
const F32 = toT({ k: 'f32' })
const ctOf = (t: T): CT => (t.k === 'f32' ? 'f32' : t.base)
const isFix = (t: T) => t.k === 'int' && !(t.S.n === 1n && t.S.d === 1n && t.B.n === 0n)
const promote = (t: CT): CT => (t === 'u32' || t === 'f32' ? t : 's32')
const common = (a: CT, b: CT): CT => (a === 'f32' || b === 'f32' ? 'f32' : promote(a) === 'u32' || promote(b) === 'u32' ? 'u32' : 's32')
const range = (t: CT): [bigint, bigint] => (t === 'bool' ? [0n, 1n] : t === 'f32' ? [0n, 0n] : [BigInt(INT_INFO[t].min), BigInt(INT_INFO[t].max)])
/** Integer conversion as C does it on a two's complement machine: modulo the width (bool: not 0). */
export function wrapTo(q: bigint, t: CT): bigint {
  if (t === 'bool') return q !== 0n ? 1n : 0n
  const bits = INT_INFO[t as IntBase].bits
  return INT_INFO[t as IntBase].signed ? BigInt.asIntN(bits, q) : BigInt.asUintN(bits, q)
}
const clampTo = (q: bigint, t: CT): bigint => {
  const [lo, hi] = range(t)
  return t === 'bool' ? (q !== 0n ? 1n : 0n) : q < lo ? lo : q > hi ? hi : q
}
/** Conversion of x (type from) to type to; constants are converted here. */
const conv = (x: CX, from: CT, to: CT, sat = false): CX => {
  if (from === to) return x
  if (x.k === 'q' && to === 'f32') return { k: 'f', f: Math.fround(Number(x.q)) }
  if (x.k === 'q') return { k: 'q', q: sat ? clampTo(x.q, to) : wrapTo(x.q, to), t: to }
  return { k: 'cast', x, t: to, sat }
}
type Iv = [bigint, bigint]
const inside = (v: Iv, t: CT) => {
  const [lo, hi] = range(t)
  return v[0] >= lo && v[1] <= hi
}
const minB = (xs: bigint[]) => xs.reduce((a, b) => (b < a ? b : a))
const maxB = (xs: bigint[]) => xs.reduce((a, b) => (b > a ? b : a))
const bitsOf = (v: bigint) => (1n << BigInt(v.toString(2).length)) - 1n
/** Values an integer expression can take (f32: none): saturation is used only where a result can overflow. */
function ivOf(x: CX): Iv {
  const full = (t: CT): Iv => range(t)
  switch (x.k) {
    case 'v':
      return full(x.t)
    case 'q':
      return [x.q, x.q]
    case 'f':
    case 'q2f':
      return [0n, 0n]
    case 'rel':
    case 'log':
      return [0n, 1n]
    case 'cast': {
      if (x.t === 'f32') return [0n, 0n]
      const v = ivOf(x.x)
      if (inside(v, x.t)) return v
      return x.sat ? [clampTo(v[0], x.t), clampTo(v[1], x.t)] : full(x.t)
    }
    case 'un': {
      if (x.o === '!') return [0n, 1n]
      if (x.t === 'f32') return [0n, 0n]
      const [lo, hi] = ivOf(x.x)
      const r: Iv = x.o === '-' ? [-hi, -lo] : [-hi - 1n, -lo - 1n]
      return inside(r, x.t) ? r : x.sat ? [clampTo(r[0], x.t), clampTo(r[1], x.t)] : full(x.t)
    }
    case 'bin': {
      if (x.t === 'f32') return [0n, 0n]
      const r = exactIv(x.o, ivOf(x.a), ivOf(x.b))
      if (r && inside(r, x.t)) return r
      return r && x.sat ? [clampTo(r[0], x.t), clampTo(r[1], x.t)] : full(x.t)
    }
  }
}
/** Exact range of a op b (null: not known). */
function exactIv(o: string, a: Iv, b: Iv): Iv | null {
  const corners = (f: (p: bigint, q: bigint) => bigint): Iv => {
    const v = [f(a[0], b[0]), f(a[0], b[1]), f(a[1], b[0]), f(a[1], b[1])]
    return [minB(v), maxB(v)]
  }
  switch (o) {
    case '+':
      return [a[0] + b[0], a[1] + b[1]]
    case '-':
      return [a[0] - b[1], a[1] - b[0]]
    case '*':
      return corners((p, q) => p * q)
    case '/':
      return b[0] > 0n || b[1] < 0n ? corners((p, q) => p / q) : null
    case '%': {
      const m = maxB([b[0] < 0n ? -b[0] : b[0], b[1] < 0n ? -b[1] : b[1]]) - 1n
      return m < 0n ? null : [a[0] < 0n ? -m : 0n, a[1] > 0n ? m : 0n]
    }
    case '<<':
      return a[0] >= 0n && b[0] >= 0n && b[1] < 32n ? [a[0] << b[0], a[1] << b[1]] : null
    case '>>':
      return a[0] >= 0n && b[0] >= 0n && b[1] < 32n ? [a[0] >> b[1], a[1] >> b[0]] : null
    default: {
      // bitwise: the bits of the operands (two's complement); & with a value >= 0 is between 0 and it, | with a value
      // >= 0 is not below the other operand
      const w = bitsOf(maxB([a[1], b[1], -a[0] - 1n, -b[0] - 1n, 0n]))
      if (o === '&') return b[0] >= 0n ? [0n, a[0] >= 0n && a[1] < b[1] ? a[1] : b[1]] : a[0] >= 0n ? [0n, a[1]] : [-w - 1n, w]
      if (a[0] >= 0n && b[0] >= 0n) return [o === '|' ? maxB([a[0], b[0]]) : 0n, w]
      if (o === '|' && (a[0] >= 0n || b[0] >= 0n)) return [a[0] >= 0n ? b[0] : a[0], w]
      return [-w - 1n, w]
    }
  }
}
const keyOf = (x: CX) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? `${v}n` : v))
/** An integer comparison that the values of its sides (or the bits of a mask) already decide; null: not decided. */
function decided(x: Extract<CX, { k: 'rel' }>): boolean | null {
  // an expression compared with itself (no side effects)
  if (keyOf(x.a) === keyOf(x.b)) return x.o === '==' || x.o === '<=' || x.o === '>='
  const [a, b] = [ivOf(x.a), ivOf(x.b)]
  switch (x.o) {
    case '<':
      return a[1] < b[0] ? true : a[0] >= b[1] ? false : null
    case '<=':
      return a[1] <= b[0] ? true : a[0] > b[1] ? false : null
    case '>':
      return a[0] > b[1] ? true : a[1] <= b[0] ? false : null
    case '>=':
      return a[0] >= b[1] ? true : a[1] < b[0] ? false : null
  }
  if (a[1] < b[0] || b[1] < a[0]) return x.o === '!='
  // (v & m) == k with a bit of k outside m, (v | m) == k with a bit of m outside k
  const masked = (e: CX, k: CX): boolean => {
    if (e.k !== 'bin' || (e.o !== '&' && e.o !== '|') || k.k !== 'q') return false
    const m = e.a.k === 'q' ? e.a.q : e.b.k === 'q' ? e.b.q : null
    return m !== null && (e.o === '&' ? (k.q & ~m) !== 0n : (m & ~k.q) !== 0n)
  }
  return masked(x.a, x.b) || masked(x.b, x.a) ? x.o === '!=' : null
}
/** A saturated operation that cannot overflow is the plain one. */
const unsat = (x: CX): CX => {
  if ((x.k === 'bin' || x.k === 'un') && x.sat && x.t !== 'f32') {
    const r = x.k === 'bin' ? exactIv(x.o, ivOf(x.a), ivOf(x.b)) : x.o === '-' ? ([-ivOf(x.x)[1], -ivOf(x.x)[0]] as Iv) : null
    if (r && inside(r, x.t)) return { ...x, sat: false }
  }
  return x
}

/** Division with a rounding (d > 0); nearest: ties away from zero. */
function rdivQ(n: bigint, d: bigint, r: Rnd): bigint {
  const q = n / d
  if (n % d === 0n) return q
  if (r === 'zero') return q
  if (r === 'floor') return n < 0n ? q - 1n : q
  if (r === 'ceil') return n > 0n ? q + 1n : q
  return n >= 0n ? (n + d / 2n) / d : -((-n + d / 2n) / d)
}

const isLit = (e: AExpr): boolean => e.k === 'num' || e.k === 'bool' || (e.k === 'un' && (e.o === '-' || e.o === '+') && isLit(e.x))
const litRat = (e: AExpr): Rat => {
  if (e.k === 'bool') return rat(e.v ? 1n : 0n)
  if (e.k === 'un') return e.o === '-' ? mul(rat(-1n), litRat(e.x)) : litRat(e.x)
  const n = e as Extract<AExpr, { k: 'num' }>
  return /^0[xX]/.test(n.text) ? rat(BigInt(n.text)) : fromNumber(Number(n.text))
}
const litInt = (e: AExpr): boolean => (e.k === 'num' ? e.int : e.k === 'bool' ? true : e.k === 'un' ? litInt(e.x) : false)
const idsOf = (e: AExpr, out: string[] = []): string[] => {
  if (e.k === 'id') out.push(e.name)
  else if (e.k === 'un') idsOf(e.x, out)
  else if (e.k === 'bin') {
    idsOf(e.a, out)
    idsOf(e.b, out)
  }
  return out
}
const hasReal = (e: AExpr): boolean => (e.k === 'num' ? !e.int : e.k === 'un' ? hasReal(e.x) : e.k === 'bin' ? hasReal(e.a) || hasReal(e.b) : false)
const REL = new Set(['<', '<=', '>', '>=', '==', '!='])
const TEMPORAL = new Set(['after', 'before', 'at'])
const isCondExpr = (e: AExpr) => (e.k === 'bin' && (REL.has(e.o) || e.o === '&&' || e.o === '||')) || (e.k === 'un' && e.o === '!') || (e.k === 'call' && TEMPORAL.has(e.name))
/** What the temporal operators of an expression need to count: [the count, tick or the event] (temporalCount: all, -1n). */
const ticksOf = (e: AExpr, out: [bigint, string][] = []): [bigint, string][] => {
  if (e.k === 'call') {
    const n = e.args[0]
    const ev = (x: AExpr | undefined) => (x?.k === 'id' ? x.name : 'tick')
    if (e.name === 'temporalCount') out.push([-1n, ev(e.args[0])])
    else if (TEMPORAL.has(e.name) && n?.k === 'num' && n.int) out.push([BigInt(n.text) + (e.name === 'at' ? 1n : 0n), ev(e.args[1])])
  } else if (e.k === 'un') ticksOf(e.x, out)
  else if (e.k === 'bin') {
    ticksOf(e.a, out)
    ticksOf(e.b, out)
  }
  return out
}

/** Compiles chart b: into env.ops (no input events, or edge-triggered ones), or as the operations of each call. */
export function compileChart(b: Block, env: ChartEnv): ChartRun {
  let where = ''
  const fail = (m: string): never => {
    throw new CompileError(`${env.at}: ${where ? where + ': ' : ''}${m}`)
  }
  const ch = b.chart
  if (!ch) return fail('the chart has no state')
  const sat = b.params.saturate !== 'off'
  const rnd = String(b.params.rounding ?? 'nearest') as Rnd
  const ovf: Ovf = sat ? 'saturate' : 'wrap'

  // ---- data
  const vars = new Map<string, V>()
  const edges = new Map<string, { v: string; c: string }>() // edge-triggered output events: output, events waiting
  let ii = 0
  for (const d of ch.data) {
    where = `data ${d.name}`
    if (!/^[A-Za-z]\w*$/.test(d.name) || C_WORDS.has(d.name)) fail('not a valid C name (a letter, then letters, digits or _)')
    if (vars.has(d.name)) fail('two data with this name')
    if (d.scope === 'event') {
      if ((d.event ?? 'output') === 'output' && triggerOfEvent(d) === 'either') {
        // an edge-triggered output event: the output changes at each event, one per step (the others wait)
        const v = chartVar(env.base, d.name)
        const c = `${env.base}__ec_${d.name}`
        env.types.set(v, BOOL_T)
        env.types.set(c, U8)
        env.states.push({ name: v, t: BOOL_T, init: { q: 0n }, what: `Chart ${b.name}: output event ${d.name} (either edge)` })
        env.states.push({ name: c, t: U8, init: { q: 0n }, what: `Chart ${b.name}: events ${d.name} not yet sent` })
        edges.set(d.name, { v, c })
      }
      continue
    }
    if (d.scope === 'input') {
      const op = env.inputs[ii++]
      vars.set(d.name, { op, t: env.typeOf(op), ro: 'an input' })
      continue
    }
    const dt = parseType(d.type)
    if (typeof dt === 'string') fail(dt)
    const t = toT(dt as Exclude<typeof dt, string>)
    const v = Number(String(d.init).trim() || '0')
    if (!Number.isFinite(v)) fail(`initial value "${d.init}" is not a number`)
    let init: Operand
    if (t.k === 'f32') init = { f: Math.fround(v) }
    else {
      const q = quantizeValue(v, t.dt)
      if (!q.inRange) fail(`initial value ${d.init} is outside ${typeLabel(t.dt)}`)
      init = { q: BigInt(q.q) }
    }
    const name = chartVar(env.base, d.name)
    env.types.set(name, t)
    env.states.push({ name, t, init, what: `Chart ${b.name}: ${d.scope} ${d.name}` })
    vars.set(d.name, { op: { v: name }, t, ro: null })
  }
  where = ''
  // temporal logic, set with the states: the state whose steps are counted, and the operators
  let owner: string | null = null
  let temporal: (e: Extract<AExpr, { k: 'call' }>) => TV = () => fail('unexpected')
  // events, set with the states: the event processed (null: a step of a chart without input events), a local event
  // sent, the condition that a state is active
  let cur: string | null = null
  let broadcast: (ev: string, to: string | null) => Op[] = () => fail('unexpected')
  let activeC: (id: string) => Cond = () => fail('unexpected')
  const look = (name: string): V => {
    const v = vars.get(name)
    if (v) return v
    const c = env.cal(name)
    if (c) return { op: c, t: env.typeOf(c), ro: 'a calibration' }
    return fail(`"${name}" is not a data of the chart (nor a scalar calibration)`)
  }

  // ---- expressions as C computes them
  const truth = (v: TV): CX => {
    const x = v.x
    if (x.k === 'rel' || x.k === 'log' || (x.k === 'un' && x.o === '!') || v.t === 'bool') return x
    if (x.k === 'q') return { k: 'q', q: x.q !== 0n ? 1n : 0n, t: 'bool' }
    if (v.t === 'f32') return { k: 'rel', o: '!=', a: x, b: { k: 'f', f: 0 } }
    const p = promote(v.t)
    return { k: 'rel', o: '!=', a: conv(x, v.t, p), b: { k: 'q', q: 0n, t: p } }
  }
  /** Condition on stored values (from compareConst) as an expression. */
  const condCX = (c: Cond): TV => {
    switch (c.k) {
      case 'const':
        return { x: { k: 'q', q: c.v ? 1n : 0n, t: 'bool' }, t: 'bool' }
      case 'truth': {
        const t = ctOf(env.typeOf(c.x))
        return { x: truth({ x: { k: 'v', a: c.x, t }, t }), t: 's32' }
      }
      case 'not':
        return { x: { k: 'un', o: '!', x: condCX(c.a).x, t: 's32', sat: false }, t: 's32' }
      case 'and':
      case 'or':
        return { x: { k: 'log', o: c.k === 'and' ? '&&' : '||', a: condCX(c.a).x, b: condCX(c.b).x }, t: 's32' }
      case 'cmp': {
        const t = ctOf(env.typeOf(c.x))
        const p = promote(t)
        const y = 'q' in c.y ? { k: 'q' as const, q: c.y.q, t: p } : fail('unexpected comparison')
        return { x: { k: 'rel', o: c.rel, a: conv({ k: 'v', a: c.x, t }, t, p), b: y }, t: 's32' }
      }
      default:
        return fail('unexpected condition')
    }
  }
  const intLit = (e: Extract<AExpr, { k: 'num' }>): TV => {
    const hex = /^0[xX]/.test(e.text)
    const q = BigInt(e.text)
    if (e.unsigned || (hex && q > 2147483647n)) {
      if (q > 4294967295n) fail(`${e.text} does not fit in 32 bits`)
      return { x: { k: 'q', q, t: 'u32' }, t: 'u32' }
    }
    if (q > 2147483647n) fail(`${e.text} does not fit in int (32 bits): write ${e.text}u`)
    return { x: { k: 'q', q, t: 's32' }, t: 's32' }
  }
  /** fl: f32 statement: fixed point data are read as their real value in f32, real numbers are f32 constants. */
  const lowerC = (e: AExpr, fl: boolean): TV => {
    switch (e.k) {
      case 'num':
        if (e.int) return intLit(e)
        if (fl) return { x: { k: 'f', f: Math.fround(Number(e.text)) }, t: 'f32' }
        return fail(`${e.text}: a real number goes in an assignment or in a comparison with a data`)
      case 'bool':
        return { x: { k: 'q', q: e.v ? 1n : 0n, t: 'bool' }, t: 'bool' }
      case 'id': {
        const v = look(e.name)
        if (isFix(v.t)) {
          const it = v.t as IntT
          if (fl) return { x: { k: 'q2f', x: { k: 'v', a: v.op, t: it.base }, s: toNumber(it.S), b: toNumber(it.B) }, t: 'f32' }
          return fail(`${e.name} is fixed point (${typeLabel(it.dt)}): use it in a comparison, or in one sum, product or quotient assigned to a data`)
        }
        const t = ctOf(v.t)
        return { x: { k: 'v', a: v.op, t }, t }
      }
      case 'un': {
        const a = lowerC(e.x, fl)
        if (e.o === '!') return { x: { k: 'un', o: '!', x: a.x, t: 's32', sat: false }, t: 's32' }
        if (a.t === 'f32') {
          if (e.o === '~') fail('~ is not for f32')
          if (e.o === '+') return a
          return { x: a.x.k === 'f' ? { k: 'f', f: -a.x.f } : { k: 'un', o: '-', x: a.x, t: 'f32', sat: false }, t: 'f32' }
        }
        const p = promote(a.t)
        const x = conv(a.x, a.t, p)
        if (e.o === '+') return { x, t: p }
        if (x.k === 'q') return { x: { k: 'q', q: e.o === '-' ? wrapTo(-x.q, p) : wrapTo(-x.q - 1n, p), t: p }, t: p }
        return { x: unsat({ k: 'un', o: e.o, x, t: p, sat: sat && e.o === '-' }), t: p }
      }
      case 'bin': {
        if (REL.has(e.o)) return lowerRel(e.o as Rel, e.a, e.b, fl)
        if (e.o === '&&' || e.o === '||') return { x: { k: 'log', o: e.o, a: truth(lowerC(e.a, fl)), b: truth(lowerC(e.b, fl)) }, t: 's32' }
        const a = lowerC(e.a, fl)
        const b = lowerC(e.b, fl)
        const o = e.o as Extract<CX, { k: 'bin' }>['o']
        if (a.t === 'f32' || b.t === 'f32') {
          if (!['+', '-', '*', '/'].includes(o)) fail(`${o} is not for f32`)
          return { x: { k: 'bin', o, a: conv(a.x, a.t, 'f32'), b: conv(b.x, b.t, 'f32'), t: 'f32', sat: false }, t: 'f32' }
        }
        if (o === '<<' || o === '>>') {
          const pa = promote(a.t)
          return { x: { k: 'bin', o, a: conv(a.x, a.t, pa), b: conv(b.x, b.t, promote(b.t)), t: pa, sat: false }, t: pa }
        }
        const c = common(a.t, b.t)
        return { x: unsat({ k: 'bin', o, a: conv(a.x, a.t, c), b: conv(b.x, b.t, c), t: c, sat: sat && ['+', '-', '*', '/', '%'].includes(o) }), t: c }
      }
      case 'call':
        return temporal(e)
    }
  }
  /** Comparison: a data and a number, or two fixed point data of the same type, on the real values; two integers as C. */
  const lowerRel = (o: Rel, ea: AExpr, eb: AExpr, fl: boolean): TV => {
    if (isLit(ea) && isLit(eb) && !(litInt(ea) && litInt(eb))) return condCX({ k: 'const', v: relHolds(litRat(ea), o, litRat(eb)) })
    if (ea.k === 'id' && isLit(eb)) {
      const r = dataVsLit(ea.name, o, eb)
      if (r) return r
    }
    if (isLit(ea) && eb.k === 'id') {
      const r = dataVsLit(eb.name, FLIP[o], ea)
      if (r) return r
    }
    if (ea.k === 'id' && eb.k === 'id') {
      const [va, vb] = [look(ea.name), look(eb.name)]
      if (isFix(va.t) || isFix(vb.t)) {
        if (va.t.k !== 'int' || vb.t.k !== 'int' || va.t.base !== vb.t.base || !sameS(va.t, vb.t))
          fail(`${ea.name} and ${eb.name} have different types: compare data of the same type`)
        const t = (va.t as IntT).base
        const p = promote(t)
        return { x: { k: 'rel', o, a: conv({ k: 'v', a: va.op, t }, t, p), b: conv({ k: 'v', a: vb.op, t }, t, p) }, t: 's32' }
      }
    }
    const a = lowerC(ea, fl)
    const b = lowerC(eb, fl)
    const c = common(a.t, b.t)
    const x: Extract<CX, { k: 'rel' }> = { k: 'rel', o, a: conv(a.x, a.t, c), b: conv(b.x, b.t, c) }
    const known = c === 'f32' ? null : decided(x)
    return known === null ? { x, t: 's32' } : condCX({ k: 'const', v: known })
  }
  const sameS = (a: IntT, b: IntT) => a.S.n === b.S.n && a.S.d === b.S.d && a.B.n === b.B.n && a.B.d === b.B.d
  /** data rel number; null: as two C integers (a signed data and an unsigned number). */
  const dataVsLit = (name: string, o: Rel, lit: AExpr): TV | null => {
    const v = look(name)
    if (v.t.k === 'f32') return null
    if (isFix(v.t) || !litInt(lit)) return condCX(compareConst(v.op, v.t, o, toNumber(litRat(lit))))
    const l = lowerC(lit, false)
    if (l.x.k !== 'q') return null
    const base = v.t.base
    const c = common(promote(base), l.t)
    if (c === 'u32' && base !== 'bool' && INT_INFO[base].signed) return null
    return condCX(compareConst(v.op, v.t, o, Number(c === 'u32' ? BigInt.asUintN(32, l.x.q) : l.x.q)))
  }
  /** Assignment to a data of type t: the C conversion (saturated with "Saturate on integer overflow"). */
  const assignConv = (v: TV, t: T): CX => {
    const to = ctOf(t)
    if (to === 'f32') return conv(v.x, v.t, 'f32')
    if (to === 'bool') return truth(v)
    if (v.t === to) return v.x
    return conv(v.x, v.t, to, sat && !inside(ivOf(v.x), to))
  }

  // ---- fixed point statements: one sum, product or quotient in the type of the data assigned
  type Lin = { terms: { v: V; k: Rat }[]; c: Rat }
  const linOf = (e: AExpr): Lin | null => {
    if (isLit(e)) return { terms: [], c: litRat(e) }
    switch (e.k) {
      case 'id': {
        const v = look(e.name)
        return v.t.k === 'f32' ? null : { terms: [{ v, k: rat(1n) }], c: rat(0n) }
      }
      case 'un': {
        const a = linOf(e.x)
        if (!a || e.o === '!' || e.o === '~') return null
        return e.o === '+' ? a : scale(a, rat(-1n))
      }
      case 'bin': {
        const a = linOf(e.a)
        const b = linOf(e.b)
        if (!a || !b) return null
        if (e.o === '+' || e.o === '-') {
          const bb = e.o === '-' ? scale(b, rat(-1n)) : b
          return { terms: [...a.terms, ...bb.terms], c: add(a.c, bb.c) }
        }
        if (e.o === '*') return !a.terms.length ? scale(b, a.c) : !b.terms.length ? scale(a, b.c) : null
        if (e.o === '/' && !b.terms.length) return b.c.n === 0n ? fail('division by 0') : scale(a, div(rat(1n), b.c))
        return null
      }
      default:
        return null
    }
  }
  const scale = (a: Lin, k: Rat): Lin => ({ terms: a.terms.map((t) => ({ v: t.v, k: mul(t.k, k) })), c: mul(a.c, k) })
  /** k · a * b or k · a / b with data a and b. */
  const prodOf = (e: AExpr): { a: V; b: V; k: Rat; div: boolean } | null => {
    const peel = (x: AExpr): { x: AExpr; k: Rat } => {
      let k = rat(1n)
      for (;;) {
        if (x.k === 'un' && (x.o === '-' || x.o === '+')) {
          if (x.o === '-') k = mul(k, rat(-1n))
          x = x.x
        } else if (x.k === 'bin' && x.o === '*' && isLit(x.a)) {
          k = mul(k, litRat(x.a))
          x = x.b
        } else if (x.k === 'bin' && (x.o === '*' || x.o === '/') && isLit(x.b)) {
          const c = litRat(x.b)
          if (c.n === 0n) fail('division by 0')
          k = x.o === '*' ? mul(k, c) : div(k, c)
          x = x.a
        } else return { x, k }
      }
    }
    const top = peel(e)
    const x = top.x
    if (x.k !== 'bin' || (x.o !== '*' && x.o !== '/')) return null
    const pa = peel(x.a)
    const pb = peel(x.b)
    if (pa.x.k !== 'id' || pb.x.k !== 'id') return null
    const a = look(pa.x.name)
    const bb = look(pb.x.name)
    if (a.t.k === 'f32' || bb.t.k === 'f32') return null
    const k = mul(mul(top.k, pa.k), x.o === '*' ? pb.k : div(rat(1n), pb.k))
    return k.n === 0n ? null : { a, b: bb, k, div: x.o === '/' }
  }

  let ntmp = 0
  const tmpVar = (t: T) => {
    const v = `${env.base}__t${++ntmp}`
    env.types.set(v, t)
    return v
  }
  const setOp = (dst: string, t: T, a: Operand, note: string): Op => ({ dst, t, note, op: 'set', a }) as Op

  const fixAssign = (L: V, s: AStmt, rhs: AExpr, into: Op[], note: string) => {
    const dst = (L.op as { v: string }).v
    const Lt = L.t as IntT
    const lin = linOf(rhs)
    if (lin) {
      // merge the terms of the same data
      const terms: { v: V; k: Rat }[] = []
      for (const t of lin.terms) {
        const same = terms.find((x) => 'v' in x.v.op && 'v' in t.v.op && x.v.op.v === t.v.op.v)
        if (same) same.k = add(same.k, t.k)
        else terms.push({ ...t })
      }
      const live = terms.filter((t) => t.k.n !== 0n)
      if (Lt.base === 'bool') {
        if (!live.length) return into.push(setOp(dst, Lt, { q: lin.c.n !== 0n ? 1n : 0n }, note))
        if (live.length === 1 && live[0].k.n === live[0].k.d && lin.c.n === 0n) {
          const tmp = tmpVar(Lt)
          into.push({ dst: tmp, t: Lt, note, ...convert(live[0].v.op, live[0].v.t, Lt, rnd, ovf, fail) } as Op)
          return into.push(setOp(dst, Lt, { v: tmp }, note))
        }
        fail(`${s.lhs} is bool: assign it a bool data, a comparison, true or false`)
      }
      // Q = Σ (k_i·S_i/S)·Q_i + (Σ k_i·B_i + c − B)/S
      const ks = live.map((t) => div(mul(t.k, (t.v.t as IntT).S), Lt.S))
      const c0 = div(sub(add(live.reduce((acc, t) => add(acc, mul(t.k, (t.v.t as IntT).B)), rat(0n)), lin.c), Lt.B), Lt.S)
      const D = lcmDen([...ks, c0])
      if (!live.length) {
        const q = rdivQ(c0.n, c0.d, rnd)
        return into.push(setOp(dst, Lt, { q: ovf === 'saturate' ? clampTo(q, Lt.base) : wrapTo(q, Lt.base) }, note))
      }
      const lt = live.map((t, i) => ({ x: t.v.op, k: scaleInt(ks[i], D) }))
      const c = scaleInt(c0, D)
      if (lt.length === 1 && lt[0].k === 1n && D === 1n && c === 0n && live[0].v.t.k === 'int' && live[0].v.t.base === Lt.base)
        return into.push(setOp(dst, Lt, live[0].v.op, note))
      checkLin(lt, c, env.typeOf, fail)
      const tmp = tmpVar(Lt)
      into.push({ dst: tmp, t: Lt, note, op: 'lin', terms: lt, c, d: D, rnd, ovf } as Op)
      return into.push(setOp(dst, Lt, { v: tmp }, note))
    }
    const pr = prodOf(rhs)
    if (!pr || Lt.base === 'bool')
      return fail(`with fixed point, a statement computes one sum (a + b - 2.5), one product (k * a * b) or one quotient (a / b), directly in the type of ${s.lhs}: split it with local data`)
    // k·(a op b) = S·Q + B  <=>  a op b = (S/k)·Q + B/k
    const Tk: IntT = { ...Lt, S: div(Lt.S, pr.k), B: div(Lt.B, pr.k) }
    const rec = pr.div ? quotient(pr.a.op, pr.a.t as IntT, pr.b.op, pr.b.t as IntT, Tk, rnd, ovf, fail) : product(pr.a.op, pr.a.t, pr.b.op, pr.b.t, Tk, rnd, ovf, fail)
    const tmp = tmpVar(Lt)
    into.push({ dst: tmp, t: Lt, note, ...rec } as Op)
    into.push(setOp(dst, Lt, { v: tmp }, note))
  }

  const stmt = (s: AStmt, into: Op[]) => {
    if (s.o === 'send') {
      const d = ch.data.find((x) => x.name === s.lhs)
      if (d?.scope !== 'event') fail(`"${s.lhs}" is not an event of the chart`)
      if (d!.event === 'local') return void into.push(...broadcast(s.lhs, s.to ?? null))
      const e = edges.get(s.lhs)
      if (!e) return void into.push(...env.send(s.lhs))
      // in uint32_t (the count is below 255): the C code adds 1u to an unsigned value
      const inc: CX = conv({ k: 'bin', o: '+', a: conv({ k: 'v', a: { v: e.c }, t: 'u8' }, 'u8', 'u32'), b: { k: 'q', q: 1n, t: 'u32' }, t: 'u32', sat: false }, 'u32', 'u8')
      return void into.push(...when({ k: 'cmp', rel: '<', x: { v: e.c }, y: { q: 255n } }, [{ dst: e.c, t: U8, note: `${env.note}: ${s.text}`, op: 'cset', e: inc, decl: false } as Op], [], `${env.note}: ${s.text}: one more event to send`))
    }
    const L = look(s.lhs)
    if (L.ro) fail(`"${s.lhs}" is ${L.ro}: it cannot be written`)
    const id: AExpr = { k: 'id', name: s.lhs }
    const one: AExpr = { k: 'num', text: '1', int: true, unsigned: false }
    const rhs: AExpr =
      s.o === '=' ? s.rhs! : s.o === '++' ? { k: 'bin', o: '+', a: id, b: one } : s.o === '--' ? { k: 'bin', o: '-', a: id, b: one } : { k: 'bin', o: s.o.slice(0, -1) as BinOp, a: id, b: s.rhs! }
    const note = `${env.note}: ${s.text}`
    const dst = (L.op as { v: string }).v
    const ts = [L.t, ...idsOf(rhs).map((n) => look(n).t)]
    const fl = ts.some((t) => t.k === 'f32')
    if (!fl && !isCondExpr(rhs) && (ts.some(isFix) || hasReal(rhs))) return fixAssign(L, s, rhs, into, note)
    const v = lowerC(rhs, fl)
    if (L.t.k === 'f32' || L.t.base === 'bool' || v.t !== 'f32') return into.push({ dst, t: L.t, note, op: 'cset', e: assignConv(v, L.t), decl: false } as Op)
    // f32 value into an integer or fixed point data: rounded (integer: toward zero, as C) and saturated
    let src: Operand
    if (v.x.k === 'v') src = v.x.a
    else {
      const tf = tmpVar(F32)
      into.push({ dst: tf, t: F32, note, op: 'cset', e: v.x, decl: true } as Op)
      src = { v: tf }
    }
    const tmp = tmpVar(L.t)
    into.push({ dst: tmp, t: L.t, note, ...convert(src, F32, L.t, isFix(L.t) ? rnd : 'zero', 'saturate', fail) } as Op)
    into.push(setOp(dst, L.t, { v: tmp }, note))
  }
  /** Statements of an action; after a local event is sent, the rest runs only while state alive is still active
   *  (early return, as in Stateflow). Returns whether a local event can be sent. */
  const actions = (list: AStmt[], into: Op[], what: string, alive: string | null = null, guard: Cond | null = null): boolean => {
    for (let i = 0; i < list.length; i++) {
      const s = list[i]
      where = `${what}: "${s.text}"`
      stmt(s, into)
      where = ''
      if (s.o === 'send' && isLocal(s.lhs) && (alive || guard)) {
        const rest: Op[] = []
        actions(list.slice(i + 1), rest, what, alive, guard)
        into.push(...(guard ? when(guard, rest, [], `${what}: goes on after the event`) : whenActive(alive!, rest, `${what}: still active after the event`)))
        return true
      }
    }
    where = ''
    return list.some((s) => s.o === 'send' && isLocal(s.lhs))
  }
  const isLocal = (n: string) => ch.data.some((d) => d.name === n && d.scope === 'event' && d.event === 'local')
  const hasLocal = chartEvents(ch, 'local').length > 0
  const guard = (e: AExpr, what: string): Cond => {
    where = what
    const fl = idsOf(e).some((n) => look(n).t.k === 'f32')
    const x = truth(lowerC(e, fl))
    where = ''
    return x.k === 'q' ? { k: 'const', v: x.q !== 0n } : { k: 'cx', e: x }
  }

  // ---- states, junctions and transitions
  const errs = checkChart(ch, (t) => { const r = parseType(t); return typeof r === 'string' ? r : null }, (n) => env.cal(n) !== null)
  if (errs.length) fail(errs[0])
  const tree = chartTree(ch)
  const byId = new Map(ch.states.map((s) => [s.id, s]))
  const jIdx = new Map((ch.junctions ?? []).map((j, i) => [j.id, i + 1]))
  const isJ = (id: string) => jIdx.has(id)
  const label = new Map(ch.states.map((s) => [s.id, parseStateLabel(s.label) as StateLabel]))
  const tl = new Map(ch.trans.map((t) => [t.id, parseTransLabel(t.label) as TransLabel]))
  const transBy = new Map(ch.trans.map((t) => [t.id, t]))
  const nameOf = (id: string) => (!id ? 'chart' : isJ(id) ? `junction ${jIdx.get(id)}` : label.get(id)!.name)
  const kids = (id: string) => tree.children.get(id) ?? []
  const parentOf = (id: string) => tree.parent.get(id) ?? ''
  const isAnd = (level: string) => (level ? !!byId.get(level)!.and : !!ch.and)
  const histOf = (level: string) => (ch.junctions ?? []).some((j) => j.history && parentOf(j.id) === level)
  const idx = (id: string) => kids(parentOf(id)).findIndex((x) => x.id === id) + 1
  /** id, its state, the state of that one … up to the chart (''). */
  const chain = (id: string): string[] => {
    const r = [id]
    while (id) r.push((id = parentOf(id)))
    return r
  }
  const title = (t: ChartTrans) => `transition ${t.src ? nameOf(t.src) : 'default'} -> ${nameOf(t.dst)}`
  // a transition with events is taken only when one of them is the event processed
  const evOk = (tid: string) => {
    const es = tl.get(tid)!.events
    return !es.length || (cur !== null && es.includes(cur))
  }
  const outOf = (id: string) =>
    ch.trans
      .filter((t) => t.src === id && evOk(t.id))
      .sort((a, c) => a.order - c.order)
      .map((t) => t.id)
  // the transitions of a state: outer ones, and inner ones (to a state or a junction inside it)
  const isInner = (tid: string) => {
    const t = transBy.get(tid)!
    return t.dst !== t.src && chain(t.dst).slice(1).includes(t.src)
  }
  const outer = (id: string) => outOf(id).filter((tid) => !isInner(tid))
  const inner = (id: string) => outOf(id).filter(isInner)
  const defaultOf = (level: string) => ch.trans.find((t) => !t.src && parentOf(t.dst) === level)!

  const made = new Set<string>()
  const stateVar = (name: string, t: T, what: string) => {
    if (!made.has(name)) {
      made.add(name)
      env.types.set(name, t)
      env.states.push({ name, t, init: { q: 0n }, what: `Chart ${b.name}: ${what}` })
    }
    return name
  }
  const isVar = (level: string) =>
    stateVar(`${env.base}__is${level ? '_' + nameOf(level) : ''}`, U8, !level && isAnd('') ? 'chart entered (0: not yet)' : `active state ${level ? 'inside ' + nameOf(level) : 'of the chart'} (0: none)`)
  const wasVar = (level: string) => stateVar(`${env.base}__was_${nameOf(level)}`, U8, `last active state inside ${nameOf(level)} (history junction)`)

  // temporal logic: each state that uses it counts the steps (or an event) since it was entered, up to the largest
  // count needed
  const stmtTicks = (list: AStmt[]) => list.flatMap((x) => (x.rhs ? ticksOf(x.rhs) : []))
  const ticks = new Map<string, [bigint, string][]>()
  const need = (id: string, list: [bigint, string][]) => list.length && ticks.set(id, [...(ticks.get(id) ?? []), ...list])
  for (const s of ch.states) {
    const l = label.get(s.id)!
    need(s.id, stmtTicks([...l.en, ...l.du, ...l.ex, ...l.on.flatMap((x) => x.acts)]))
  }
  // a transition counts the steps of the states its paths start from
  const origins = (id: string, seen: Set<string>): string[] => {
    if (!isJ(id)) return id ? [id] : []
    if (seen.has(id)) return []
    seen.add(id)
    return ch.trans.filter((t) => t.dst === id).flatMap((t) => origins(t.src, seen))
  }
  for (const t of ch.trans) {
    const l = tl.get(t.id)!
    const list = [...(l.cond ? ticksOf(l.cond) : []), ...stmtTicks([...l.ca, ...l.ta])]
    for (const o of origins(t.src, new Set())) need(o, list)
  }
  type TC = { v: string; t: IntT; lim: bigint }
  const tcOf = new Map<string, Map<string, TC>>() // state -> tick or event -> its counter
  for (const [id, list] of ticks)
    for (const ev of new Set(list.map((x) => x[1]))) {
      const ns = list.filter((x) => x[1] === ev).map((x) => x[0])
      const lim = ns.includes(-1n) ? 4294967295n : maxB(ns)
      const base: IntBase = lim <= 255n ? 'u8' : lim <= 65535n ? 'u16' : 'u32'
      const t = toT({ k: 'fix', base, slope: 1, bias: 0 }) as IntT
      const v = ev === 'tick' ? `${env.base}__tc_${nameOf(id)}` : `${env.base}__tc_${nameOf(id)}_${ev}`
      const m = tcOf.get(id) ?? tcOf.set(id, new Map()).get(id)!
      m.set(ev, { v: stateVar(v, t, `${ev === 'tick' ? 'steps' : 'events ' + ev} since ${nameOf(id)} was entered (temporal logic)`), t, lim })
    }
  owner = null
  temporal = (e) => {
    if (e.name !== 'temporalCount' && !TEMPORAL.has(e.name)) return fail(`${e.name}(): functions are not supported`)
    const want = e.name === 'temporalCount' ? 1 : 2
    const last = e.args[want - 1]
    const evOk = (n: string) => n === 'tick' || ch.data.some((d) => d.name === n && d.scope === 'event' && (d.event === 'input' || d.event === 'local'))
    if (e.args.length !== want || last.k !== 'id' || !evOk(last.name)) {
      if (last?.k === 'id' && ['sec', 'msec', 'usec'].includes(last.name)) fail(`${e.name}(…, ${last.name}): the chart counts its steps, write tick`)
      fail(e.name === 'temporalCount' ? 'write temporalCount(tick) or temporalCount(e), e an input or local event' : `write ${e.name}(n, tick) or ${e.name}(n, e), n a number, e an input or local event`)
    }
    if (!owner) return fail(`${e.name}(): temporal logic counts the steps of a state: use it in a state action or in a transition from a state`)
    const n = e.args[0]
    if (e.name !== 'temporalCount' && (n.k !== 'num' || !n.int || BigInt(n.text) > 4294967294n)) return fail(`${e.name}(n, tick): n is a number of steps (an integer)`)
    const c = tcOf.get(owner)!.get((last as { name: string }).name)!
    const ct = c.t.base
    const p = promote(ct)
    const cnt = conv({ k: 'v', a: { v: c.v }, t: ct }, ct, p)
    if (e.name === 'temporalCount' || n.k !== 'num') return { x: cnt, t: p }
    const o: Rel = e.name === 'after' ? '>=' : e.name === 'before' ? '<' : '=='
    return { x: { k: 'rel', o, a: cnt, b: { k: 'q', q: BigInt(n.text), t: p } }, t: 's32' }
  }
  /** Actions and conditions of state own (its temporal logic); alive: the state that must stay active after a local
   *  event is sent (own by default). Returns whether a local event can be sent. */
  const act = (list: AStmt[], into: Op[], what: string, own: string | null, alive: string | null = own, guard: Cond | null = null): boolean => {
    owner = own
    return actions(list, into, what, alive, guard)
  }

  const BOOL = toT({ k: 'bool' })
  const TRUE: Cond = { k: 'const', v: true }
  const when = (cond: Cond, body: Op[], els: Op[], note: string): Op[] =>
    cond.k === 'const' ? (cond.v ? body : els) : !body.length && !els.length ? [] : [{ dst: '', t: U8, note, op: 'when', cond, body, els } as Op]
  const whenActive = (id: string, body: Op[], note: string, els: Op[] = []) => when(activeC(id), body, els, note)
  /** An if (cond) pushed into cur; returns its body, filled afterwards. */
  const gate = (cur: Op[], cond: Cond, note: string): Op[] => {
    if (cond.k === 'const') return cond.v ? cur : []
    const r: Op[] = []
    cur.push({ dst: '', t: U8, note, op: 'when', cond, body: r, els: [] } as Op)
    return r
  }
  const eqC = (v: string, i: number): Cond => ({ k: 'cmp', rel: '==', x: { v }, y: { q: BigInt(i) } })
  const notC = (v: string): Cond => ({ k: 'not', a: { k: 'truth', x: { v } } })
  const set = (v: string, t: T, q: bigint, what: string): Op => setOp(v, t, { q }, `${env.note}: ${what}`)
  const ops = (f: (o: Op[]) => void): Op[] => {
    const o: Op[] = []
    f(o)
    return o
  }
  /** One branch per child of level: the one whose index is in v. */
  const perChild = (level: string, v: string, f: (id: string) => Op[], what: string): Op[] =>
    kids(level).reduceRight<Op[]>((els, s) => when(eqC(v, idx(s.id)), f(s.id), els, `${env.note}: ${nameOf(s.id)} ${what}`), [])

  // ---- entering and leaving states
  /** Enters id, then the states of rest (each inside the one before), or the default ones. */
  const enterVia = (id: string, rest: string[], into: Op[]) => {
    const level = parentOf(id)
    if (!isAnd(level)) into.push(set(isVar(level), U8, BigInt(idx(id)), `enter ${nameOf(id)}`))
    if (histOf(level)) into.push(set(wasVar(level), U8, BigInt(idx(id)), `history of ${nameOf(level)}`))
    for (const [ev, tc] of tcOf.get(id) ?? []) into.push(set(tc.v, tc.t, 0n, `${nameOf(id)} entered: 0 ${ev === 'tick' ? 'steps' : 'events ' + ev}`))
    if (act(label.get(id)!.en, into, `state ${nameOf(id)}, entry`, id)) {
      // a local event sent: the states inside are entered only while id is still active
      const after: Op[] = []
      enterRest(id, rest, after)
      return void into.push(...whenActive(id, after, `${env.note}: ${nameOf(id)} still active`))
    }
    enterRest(id, rest, into)
  }
  const enterRest = (id: string, rest: string[], into: Op[]) => {
    if (!rest.length) return deepDefault(id, into)
    // in parallel states, all of them are entered, in order
    if (isAnd(id)) for (const k of kids(id)) enterVia(k.id, k.id === rest[0] ? rest.slice(1) : [], into)
    else enterVia(rest[0], rest.slice(1), into)
  }
  /** Enters the states inside level: all (parallel), the last active one (history), or by the default transition. */
  const deepDefault = (level: string, into: Op[]) => {
    if (!kids(level).length) return
    if (isAnd(level)) {
      for (const k of kids(level)) enterVia(k.id, [], into)
      return
    }
    const def = defaultFlow(level)
    if (!histOf(level)) return void into.push(...def)
    const w = wasVar(level)
    into.push(...when(eqC(w, 0), def, perChild(level, w, (k) => ops((o) => enterVia(k, [], o)), 'was active: enter it again'), `${env.note}: ${nameOf(level)}, first entry (history)`))
  }
  // a local event sent in an exit action can leave the state inactive: then the transition stops (early return); ok is
  // the flag of the transition being taken (only when an exit action of the states left sends a local event)
  let ok: string | null = null
  const exSends = (id: string): boolean => label.get(id)!.ex.some((x) => x.o === 'send' && isLocal(x.lhs)) || kids(id).some((k) => exSends(k.id))
  /** Exits id (and the states inside); returns where the operations after it go. */
  const exit = (id: string, into: Op[]): Op[] => {
    let cur = into
    const rest = () => void (cur = gate(cur, { k: 'truth', x: { v: ok! } }, `${env.note}: the transition goes on`))
    if (kids(id).length) {
      if (isAnd(id))
        for (const k of [...kids(id)].reverse()) {
          exit(k.id, cur)
          if (ok && exSends(k.id)) rest()
        }
      else {
        cur.push(...perChild(id, isVar(id), (k) => ops((o) => void exit(k, o)), 'active: exit'))
        if (ok && kids(id).some((k) => exSends(k.id))) rest()
      }
    }
    if (act(label.get(id)!.ex, cur, `state ${nameOf(id)}, exit`, id) && ok) {
      const a = activeC(id)
      cur.push(...when(a.k === 'const' ? { k: 'const', v: !a.v } : { k: 'not', a }, [set(ok, BOOL, 0n, `${nameOf(id)} no longer active: the transition stops`)], [], `${env.note}: ${nameOf(id)} no longer active`))
      rest()
    }
    if (!isAnd(parentOf(id))) cur.push(set(isVar(parentOf(id)), U8, 0n, `exit ${nameOf(id)}`))
    return cur
  }
  /** Transition actions; after a local event they go on only while the state P around the transition is active with no
   *  active state inside it (it is between the states left and entered). Returns whether a local event can be sent. */
  const tas = (path: string[], own: string | null, into: Op[], P: string | null, alive: string | null = null): boolean => {
    const guard = P === null ? null : afterTa(P)
    let cur = into
    let sent = false
    path.forEach((tid, i) => {
      if (!act(tl.get(tid)!.ta, cur, `${title(transBy.get(tid)!)}, transition action`, own, alive, guard) || !(guard || alive)) return
      sent = true
      if (i < path.length - 1) cur = gate(cur, guard ?? activeC(alive!), `${env.note}: the transition goes on after the event`)
    })
    return sent
  }
  const afterTa = (P: string): Cond => {
    const a = activeC(P)
    const none = eqC(isVar(P), 0)
    return a.k === 'const' ? none : { k: 'and', a, b: none }
  }
  const exited: string[] = [] // states left by the transitions compiled (the parallel states after them check them)
  /** A path from state S to state D ('' a junction without transitions out) is taken. */
  const leave = (S: string, D: string, path: string[], inner: boolean): Op[] => {
    const o: Op[] = []
    const t = transBy.get(path[path.length - 1])!
    const orLevel = (x: string) => isAnd(parentOf(x)) && fail(`${title(t)}: a transition between parallel states is not supported`)
    const sc = chain(S)
    const dc = chain(D)
    if (!D) {
      tas(path, S, o, null, S)
      return o
    }
    // P: the state around the transition; x: the state left (null: the active child of S); then the states entered
    let P: string
    let x: string | null
    if (inner && (D === S || dc.includes(S))) {
      // inner transition: S stays active, its active child is left
      if (isAnd(S)) fail(`${title(t)}: parallel states have no inner transitions to their states`)
      ;[P, x] = [S, null]
    } else if (D === S || dc.includes(S)) [P, x] = [parentOf(S), S] // out of S and into it again
    else if (sc.includes(D)) [P, x] = [D, sc[sc.indexOf(D) - 1]] // to the state around S: its default states are entered
    else {
      P = sc.slice(1).find((y) => dc.slice(1).includes(y))!
      x = sc[sc.indexOf(P) - 1]
    }
    if (x) orLevel(x)
    const saved = ok
    ok = hasLocal && (x ? exSends(x) : kids(S).some((k) => exSends(k.id))) ? tmpVar(BOOL) : null
    if (ok) o.push({ dst: ok, t: BOOL, note: `${env.note}: the transition goes on`, op: 'cset', e: { k: 'q', q: 1n, t: 'bool' }, decl: true } as Op)
    let cur = o
    if (x) {
      cur = exit(x, o)
      exited.push(x)
    } else if (kids(S).length) {
      o.push(...perChild(S, isVar(S), (k) => ops((y) => void exit(k, y)), 'active: exit'))
      if (ok) cur = gate(o, { k: 'truth', x: { v: ok } }, `${env.note}: the transition goes on`)
    }
    ok = saved
    const enter: Op[] = []
    if (D === P) deepDefault(P, enter)
    else {
      const p = dc.slice(0, dc.indexOf(P)).reverse()
      enterVia(p[0], p.slice(1), enter)
    }
    if (tas(path, S, cur, P)) cur.push(...when(afterTa(P), enter, [], `${env.note}: the transition goes on after the event`))
    else cur.push(...enter)
    return o
  }

  // ---- transition paths: from a state (or a default transition) through junctions to a state, or to a junction
  // without transitions out. A junction whose transitions out are all false makes the evaluation go back to the
  // junction before (the condition actions already run stay done), as in Stateflow.
  interface G {
    origin: string | null // state the paths start from
    flag: string | null // set when a path is taken (only when a path can fail after a junction)
    read?: boolean // the flag is read
    done: (path: string[], end: string) => Op[]
  }
  const uncond = (tid: string) => !tl.get(tid)!.cond
  const fails = (node: string, seen: string[]): boolean => {
    if (!isJ(node)) return false
    if (seen.includes(node)) return fail(`the transitions through ${nameOf(node)} make a loop: not supported`)
    const out = outOf(node)
    return out.length > 0 && !out.some((tid) => uncond(tid) && !fails(transBy.get(tid)!.dst, [...seen, node]))
  }
  const listFails = (list: string[]) => !list.some((tid) => uncond(tid) && !fails(transBy.get(tid)!.dst, []))
  const needsFlag = (list: string[], seen: string[]): boolean =>
    list.some((tid) => {
      const d = transBy.get(tid)!.dst
      if (!isJ(d) || !outOf(d).length) return false
      if (seen.includes(d)) return fail(`the transitions through ${nameOf(d)} make a loop: not supported`)
      return fails(d, seen) || needsFlag(outOf(d), [...seen, d])
    })
  const condOf = (tid: string, g: G): Cond => {
    const l = tl.get(tid)!
    if (!l.cond) return TRUE
    owner = g.origin
    return guard(l.cond, `${title(transBy.get(tid)!)}, condition`)
  }
  const noteOf = (tid: string) => {
    const l = tl.get(tid)!
    return `${env.note}: ${title(transBy.get(tid)!)}${l.condText ? ` [${l.condText}]` : ''}`
  }
  const body = (tid: string, path: string[], g: G): Op[] => {
    const t = transBy.get(tid)!
    const o: Op[] = []
    const sent = act(tl.get(tid)!.ca, o, `${title(t)}, condition action`, g.origin)
    const p = [...path, tid]
    if (isJ(t.dst) && path.some((x) => transBy.get(x)!.dst === t.dst)) fail(`the transitions through ${nameOf(t.dst)} make a loop: not supported`)
    const out = isJ(t.dst) ? outOf(t.dst) : []
    const next = out.length ? alts(out, p, g, []) : g.done(p, isJ(t.dst) ? '' : t.dst)
    // a local event sent in the condition action: the transition goes on only while its state is still active
    // (no longer active: the evaluation stops, the next transitions are not checked)
    const stop = g.flag ? [set(g.flag, BOOL, 1n, `${nameOf(g.origin ?? '')} no longer active: no other transition`)] : []
    o.push(...(sent && g.origin ? whenActive(g.origin, next, `${env.note}: ${nameOf(g.origin)} still active`, stop) : next))
    return o
  }
  const alts = (list: string[], path: string[], g: G, els: Op[]): Op[] => {
    if (!g.flag) return list.reduceRight<Op[]>((e, tid) => when(condOf(tid, g), body(tid, path, g), e, noteOf(tid)), els)
    const f = g.flag
    return list.flatMap((tid, i) => {
      const c = condOf(tid, g)
      if (c.k === 'const' && !c.v) return [] // never taken: its path does not read the flag
      const c2: Cond = !i ? c : c.k === 'const' ? (c.v ? notC(f) : c) : { k: 'and', a: notC(f), b: c }
      if (i) g.read = true
      return when(c2, body(tid, path, g), [], noteOf(tid))
    })
  }
  /** The transitions of list in order; rest runs when none is taken. */
  const group = (list: string[], origin: string | null, done: G['done'], rest0: Op[]): Op[] => {
    if (!list.length) return rest0
    // with local events, a condition action can make the state inactive: what follows runs only while it is active
    const rest = hasLocal && origin ? whenActive(origin, rest0, `${env.note}: ${nameOf(origin)} still active`) : rest0
    if (!needsFlag(list, [])) return alts(list, [], { origin, flag: null, done }, rest)
    const flag = tmpVar(BOOL)
    const g: G = { origin, flag, read: false, done: (p, e) => [...done(p, e), set(flag, BOOL, 1n, 'transition taken')] }
    const o = alts(list, [], g, [])
    // a flag never read (one transition, nothing after it): the plain if
    if (!g.read && !rest.length) return alts(list, [], { origin, flag: null, done }, rest)
    return [
      { dst: flag, t: BOOL, note: `${env.note}: no transition taken yet`, op: 'cset', e: { k: 'q', q: 0n, t: 'bool' }, decl: true } as Op,
      ...o,
      ...when(notC(flag), rest, [], `${env.note}: no transition taken`),
    ]
  }
  /** The default path of level: it must enter a state inside level (a flow chart: it may end at a junction). */
  const defaultFlow = (level: string): Op[] => {
    const t = defaultOf(level)
    const what = level ? `state ${nameOf(level)}` : 'the chart'
    if (kids(level).length && listFails([t.id])) fail(`${what}: the default path can stop at a junction: give one transition out of each junction no condition`)
    return group([t.id], null, (path, end) => {
      if (!end && kids(level).length) fail(`${what}: the default path ends at a junction without transitions out: it must enter a state`)
      if (end && (end === level || !chain(end).includes(level))) fail(`${what}: the default path goes to ${nameOf(end)}, a state outside it`)
      return ops((o) => {
        tas(path, null, o, null)
        if (end) {
          const dc = chain(end)
          const p = dc.slice(0, dc.indexOf(level)).reverse()
          enterVia(p[0], p.slice(1), o)
        }
      })
    }, [])
  }

  // ---- execution of an active state: outer transitions, or during action, inner transitions, or its states
  const exec = (id: string): Op[] => {
    const o: Op[] = []
    // the counters of its temporal logic: tick counts the steps (each wake-up), an event counts itself
    for (const [ev, tc] of tcOf.get(id) ?? []) {
      if (!(tc.lim > 0n) || (ev === 'tick' ? cur !== null && isLocal(cur) : ev !== cur)) continue
      const ct = tc.t.base
      const p = ct.startsWith('u') ? 'u32' : promote(ct) // an unsigned count in uint32_t (it is below its limit)
      const inc: CX = conv({ k: 'bin', o: '+', a: conv({ k: 'v', a: { v: tc.v }, t: ct }, ct, p), b: { k: 'q', q: 1n, t: p }, t: p, sat: false }, p, ct)
      const what = ev === 'tick' ? 'step' : `event ${ev}`
      o.push(...when({ k: 'cmp', rel: '<', x: { v: tc.v }, y: { q: tc.lim } }, [{ dst: tc.v, t: tc.t, note: `${env.note}: ${nameOf(id)}: one more ${what}`, op: 'cset', e: inc, decl: false } as Op], [], `${env.note}: ${nameOf(id)}: count the ${what}s`))
    }
    const l = label.get(id)!
    const rest: Op[] = []
    steps(id, [
      (x) => act(l.du, x, `state ${nameOf(id)}, during`, id),
      ...l.on.filter((a) => a.ev === cur).map((a) => (x: Op[]) => act(a.acts, x, `state ${nameOf(id)}, on ${a.ev}`, id)),
      (x) => void x.push(...group(inner(id), id, (p, e) => leave(id, e, p, true), children(id))),
    ], rest)
    o.push(...group(outer(id), id, (p, e) => leave(id, e, p, false), rest))
    return o
  }
  /** The parts in order; after one that can send a local event, the next ones run only while id is still active. */
  const steps = (id: string, parts: ((into: Op[]) => boolean | void)[], into: Op[]) => {
    for (let i = 0; i < parts.length; i++)
      if (parts[i](into) === true && i < parts.length - 1) {
        const after: Op[] = []
        steps(id, parts.slice(i + 1), after)
        return void into.push(...whenActive(id, after, `${env.note}: ${nameOf(id)} still active`))
      }
  }
  /** The active state inside id runs; parallel states run in order, while id is still active. */
  const children = (id: string): Op[] => {
    if (!kids(id).length) return []
    if (!isAnd(id)) return perChild(id, isVar(id), exec, 'active')
    const list = kids(id)
    const mine = chain(id)
    const run = (i: number): Op[] => {
      if (i === list.length) return []
      const n0 = exited.length
      const o = exec(list[i].id)
      const left = exited.slice(n0).filter((e) => mine.includes(e)).sort((a, c) => mine.indexOf(a) - mine.indexOf(c))
      const rest = run(i + 1)
      if (!left.length) return [...o, ...rest]
      const e = left[0]
      return [...o, ...when(eqC(isVar(parentOf(e)), idx(e)), rest, [], `${env.note}: ${nameOf(e)} still active`)]
    }
    return run(0)
  }

  // ---- local events: the chart (or a state) runs at once with the event (a subroutine); a recursion is not supported
  const sending: string[] = []
  const stateBy = new Map([...label].map(([id, l]) => [l.name, id]))
  // of each subroutine: the local events it can send, the states its transitions leave (as where it is called)
  const subInfo = new Map<string, { sends: string[]; left: string[] }>()
  const open: string[][] = [] // the local events sent by the subroutines being made
  broadcast = (ev, to) => {
    const loop = (e: string) => fail(`event ${e} can be sent again while it is processed (${[...sending, ev].join(' -> ')}${e === ev ? '' : ` -> … -> ${e}`}): a recursion is not supported`)
    if (sending.includes(ev)) loop(ev)
    const name = `${env.base}_ev_${ev}${to ? '_' + to : ''}`
    const m = subInfo.get(name)
    if (m) {
      const again = m.sends.find((e) => sending.includes(e))
      if (again) loop(again)
    }
    const o = env.sub(name, `${env.note}: send(${ev}${to ? ', ' + to : ''})`, () => {
      const saved = [cur, owner, where, ok] as const
      sending.push(ev)
      open.push([])
      cur = ev
      ok = null
      const n0 = exited.length
      const id = to ? stateBy.get(to)! : ''
      const body = to ? whenActive(id, exec(id), `${env.note}: send(${ev}, ${to}): ${to} active`) : kids('').length ? children('') : defaultFlow('')
      subInfo.set(name, { sends: open.pop()!, left: exited.slice(n0) })
      sending.pop()
      ;[cur, owner, where, ok] = saved
      return body
    })
    const r = subInfo.get(name)!
    if (m) exited.push(...r.left)
    for (const x of open) x.push(ev, ...r.sends)
    return o
  }
  activeC = (id) =>
    chain(id)
      .slice(0, -1)
      .filter((x) => !isAnd(parentOf(x)))
      .map((x) => eqC(isVar(parentOf(x)), idx(x)))
      .reduce<Cond>((a, c) => (a.k === 'const' ? c : { k: 'and', a, b: c }), TRUE)

  // ---- one execution of the chart (a step, or an input event): the first one enters it
  const top = (): Op[] => {
    const o: Op[] = []
    if (!kids('').length) o.push(...defaultFlow('')) // a flow chart: its default path runs at each execution
    else {
      const init: Op[] = []
      if (isAnd('')) init.push(set(isVar(''), U8, 1n, 'enter the chart'))
      deepDefault('', init)
      o.push(...when(eqC(isVar(''), 0), init, children(''), `${env.note}: first ${cur === null ? 'step' : 'execution'}: default transitions`))
    }
    // edge-triggered output events: one event per execution
    for (const [name, e] of edges) {
      const flip: CX = conv({ k: 'un', o: '!', x: conv({ k: 'v', a: { v: e.v }, t: 'bool' }, 'bool', 's32'), t: 's32', sat: false }, 's32', 'bool')
      // in uint32_t (the count is above 0 here)
      const dec: CX = conv({ k: 'bin', o: '-', a: conv({ k: 'v', a: { v: e.c }, t: 'u8' }, 'u8', 'u32'), b: { k: 'q', q: 1n, t: 'u32' }, t: 'u32', sat: false }, 'u32', 'u8')
      const body = [{ dst: e.v, t: BOOL_T, note: `${env.note}: event ${name}: the output changes`, op: 'cset', e: flip, decl: false } as Op, { dst: e.c, t: U8, note: `${env.note}: event ${name} sent`, op: 'cset', e: dec, decl: false } as Op]
      o.push(...when({ k: 'cmp', rel: '>', x: { v: e.c }, y: { q: 0n } }, body, [], `${env.note}: event ${name} waiting: send it`))
    }
    return o
  }
  const runWith = (ev: string | null) => {
    cur = ev
    const o = top()
    cur = null
    return o
  }
  const ins = chartEvents(ch, 'input')
  if (!ins.length) {
    env.ops.push(...runWith(null))
    return { run: () => [] }
  }
  if (triggerOfEvent(ins[0]) === 'function-call') return { run: (k) => runWith(ins[k].name) }
  // edge-triggered input events: each element of the trigger port has its edge detection; the chart runs once for each
  // event that occurs, in the order of the events
  if (env.trigger.length !== ins.length) fail(`the trigger port gets ${env.trigger.length} value${env.trigger.length > 1 ? 's' : ''} but the chart has ${ins.length} input event${ins.length > 1 ? 's' : ''} (one per element, a Mux joins them)`)
  const hits = ins.map((d, k) => {
    const x = env.trigger[k]
    const t = env.typeOf(x)
    const st = stateVar(`${env.base}__zc_${d.name}`, U8, `trigger signal state of event ${d.name}`)
    env.states[env.states.length - 1].init = { q: 3n }
    const hit = tmpVar(BOOL_T)
    env.ops.push({ dst: hit, t: BOOL_T, note: `${env.note}: event ${d.name}: ${triggerOfEvent(d)} edge`, op: 'zc', pos: compareConst(x, t, '>', 0), neg: compareConst(x, t, '<', 0), dir: triggerOfEvent(d), st } as Op)
    return hit
  })
  ins.forEach((d, k) => env.ops.push(...when({ k: 'truth', x: { v: hits[k] } }, runWith(d.name), [], `${env.note}: event ${d.name}`)))
  return { run: () => [] }
}
