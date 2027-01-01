// Model -> program: each task (at the root) becomes one function (<name>_init / <name>_step) made of a list of
// operations on stored integers. The C generator prints these operations; the simulator executes them with the
// same integer rules (BigInt), so the simulation gives exactly what the C code computes.
//
// Fixed point: V = S * Q + B (V physical, Q stored integer). Every rescaling is written with exact fractions
// (slopes and biases as typed, 0.1 = 1/10): Q_out = round((k1*Q1 + ... + c) / d) with integers k, c, d, then the
// overflow rule of the block (saturate to the type range, or wrap). Intermediate results use 64-bit integers;
// the compiler checks from the type ranges that they can never exceed them.

import { type Calibration, calType, checkCal } from './calib'
import { chartEvents, chartOutputs, triggerOfEvent } from './chart'
import { type ChartRun, chartVar, compileChart } from './chart_compile'
import { type DataType, INT_INFO, type IntBase, isIdent, leavesOf, parseType, portSig, quantizeValue, sameType, type Sig, slopeRat, typeLabel } from './dtype'
import { blockExprs, type Expr, parseExpr, type Rel, type Term } from './expr'
import { controlInput, type Inference, inferTypes, isConditional, isEnabled, isFcall, isTriggered, storeName } from './infer'
import { busSelected, constVector, demuxSpec, forEachParts, ifActions, ifInputs, isInherit, isPort, isVariant, LIB, portBlocks, portIndex, selectorIndex, variantLinks } from './library'
import { type Block, CRITICAL, type Diagram, eachBlock, type Link, measuredOf, type Project, rootLinks, type Signal } from './project'
import { add, div, fromNumber, lcmDen, mul, type Rat, rat, scaleInt, sub } from './rational'
import { choiceCond, DEFAULT_CHOICE, variantC, variantNames, type VExpr } from './variant'

// ------------------------------------------------------------------------------------------------ types

export type Base = IntBase | 'bool'
/** Integer-stored type (fixed point, integer, bool) or f32. */
export type T = { k: 'int'; base: Base; S: Rat; B: Rat; min: bigint; max: bigint; dt: DataType } | { k: 'f32'; dt: DataType }

export function toT(dt: DataType): T {
  if (dt.k === 'f32') return { k: 'f32', dt }
  if (dt.k === 'bool') return { k: 'int', base: 'bool', S: rat(1n), B: rat(0n), min: 0n, max: 1n, dt }
  const i = INT_INFO[dt.base]
  return { k: 'int', base: dt.base, S: slopeRat(dt), B: fromNumber(dt.bias), min: BigInt(i.min), max: BigInt(i.max), dt }
}

export const C_TYPE: Record<Base | 'f32', string> = {
  u8: 'uint8_t',
  s8: 'int8_t',
  u16: 'uint16_t',
  s16: 'int16_t',
  u32: 'uint32_t',
  s32: 'int32_t',
  bool: 'bool',
  f32: 'float',
}
export const cType = (t: T) => (t.k === 'f32' ? 'float' : C_TYPE[t.base])

// ------------------------------------------------------------------------------------------------ program

/** A value: a variable (input field, local, state, calibration), an integer constant or a float constant. */
export type Operand = { v: string } | { q: bigint; t?: T } | { f: number } // t: the type of the variable a known value replaced

export type Edge = 'rising' | 'falling' | 'either'
export type Rnd = 'floor' | 'ceil' | 'nearest' | 'zero'
export type Ovf = 'saturate' | 'wrap'

export type Op = { dst: string; t: T; note: string } & (
  | { op: 'copy'; a: Operand }
  | { op: 'lin'; terms: { x: Operand; k: bigint }[]; c: bigint; d: bigint; rnd: Rnd; ovf: Ovf } // (Σ k·x + c) / d
  | { op: 'mul'; x: Operand; y: Operand; c1: bigint; c2: bigint; c3: bigint; c4: bigint; d: bigint; rnd: Rnd; ovf: Ovf } // (c1·x·y + c2·x + c3·y + c4) / d
  | { op: 'blend'; a: Operand; b: Operand; k: Operand; c: bigint[]; d: bigint; rnd: Rnd; ovf: Ovf } // (c0·k·b + c1·k·a + c2·k + c3·b + c4·a + c5) / d
  | { op: 'div'; x: Operand; y: Operand; n1: bigint; n2: bigint; n0: bigint; m1: bigint; m0: bigint; rnd: Rnd; ovf: Ovf } // (n1·x + n2·y + n0) / (m1·y + m0)
  | { op: 'abs'; x: Operand; a: bigint; c: bigint; e: bigint; d: bigint; rnd: Rnd; ovf: Ovf } // (|a·x + c| - e) / d
  | { op: 'tobool'; x: Operand; k: bigint; c: bigint } // (k·x + c) != 0
  | { op: 'minmax'; xs: Operand[]; max: boolean }
  | { op: 'cmp'; a: Operand; b: Operand; rel: string }
  | { op: 'cmpl'; a: Operand; b: Operand; ka: bigint; kb: bigint; c: bigint; rel: string } // (ka·a + c) rel (kb·b): values of different types, exactly
  | { op: 'limit'; x: Operand; lo: Operand; hi: Operand }
  | { op: 'switch'; c: Operand; a: Operand; b: Operand }
  | { op: 'logic'; fn: 'and' | 'or' | 'xor' | 'not'; xs: Operand[] }
  | { op: 'lut1'; x: Operand; axis: string; n: number; axisBase: IntBase | 'f32'; table: string; mode: string; rnd: Rnd; seg: string }
  | {
      op: 'lut2'
      x: Operand
      y: Operand
      xAxis: string
      nx: number
      xBase: IntBase | 'f32'
      xMode: string
      yAxis: string
      ny: number
      yBase: IntBase | 'f32'
      yMode: string
      table: string
      rnd: Rnd
      segX: string
      segY: string
    }
  // stateful blocks: the state variable st is updated in place (only this block reads it)
  | { op: 'hyst'; x: Operand; xo: Operand; on: Operand; off: Operand; st: string } // x >= on: true; xo <= off: false; else keep
  | { op: 'zc'; pos: Cond; neg: Cond; dir: Edge; st: string } // edge of a trigger signal (pos: > 0, neg: < 0), as Simulink
  | { op: 'ratelim'; x: Operand; st: string; rise: Delta; fall: Delta } // st += clamp(x - st, -fall, rise)
  | { op: 'filt'; x: Operand; st: string; fa: bigint; fb: bigint; fx: Operand | null; fd: bigint; rnd: Rnd } // st = sat(st + rnd((fa·fx + fb)·(x - st) / fd))
  | { op: 'count'; en: Operand; rst: Operand; st: string } // reset: 0; enable: +1 up to the type maximum
  | { op: 'ifv'; conds: Cond[]; vals: Operand[] } // value of the first true condition, else the last value
  | { op: 'set'; a: Operand } // dst (a state, an output of an Enabled / If Action Subsystem, a measured signal) = a
  | { op: 'cset'; e: CX; decl: boolean } // Chart: dst = C expression (decl: a new local variable, else a chart data)
  | { op: 'when'; cond: Cond; body: Op[]; els: Op[]; times?: number; noDefault?: string; elsNote?: string } // Enabled / If Action / Function-Call Subsystem: body runs only when cond is true (times: calls per step); Variant Subsystem: a chain of pp conditions (noDefault: the error when no choice is active; elsNote: the (default) choice)
  | { op: 'call'; fn: string } // runs subroutine fn of Fn.subs
  // f32 (only when a function input or a calibration is f32)
  | { op: 'f_from'; x: Operand; s: number; b: number } // float = Q·S + B
  | { op: 'f_to'; x: Operand; s: number; b: number; rnd: Rnd } // Q = sat(rnd((x - B) / S))
  | { op: 'f_sum'; terms: { x: Operand; neg: boolean }[] }
  | { op: 'f_mul'; xs: Operand[] }
  | { op: 'f_div'; x: Operand; y: Operand }
  | { op: 'f_abs'; x: Operand }
)

/** Condition of an If block on stored values: comparisons with constants already in the type of the input. */
export type Cond =
  | { k: 'or' | 'and'; a: Cond; b: Cond }
  | { k: 'not'; a: Cond }
  | { k: 'const'; v: boolean }
  | { k: 'truth'; x: Operand } // bool input is true
  | { k: 'cmp'; rel: Rel; x: Operand; y: Operand }
  | { k: 'cx'; e: CX } // Chart: C expression, true when not 0
  | { k: 'pp'; e: VExpr; c: string } // Variant Subsystem: a variant control expression, decided when the C code is compiled (#if c)

/** C type of a value of a Chart expression (rel, logic and ! give int: s32). */
export type CT = Base | 'f32'
/** A C expression of a Chart, with the type of each operation as C computes it (int is 32 bits): the conversions are
 *  explicit (cast). sat: the result is clamped to the range of t ("Saturate on integer overflow"); without it, an
 *  unsigned result wraps and a signed overflow is an error, as undefined in C. */
export type CX =
  | { k: 'v'; a: Operand; t: CT } // variable or calibration (stored value)
  | { k: 'q'; q: bigint; t: CT } // integer constant
  | { k: 'f'; f: number } // f32 constant
  | { k: 'cast'; x: CX; t: CT; sat: boolean }
  | { k: 'q2f'; x: CX; s: number; b: number } // physical value of a fixed point value, as f32: (float)Q * S + B (+ B only when B is not 0)
  | { k: 'un'; o: '-' | '~' | '!'; x: CX; t: CT; sat: boolean }
  | { k: 'bin'; o: '+' | '-' | '*' | '/' | '%' | '<<' | '>>' | '&' | '|' | '^'; a: CX; b: CX; t: CT; sat: boolean }
  | { k: 'rel'; o: Rel; a: CX; b: CX } // operands of the same type
  | { k: 'log'; o: '&&' | '||'; a: CX; b: CX }

/** A step in stored integers: a constant, or rnd_nearest((k·x + c) / d) from a calibration. */
export type Delta = { q: bigint } | { x: Operand; k: bigint; c: bigint; d: bigint }

export interface Var {
  name: string
  t: T
}

/** A port, measured or other signal as declared in C: a value, an array or a struct (see Sig). Its values are the
 *  Vars whose name is name + the path of the value: "rpm", "v[1]", "b.map". */
export interface Shape {
  name: string
  s: Sig
}

export interface Fn {
  name: string // task name
  inputs: Var[] // values of <name>_in_t (one per element of vectors and buses), by port number
  outputs: (Var & { src: Operand })[] // values of <name>_out_t
  inShapes: Shape[] // fields of <name>_in_t
  outShapes: Shape[] // fields of <name>_out_t
  states: (Var & { init: Operand; what: string; noInit?: boolean })[] // static variables (Delay values, LUT search positions, block states); noInit: set only at startup, not by <name>_init()
  ops: Op[]
  measures: (Var & { src: Operand; unit: string; desc: string; guarded: boolean })[] // values of the measured signals (guarded: set inside an Enabled / If Action Subsystem)
  measureShapes: (Shape & { unit: string; desc: string })[] // the measured signals
  updates: { dst: string; src: Operand }[] // end of step: Delay states take their input
  consts: { name: string; t: T; values: Operand[] }[] // Constant blocks with a vector value: const arrays
  types: Map<string, T> // every variable of the function -> type ("x[2]" for an element of the array x; "sub@2@x" in iteration 2 of the For Each Subsystem sub)
  subs: Sub[] // in order: a subroutine after the ones it calls
  stores: string[] // data stores of the root it reads or writes (set to their initial values by <name>_init())
  writes: string[] // data stores of the root it writes
  copies: { store: string; local: string; n: number; back: boolean }[] // Protected data stores: copied to local at the start of the step, written back at the end (back)
}

/** Name of element k of a variable of n elements (an array when n > 1). */
export const elName = (name: string, n: number, k: number) => (n > 1 ? `${name}[${k}]` : name)

/** Data Store Memory at the root: a variable shared by the functions (its elements: name[k]). noInit: set to init
 *  only at startup (initializer of the C variable), not by the <name>_init() functions. */
export interface Store {
  name: string
  t: T
  n: number
  init: Operand
  noInit: boolean
  measure?: { unit: string; desc: string } // a MEASUREMENT in the A2L
  protect: boolean // each function works on a copy, taken and written back in a critical section
}

/** Operations called from several places (a Function-Call Subsystem, a chart called by an event, a local event of a
 *  chart): a C function. params: the variables of the step it reads (array: a vector). */
export interface Sub {
  name: string
  note: string
  body: Op[]
  params: (Var & { array: boolean })[]
}

export interface CalVar {
  cal: Calibration
  t: T
  q: bigint[] // stored integers (row by row for a map)
}

export interface Program {
  name: string // model name (file name without .mcu.json)
  fns: Fn[]
  stores: Store[]
  variants: Map<string, number> // variant controls (macros of the C code) and the values the simulation uses
  cals: CalVar[]
  calTypes: Map<string, T>
  critical: { enter: string; exit: string } // macros around the copies of the Protected data stores
  /** Values of a wire of the diagram shown: path of subsystem ids from the root, source block id and port. */
  wire: (path: string[], blockId: string, port: number) => { fn: Fn; a: Operand[] } | null
}

interface CompileResult {
  program: Program | null
  errors: string[]
  marks: Map<string, string> // block id -> error found here, shown on the block in the diagram
}

// ------------------------------------------------------------------------------------------------ helpers

export const C_WORDS = new Set(
  'auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while bool true false in out NULL main'.split(
    ' ',
  ),
)

const LIMIT64 = 1n << 62n // numerators stay below this (margin for the rounding term)

/** Same stored type (same base, slope and bias). */
const sameT = (a: T, b: T) =>
  a.k === b.k && (a.k === 'f32' || (b.k === 'int' && a.base === b.base && a.S.n === b.S.n && a.S.d === b.S.d && a.B.n === b.B.n && a.B.d === b.B.d))
const absB = (x: bigint) => (x < 0n ? -x : x)
const maxAbs = (lo: bigint, hi: bigint) => (absB(lo) > absB(hi) ? absB(lo) : absB(hi))

/** An error of a function; ids: the blocks it is about (marked in the diagram). */
export class CompileError extends Error {
  ids: string[]
  constructor(message: string, ids: string[] = []) {
    super(message)
    this.ids = ids
  }
}

interface Ctx {
  d: Diagram
  prefix: string // variable name prefix of this diagram ('' at function level, 'sub__' inside)
  parent: Ctx | null
  sub: Block | null // the subsystem block this diagram belongs to (in the parent diagram)
  path: string // for messages: "fuel › inj"
  iter: number // For Each Subsystem: the iteration this copy of its diagram computes
  inFE: boolean // inside a For Each Subsystem (at any depth)
  stores: Map<string, StoreRef> // data stores seen here (declared in this diagram or above), by name
}

/** A data store as its Reads and Writes see it: base is its variable (base[k] for a vector). */
interface StoreRef {
  base: string
  t: T
  n: number
  root: boolean
}

interface Node {
  b: Block
  ctx: Ctx
  v: string // output variable (elements: v[0], v[1], … when the block works on vectors)
  deps: string[] // variables it reads (before this step)
  order?: string[] // Data Store Read / Write: the accesses of the same store it runs after (see storeOrder)
  inner?: Node[] // Enabled / If Action Subsystem: its blocks, run together when it is enabled / its action is active
  fe?: Node[][] // For Each Subsystem: the blocks of each iteration, run one iteration after the other
  choices?: { b: Block; cond: VExpr | null; nodes: Node[] }[] // Variant Subsystem: the blocks of each choice (cond null: (default), last)
  calls?: Map<number, { n: Node; k: number }> // Chart: the Function-Call Subsystem (or chart, with its input event k)
  //                                              called by each output event port
}

/** Name of a value of a signal kept in a variable: arrays stay arrays, bus elements become name__element. */
const flat = (base: string, path: string) => base + path.replace(/\./g, '__')

// ------------------------------------------------------------------------------------------------ compile

export function compile(p: Project, fileName: string): CompileResult {
  const errors: string[] = []
  const marks = new Map<string, string>()
  const mark = (ids: string[], text: string) => {
    errors.push(text)
    for (const id of ids) marks.set(id, text)
  }
  const name = fileName.replace(/\.mcu\.json$/i, '').replace(/\.json$/i, '').replace(/[^A-Za-z0-9_]/g, '_') || 'model'

  // 1. all errors of the editor, in every diagram (the inferences are kept for the functions)
  const infD = new Map<Diagram, Inference>()
  const diagOf = new Map<Block, Diagram>()
  const walkErrors = (d: Diagram, path: string, inf: Inference) => {
    infD.set(d, inf)
    for (const b of d.blocks) {
      diagOf.set(b, d)
      const e = inf.errors.get(b.id)
      if (e) for (const line of e.split('\n')) errors.push(`${path}${b.name}: ${line}`)
      if (b.diagram) walkErrors(b.diagram, path + b.name + ' › ', inf.child(b))
    }
  }
  walkErrors(p.root, '', inferTypes(p.root, p.calibrations, true))
  for (const c of p.calibrations) for (const e of checkCal(c, p.calibrations).errors) errors.push(`calibration ${c.name}: ${e}`)
  const roots = p.root.blocks.filter((b) => b.kind === 'Task')
  if (!roots.length) errors.push('the root has no task: nothing to generate')
  for (const b of roots) if (C_WORDS.has(b.name)) errors.push(`${b.name}: reserved word in C, rename the task`)
  for (const c of p.calibrations) {
    if (C_WORDS.has(c.name)) errors.push(`calibration ${c.name}: reserved word in C, rename it`)
    if (roots.some((r) => c.name === r.name || c.name.startsWith(r.name + '_'))) errors.push(`calibration ${c.name}: same name (or prefix) as the functions of a task, rename it`)
  }
  // measured signals: global variables, so their names are unique in the whole model
  const measured = new Map<string, number>()
  // global variables: not a C word, a helper or a calibration
  const globalName = (at: string, v: string) => {
    if (C_WORDS.has(v)) errors.push(`${at} is a reserved word in C`)
    if (v.startsWith('mcu_')) errors.push(`${at}: names starting with mcu_ are kept for the generated helpers`)
    if (p.calibrations.some((c) => c.name === v)) errors.push(`${at} has the name of a calibration`)
  }
  eachBlock(p.root, (b, _d, path) => {
    for (const [port, sg] of measuredOf(b)) {
      const v = sg.name.trim()
      if (!v) continue // reported by the editor
      measured.set(v, (measured.get(v) ?? 0) + 1)
      const at = `${path}${b.name} output ${port + 1}: signal "${v}"`
      globalName(at, v)
      if (roots.some((r) => [r.name, r.name + '_init', r.name + '_step', r.name + '_in_t', r.name + '_out_t'].includes(v))) errors.push(`${at} has the name of a generated function or type`)
    }
  })
  for (const [v, n] of measured) if (n > 1) errors.push(`signal "${v}" is measured on ${n} lines: each exported variable has one`)
  // data stores of the root: variables shared by the functions, named as the store
  const level = (r: Block) => Number(r.params.preemption ?? 0)
  const levelsOf = (store: string) => {
    const out = new Set<number>()
    for (const r of roots) eachBlock(r.diagram!, (b) => (b.kind === 'DataStoreRead' || b.kind === 'DataStoreWrite') && storeName(b) === store && out.add(level(r)))
    return out
  }
  const stores: Store[] = []
  for (const m of p.root.blocks.filter((b) => b.kind === 'DataStoreMemory')) {
    const v = storeName(m)
    const at = `${m.name}: data store "${v}"`
    globalName(at, v)
    if (measured.has(v)) errors.push(`${at} has the name of a measured signal`)
    if (roots.some((r) => v === r.name || v.startsWith(r.name + '_'))) errors.push(`${at}: same name (or prefix) as the functions of a task, rename it`)
    const dt = parseType(String(m.params.type ?? 'u16'))
    if (typeof dt === 'string') continue // reported by the editor
    const t = toT(dt)
    const text = String(m.params.init ?? '0').trim()
    const noInit = m.params.initialize === 'off'
    let init: Operand = { v: text }
    if (noInit && p.calibrations.some((c) => c.name === text)) errors.push(`${m.name}: with Initialize in init() off, the initial value is a number (the C variable is initialized at startup)`)
    if (!p.calibrations.some((c) => c.name === text)) {
      const q = quantizeValue(Number(text), dt)
      if (text === '' || !Number.isFinite(Number(text))) errors.push(`${m.name}: initial value "${text}" is not a number`)
      else if (t.k !== 'f32' && !q.inRange) errors.push(`${m.name}: initial value ${text} is outside ${typeLabel(dt)}`)
      init = t.k === 'f32' ? { f: Math.fround(Number(text)) } : { q: BigInt(q.q) }
    }
    const measure = m.params.measure === 'on' ? { unit: String(m.params.unit ?? ''), desc: String(m.params.desc ?? '') } : undefined
    // Protected auto: when Tasks of different Preemption levels use it (one could interrupt another in the middle of its accesses)
    const mode = String(m.params.protect ?? 'auto')
    const protect = mode === 'on' || (mode === 'auto' && levelsOf(v).size > 1)
    stores.push({ name: v, t, n: Math.max(1, Math.round(Number(m.params.dims ?? 1)) || 1), init, noInit, ...(measure ? { measure } : {}), protect })
  }
  // variant controls: macros of the C code; the choices use only them
  const variants = new Map<string, number>()
  for (const v of p.variants ?? []) {
    if (!isIdent(v.name)) errors.push(`variant control "${v.name}": letters, digits and _, not starting with a digit`)
    else if (variants.has(v.name)) errors.push(`variant control ${v.name} is defined twice`)
    else if (C_WORDS.has(v.name)) errors.push(`variant control ${v.name} is a reserved word in C`)
    if (!Number.isInteger(v.value)) errors.push(`variant control ${v.name}: the value is an integer`)
    variants.set(v.name, v.value)
  }
  const critical = { ...CRITICAL, ...p.critical }
  if (stores.some((x) => x.protect))
    for (const [what, v] of [['Enter critical', critical.enter], ['Exit critical', critical.exit]]) {
      if (!isIdent(v)) errors.push(`${what} (Project): "${v}" is not a C name (letters, digits and _, not starting with a digit)`)
      else if (C_WORDS.has(v)) errors.push(`${what} (Project): ${v} is a reserved word in C`)
    }
  eachBlock(p.root, (b, d, path) => {
    if (b.kind !== 'Subsystem' || !d.blocks.some((x) => x.kind === 'Variant')) return
    const e = choiceCond(b)
    if (e && typeof e !== 'string') for (const n of variantNames(e)) if (!variants.has(n)) errors.push(`${path}${b.name}: Variant control: ${n} is not a variant control (add it in the Variants tab)`)
  })
  if (errors.length) return { program: null, errors, marks }

  // 2. calibrations: stored integers
  const calTypes = new Map<string, T>()
  const cals: CalVar[] = p.calibrations.map((c) => {
    const t = toT(calType(c)!)
    calTypes.set(c.name, t)
    const vals = c.kind === 'scalar' ? [c.value ?? 0] : c.kind === 'map' ? (c.table ?? []).flat() : (c.values ?? [])
    const q = vals.map((v) => (t.k === 'f32' ? 0n : BigInt(quantizeValue(v, t.dt).q)))
    return { cal: c, t, q }
  })
  const calBy = new Map(p.calibrations.map((c) => [c.name, c]))

  // 3. functions
  const fns: Fn[] = []
  const written = new Set<string>() // data stores written by a Data Store Write
  const wireMaps = new Map<string, { fn: Fn; resolve: (path: string[], blockId: string, port: number) => Operand[] | null }>()
  for (const root of roots) {
    try {
      const r = compileFn(p.root, root, calBy, calTypes, infD, diagOf, stores, written)
      fns.push(r.fn)
      wireMaps.set(root.id, { fn: r.fn, resolve: r.resolve })
    } catch (e) {
      if (e instanceof CompileError) mark(e.ids, `${root.name}: ${e.message}`)
      else throw e
    }
  }
  for (const x of stores) if (x.noInit && !written.has(x.name)) errors.push(`data store "${x.name}": Initialize in init() is off and no Data Store Write sets it`)
  // data stores shared by the tasks: one writer; a vector used by tasks that can interrupt each other is Protected
  const task = (f: Fn) => roots.find((r) => r.name === f.name)!
  const memory = (x: Store) => p.root.blocks.find((b) => b.kind === 'DataStoreMemory' && storeName(b) === x.name)!.id
  for (const x of stores) {
    const writers = fns.filter((f) => f.writes.includes(x.name))
    if (writers.length > 1)
      mark([memory(x), ...writers.map((f) => task(f).id)], `data store "${x.name}": written by the tasks ${writers.map((f) => f.name).join(', ')}: the value would depend on the order your code calls them; write it in one task`)
    const users = fns.filter((f) => f.stores.includes(x.name))
    const fnLevel = (f: Fn) => level(task(f))
    if (x.n > 1 && !x.protect && new Set(users.map(fnLevel)).size > 1)
      mark([memory(x)], `data store "${x.name}": a vector used by tasks of different preemption levels (${users.map((f) => `${f.name} ${fnLevel(f)}`).join(', ')}) with Protected off: a task could read it half written; set Protected to auto or on`)
  }
  if (errors.length) return { program: null, errors, marks }

  const wire = (path: string[], blockId: string, port: number) => {
    if (!path.length) return null
    const w = wireMaps.get(path[0])
    if (!w) return null
    const a = w.resolve(path.slice(1), blockId, port)
    return a ? { fn: w.fn, a } : null
  }
  return { program: { name, fns, stores, variants, cals, calTypes, critical, wire }, errors: [], marks }
}

function compileFn(model: Diagram, root: Block, calBy: Map<string, Calibration>, calTypes: Map<string, T>, infD: Map<Diagram, Inference>, diagOf: Map<Block, Diagram>, rootStores: Store[], written: Set<string>) {
  const fname = root.name
  const types = new Map<string, T>()
  let ops: Op[] = [] // where operations go (the body of an Enabled / If Action Subsystem while it is compiled)
  // subroutines: made at the first call; inside a For Each Subsystem (its variables are of an iteration, "sub@k@x") the
  // operations are repeated instead
  const subs: Sub[] = []
  const subBy = new Map<string, Sub | Op[]>()
  const subCall = (name: string, note: string, build: () => Op[]): Op[] => {
    let s = subBy.get(name)
    if (!s) {
      if (types.has(name) || states.some((x) => x.name === name)) throw new CompileError(`${note}: a variable is named ${name}, the name of its C function: rename the block`)
      const body = build()
      let each = name.includes('@')
      namesIn(body, (n) => (each ||= n.includes('@')))
      s = each ? body : { name, note, body, params: [] }
      subBy.set(name, s)
      if (!each) subs.push(s as Sub)
    }
    return Array.isArray(s) ? structuredClone(s) : [{ dst: '', t: BOOL_T, note, op: 'call', fn: name } as Op]
  }
  const states: Fn['states'] = []
  let updates: Fn['updates'] = []
  let late: (() => void)[] = [] // operations that read their inputs after every block of the level (Forward Euler integrator)
  const usedNames = new Set<string>()

  const typeOfParam = (b: Block, key: string): T => {
    const text = String(b.params[key] ?? LIB[b.kind]?.params.find((p) => p.key === key)?.default ?? '')
    if (isInherit(text)) {
      // inherit: the type the editor found for it
      const t = infD.get(diagOf.get(b)!)?.paramType(b, key)
      if (!t) throw new CompileError(`${b.name}: ${LIB[b.kind]?.params.find((p) => p.key === key)?.label ?? key} inherit: the type is not known (are the inputs connected?)`)
      return toT(t)
    }
    const t = parseType(text)
    if (typeof t === 'string') throw new CompileError(`${b.name}: ${t}`)
    return toT(t)
  }
  /** Signal of an In or Out block; inherit and -1 are resolved by the inference of diagram c. */
  const sigOfParam = (b: Block, c?: Ctx): Sig => {
    const t = c ? infOf(c).portShape(b) : portSig(String(b.params.type ?? 'u16'), Number(b.params.dims ?? 1))
    if (typeof t === 'string') throw new CompileError(`${b.name}: ${t}`)
    if (!t) throw new CompileError(`${b.name}: inherit or Port dimensions -1, but the signal is not known (is the input connected?)`)
    return t
  }
  const opType = (a: Operand): T => {
    if ('v' in a) {
      const t = types.get(a.v) ?? calTypes.get(a.v)
      if (!t) throw new Error('unknown variable ' + a.v)
      return t
    }
    throw new Error('constant has no type')
  }

  // function inputs and outputs
  const inner = root.diagram!
  const byPort = (kind: 'In' | 'Out') => portBlocks(inner, kind)
  /** Name of the root In / Out connected to port b of the function: the field of <name>_in_t / <name>_out_t. */
  const extName = new Map<Block, string>()
  const links = rootLinks(model)
  for (const kind of ['In', 'Out'] as const)
    byPort(kind).forEach((b, i) => {
      const l = links.find((x) => (kind === 'In' ? x.dst.b === root.id && x.dst.p === i : x.src.b === root.id && x.src.p === i))
      const o = l && model.blocks.find((x) => x.id === (kind === 'In' ? l.src.b : l.dst.b))
      if (!o || o.kind !== kind) throw new CompileError(`${b.name}: not connected to a root ${kind}`)
      extName.set(b, o.name)
    })
  const sigOfPort = (b: Block): Sig => {
    const t = infD.get(inner)?.portShape(b)
    if (!t || typeof t === 'string') throw new CompileError(`${b.name}: the type of the port is not known`)
    return t
  }
  const inShapes: Shape[] = byPort('In').map((b) => ({ name: extName.get(b)!, s: sigOfPort(b) }))
  const inputs: Var[] = inShapes.flatMap((sh) => leavesOf(sh.s).map((l) => ({ name: sh.name + l.path, t: toT(l.t) })))
  inputs.forEach((v) => types.set('in->' + v.name, v.t))

  // data stores: the ones of the root (shared by the functions), then the ones declared in each diagram
  const storesUsed = new Set<string>()
  const withStores = (c: Ctx): Ctx => {
    const own = c.d.blocks.filter((x) => x.kind === 'DataStoreMemory')
    if (!own.length) return c
    c.stores = new Map(c.stores)
    for (const m of own) c.stores.set(storeName(m), { base: `${fname}_${c.prefix}${storeName(m)}`, t: typeOfParam(m, 'type'), n: Math.max(1, Math.round(Number(m.params.dims ?? 1)) || 1), root: false })
    return c
  }
  // a Protected store: the function works on its copy <fname>_<store>
  const copyOf = (x: Store) => (x.protect ? `${fname}_${x.name}` : x.name)
  const rootStoreRefs = new Map(rootStores.map((x) => [x.name, { base: copyOf(x), t: x.t, n: x.n, root: true }]))
  for (const x of rootStores)
    for (let k = 0; k < x.n; k++) {
      types.set(elName(x.name, x.n, k), x.t)
      if (x.protect) types.set(elName(copyOf(x), x.n, k), x.t)
    }
  const storesWritten = new Set<string>()
  const rootCtx: Ctx = withStores({ d: inner, prefix: '', parent: null, sub: root, path: fname + ' › ', iter: 0, inFE: false, stores: rootStoreRefs })

  // ---- resolve the source of an input (follows subsystem ports, Goto/From and the routing blocks)
  const vlinks = new Map<Diagram, Link[]>()
  const linkTo = (c: Ctx, blockId: string, port: number) => {
    const at = (l: Link) => l.dst.b === blockId && l.dst.p === port
    let v = vlinks.get(c.d)
    if (!v) vlinks.set(c.d, (v = variantLinks(c.d)))
    return c.d.links.find(at) ?? v.find(at)
  }
  // a For Each Subsystem is compiled once per iteration: its blocks get the iteration in their names (sub@k@block:
  // the C generator makes it an array index, and the iterations a for loop)
  const childCtx = (c: Ctx, b: Block, k = 0): Ctx =>
    forEachParts(b)
      ? { d: b.diagram!, prefix: `${c.prefix}${b.name}@${k}@`, parent: c, sub: b, path: `${c.path}${b.name}[${k}] › `, iter: k, inFE: true, stores: c.stores }
      : withStores({ d: b.diagram!, prefix: c.prefix + b.name + '__', parent: c, sub: b, path: c.path + b.name + ' › ', iter: 0, inFE: c.inFE, stores: c.stores })
  /** For Each Subsystem b (in diagram c): number of iterations, from its first partitioned input. */
  const iterationsOf = (c: Ctx, b: Block): number => {
    const parts = forEachParts(b)!
    const ins = portBlocks(b.diagram!, 'In')
    const i = ins.findIndex((x) => parts.has(Number(x.params.port)))
    if (i < 0) throw new CompileError(`${c.path}${b.name}: For Each without a partitioned input`)
    const l = linkTo(c, b.id, i)
    if (!l) throw new CompileError(`${c.path}${b.name}: input ${i + 1} not connected`)
    return sourceOf(c, l.src.b, l.src.p).length / leavesOf(sigOfParam(ins[i], childCtx(c, b))).length
  }
  const infs = new Map<Diagram, Inference>()
  const infOf = (c: Ctx): Inference => {
    let i = infs.get(c.d)
    if (!i) infs.set(c.d, (i = infD.get(c.d) ?? inferTypes(c.d, [...calBy.values()])))
    return i
  }
  /** Elements computed by a block (1: a single value). */
  const widthOf = (c: Ctx, b: Block) => {
    const s = infOf(c).out.get(`${b.id}:0`)
    return s && s.k === 'vec' ? s.n : 1
  }
  const elems = (base: string, w: number): Operand[] => (w > 1 ? Array.from({ length: w }, (_, k) => ({ v: `${base}[${k}]` })) : [{ v: base }])
  /** Variables of the outputs of a Variant Subsystem: set by its active choice. */
  const variantOut = (cc: Ctx, o: Block) => leavesOf(sigOfParam(o, cc)).map((l) => ({ name: flat(`${cc.prefix}${o.name}`, l.path), t: toT(l.t) }))
  /** Variables that keep the outputs of an Enabled / If Action Subsystem. */
  const actionOut = (cc: Ctx, o: Block) => leavesOf(sigOfParam(o, cc)).map((l) => ({ name: flat(`${fname}_${cc.prefix}${o.name}`, l.path), t: toT(l.t) }))

  /** Constant with a vector value: a const array, the same for every iteration of a For Each Subsystem. */
  const consts = new Map<string, { t: T; values: Operand[] }>()
  const constArray = (c: Ctx, b: Block): Operand[] | null => {
    const vec = constVector(String(b.params.value))
    if (!vec || vec.length < 2) return null
    const name = `${fname}_${c.prefix.replace(/@\d+@/g, '__')}${b.name}`
    if (!consts.has(name)) {
      const t = typeOfParam(b, 'type')
      const values = vec.map((x): Operand => {
        const v = Number(x)
        if (!Number.isFinite(v)) throw new CompileError(`${c.path}${b.name}: value "${x}" is not a number`)
        if (t.k === 'f32') return { f: Math.fround(v) }
        const q = quantizeValue(v, t.dt)
        if (!q.inRange) throw new CompileError(`${c.path}${b.name}: value ${x} is outside ${typeLabel(t.dt)}`)
        return { q: BigInt(q.q) }
      })
      consts.set(name, { t, values })
      values.forEach((_, k) => types.set(`${name}[${k}]`, t))
    }
    return vec.map((_, k) => ({ v: `${name}[${k}]` }))
  }
  /** Constant naming an array calibration: its elements, read where they are used. */
  const calArray = (b: Block): Operand[] | null => {
    const c = calBy.get(String(b.params.value ?? '').trim())
    if (c?.kind !== 'array') return null
    const t = calTypes.get(c.name)!
    return (c.values ?? []).map((_, k) => {
      types.set(`${c.name}[${k}]`, t)
      return { v: `${c.name}[${k}]` }
    })
  }

  // values of a block output (cached: the iterations of a For Each Subsystem read the same vectors many times)
  const sources = new Map<string, Operand[]>()
  const sourceOf = (c: Ctx, blockId: string, port: number): Operand[] => {
    const key = `${c.path}|${blockId}|${port}`
    let r = sources.get(key)
    if (!r) sources.set(key, (r = sourceOf_(c, blockId, port)))
    return r
  }
  const sourceOf_ = (c: Ctx, blockId: string, port: number): Operand[] => {
    const b = c.d.blocks.find((x) => x.id === blockId)
    if (!b) throw new CompileError(`${c.path}: broken link`)
    const from = (i: number) => {
      const l = linkTo(c, b.id, i)
      if (!l) throw new CompileError(`${c.path}${b.name}: input ${i + 1} not connected`)
      return sourceOf(c, l.src.b, l.src.p)
    }
    const nIn = LIB[b.kind].inputs(b).length
    switch (b.kind) {
      case 'Subsystem': {
        const o = portBlocks(b.diagram!, 'Out')[port]
        const cc = childCtx(c, b)
        if (isVariant(b)) return variantOut(cc, o).map((x) => ({ v: x.name }))
        if (isConditional(b)) return actionOut(cc, o).map((x) => ({ v: x.name }))
        const one = (k: number) => {
          const ck = childCtx(c, b, k)
          const l = linkTo(ck, o.id, 0)
          if (!l) throw new CompileError(`${ck.path}${o.name}: input not connected`)
          return sourceOf(ck, l.src.b, l.src.p)
        }
        if (forEachParts(b)) return Array.from({ length: iterationsOf(c, b) }, (_, k) => one(k)).flat()
        return one(0)
      }
      case 'In': {
        if (!c.parent) return leavesOf(sigOfPort(b)).map((l) => ({ v: 'in->' + extName.get(b)! + l.path }))
        const idx = portBlocks(c.d, 'In').indexOf(b)
        const l = linkTo(c.parent, c.sub!.id, idx)
        if (!l) throw new CompileError(`${c.parent.path}${c.sub!.name}: input ${idx + 1} not connected`)
        const xs = sourceOf(c.parent, l.src.b, l.src.p)
        if (!forEachParts(c.sub!)?.has(Number(b.params.port))) return xs
        // partitioned input of a For Each Subsystem: the partition of this iteration
        const w = leavesOf(sigOfParam(b, c)).length
        return xs.slice(c.iter * w, (c.iter + 1) * w)
      }
      case 'EnablePort': {
        const l = c.parent && linkTo(c.parent, c.sub!.id, controlInput(c.sub!))
        if (!l) throw new CompileError(`${c.parent?.path ?? ''}${c.sub?.name ?? b.name}: the enable input is not connected`)
        return sourceOf(c.parent!, l.src.b, l.src.p)
      }
      case 'From': {
        const g = c.d.blocks.find((x) => x.kind === 'Goto' && x.params.tag === b.params.tag)
        if (!g) throw new CompileError(`${c.path}${b.name}: no Goto`)
        const l = linkTo(c, g.id, 0)
        if (!l) throw new CompileError(`${c.path}${g.name}: input not connected`)
        return sourceOf(c, l.src.b, l.src.p)
      }
      case 'Mux':
      case 'BusCreator':
        return Array.from({ length: nIn }, (_, i) => from(i)).flat()
      case 'Demux': {
        const xs = from(0)
        const spec = demuxSpec(b)
        if (typeof spec === 'string') throw new CompileError(`${c.path}${b.name}: ${spec}`)
        const widths = 'n' in spec ? Array<number>(spec.n).fill(xs.length / spec.n) : spec.widths
        const off = widths.slice(0, port).reduce((a, w) => a + w, 0)
        return xs.slice(off, off + widths[port])
      }
      case 'Selector': {
        const xs = from(0)
        const idx = selectorIndex(b)
        if (typeof idx === 'string') throw new CompileError(`${c.path}${b.name}: ${idx}`)
        return idx.map((i) => xs[Math.min(Math.max(i, 1), xs.length) - 1]) // out of range: saturates
      }
      case 'BusSelector': {
        const xs = from(0)
        const s = infOf(c).inputOf(b, 0)
        if (!s) throw new CompileError(`${c.path}${b.name}: input type not known`)
        const pre = '.' + busSelected(b)[port]
        const picked = leavesOf(s)
          .map((l, i) => ({ l, i }))
          .filter(({ l }) => l.path === pre || l.path.startsWith(pre + '.') || l.path.startsWith(pre + '['))
        if (!picked.length) throw new CompileError(`${c.path}${b.name}: no element ${pre.slice(1)}`)
        return picked.map(({ i }) => xs[i])
      }
      case 'Delay':
        return elems(`${fname}_${c.prefix}${b.name}`, widthOf(c, b))
      case 'Chart': {
        const d = chartOutputs(b.chart)[port]
        if (!d || (d.scope === 'event' && triggerOfEvent(d) === 'function-call')) throw new CompileError(`${c.path}${b.name}: output ${port + 1} has no data`)
        return [{ v: chartVar(`${fname}_${c.prefix}${b.name}`, d.name) }]
      }
      case 'Constant': {
        const a = constArray(c, b) ?? calArray(b)
        if (a) return a
      }
    }
    return elems(c.prefix + b.name, widthOf(c, b))
  }
  const inputOp = (n: Node, i: number): Operand[] => {
    const l = linkTo(n.ctx, n.b.id, i)
    if (!l) throw new CompileError(`${n.ctx.path}${n.b.name}: input ${i + 1} not connected`)
    return sourceOf(n.ctx, l.src.b, l.src.p)
  }

  // ---- collect computing blocks of all levels (an Enabled / If Action Subsystem is one node holding its blocks)
  const VIRTUAL = new Set(['In', 'Out', 'Goto', 'From', 'Note', 'Mux', 'Demux', 'Selector', 'BusCreator', 'BusSelector', 'ActionPort', 'EnablePort', 'TriggerPort', 'FcnCallGen', 'ForEach'])
  const collect = (c: Ctx): Node[] => {
    const list: Node[] = []
    for (const b of c.d.blocks) {
      if (b.kind === 'Subsystem') {
        const cc = childCtx(c, b)
        if (isVariant(b)) {
          if (c.inFE) throw new CompileError(`${c.path}${b.name}: a Variant Subsystem cannot be inside a For Each Subsystem`)
          const choices = cc.d.blocks.filter((x) => x.kind === 'Subsystem').map((ch) => ({ b: ch, cond: choiceCond(ch) as VExpr | null, nodes: collect(childCtx(cc, ch)) }))
          list.push({ b, ctx: c, v: cc.prefix, deps: [], choices: [...choices.filter((x) => x.cond), ...choices.filter((x) => !x.cond)] })
        } else if (isConditional(b)) list.push({ b, ctx: c, v: cc.prefix, deps: [], inner: collect(cc) })
        else if (forEachParts(b)) list.push({ b, ctx: c, v: '', deps: [], fe: Array.from({ length: iterationsOf(c, b) }, (_, k) => collect(childCtx(c, b, k))) })
        else list.push(...collect(cc))
      } else if (b.kind.startsWith('DataStore') && c.inFE) throw new CompileError(`${c.path}${b.name}: data stores are not supported inside a For Each Subsystem`)
      else if (b.kind === 'DataStoreMemory') localStores.push({ c, m: b })
      else if (VIRTUAL.has(b.kind)) continue
      else if (b.kind === 'Constant' && ((constVector(String(b.params.value))?.length ?? 0) > 1 || calBy.get(String(b.params.value).trim())?.kind === 'array')) continue // a const array
      else {
        const v = b.kind === 'Delay' ? fname + '_' + c.prefix + b.name : c.prefix + b.name
        if (C_WORDS.has(v)) throw new CompileError(`${c.path}${b.name}: reserved word in C, rename the block`)
        if (calBy.has(v)) throw new CompileError(`${c.path}${b.name}: same name as a calibration, rename the block`)
        if (inShapes.some((x) => x.name === v)) throw new CompileError(`${c.path}${b.name}: same name as an input, rename the block`)
        if (rootStoreRefs.has(v)) throw new CompileError(`${c.path}${b.name}: same name as a data store of the root, rename the block`)
        usedNames.add(v)
        list.push({ b, ctx: c, v, deps: [] })
      }
    }
    // a Function-Call Subsystem (or a chart with function-call input events) called by an output event of a chart runs
    // inside that chart
    const kept = list.filter((n) => {
      if (n.b.kind === 'Chart') {
        const srcs = fcallSources(c, n.b)
        const by = new Set(srcs.flatMap((s) => (s?.b.kind === 'Chart' ? [s.b.id] : [])))
        if (!by.size) return true
        if (by.has(n.b.id)) throw new CompileError(`${c.path}${n.b.name}: a chart cannot call itself (use a local event)`)
        if (by.size > 1 || srcs.some((s) => s?.b.kind === 'FcnCallGen')) throw new CompileError(`${c.path}${n.b.name}: its function-call input events come all from Function-Call Generators or all from one chart`)
        const ch = list.find((m) => by.has(m.b.id))!
        srcs.forEach((s, k) => s && (ch.calls ??= new Map()).set(s.p, { n, k }))
        return false
      }
      const l = isFcall(n.b) ? linkTo(c, n.b.id, controlInput(n.b)) : null
      const ch = l && list.find((m) => m.b.id === l.src.b && m.b.kind === 'Chart')
      if (!ch || !l) return true
      ;(ch.calls ??= new Map()).set(l.src.p, { n, k: -1 })
      return false
    })
    // charts that call each other (also through others) never run
    const visit = (n: Node, seen: Node[]) => {
      if (seen.includes(n)) throw new CompileError(`${c.path}${n.b.name}: charts that call each other are not supported`)
      for (const m of n.calls?.values() ?? []) visit(m.n, [...seen, n])
    }
    list.forEach((n) => visit(n, []))
    return kept
  }
  /** Chart b with function-call input events: the block and output port that calls each of them (null: none). */
  const fcallSources = (c: Ctx, b: Block): ({ b: Block; p: number } | null)[] => {
    const evs = chartEvents(b.chart, 'input')
    if (!evs.length || triggerOfEvent(evs[0]) !== 'function-call') return []
    const at = (l: Link | undefined) => {
      const s = l && c.d.blocks.find((x) => x.id === l.src.b)
      return s ? { b: s, p: l!.src.p } : null
    }
    const first = at(linkTo(c, b.id, chartDataIns(b)))
    if (first?.b.kind !== 'Mux') return [first]
    return LIB.Mux.inputs(first.b).map((_, j) => at(linkTo(c, first.b.id, j)))
  }
  const localStores: { c: Ctx; m: Block }[] = []
  const top = collect(rootCtx)

  // measured signals of a diagram and of its subsystems, but not inside Enabled / If Action Subsystems (they set their own)
  const measuresIn = (c: Ctx): { b: Block; p: number; sg: Signal; c: Ctx }[] =>
    c.d.blocks.flatMap((b) => {
      const own = measuredOf(b).map(([p, sg]) => {
        if (c.inFE) throw new CompileError(`${c.path}${b.name}: a measured signal cannot be inside a For Each Subsystem (one variable per iteration): take the signal out through an Out and measure it outside`)
        return { b, p, sg, c }
      })
      return [...own, ...(b.kind === 'Subsystem' && !isConditional(b) && !isVariant(b) ? measuresIn(childCtx(c, b)) : [])]
    })
  /** Blocks of a list, with the iterations of its For Each Subsystems (Enabled / If Action Subsystems stay one node). */
  const leaves = (list: Node[]): Node[] => list.flatMap((n) => (n.fe ? leaves(n.fe.flat()) : [n]))
  const delaysIn = (list: Node[]): Node[] => leaves(list).filter((n) => !n.inner && n.b.kind === 'Delay')
  const baseOf_ = (a: Operand) => ('v' in a ? a.v.replace(/\[\d+\]$/, '') : null)
  const readsOf = (xs: Operand[]) => xs.map(baseOf_).filter((x): x is string => x !== null)

  /** Inputs read only after every block of the level: u and T of a Forward Euler integrator (its output does not
   *  depend on them, so it can close a loop, as a Delay). */
  const lateInput = (n: Node, i: number) =>
    n.b.kind === 'Integrator' && (n.b.params.method ?? 'Forward Euler') === 'Forward Euler' && LIB.Integrator.inputs(n.b)[i]?.id !== 'reset'

  /** The nodes a node holds: the blocks of a conditional subsystem, of the iterations, of the choices, the ones a chart calls. */
  const kids = (n: Node): Node[] => [...(n.inner ?? []), ...(n.fe?.flat() ?? []), ...(n.choices?.flatMap((x) => x.nodes) ?? []), ...[...(n.calls?.values() ?? [])].map((m) => m.n)]
  const isAccess = (n: Node) => n.b.kind === 'DataStoreRead' || n.b.kind === 'DataStoreWrite'
  const accessToken = (n: Node) => `@${n.ctx.prefix}${n.b.name}` // provided by a Data Store Read / Write: what runs after it waits for it
  const storeOf = (n: Node): StoreRef => {
    const r = n.ctx.stores.get(storeName(n.b))
    if (!r) throw new CompileError(`${n.ctx.path}${n.b.name}: no Data Store Memory "${storeName(n.b)}"`)
    if (r.root) storesUsed.add(storeName(n.b))
    return r
  }
  /** The Reads and Writes of a data store in this function (not two Reads) run in the order of the lines between them;
   *  without a line, in the order of the Priority of the subsystems that hold them (the lower first), as in Simulink. */
  const storeOrder = () => {
    const ups = new Map<Node, Node[]>() // the Enabled / If Action Subsystems (and calling charts) a node is inside
    const prov = new Map<string, Node>() // variable -> the innermost node that computes it
    const access: Node[] = []
    const chosen = new Map<Node, string[]>() // the choices of Variant Subsystems a node is in
    const walk = (list: Node[], up: Node[], ch: string[]) =>
      list.forEach((n) => {
        ups.set(n, up)
        chosen.set(n, ch)
        for (const v of provided(n)) prov.set(v, n)
        if (isAccess(n)) access.push(n)
        if (n.choices) n.choices.forEach((c, k) => walk(c.nodes, [...up, n], [...ch, `${n.v}#${k}`]))
        else walk(kids(n), [...up, n], ch)
      })
    walk(top, [], [])
    // in two choices of one Variant Subsystem: never in the same code
    const apart = (x: Node, y: Node) => chosen.get(x)!.some((c) => chosen.get(y)!.some((d) => d !== c && d.split('#')[0] === c.split('#')[0]))
    // y runs after x because of the lines (or y is inside a subsystem that runs after x)
    const after = (y: Node, x: Node) => {
      const seen = new Set<Node>()
      const stack = [y, ...ups.get(y)!]
      while (stack.length) {
        const n = stack.pop()!
        if (seen.has(n)) continue
        seen.add(n)
        for (const d of n.deps) {
          const p = prov.get(d)
          if (!p) continue
          if (p === x || ups.get(x)!.includes(p)) return true
          stack.push(p, ...ups.get(p)!)
        }
      }
      return false
    }
    // the blocks of the diagrams from the task down to the access: [subsystem, subsystem, …, access block]
    const chain = (n: Node) => {
      const out = [n.b]
      for (let c = n.ctx; c.parent; c = c.parent) if (c.sub) out.unshift(c.sub)
      return out
    }
    const prio = (b: Block) => (b.kind !== 'Subsystem' || String(b.params.priority ?? '').trim() === '' ? null : Number(String(b.params.priority).trim()))
    const name = (list: Block[]) => list.map((b) => b.name).join(' › ')
    const role = (n: Node) => (n.b.kind === 'DataStoreWrite' ? 'writes' : 'reads')
    let changed = false
    for (let i = 0; i < access.length; i++)
      for (let j = i + 1; j < access.length; j++) {
        const [x, y] = [access[i], access[j]]
        if (storeOf(x).base !== storeOf(y).base || (x.b.kind === 'DataStoreRead' && y.b.kind === 'DataStoreRead')) continue
        if (apart(x, y) || after(y, x) || after(x, y)) continue
        // the two blocks of one diagram that hold them: subsystems ordered by their Priority
        const [cx, cy] = [chain(x), chain(y)]
        let k = 0
        while (cx[k] === cy[k]) k++
        const [sx, sy] = [cx[k], cy[k]]
        const [px, py] = [prio(sx), prio(sy)]
        if (px === null || py === null || px === py) {
          const what = `data store "${storeName(x.b)}": ${sx.name} and ${sy.name}${k ? ` (in ${name(cx.slice(0, k))})` : ''} have no order (${sx.name} ${role(x)} it, ${sy.name} ${role(y)} it)`
          const fix = sx.kind !== 'Subsystem' || sy.kind !== 'Subsystem' ? `connect them, or put ${sx.kind !== 'Subsystem' ? sx.name : sy.name} in a subsystem and give the two subsystems different Priorities (the lower runs first)` : `connect them, or give the two subsystems different Priorities (the lower runs first)`
          throw new CompileError(`${what}: ${fix}`, [sx.id, sy.id])
        }
        const [a, b] = px < py ? [x, y] : [y, x]
        ;(b.order ??= []).push(accessToken(a))
        changed = true
      }
    if (!changed) return
    const clear = (list: Node[]) =>
      list.forEach((n) => {
        n.deps = []
        clear(kids(n))
      })
    clear(top)
    top.forEach(setDeps)
  }

  /** Variables a node writes that others read in the same step (a Delay's value is the state: none). */
  const provided = (n: Node): string[] => {
    if (n.fe) return n.fe.flat().flatMap(provided)
    if (n.choices) {
      const cc = childCtx(n.ctx, n.b)
      return [...n.choices.flatMap((x) => x.nodes.flatMap(provided)), ...portBlocks(cc.d, 'Out').flatMap((o) => variantOut(cc, o).map((x) => x.name.replace(/\[\d+\]$/, '')))]
    }
    if (n.b.kind === 'Chart')
      return [
        ...chartOutputs(n.b.chart).flatMap((d, p) => (d.scope === 'output' || triggerOfEvent(d) === 'either' ? [(sourceOf(n.ctx, n.b.id, p)[0] as { v: string }).v] : [])),
        ...[...(n.calls?.values() ?? [])].flatMap((m) => provided(m.n)),
      ]
    if (!n.inner) return n.b.kind === 'Delay' ? [] : isAccess(n) ? [n.v, accessToken(n)] : [n.v]
    const cc = childCtx(n.ctx, n.b)
    return [...n.inner.flatMap(provided), ...portBlocks(cc.d, 'Out').flatMap((o) => actionOut(cc, o).map((x) => x.name.replace(/\[\d+\]$/, '')))]
  }
  const setDeps = (n: Node) => {
    if (n.fe) {
      // For Each Subsystem: one node (its iterations run one after the other); the late inputs are read in it
      const all = n.fe.flat()
      all.forEach(setDeps)
      const ds = all.flatMap((m) => m.deps)
      for (const m of leaves(all)) if (!m.inner) LIB[m.b.kind].inputs(m.b).forEach((_, i) => lateInput(m, i) && ds.push(...readsOf(inputOp(m, i))))
      const own = new Set(provided(n))
      n.deps = ds.filter((d) => !own.has(d))
      return
    }
    if (n.choices) {
      // Variant Subsystem: one node; it reads what its choices read (only one runs, chosen when the C code is compiled)
      const ds: string[] = []
      for (const ch of n.choices) {
        ch.nodes.forEach(setDeps)
        ds.push(...ch.nodes.flatMap((m) => m.deps))
        const chc = childCtx(childCtx(n.ctx, n.b), ch.b)
        for (const o of portBlocks(chc.d, 'Out')) {
          const l = linkTo(chc, o.id, 0)
          if (l) ds.push(...readsOf(sourceOf(chc, l.src.b, l.src.p)))
        }
        for (const m of measuresIn(chc)) ds.push(...readsOf(sourceOf(m.c, m.b.id, m.p)))
        for (const dl of delaysIn(ch.nodes)) ds.push(...readsOf(inputOp(dl, 0)))
        for (const m of leaves(ch.nodes)) if (!m.inner && !m.choices) LIB[m.b.kind].inputs(m.b).forEach((_, i) => lateInput(m, i) && ds.push(...readsOf(inputOp(m, i))))
      }
      const own = new Set(provided(n))
      n.deps = ds.filter((d) => !own.has(d))
      return
    }
    if (n.inner) {
      n.inner.forEach(setDeps)
      const cc = childCtx(n.ctx, n.b)
      const ds = n.inner.flatMap((m) => m.deps)
      const al = linkTo(n.ctx, n.b.id, controlInput(n.b))
      const control = al && (isEnabled(n.b) || isTriggered(n.b)) ? readsOf(sourceOf(n.ctx, al.src.b, al.src.p)) : []
      if (control.length) ds.push(...control)
      else if (!isFcall(n.b)) {
        const ifb = al && n.ctx.d.blocks.find((x) => x.id === al.src.b)
        if (ifb) ds.push(n.ctx.prefix + ifb.name)
      }
      // read at the end of its body: its Out blocks, its measured signals, the inputs of its Delays
      for (const o of portBlocks(cc.d, 'Out')) {
        const l = linkTo(cc, o.id, 0)
        if (l) ds.push(...readsOf(sourceOf(cc, l.src.b, l.src.p)))
      }
      for (const m of measuresIn(cc)) ds.push(...readsOf(sourceOf(m.c, m.b.id, m.p)))
      for (const dl of delaysIn(n.inner)) ds.push(...readsOf(inputOp(dl, 0)))
      for (const m of leaves(n.inner)) if (!m.inner) LIB[m.b.kind].inputs(m.b).forEach((_, i) => lateInput(m, i) && ds.push(...readsOf(inputOp(m, i))))
      const own = new Set(provided(n))
      if (control.some((d) => own.has(d)))
        throw new CompileError(`algebraic loop (a signal depends on itself without a Delay): the ${isEnabled(n.b) ? 'enable' : 'trigger'} input of ${n.ctx.path.split(' › ').slice(1).join(' › ')}${n.b.name} comes from its own output`)
      n.deps = ds.filter((d) => !own.has(d))
      return
    }
    if (n.b.kind === 'Delay') return // its output is the state: no dependency inside the step
    const nin = LIB[n.b.kind].inputs(n.b).length
    for (let i = 0; i < nin; i++) if (!lateInput(n, i) && !callInput(n.b, i)) n.deps.push(...readsOf(inputOp(n, i)))
    if (n.order) n.deps.push(...n.order)
    if (n.calls) {
      // a chart reads what the subsystems it calls read; what they provide is its own
      const calls = [...new Set([...n.calls.values()].map((m) => m.n))]
      calls.forEach(setDeps)
      const own = new Set(provided(n))
      n.deps = [...n.deps, ...calls.flatMap((m) => m.deps)].filter((d) => !own.has(d))
    }
  }
  top.forEach(setDeps)
  storeOrder()

  // ---- execution order (Kahn) in each level; a loop without Delay is an error
  const orderList = (list: Node[]): Node[] => {
    const prov = new Map<string, Node>()
    for (const n of list) for (const v of provided(n)) prov.set(v, n)
    const done = new Set<Node>()
    const order: Node[] = []
    let pending = list.slice()
    while (pending.length) {
      const ready = pending.filter((n) =>
        n.deps.every((d) => {
          const p = prov.get(d)
          return !p || p === n || done.has(p)
        }),
      )
      if (!ready.length) throw new CompileError((pending.some((n) => n.deps.some((d) => d.startsWith('@'))) ? 'algebraic loop, or Priorities of data store blocks against the lines: ' : 'algebraic loop (a signal depends on itself without a Delay): ') + pending.map((n) => n.ctx.path.split(' › ').slice(1).join(' › ') + n.b.name).join(', '))
      for (const n of ready) {
        order.push(n)
        done.add(n)
      }
      pending = pending.filter((n) => !done.has(n))
    }
    for (const n of order) {
      if (n.inner) n.inner = orderList(n.inner)
      if (n.fe) n.fe = n.fe.map(orderList)
      for (const ch of n.choices ?? []) ch.nodes = orderList(ch.nodes)
      for (const m of n.calls?.values() ?? []) if (m.n.inner) m.n.inner = orderList(m.n.inner)
    }
    return order
  }
  const order = orderList(top)

  // ---- operations
  const constQ = (text: string, t: T, what: string, at: string): Operand => {
    const s = text.trim()
    if (calBy.has(s)) return { v: s }
    const v = Number(s)
    if (s === '' || !Number.isFinite(v)) throw new CompileError(`${at}: ${what} "${s}" is not a number`)
    if (t.k === 'f32') return { f: Math.fround(v) }
    const q = quantizeValue(v, t.dt)
    if (!q.inRange) throw new CompileError(`${at}: ${what} ${s} is outside ${typeLabel(t.dt)}`)
    return { q: BigInt(q.q) }
  }
  const U8 = toT({ k: 'fix', base: 'u8', slope: 1, bias: 0 })
  const BOOL_T = toT({ k: 'bool' })
  const U8_T = toT({ k: 'fix', base: 'u8', slope: 1, bias: 0 })
  const guardOf = new Map<string, Cond>() // value of an Enabled / If Action Subsystem output -> condition that it ran in this step
  const measureShapes: Fn['measureShapes'] = []
  const measures: Fn['measures'] = []

  /** Measured signals of c: their variables; inside an Enabled / If Action Subsystem they are set at the end of its body. */
  const addMeasures = (c: Ctx, body: Op[] | null) => {
    for (const { b, p, sg, c: mc } of measuresIn(c)) {
      const v = sg.name.trim()
      const at = `${mc.path}${b.name} output ${p + 1}`
      if (types.has(v) || usedNames.has(v)) throw new CompileError(`${at}: signal "${v}" has the name of a variable inside ${fname}_step(), choose another`)
      const s = infOf(mc).out.get(`${b.id}:${p}`)
      if (!s) throw new CompileError(`${at}: the type of the measured signal is not known`)
      const src = sourceOf(mc, b.id, p)
      const leaves = leavesOf(s)
      if (src.length !== leaves.length) throw new CompileError(`${at}: the measured signal does not match its type`)
      const unit = sg.unit
      const desc = sg.desc
      measureShapes.push({ name: v, s, unit, desc })
      leaves.forEach((lf, k) => {
        const t = toT(lf.t)
        measures.push({ name: v + lf.path, t, src: src[k], unit, desc, guarded: body !== null })
        body?.push({ dst: v + lf.path, t, note: `measured signal ${v}`, op: 'set', a: src[k] } as Op)
      })
    }
  }

  /** Sample time of an Integrator / Derivative: a number (seconds) or a variable (calibration, input port). */
  const sampleTime = (b: Block, at: string, portOp: (key: string) => Operand): { c: number } | { x: Operand; t: T } => {
    if (isPort(b, 'ts')) return { x: portOp('ts'), t: typeOfParam(b, 'ts_type') }
    const text = String(b.params.ts ?? '').trim()
    if (calBy.has(text)) return { x: { v: text }, t: calTypes.get(text)! }
    const c = Number(text)
    if (!(c > 0) || !Number.isFinite(c)) throw new CompileError(`${at}: Sample time: a number greater than 0`)
    return { c }
  }

  /** Delay states take their input at the end; an input that is another updated state is copied first. */
  const safeUpdates = (ups: Fn['updates'], into: Op[]): Fn['updates'] => {
    const dsts = new Set(ups.map((u) => u.dst))
    return ups.map((u) => {
      if (!('v' in u.src) || !dsts.has(u.src.v)) return u
      const m = /^(.*?)(\[\d+\])?$/.exec(u.dst)!
      const tmp = `${m[1]}__next${m[2] ?? ''}`
      const t = types.get(u.dst)!
      types.set(tmp, t)
      into.push({ dst: tmp, t, note: 'Delay: input read before the states change', op: 'copy', a: u.src } as Op)
      return { dst: u.dst, src: { v: tmp } }
    })
  }

  const emitList = (list: Node[]) => {
    for (const n of list) {
      if (n.choices) emitVariant(n)
      else if (n.inner) ops.push(emitGroup(n))
      else if (n.fe)
        for (const it of n.fe) {
          // each iteration ends with its own late operations (Forward Euler integrators)
          const saved = late
          late = []
          emitList(it)
          late = saved
        }
      else emitNode(n)
    }
    const fns = late
    late = []
    for (const f of fns) f()
  }

  /** Enabled / If Action / Function-Call Subsystem: its operations run inside if (enabled / action active) { … } (called:
   *  as many times as the caller asks); its outputs are kept in states. With states = reset, its states return to their
   *  initial values when it runs again after a step off. */
  const emitGroup = (g: Node): Op => {
    const cc = childCtx(g.ctx, g.b)
    const at = g.ctx.path + g.b.name
    const port = cc.d.blocks.find((x) => x.kind === 'EnablePort' || x.kind === 'ActionPort' || x.kind === 'TriggerPort')!
    const l = linkTo(g.ctx, g.b.id, controlInput(g.b))
    let cond: Cond
    let times = 1
    const pre: Op[] = [] // run before the subsystem in each step: the edge detection of a Triggered Subsystem
    const edge = port.kind === 'TriggerPort' ? String(port.params.trigger ?? 'function-call') : ''
    if (edge && edge !== 'function-call') {
      if (!l) throw new CompileError(`${at}: the trigger input is not connected`)
      // each element has its own edge detection; the subsystem runs when any of them has an edge
      const xs = sourceOf(g.ctx, l.src.b, l.src.p)
      const st = `${fname}_${cc.prefix}trig`
      const ev = `${cc.prefix}trig_ev`
      if ([st, ev].some((x) => types.has(x) || states.some((y) => y.name === x))) throw new CompileError(`${at}: a block inside is named trig or trig_ev, rename it (the subsystem uses these names)`)
      const conds = xs.map((x, k) => {
        const sk = elName(st, xs.length, k)
        const ek = elName(ev, xs.length, k)
        types.set(sk, U8_T)
        types.set(ek, BOOL_T)
        states.push({ name: sk, t: U8_T, init: { q: 3n }, what: `Triggered Subsystem ${g.b.name}: trigger signal state` })
        const t = opType(x)
        pre.push({ dst: ek, t: BOOL_T, note: `${at.split(' › ').slice(1).join(' › ')}: ${edge} edge`, op: 'zc', pos: compareConst(x, t, '>', 0), neg: compareConst(x, t, '<', 0), dir: edge as Edge, st: sk } as Op)
        return { k: 'truth', x: { v: ek } } as Cond
      })
      cond = conds.reduce((a, b) => both('or', a, b))
    } else if (port.kind === 'TriggerPort') {
      const gen = l && g.ctx.d.blocks.find((x) => x.id === l.src.b)
      if (!gen) throw new CompileError(`${at}: the function() input is not connected`)
      if (gen.kind !== 'FcnCallGen' && gen.kind !== 'Chart') throw new CompileError(`${at}: the function() input must come from a Function-Call Generator or an output event of a Chart`)
      cond = { k: 'const', v: true }
      times = gen.kind === 'FcnCallGen' ? Number(gen.params.iterations ?? 1) : 1
    } else if (port.kind === 'EnablePort') {
      if (!l) throw new CompileError(`${at}: the enable input is not connected`)
      // enabled while the signal is greater than zero (a vector: any element)
      cond = sourceOf(g.ctx, l.src.b, l.src.p)
        .map((x) => compareConst(x, opType(x), '>', 0))
        .reduce((a, b) => both('or', a, b))
    } else {
      if (!l) throw new CompileError(`${at}: the action input is not connected`)
      const ifb = g.ctx.d.blocks.find((x) => x.id === l.src.b)
      if (!ifb || ifb.kind !== 'If') throw new CompileError(`${at}: the action input must come from an If block`)
      cond = { k: 'cmp', rel: '==', x: { v: g.ctx.prefix + ifb.name }, y: { q: BigInt(l.src.p + 1) } }
    }
    const what = port.kind === 'EnablePort' ? 'Enabled Subsystem' : edge === 'function-call' ? 'Function-Call Subsystem' : edge ? 'Triggered Subsystem' : 'If Action Subsystem'
    const first = states.length
    const saved = [ops, updates, late] as const
    ops = []
    updates = []
    late = []
    emitList(g.inner!)
    const body = ops
    const ups = updates
    ops = saved[0]
    updates = saved[1]
    late = saved[2]
    const last = states.length
    const els: Op[] = []
    const note = `${at.split(' › ').slice(1).join(' › ')}`
    for (const o of portBlocks(cc.d, 'Out')) {
      const ol = linkTo(cc, o.id, 0)
      if (!ol) throw new CompileError(`${cc.path}${o.name}: input not connected`)
      const src = sourceOf(cc, ol.src.b, ol.src.p)
      const vars = actionOut(cc, o)
      if (src.length !== vars.length) throw new CompileError(`${cc.path}${o.name}: the signal does not have the Out type`)
      const reset = o.params.disabled === 'reset'
      vars.forEach((x, k) => {
        types.set(x.name, x.t)
        const init = constQ(String(o.params.init ?? '0'), x.t, 'Initial output', cc.path + o.name)
        states.push({ name: x.name, t: x.t, init, what: `output ${o.name} of ${what} ${g.b.name} (${reset ? 'reset' : 'held'} when it does not run)` })
        body.push({ dst: x.name, t: x.t, note: `${note}: output ${o.name}`, op: 'set', a: src[k] } as Op)
        if (reset) els.push({ dst: x.name, t: x.t, note: `${note}: output ${o.name} reset`, op: 'set', a: init } as Op)
        guardOf.set(x.name, cond)
      })
    }
    addMeasures(cc, body)
    for (const u of safeUpdates(ups, body)) body.push({ dst: u.dst, t: types.get(u.dst)!, note: 'Delay: value for the next run', op: 'set', a: u.src } as Op)
    if (port.params.states === 'reset') {
      // ran: it ran in the previous step (the LUT search positions are not states of the model)
      const inner = states.slice(first, last).filter((x) => x.what !== 'LUT search position' && !x.noInit)
      const ran = `${fname}_${cc.prefix}ran`
      if (types.has(ran) || states.some((x) => x.name === ran)) throw new CompileError(`${at}: a block inside is named ran, rename it (the subsystem keeps whether it ran in ${ran})`)
      types.set(ran, BOOL_T)
      states.push({ name: ran, t: BOOL_T, init: { q: 0n }, what: `${what} ${g.b.name} ran in the previous step` })
      const resets = inner.map((x) => ({ dst: x.name, t: x.t, note: `${note}: ${x.what} reset`, op: 'set', a: x.init }) as Op)
      body.unshift({ dst: '', t: BOOL_T, note: `${note}: states reset when it runs again`, op: 'when', cond: notC({ k: 'truth', x: { v: ran } }), body: resets, els: [] } as Op)
      body.push({ dst: ran, t: BOOL_T, note: `${note}: ran`, op: 'set', a: { q: 1n } } as Op)
      els.push({ dst: ran, t: BOOL_T, note: `${note}: did not run`, op: 'set', a: { q: 0n } } as Op)
    }
    ops.push(...pre)
    return { dst: '', t: BOOL_T, note: `${note}: ${what}`, op: 'when', cond, body, els, ...(times > 1 ? { times } : {}) } as Op
  }

  /** Variant Subsystem: each choice becomes the body of a #if / #elif / #else (a chain of when with pp conditions); its
   *  outputs are set at the end of the choice. */
  const emitVariant = (g: Node) => {
    const cc = childCtx(g.ctx, g.b)
    const note = `${g.ctx.path.split(' › ').slice(1).join(' › ')}${g.b.name}`
    const bodies = g.choices!.map((ch) => {
      const chc = childCtx(cc, ch.b)
      const saved = [ops, updates, late] as const
      ops = []
      updates = []
      late = []
      emitList(ch.nodes)
      const body = ops
      const ups = updates
      ops = saved[0]
      updates = saved[1]
      late = saved[2]
      for (const o of portBlocks(cc.d, 'Out')) {
        const co = portBlocks(chc.d, 'Out').find((x) => x.name === o.name)
        const l = co && linkTo(chc, co.id, 0)
        if (!co || !l) throw new CompileError(`${chc.path}${o.name}: output not connected`)
        const src = sourceOf(chc, l.src.b, l.src.p)
        const vars = variantOut(cc, o)
        if (src.length !== vars.length) throw new CompileError(`${chc.path}${o.name}: the signal does not have the Out type`)
        vars.forEach((x, k) => {
          types.set(x.name, x.t)
          body.push({ dst: x.name, t: x.t, note: `${note}: output ${o.name}`, op: 'copy', a: src[k] } as Op)
        })
      }
      addMeasures(chc, body)
      for (const u of safeUpdates(ups, body)) body.push({ dst: u.dst, t: types.get(u.dst)!, note: 'Delay: value for the next run', op: 'set', a: u.src } as Op)
      return { ch, body }
    })
    const conds = bodies.filter((x) => x.ch.cond)
    const dflt = bodies.find((x) => !x.ch.cond)
    if (!conds.length) return void ops.push(...dflt!.body)
    let els: Op[] = dflt ? dflt.body : []
    for (let i = conds.length - 1; i >= 0; i--) {
      const { ch, body } = conds[i]
      const e = ch.cond!
      const w = { dst: '', t: BOOL_T, note: `${note}: choice ${ch.b.name}`, op: 'when', cond: { k: 'pp', e, c: variantC(e) }, body, els } as Op
      if (i === conds.length - 1) Object.assign(w, dflt ? { elsNote: `${note}: choice ${dflt.ch.b.name}` } : { noDefault: `${note}: no choice is active (add a ${DEFAULT_CHOICE} choice or change the variant controls)` })
      els = [w]
    }
    ops.push(...els)
  }

  /** Conditions of If / If Value: expressions on the inputs u1…un. */
  const ifConds = (n: Node, nu: number, fail: (m: string) => never): Cond[] => {
    const us = Array.from({ length: nu }, (_, i) => inputOp(n, i)[0])
    const ts = us.map(opType)
    return blockExprs(String(n.b.params.ifexpr ?? ''), String(n.b.params.elseif ?? '')).map((text) => {
      const e = parseExpr(text, nu)
      if (typeof e === 'string') return fail(`expression "${text}": ${e}`)
      try {
        return lowerExpr(e, us, ts)
      } catch (err) {
        return fail(`expression "${text}": ${(err as Error).message}`)
      }
    })
  }

  /** Compiles chart n once (its operations without input events or with edge-triggered ones go into ops). */
  const charts = new Map<Node, ChartRun>()
  const chartRun = (n: Node, ins: Operand[][]): ChartRun => {
    if (charts.has(n)) return charts.get(n)!
    const b = n.b
    const at = n.ctx.path + b.name
    const note = `${n.ctx.path.split(' › ').slice(1).join(' › ')}${b.name}`
    // the subsystems and charts its events call: a subroutine, called where the chart sends the event (made at the first
    // send, when the chart data are known; a subsystem never called still has its outputs)
    const calls = new Map([...(n.calls ?? [])].map(([p, m]) => [chartOutputs(b.chart)[p].name, m]))
    const callee = (ev: string) => {
      const m = calls.get(ev)!
      const g = m.n
      if (g.b.kind !== 'Chart') return { name: `${fname}_${g.ctx.prefix}${g.b.name}_call`, build: () => [emitGroup(g)] }
      const e = chartEvents(g.b.chart, 'input')[m.k].name
      return { name: `${fname}_${g.ctx.prefix}${g.b.name}_ev_${e}`, build: () => chartRun(g, calleeIns(g)).run(m.k) }
    }
    // their outputs can come back to the chart inputs: known before the chart
    for (const { n: g } of calls.values()) {
      if (g.b.kind === 'Chart') {
        for (const d of chartOutputs(g.b.chart))
          if (d.scope === 'output') {
            const dt = parseType(d.type)
            if (typeof dt !== 'string') types.set(chartVar(`${fname}_${g.ctx.prefix}${g.b.name}`, d.name), toT(dt))
          }
      } else for (const o of portBlocks(childCtx(n.ctx, g.b).d, 'Out')) for (const x of actionOut(childCtx(n.ctx, g.b), o)) types.set(x.name, x.t)
    }
    const nData = chartDataIns(b)
    const r = compileChart(b, {
      at,
      note,
      base: `${fname}_${n.ctx.prefix}${b.name}`,
      inputs: ins.slice(0, nData).map((xs) => xs[0]),
      trigger: ins[nData] ?? [],
      typeOf: opType,
      cal: (name) => (calBy.get(name)?.kind === 'scalar' ? { v: name } : null),
      types,
      states,
      ops,
      send: (ev) => {
        if (!calls.has(ev)) return []
        const c = callee(ev)
        return subCall(c.name, `${note}: ${ev}`, c.build)
      },
      sub: subCall,
    })
    charts.set(n, r)
    for (const ev of calls.keys()) {
      const c = callee(ev)
      if (!subBy.has(c.name)) c.build()
    }
    return r
  }
  const calleeIns = (n: Node) => Array.from({ length: LIB.Chart.inputs(n.b).length }, (_, i) => (callInput(n.b, i) ? [] : inputOp(n, i)))

  const emitNode = (n: Node) => {
    const b = n.b
    const P = b.params
    const at = n.ctx.path + b.name
    const W = widthOf(n.ctx, b)
    const ins = Array.from({ length: LIB[b.kind].inputs(b).length }, (_, i) => (callInput(b, i) ? [] : inputOp(n, i)))
    if (b.kind === 'DataStoreWrite') {
      const r = storeOf(n)
      const note = `${n.ctx.path.split(' › ').slice(1).join(' › ')}${b.name}: Data Store Write ${storeName(b)}`
      for (let k = 0; k < r.n; k++) ops.push({ dst: elName(r.base, r.n, k), t: r.t, note, op: 'set', a: ins[0].length > 1 ? ins[0][k] : ins[0][0] } as Op)
      written.add(r.root ? storeName(b) : r.base)
      if (r.root) storesWritten.add(storeName(b))
      return
    }
    for (let k = 0; k < W; k++) emitElement(n, b, P, at, W, k, ins)
  }

  /** Element k of a block (blocks work element by element on vectors; a single value is used for every element). */
  const emitElement = (n: Node, b: Block, P: Block['params'], at: string, W: number, k: number, ins: Operand[][]) => {
    const ev = (name: string) => elName(name, W, k)
    const nv = ev(n.v)
    const note = `${n.ctx.path.split(' › ').slice(1).join(' › ')}${b.name}: ${LIB[b.kind].label}${W > 1 ? ` [${k}]` : ''}`
    const rnd = (P.rounding ?? 'nearest') as Rnd
    const ovf = (P.overflow ?? 'saturate') as Ovf
    const inp = (i: number): Operand => {
      const xs = ins[i]
      return xs.length > 1 ? xs[k] : xs[0]
    }
    // LUT type rules: f32 table needs f32 axes; bool table never interpolates; no bool axis
    const lutTypes = (t: T, axes: T[], modes: string[]) => {
      if (axes.some((a) => a.k === 'int' && a.base === 'bool')) fail('LUT: an axis cannot be bool')
      if (t.k === 'f32' && axes.some((a) => a.k !== 'f32')) fail('LUT with an f32 table: X (and Y) type must be f32 too')
      if (t.k === 'int' && t.base !== 'bool' && axes.some((a) => a.k === 'f32')) fail('LUT with f32 axes: the table must be f32 or bool')
      if (t.k === 'int' && t.base === 'bool' && modes.includes('linear')) fail('LUT with a bool table: the axis mode cannot be linear')
    }
    const baseOf = (a: T): IntBase | 'f32' => (a.k === 'f32' ? 'f32' : (a.base as IntBase))
    // parameter `key`: its input (Source = input port), or the constant in type t
    const valueOrPort = (key: string, t: T, what: string): Operand => (isPort(b, key) ? inp(portIndex(b, key)) : constQ(String(P[key]), t, what, at))
    const push = (t: T, o: Record<string, unknown>) => {
      types.set(nv, t)
      ops.push({ dst: nv, t, note, ...o } as Op)
    }
    const fail = (m: string): never => {
      throw new CompileError(`${at}: ${m}`)
    }
    // input x in type t: as it is, or converted first (blocks accept inputs of other types, as in Simulink)
    let nconv = 0
    const inType = (x: Operand, t: T, r: Rnd = rnd, o: Ovf = ovf): Operand => {
      if (!('v' in x)) return x
      const tx = opType(x)
      if (sameT(tx, t)) return x
      const tmp = ev(`${n.v}__c${++nconv}`)
      types.set(tmp, t)
      ops.push({ dst: tmp, t, note: note + ' (input converted)', ...convert(x, tx, t, r, tx.k === 'f32' ? 'saturate' : o, fail) } as Op)
      return { v: tmp }
    }
    // an f32 input with an integer output: computed in float, then rounded once to the output type (saturated)
    const anyF32 = (xs: Operand[]) => xs.some((x) => 'v' in x && opType(x).k === 'f32')
    const viaFloat = (t: T, o: Record<string, unknown>) => {
      const F = toT({ k: 'f32' })
      const tmp = ev(`${n.v}__f`)
      types.set(tmp, F)
      ops.push({ dst: tmp, t: F, note: note + ' (in float)', ...o } as Op)
      push(t, convert({ v: tmp }, F, t, rnd, 'saturate', fail))
    }

    switch (b.kind) {
      case 'Constant': {
        const t = typeOfParam(b, 'type')
        const vec = constVector(String(P.value))
        push(t, { op: 'copy', a: constQ(vec ? vec[k] : String(P.value), t, 'value', at) })
        break
      }
      case 'Convert': {
        const t = typeOfParam(b, 'type')
        const x = inp(0)
        push(t, convert(x, opType(x), t, rnd, ovf, fail))
        break
      }
      case 'Add': {
        const t = typeOfParam(b, 'type')
        const signs = String(P.signs)
        let xs = [...signs].map((_, i) => inp(i))
        if (t.k === 'f32' || anyF32(xs)) {
          const F = toT({ k: 'f32' })
          const o = { op: 'f_sum', terms: xs.map((x, i) => ({ x: inType(x, F), neg: signs[i] === '-' })) }
          if (t.k === 'f32') push(t, o)
          else viaFloat(t, o)
          break
        }
        // inputs of any type, summed exactly with one rounding: Σ s_i·(S_i·Q_i + B_i) = S·Q + B
        //   ->  Q = Σ s_i·(S_i/S)·Q_i + (Σ s_i·B_i - B)/S
        const sg = [...signs].map((c) => (c === '-' ? -1n : 1n))
        const ks = xs.map((x, i) => mul(rat(sg[i]), div((opType(x) as IntT).S, t.S)))
        const c0 = div(sub(xs.reduce((a, x, i) => add(a, mul(rat(sg[i]), (opType(x) as IntT).B)), rat(0n)), t.B), t.S)
        const L = lcmDen([...ks, c0])
        const terms = xs.map((x, i) => ({ x, k: scaleInt(ks[i], L) }))
        checkLin(terms, scaleInt(c0, L), opType, fail)
        push(t, { op: 'lin', terms, c: scaleInt(c0, L), d: L, rnd, ovf })
        break
      }
      case 'Mul': {
        const t = typeOfParam(b, 'type')
        const N = LIB[b.kind].inputs(b).length
        const xs = Array.from({ length: N }, (_, i) => inp(i))
        if (t.k === 'f32' || anyF32(xs)) {
          const o = { op: 'f_mul', xs: xs.map((x, i) => floatOf(x, opType(x), ev(`${n.v}__u${i + 1}`), ops, types, note)) }
          if (t.k === 'f32') push(t, o)
          else viaFloat(t, o)
          break
        }
        // two by two: the partial products are stored in the output type
        let acc = xs[0]
        let accT = opType(acc)
        for (let i = 1; i < N; i++) {
          const o = product(acc, accT, xs[i], opType(xs[i]), t, rnd, ovf, fail)
          if (i === N - 1) push(t, o)
          else {
            const tmp = ev(`${n.v}__p${i}`)
            types.set(tmp, t)
            ops.push({ dst: tmp, t, note: note + ` (partial product ${i})`, ...o } as Op)
            acc = { v: tmp }
            accT = t
          }
        }
        break
      }
      case 'Blend': {
        const t = typeOfParam(b, 'type')
        const [a, bb, kk] = [inp(0), inp(1), inp(2)]
        if (t.k === 'f32' || anyF32([a, bb, kk])) {
          const F = toT({ k: 'f32' })
          const [fa, fb, fk] = [a, bb, kk].map((x) => inType(x, F))
          const tmp = (name: string, what: string, o: Record<string, unknown>): Operand => {
            const v = ev(`${n.v}__${name}`)
            types.set(v, F)
            ops.push({ dst: v, t: F, note: note + what, ...o } as Op)
            return { v }
          }
          const dba = tmp('d', ' (b − a)', { op: 'f_sum', terms: [{ x: fb, neg: false }, { x: fa, neg: true }] })
          const kd = tmp('p', ' (k·(b − a))', { op: 'f_mul', xs: [fk, dba] })
          const o = { op: 'f_sum', terms: [{ x: fa, neg: false }, { x: kd, neg: false }] }
          if (t.k === 'f32') push(t, o)
          else viaFloat(t, o)
          break
        }
        push(t, blendOp(a, opType(a) as IntT, bb, opType(bb) as IntT, kk, opType(kk) as IntT, t as IntT, rnd, ovf, fail))
        break
      }
      case 'Div': {
        const t = typeOfParam(b, 'type')
        const x = inp(0)
        const y = inp(1)
        if (t.k === 'f32' || anyF32([x, y])) {
          const o = { op: 'f_div', x: floatOf(x, opType(x), ev(n.v + '__num'), ops, types, note), y: floatOf(y, opType(y), ev(n.v + '__den'), ops, types, note) }
          if (t.k === 'f32') push(t, o)
          else viaFloat(t, o)
          break
        }
        const tx = opType(x)
        const ty = opType(y)
        push(t, quotient(x, tx as IntT, y, ty as IntT, t, rnd, ovf, fail))
        break
      }
      case 'Abs': {
        const t = typeOfParam(b, 'type')
        let x = inp(0)
        if (t.k === 'f32') {
          push(t, { op: 'f_abs', x: inType(x, t) })
          break
        }
        if (opType(x).k === 'f32') x = inType(x, t)
        // |Sx·Qx + Bx| = So·Qo + Bo  ->  Qo = (|(Sx/So)·Qx + Bx/So| - Bo/So), one rounding
        const X = opType(x) as IntT
        const r1 = div(X.S, t.S)
        const r2 = div(X.B, t.S)
        const r3 = div(t.B, t.S)
        const L = lcmDen([r1, r2, r3])
        const a = scaleInt(r1, L)
        const c = scaleInt(r2, L)
        if (maxAbs(a * X.min, a * X.max) + absB(c) + absB(scaleInt(r3, L)) >= LIMIT64) fail('intermediate result too wide for 64 bits: use smaller types')
        push(t, { op: 'abs', x, a, c, e: scaleInt(r3, L), d: L, rnd, ovf })
        break
      }
      case 'MinMax': {
        const t = typeOfParam(b, 'type')
        const N = LIB[b.kind].inputs(b).length
        push(t, { op: 'minmax', xs: Array.from({ length: N }, (_, i) => inType(inp(i), t, 'floor', 'saturate')), max: P.op === 'max' })
        break
      }
      case 'Compare': {
        const a = inp(0)
        const c = inp(1)
        const ta = 'v' in a ? opType(a) : null
        const tb = 'v' in c ? opType(c) : null
        const rel = String(P.op)
        const BOOL = toT({ k: 'bool' })
        // a signal compared with itself (not f32: NaN differs from itself): a constant, no self-comparison in C
        if ('v' in a && 'v' in c && a.v === c.v && ta?.k !== 'f32') push(BOOL, { op: 'copy', a: { q: ['==', '<=', '>='].includes(rel) ? 1n : 0n } })
        else if (!ta || !tb || sameT(ta, tb)) push(BOOL, { op: 'cmp', a, b: c, rel })
        else if (ta.k === 'f32' || tb.k === 'f32') {
          const F = toT({ k: 'f32' })
          push(BOOL, { op: 'cmp', a: inType(a, F), b: inType(c, F), rel })
        } else {
          // Sa·Qa + Ba  rel  Sb·Qb + Bb  ->  (L·Sa)·Qa + L·(Ba - Bb)  rel  (L·Sb)·Qb, all integers
          const A = ta as IntT
          const Bt = tb as IntT
          const cc = sub(A.B, Bt.B)
          const L = lcmDen([A.S, Bt.S, cc])
          const ka = scaleInt(A.S, L)
          const kb = scaleInt(Bt.S, L)
          const k0 = scaleInt(cc, L)
          if (maxAbs(ka * A.min, ka * A.max) + absB(k0) >= LIMIT64 || maxAbs(kb * Bt.min, kb * Bt.max) >= LIMIT64) fail('the two input types are too far apart to compare in 64 bits')
          push(BOOL, { op: 'cmpl', a, b: c, ka, kb, c: k0, rel })
        }
        break
      }
      case 'And':
      case 'Or': {
        const N = LIB[b.kind].inputs(b).length
        push(toT({ k: 'bool' }), { op: 'logic', fn: b.kind === 'And' ? 'and' : 'or', xs: Array.from({ length: N }, (_, i) => inp(i)) })
        break
      }
      case 'Xor': {
        const [x, y] = [inp(0), inp(1)]
        push(toT({ k: 'bool' }), 'v' in x && 'v' in y && x.v === y.v ? { op: 'copy', a: { q: 0n } } : { op: 'logic', fn: 'xor', xs: [x, y] })
        break
      }
      case 'Not':
        push(toT({ k: 'bool' }), { op: 'logic', fn: 'not', xs: [inp(0)] })
        break
      case 'Limit': {
        const t = typeOfParam(b, 'type')
        const lo = valueOrPort('lower', t, 'lower')
        const hi = valueOrPort('upper', t, 'upper')
        if ('q' in lo && 'q' in hi && lo.q > hi.q) fail('lower is greater than upper')
        if ('f' in lo && 'f' in hi && lo.f > hi.f) fail('lower is greater than upper')
        push(t, { op: 'limit', x: inType(inp(0), t, 'floor', 'saturate'), lo: inType(lo, t, 'floor', 'saturate'), hi: inType(hi, t, 'floor', 'saturate') })
        break
      }
      case 'Switch': {
        const t = typeOfParam(b, 'type')
        push(t, { op: 'switch', c: inp(1), a: inType(inp(0), t, 'floor', 'saturate'), b: inType(inp(2), t, 'floor', 'saturate') })
        break
      }
      case 'IfValue': {
        const t = typeOfParam(b, 'type')
        const nu = ifInputs(b)
        const conds = ifConds(n, nu, fail)
        push(t, { op: 'ifv', conds, vals: conds.map((_, i) => inType(inp(nu + i), t, 'floor', 'saturate')).concat(inType(inp(nu + conds.length), t, 'floor', 'saturate')) })
        break
      }
      case 'If': {
        // the active output: 1 = if, 2 = first elseif, …; else output (or 0: none)
        const conds = ifConds(n, ifInputs(b), fail)
        const hasElse = ifActions(b).length > conds.length
        push(U8, { op: 'ifv', conds, vals: conds.map((_, i) => ({ q: BigInt(i + 1) })).concat({ q: hasElse ? BigInt(conds.length + 1) : 0n }) })
        break
      }
      case 'Merge': {
        const t = typeOfParam(b, 'type')
        const st = ev(`${fname}_${n.ctx.prefix}${b.name}_st`)
        types.set(st, t)
        states.push({ name: st, t, init: constQ(String(P.init), t, 'initial output', at), what: 'Merge output' })
        const xs = ins.map((_, i) => inp(i))
        const conds = xs.map((x, i) => ('v' in x ? guardOf.get(x.v) : undefined) ?? fail(`input ${i + 1} does not come from an Enabled, If Action or Function-Call Subsystem`))
        push(t, { op: 'ifv', conds, vals: [...xs, { v: st }] })
        updates.push({ dst: st, src: { v: nv } })
        break
      }
      case 'Integrator': {
        const t = typeOfParam(b, 'type')
        if (t.k === 'int' && t.base === 'bool') fail('Output type: not bool')
        const K = Number(String(P.gain).trim())
        if (!Number.isFinite(K) || K === 0) fail('Gain value K: a number other than 0')
        const method = String(P.method ?? 'Forward Euler')
        const defs = LIB.Integrator.inputs(b)
        const tmp = (sfx: string, tt: T, o: Record<string, unknown>, into: Op[] = ops): Operand => {
          const d = ev(`${n.v}__${sfx}`)
          types.set(d, tt)
          into.push({ dst: d, t: tt, note: `${note} (${sfx})`, ...o } as Op)
          return { v: d }
        }
        const st = ev(`${fname}_${n.ctx.prefix}${b.name}_st`)
        types.set(st, t)
        const init = constQ(String(P.init), t, 'initial condition', at)
        states.push({ name: st, t, init, what: 'Integrator state' })
        // external reset: trig is true when the output goes back to the initial condition
        let trig: Operand | null = null
        const rmode = String(P.reset ?? 'none')
        if (rmode !== 'none') {
          const r = inp(defs.findIndex((x) => x.id === 'reset'))
          if (rmode === 'level') trig = r
          else {
            const rp = ev(`${fname}_${n.ctx.prefix}${b.name}_rst`)
            types.set(rp, BOOL_T)
            states.push({ name: rp, t: BOOL_T, init: { q: 0n }, what: 'Integrator reset input at the previous call' })
            if (rmode === 'either') trig = tmp('trig', BOOL_T, { op: 'logic', fn: 'xor', xs: [r, { v: rp }] })
            else if (rmode === 'rising') trig = tmp('trig', BOOL_T, { op: 'logic', fn: 'and', xs: [r, tmp('nprev', BOOL_T, { op: 'logic', fn: 'not', xs: [{ v: rp }] })] })
            else trig = tmp('trig', BOOL_T, { op: 'logic', fn: 'and', xs: [tmp('nrst', BOOL_T, { op: 'logic', fn: 'not', xs: [r] }), { v: rp }] })
            updates.push({ dst: rp, src: r })
          }
        }
        const T_ = sampleTime(b, at, (key) => inp(portIndex(b, key)))
        // K·T·v in stored integers of the output type
        const inc = (v: Operand, into: Op[]): Operand => {
          const tv = opType(v)
          if (t.k === 'f32') {
            const vf = floatOf(v, tv, ev(`${n.v}__uf`), into, types, note)
            if ('c' in T_) return tmp('inc', t, { op: 'f_mul', xs: [{ f: Math.fround(K * T_.c) }, vf] }, into)
            const tf = floatOf(T_.x, T_.t, ev(`${n.v}__tf`), into, types, note)
            return tmp('inc', t, { op: 'f_mul', xs: [{ f: Math.fround(K) }, tf, vf] }, into)
          }
          if (tv.k === 'f32') fail('f32 input with an integer output: use Change Type first')
          const Y = t as IntT
          const V = tv as IntT
          const s32 = INT_INFO.s32
          if ('c' in T_) {
            const kt = mul(fromNumber(K), fromNumber(T_.c))
            const r1 = div(mul(kt, V.S), Y.S)
            const r0 = div(mul(kt, V.B), Y.S)
            const L = lcmDen([r1, r0])
            const terms = [{ x: v, k: scaleInt(r1, L) }]
            checkLin(terms, scaleInt(r0, L), opType, fail)
            const it: T = { k: 'int', base: 's32', S: Y.S, B: rat(0n), min: BigInt(s32.min), max: BigInt(s32.max), dt: { k: 'fix', base: 's32', slope: Y.dt.k === 'fix' ? Y.dt.slope : 1, bias: 0 } }
            return tmp('inc', it, { op: 'lin', terms, c: scaleInt(r0, L), d: L, rnd, ovf: 'saturate' }, into)
          }
          if (T_.t.k !== 'int') fail('Sample time type: integer or fixed point')
          const it: T = { k: 'int', base: 's32', S: div(Y.S, fromNumber(K)), B: rat(0n), min: BigInt(s32.min), max: BigInt(s32.max), dt: { k: 'fix', base: 's32', slope: Y.dt.k === 'fix' ? Y.dt.slope : 1, bias: 0 } }
          return tmp('inc', it, product(T_.x, T_.t, v, V, it, rnd, 'saturate', fail), into)
        }
        // y + increment, then the limits
        const next = (y: Operand, d: Operand, into: Op[]): Operand => {
          let r = t.k === 'f32' ? tmp('sum', t, { op: 'f_sum', terms: [{ x: y, neg: false }, { x: d, neg: false }] }, into) : tmp('sum', t, { op: 'lin', terms: [{ x: y, k: 1n }, { x: d, k: 1n }], c: 0n, d: 1n, rnd, ovf }, into)
          if (P.limit === 'on') {
            const lo = constQ(String(P.lower), t, 'lower saturation limit', at)
            const hi = constQ(String(P.upper), t, 'upper saturation limit', at)
            r = tmp('lim', t, { op: 'limit', x: r, lo, hi }, into)
          }
          return r
        }
        const u = inp(defs.findIndex((x) => x.id === 'u'))
        if (method === 'Forward Euler') {
          // y(k) = state; state = y(k) + K·T·u(k), read after the other blocks
          push(t, trig ? { op: 'switch', c: trig, a: init, b: { v: st } } : { op: 'copy', a: { v: st } })
          late.push(() => updates.push({ dst: st, src: next({ v: nv }, inc(u, ops), ops) }))
          break
        }
        let v = u
        if (method === 'Trapezoidal') {
          const tu = opType(u)
          const up = ev(`${fname}_${n.ctx.prefix}${b.name}_up`)
          types.set(up, tu)
          const zero = tu.k === 'f32' ? { f: 0 } : { q: quantizeValue(0, tu.dt).inRange ? BigInt(quantizeValue(0, tu.dt).q) : tu.min }
          states.push({ name: up, t: tu, init: zero, what: 'Integrator input at the previous call' })
          updates.push({ dst: up, src: u })
          // (u(k) + u(k-1)) / 2 in the input type (the bias of the type cancels)
          v =
            tu.k === 'f32'
              ? tmp('avg', tu, { op: 'f_mul', xs: [tmp('usum', tu, { op: 'f_sum', terms: [{ x: u, neg: false }, { x: { v: up }, neg: false }] }), { f: 0.5 }] })
              : tmp('avg', tu, { op: 'lin', terms: [{ x: u, k: 1n }, { x: { v: up }, k: 1n }], c: 0n, d: 2n, rnd: 'nearest', ovf: 'saturate' })
        }
        const nx = next({ v: st }, inc(v, ops), ops)
        push(t, trig ? { op: 'switch', c: trig, a: init, b: nx } : { op: 'copy', a: nx })
        updates.push({ dst: st, src: { v: nv } })
        break
      }
      case 'Derivative': {
        const t = typeOfParam(b, 'type')
        if (t.k === 'int' && t.base === 'bool') fail('Output type: not bool')
        const K = Number(String(P.gain).trim())
        if (!Number.isFinite(K) || K === 0) fail('Gain value K: a number other than 0')
        const u = inp(0)
        const tu = opType(u)
        const up = ev(`${fname}_${n.ctx.prefix}${b.name}_up`)
        types.set(up, tu)
        states.push({ name: up, t: tu, init: constQ(String(P.init ?? '0'), tu, 'initial condition', at), what: 'Derivative input at the previous call' })
        updates.push({ dst: up, src: u })
        const T_ = sampleTime(b, at, (key) => inp(portIndex(b, key)))
        const tmp = (sfx: string, tt: T, o: Record<string, unknown>): Operand => {
          const d = ev(`${n.v}__${sfx}`)
          types.set(d, tt)
          ops.push({ dst: d, t: tt, note: `${note} (${sfx})`, ...o } as Op)
          return { v: d }
        }
        if (t.k === 'f32') {
          const uf = floatOf(u, tu, ev(`${n.v}__uf`), ops, types, note)
          const pf = floatOf({ v: up }, tu, ev(`${n.v}__pf`), ops, types, note)
          const df = tmp('diff', t, { op: 'f_sum', terms: [{ x: uf, neg: false }, { x: pf, neg: true }] })
          if ('c' in T_) push(t, { op: 'f_mul', xs: [df, { f: Math.fround(K / T_.c) }] })
          else push(t, { op: 'f_div', x: tmp('kdiff', t, { op: 'f_mul', xs: [df, { f: Math.fround(K) }] }), y: floatOf(T_.x, T_.t, ev(`${n.v}__tf`), ops, types, note) })
          break
        }
        if (tu.k === 'f32') fail('f32 input with an integer output: use Change Type first')
        const U = tu as IntT
        const Y = t as IntT
        if ('c' in T_) {
          // Q_y = (K·Su·(Qu − Qp)/T − By) / Sy
          const r1 = div(mul(fromNumber(K), U.S), mul(fromNumber(T_.c), Y.S))
          const c = div(mul(rat(-1n), Y.B), Y.S)
          const L = lcmDen([r1, c])
          const terms = [
            { x: u, k: scaleInt(r1, L) },
            { x: { v: up } as Operand, k: -scaleInt(r1, L) },
          ]
          checkLin(terms, scaleInt(c, L), opType, fail)
          push(t, { op: 'lin', terms, c: scaleInt(c, L), d: L, rnd, ovf })
          break
        }
        if (T_.t.k !== 'int') fail('Sample time type: integer or fixed point')
        if (U.base === 'u32' || U.base === 's32') fail('with the sample time from an input or a calibration, the input type must have 8 or 16 bits')
        // difference in s32 (exact for 8 and 16 bit inputs), weighted by K, then divided by T
        const s32 = INT_INFO.s32
        const D: IntT = { k: 'int', base: 's32', S: mul(fromNumber(K), U.S), B: rat(0n), min: BigInt(s32.min), max: BigInt(s32.max), dt: { k: 'fix', base: 's32', slope: U.dt.k === 'fix' ? U.dt.slope : 1, bias: 0 } }
        const diff = tmp('diff', D, { op: 'lin', terms: [{ x: u, k: 1n }, { x: { v: up }, k: -1n }], c: 0n, d: 1n, rnd: 'nearest', ovf: 'saturate' })
        push(t, quotient(diff, D, T_.x, T_.t as IntT, Y, rnd, ovf, fail))
        break
      }
      case 'DataStoreRead': {
        const r = storeOf(n)
        push(r.t, { op: 'copy', a: { v: elName(r.base, r.n, k) } })
        break
      }
      case 'Delay': {
        const t = typeOfParam(b, 'type')
        types.set(nv, t)
        states.push({ name: nv, t, init: constQ(String(P.init), t, 'initial value', at), what: 'Delay' })
        updates.push({ dst: nv, src: inp(0) })
        break
      }
      case 'Hysteresis': {
        const t = typeOfParam(b, 'type')
        const st = ev(`${fname}_${n.ctx.prefix}${b.name}_st`)
        const bt = toT({ k: 'bool' })
        types.set(st, bt)
        states.push({ name: st, t: bt, init: { q: P.init === 'true' ? 1n : 0n }, what: 'Hysteresis state' })
        const on = valueOrPort('on', t, 'On')
        const off = valueOrPort('off', t, 'Off')
        if ('q' in on && 'q' in off && !(off.q < on.q)) fail('Off must be below On (after rounding to the type)')
        // x >= on is exact with x rounded down to the block type, x <= off with x rounded up
        const x = inp(0)
        push(bt, { op: 'hyst', x: inType(x, t, 'floor', 'saturate'), xo: inType(x, t, 'ceil', 'saturate'), on, off, st })
        break
      }
      case 'RateLimiter': {
        const t = typeOfParam(b, 'type')
        if (t.k !== 'int' || t.base === 'bool') fail('Rate Limiter: integer or fixed point type needed')
        const T = t as Extract<T, { k: 'int' }>
        const st = ev(`${fname}_${n.ctx.prefix}${b.name}_st`)
        types.set(st, t)
        states.push({ name: st, t, init: constQ(String(P.init), t, 'initial output', at), what: 'Rate Limiter output' })
        // a physical step D in stored integers: D / S (a calibration value V = S·Qc + B gives Qc + B/S)
        const delta = (key: string): Delta => {
          if (isPort(b, key)) {
            // input in Step type (S2, B2): physical S2·Q2 + B2, in steps of the block: (S2·Q2 + B2) / S
            const st2 = typeOfParam(b, 'step_type')
            if (st2.k !== 'int' || st2.base === 'bool') fail('Step type: integer or fixed point type needed')
            const U = st2 as Extract<T, { k: 'int' }>
            const ks = div(U.S, T.S)
            const cs = div(U.B, T.S)
            const L = lcmDen([ks, cs])
            const k = scaleInt(ks, L)
            const c = scaleInt(cs, L)
            if (maxAbs(k * U.min, k * U.max) + absB(c) >= LIMIT64) fail('Step type too wide for 64 bits')
            return { x: inp(portIndex(b, key)), k, c, d: L }
          }
          const text = String(P[key]).trim()
          if (calBy.has(text)) {
            const r = div(T.B, T.S)
            return { x: { v: text }, k: r.d, c: r.n, d: r.d }
          }
          const q = div(fromNumber(Number(text)), T.S)
          const v = rdivRat(q)
          if (v < 0n) fail(`${key} must be ≥ 0`)
          return { q: v }
        }
        push(t, { op: 'ratelim', x: inType(inp(0), t, 'floor', 'saturate'), st, rise: delta('rise'), fall: delta('fall') })
        break
      }
      case 'Filter': {
        const t = typeOfParam(b, 'type')
        if (t.k !== 'int' || t.base === 'bool') fail('Filter: integer or fixed point type needed')
        const st = ev(`${fname}_${n.ctx.prefix}${b.name}_st`)
        types.set(st, t)
        states.push({ name: st, t, init: constQ(String(P.init), t, 'initial output', at), what: 'Filter output' })
        const text = String(P.factor).trim()
        let fa = 0n
        let fb: bigint
        let fd: bigint
        let fx: Operand | null = null
        const fport = isPort(b, 'factor')
        if (fport || calBy.has(text)) {
          const ft = fport ? typeOfParam(b, 'factor_type') : calTypes.get(text)!
          if (ft.k !== 'int' || ft.base === 'bool') fail('Factor: integer or fixed point type needed')
          const F = ft as Extract<T, { k: 'int' }>
          const L = lcmDen([F.S, F.B])
          fa = scaleInt(F.S, L)
          fb = scaleInt(F.B, L)
          fd = L
          fx = fport ? inp(portIndex(b, 'factor')) : { v: text }
          const T = t as Extract<T, { k: 'int' }>
          const m = (maxAbs(fa * F.min, fa * F.max) + absB(fb)) * (T.max - T.min)
          if (m >= LIMIT64) fail('Factor calibration type too wide for 64 bits: use a smaller type')
        } else {
          const f = fromNumber(Number(text))
          if (f.n < 0n || f.n > f.d) fail('Factor must be from 0 to 1')
          fb = f.n
          fd = f.d
          const T = t as Extract<T, { k: 'int' }>
          if (absB(fb) * (T.max - T.min) >= LIMIT64) fail('Factor has too many digits for this type')
        }
        push(t, { op: 'filt', x: inType(inp(0), t, rnd, 'saturate'), st, fa, fb, fx, fd, rnd })
        break
      }
      case 'Counter': {
        const t = typeOfParam(b, 'type')
        const st = ev(`${fname}_${n.ctx.prefix}${b.name}_st`)
        types.set(st, t)
        states.push({ name: st, t, init: { q: 0n }, what: 'Counter' })
        push(t, { op: 'count', en: inp(0), rst: inp(1), st })
        break
      }
      case 'LUT1D': {
        const t = typeOfParam(b, 'type')
        const xt = typeOfParam(b, 'x_type')
        lutTypes(t, [xt], [String(P.x_mode)])
        const curve = calBy.get(String(P.table))!
        const ax = calBy.get(curve.axis!)!
        const seg = ev(`${fname}_${n.ctx.prefix}${b.name}_seg`)
        types.set(seg, toT({ k: 'fix', base: 'u16', slope: 1, bias: 0 }))
        states.push({ name: seg, t: types.get(seg)!, init: { q: 0n }, what: 'LUT search position' })
        push(t, {
          op: 'lut1',
          x: inType(inp(0), xt, rnd, 'saturate'), // an input of another type is converted to the axis type
          axis: ax.name,
          n: ax.values!.length,
          axisBase: baseOf(xt),
          table: curve.name,
          mode: String(P.x_mode),
          rnd,
          seg,
        })
        break
      }
      case 'LUT2D': {
        const t = typeOfParam(b, 'type')
        const xt = typeOfParam(b, 'x_type')
        const yt = typeOfParam(b, 'y_type')
        lutTypes(t, [xt, yt], [String(P.x_mode), String(P.y_mode)])
        const map = calBy.get(String(P.table))!
        const ax = calBy.get(map.xAxis!)!
        const ay = calBy.get(map.yAxis!)!
        const segX = ev(`${fname}_${n.ctx.prefix}${b.name}_segx`)
        const segY = ev(`${fname}_${n.ctx.prefix}${b.name}_segy`)
        for (const s of [segX, segY]) {
          types.set(s, toT({ k: 'fix', base: 'u16', slope: 1, bias: 0 }))
          states.push({ name: s, t: types.get(s)!, init: { q: 0n }, what: 'LUT search position' })
        }
        push(t, {
          op: 'lut2',
          x: inType(inp(0), xt, rnd, 'saturate'), // inputs of another type are converted to the axis types
          y: inType(inp(1), yt, rnd, 'saturate'),
          xAxis: ax.name,
          nx: ax.values!.length,
          xBase: baseOf(xt),
          xMode: String(P.x_mode),
          yAxis: ay.name,
          ny: ay.values!.length,
          yBase: baseOf(yt),
          yMode: String(P.y_mode),
          table: map.name,
          rnd,
          segX,
          segY,
        })
        break
      }
      case 'Chart': {
        const r = chartRun(n, ins)
        // function-call input events from Function-Call Generators: the chart runs here, once per call
        fcallSources(n.ctx, b).forEach((s, k) => {
          if (s?.b.kind !== 'FcnCallGen') return
          const times = Number(s.b.params.iterations ?? 1)
          const body = r.run(k)
          ops.push(...(times > 1 ? [{ dst: '', t: BOOL_T, note: `${note.replace(/: Chart$/, '')}: event ${chartEvents(b.chart, 'input')[k].name}`, op: 'when', cond: { k: 'const', v: true }, body, els: [], times } as Op] : body))
        })
        break
      }
      default:
        fail(`block ${b.kind} not supported by the generator`)
    }
  }

  // data stores declared inside the function: states
  for (const { c, m } of localStores) {
    const r = c.stores.get(storeName(m))!
    const at = c.path + m.name
    if (c.d.blocks.some((x) => x.kind !== 'DataStoreMemory' && x.name === storeName(m))) throw new CompileError(`${at}: a block of this diagram has the name of data store "${storeName(m)}", rename one of them`)
    const init = constQ(String(m.params.init ?? '0'), r.t, 'initial value', at)
    if (m.params.measure === 'on') throw new CompileError(`${at}: Measure (A2L) is for a data store of the root (a global variable): move it to the root or turn Measure off`)
    if (m.params.protect === 'on') throw new CompileError(`${at}: Protected is for a data store of the root (shared by the tasks): a data store inside a task is used by it only, turn Protected off`)
    const noInit = m.params.initialize === 'off'
    if (noInit && 'v' in init) throw new CompileError(`${at}: with Initialize in init() off, the initial value is a number (the C variable is initialized at startup)`)
    for (let k = 0; k < r.n; k++) {
      const v = elName(r.base, r.n, k)
      types.set(v, r.t)
      states.push({ name: v, t: r.t, init, what: `Data Store Memory ${storeName(m)}${noInit ? ' (not set by _init())' : ''}`, ...(noInit ? { noInit } : {}) })
    }
  }

  // a Delay's value is a state, known before the step: its type too, for the blocks that read it before the Delay
  const allLeaves = (list: Node[]): Node[] => list.flatMap((n) => (n.inner ? allLeaves(n.inner) : n.fe ? allLeaves(n.fe.flat()) : n.choices ? allLeaves(n.choices.flatMap((x) => x.nodes)) : [n, ...allLeaves([...(n.calls?.values() ?? [])].map((m) => m.n))]))
  for (const n of allLeaves(order))
    if (n.b.kind === 'Delay') {
      const t = typeOfParam(n.b, 'type')
      const W = widthOf(n.ctx, n.b)
      for (let k = 0; k < W; k++) types.set(elName(n.v, W, k), t)
    }
  emitList(order)

  const outShapes: Shape[] = byPort('Out').map((o) => ({ name: extName.get(o)!, s: sigOfParam(o, rootCtx) }))
  const outputs: Fn['outputs'] = byPort('Out').flatMap((o) => {
    const l = linkTo(rootCtx, o.id, 0)
    if (!l) throw new CompileError(`${o.name}: input not connected`)
    const src = sourceOf(rootCtx, l.src.b, l.src.p)
    const leaves = leavesOf(sigOfParam(o, rootCtx))
    if (src.length !== leaves.length) throw new CompileError(`${o.name}: the signal does not have the Out type`)
    return leaves.map((lf, k) => ({ name: extName.get(o)! + lf.path, t: toT(lf.t), src: src[k] }))
  })
  addMeasures(rootCtx, null)
  updates = safeUpdates(updates, ops)
  for (const { c, m } of localStores) {
    const r = c.stores.get(storeName(m))!
    if (m.params.initialize === 'off' && !written.has(r.base)) throw new CompileError(`${c.path}${m.name}: data store "${storeName(m)}": Initialize in init() is off and no Data Store Write sets it`)
  }

  // the calls of each subroutine (from the operations kept); one called once (or very short) goes where it is called
  const used = new Map<string, number>()
  const count = (list: Op[]): void =>
    list.forEach((o) => {
      if (o.op === 'when') return count(o.body), count(o.els)
      if (o.op !== 'call') return
      used.set(o.fn, (used.get(o.fn) ?? 0) + 1)
      if (used.get(o.fn) === 1) count((subBy.get(o.fn) as Sub).body)
    })
  count(ops)
  const size = (list: Op[]): number => list.reduce((a, o) => a + (o.op === 'when' ? 1 + size(o.body) + size(o.els) : 1), 0)
  const inline = new Set(subs.filter((x) => used.get(x.name) === 1 || size(x.body) <= 2).map((x) => x.name))
  const expand = (list: Op[]): Op[] =>
    list.flatMap((o) => {
      if (o.op === 'call' && inline.has(o.fn)) {
        const body = expand((subBy.get(o.fn) as Sub).body)
        return used.get(o.fn)! > 1 ? structuredClone(body) : body
      }
      return o.op === 'when' ? [{ ...o, body: expand(o.body), els: expand(o.els) }] : [o]
    })
  ops = expand(ops)
  const kept = subs.filter((x) => used.has(x.name) && !inline.has(x.name))
  for (const x of kept) x.body = expand(x.body)
  // the parameters: the variables of the step read inside (or by the subroutines it calls) and not set inside
  const stateNames = new Set([...states.map((x) => base(x.name)), ...measures.map((m) => m.name.split('.')[0]), ...rootStores.map((x) => x.name)])
  const locals = new Set<string>()
  const scan = (list: Op[], reads: Set<string>, writes: Set<string>, called: Set<string>) =>
    namesIn(list, (n, w) => (w ? writes : reads).add(base(n)), (f) => called.add(f))
  for (const list of [ops, ...kept.map((x) => x.body)]) {
    const w = new Set<string>()
    scan(list, new Set(), w, new Set())
    for (const n of w) if (!stateNames.has(n)) locals.add(n)
  }
  const paramsOf = new Map<string, string[]>()
  for (const x of kept) {
    const [reads, writes, called] = [new Set<string>(), new Set<string>(), new Set<string>()]
    scan(x.body, reads, writes, called)
    for (const f of called) for (const p of paramsOf.get(f) ?? []) reads.add(p)
    const ps = [...reads].filter((n) => locals.has(n) && !writes.has(n)).sort()
    paramsOf.set(x.name, ps)
    x.params = ps.map((n) => (types.has(n) ? { name: n, t: types.get(n)!, array: false } : { name: n, t: types.get(`${n}[0]`)!, array: true }))
  }

  // the copies of the Protected stores it uses: states of the function (the helpers it calls use them too)
  const copies = rootStores.filter((x) => x.protect && storesUsed.has(x.name)).map((x) => ({ store: x.name, local: copyOf(x), n: x.n, back: storesWritten.has(x.name) }))
  for (const x of rootStores.filter((x) => copies.some((c) => c.store === x.name)))
    for (let k = 0; k < x.n; k++) states.push({ name: elName(copyOf(x), x.n, k), t: x.t, init: x.init, what: `copy of the Protected data store ${x.name}`, ...(x.noInit ? { noInit: true } : {}) })
  const fn: Fn = { name: fname, inputs, outputs, inShapes, outShapes, states, ops, measures, measureShapes, updates, consts: [...consts].map(([name, x]) => ({ name, ...x })), types, subs: kept, stores: [...storesUsed], writes: [...storesWritten], copies }

  // wires of any diagram inside this function
  const resolve = (path: string[], blockId: string, port: number): Operand[] | null => {
    let c = rootCtx
    for (const id of path) {
      const b = c.d.blocks.find((x) => x.id === id)
      if (!b?.diagram) return null
      c = childCtx(c, b)
    }
    try {
      return sourceOf(c, blockId, port)
    } catch {
      return null
    }
  }
  return { fn, resolve }
}

// ------------------------------------------------------------------------------------------------ conditions

export const FLIP: Record<Rel, Rel> = { '<': '>', '<=': '>=', '>': '<', '>=': '<=', '==': '==', '!=': '!=' }
export const relHolds = (a: Rat, rel: Rel, b: Rat): boolean => {
  const c = a.n * b.d - b.n * a.d // sign of a - b (denominators > 0)
  return rel === '<' ? c < 0n : rel === '<=' ? c <= 0n : rel === '>' ? c > 0n : rel === '>=' ? c >= 0n : rel === '==' ? c === 0n : c !== 0n
}
const floorRat = (r: Rat) => (r.n >= 0n ? r.n / r.d : -((-r.n + r.d - 1n) / r.d))
const ceilRat = (r: Rat) => -floorRat(rat(-r.n, r.d))
const notC = (a: Cond): Cond => (a.k === 'const' ? { k: 'const', v: !a.v } : a.k === 'not' ? a.a : { k: 'not', a })
const both = (k: 'and' | 'or', a: Cond, b: Cond): Cond => {
  if (a.k === 'const') return (k === 'and') === a.v ? b : a
  if (b.k === 'const') return (k === 'and') === b.v ? a : b
  return { k, a, b }
}

/** Input x (type t) <rel> physical constant c, on the stored value: the constant is worked out exactly in the type;
 *  comparisons that the type range decides (always true / false) become constants, so the C code has none. */
/** Number of data inputs of chart b (its trigger port comes after them). */
const chartDataIns = (b: Block) => (b.chart?.data ?? []).filter((d) => d.scope === 'input').length
/** Input i of b is the trigger port of a chart with function-call input events (it calls the chart, it is not read). */
/** Name of a variable without its indexes. */
export const base = (n: string) => n.replace(/\[.*$/, '')
/** The variables of operations: f(name, written); called(fn): a subroutine called. */
export function namesIn(list: unknown[], f: (n: string, written: boolean) => void, called: (fn: string) => void = () => {}) {
  const walk = (x: unknown, key: string): void => {
    if (typeof x === 'string') {
      if (key === 'dst') return void (x && f(x, true))
      if (key === 'fn') return called(x)
      if (key === 'v' || key === 'st' || key === 'seg' || key === 'segX' || key === 'segY') f(x, false)
    } else if (Array.isArray(x)) x.forEach((y) => walk(y, key))
    else if (x && typeof x === 'object') for (const [k, y] of Object.entries(x)) if (k !== 'note') walk(y, k)
  }
  walk(list, '')
}

const callInput = (b: Block, i: number) => {
  const evs = b.kind === 'Chart' ? chartEvents(b.chart, 'input') : []
  return evs.length > 0 && triggerOfEvent(evs[0]) === 'function-call' && i === chartDataIns(b)
}

export function compareConst(x: Operand, t: T, rel: Rel, c: number): Cond {
  if (t.k === 'f32') return { k: 'cmp', rel, x, y: { f: Math.fround(c) } }
  const r = div(sub(fromNumber(c), t.B), t.S) // the stored value that has physical value c
  if (t.base === 'bool') {
    const f = relHolds(rat(0n), rel, r)
    const tr = relHolds(rat(1n), rel, r)
    return f === tr ? { k: 'const', v: f } : tr ? { k: 'truth', x } : notC({ k: 'truth', x })
  }
  const cst = (v: boolean): Cond => ({ k: 'const', v })
  const cmp = (q: bigint): Cond => ({ k: 'cmp', rel, x, y: { q } })
  const { min, max } = t
  switch (rel) {
    case '>': {
      const k = floorRat(r)
      return k < min ? cst(true) : k >= max ? cst(false) : cmp(k)
    }
    case '>=': {
      const k = ceilRat(r)
      return k <= min ? cst(true) : k > max ? cst(false) : cmp(k)
    }
    case '<': {
      const k = ceilRat(r)
      return k > max ? cst(true) : k <= min ? cst(false) : cmp(k)
    }
    case '<=': {
      const k = floorRat(r)
      return k >= max ? cst(true) : k < min ? cst(false) : cmp(k)
    }
    default: {
      const inside = r.d === 1n && r.n >= min && r.n <= max
      return inside ? cmp(r.n) : cst(rel === '!=')
    }
  }
}

/** An If expression on the block inputs (operands us, types ts) as a condition on stored values. */
function lowerExpr(e: Expr, us: Operand[], ts: T[]): Cond {
  const value = (a: Term): number | null => ('num' in a ? a.num : 'bool' in a ? Number(a.bool) : null)
  const nonzero = (k: number): Cond => (ts[k].k === 'f32' ? { k: 'cmp', rel: '!=', x: us[k], y: { f: 0 } } : compareConst(us[k], ts[k], '!=', 0))
  switch (e.k) {
    case 'or':
    case 'and':
      return both(e.k, lowerExpr(e.a, us, ts), lowerExpr(e.b, us, ts))
    case 'not':
      return notC(lowerExpr(e.a, us, ts))
    case 'term':
      return 'u' in e.a ? nonzero(e.a.u - 1) : { k: 'const', v: value(e.a) !== 0 }
    case 'rel': {
      const { a, b, rel } = e
      if ('u' in a && 'u' in b) {
        const [ta, tb] = [ts[a.u - 1], ts[b.u - 1]]
        if (!sameType(ta.dt, tb.dt)) throw new CompileError(`u${a.u} (${typeLabel(ta.dt)}) and u${b.u} (${typeLabel(tb.dt)}) have different types: add a Change Type before one of them`)
        return { k: 'cmp', rel, x: us[a.u - 1], y: us[b.u - 1] }
      }
      if ('u' in a) return compareConst(us[a.u - 1], ts[a.u - 1], rel, value(b)!)
      if ('u' in b) return compareConst(us[b.u - 1], ts[b.u - 1], FLIP[rel], value(a)!)
      return { k: 'const', v: relHolds(fromNumber(value(a)!), rel, fromNumber(value(b)!)) }
    }
  }
}

// ------------------------------------------------------------------------------------------------ rescaling

export type IntT = Extract<T, { k: 'int' }>

/** Nearest integer of a fraction (ties away from zero). */
function rdivRat(r: Rat): bigint {
  const n = r.n < 0n ? -r.n : r.n
  const q = (n + r.d / 2n) / r.d
  return r.n < 0n ? -q : q
}

/** Range of Σ k·x + c from the operand types: must stay inside 64 bits. */
export function checkLin(terms: { x: Operand; k: bigint }[], c: bigint, typeOf: (a: Operand) => T, fail: (m: string) => never) {
  let m = absB(c)
  for (const t of terms) {
    if (!('v' in t.x)) continue
    const tt = typeOf(t.x) as IntT
    m += maxAbs(t.k * tt.min, t.k * tt.max)
  }
  if (m >= LIMIT64) fail('intermediate result too wide for 64 bits: use smaller types or simpler slopes')
}

/** Change of type with the same physical value: Q_y = (Sx/Sy)·Q_x + (Bx - By)/Sy. */
export function convert(x: Operand, tx: T, ty: T, rnd: Rnd, ovf: Ovf, fail: (m: string) => never): Record<string, unknown> {
  if (tx.k === 'f32' && ty.k === 'f32') return { op: 'copy', a: x }
  if (ty.k === 'f32') {
    const X = tx as IntT
    return { op: 'f_from', x, s: Number(X.S.n) / Number(X.S.d), b: Number(X.B.n) / Number(X.B.d) }
  }
  if (tx.k === 'f32') {
    if (ovf === 'wrap') fail('f32 to integer: use overflow = saturate')
    if (ty.base === 'bool') return { op: 'f_to', x, s: 1, b: 0, rnd: 'zero' } // never used: bool targets go through tobool below
    return { op: 'f_to', x, s: Number(ty.S.n) / Number(ty.S.d), b: Number(ty.B.n) / Number(ty.B.d), rnd }
  }
  if (ty.base === 'bool') {
    // V != 0  <=>  Sx·Q + Bx != 0
    const L = lcmDen([tx.S, tx.B])
    return { op: 'tobool', x, k: scaleInt(tx.S, L), c: scaleInt(tx.B, L) }
  }
  const a = div(tx.S, ty.S)
  const c = div(sub(tx.B, ty.B), ty.S)
  const L = lcmDen([a, c])
  const terms = [{ x, k: scaleInt(a, L) }]
  const m = absB(scaleInt(c, L)) + maxAbs(terms[0].k * tx.min, terms[0].k * tx.max)
  if (m >= LIMIT64) fail('intermediate result too wide for 64 bits')
  return { op: 'lin', terms, c: scaleInt(c, L), d: L, rnd, ovf }
}

/** Product of two values stored in the output type: (Sx·Qx + Bx)(Sy·Qy + By) = So·Qo + Bo. */
export function product(x: Operand, tx: T, y: Operand, ty: T, to: T, rnd: Rnd, ovf: Ovf, fail: (m: string) => never): Record<string, unknown> {
  if (tx.k === 'f32' || ty.k === 'f32' || to.k === 'f32') fail('mix of f32 and integers: use Change Type first')
  const X = tx as IntT
  const Y = ty as IntT
  const O = to as IntT
  const c1 = div(mul(X.S, Y.S), O.S)
  const c2 = div(mul(X.S, Y.B), O.S)
  const c3 = div(mul(X.B, Y.S), O.S)
  const c4 = div(sub(mul(X.B, Y.B), O.B), O.S)
  const L = lcmDen([c1, c2, c3, c4])
  const o = { c1: scaleInt(c1, L), c2: scaleInt(c2, L), c3: scaleInt(c3, L), c4: scaleInt(c4, L) }
  const xy = [X.min * Y.min, X.min * Y.max, X.max * Y.min, X.max * Y.max]
  const xyLo = xy.reduce((a, b) => (a < b ? a : b))
  const xyHi = xy.reduce((a, b) => (a > b ? a : b))
  const m =
    maxAbs(o.c1 * xyLo, o.c1 * xyHi) +
    maxAbs(o.c2 * X.min, o.c2 * X.max) +
    maxAbs(o.c3 * Y.min, o.c3 * Y.max) +
    absB(o.c4)
  if (m >= LIMIT64) fail('intermediate result too wide for 64 bits: use smaller types')
  return { op: 'mul', x, y, ...o, d: L, rnd, ovf }
}

/** a + k·(b − a) = So·Qo + Bo with V = S·Q + B for a, b and k: one rounding. */
function blendOp(a: Operand, A: IntT, b: Operand, B: IntT, k: Operand, K: IntT, o: IntT, rnd: Rnd, ovf: Ovf, fail: (m: string) => never): Record<string, unknown> {
  const dB = sub(B.B, A.B)
  const r = [
    mul(K.S, B.S),
    mul(rat(-1n), mul(K.S, A.S)),
    mul(K.S, dB),
    mul(K.B, B.S),
    mul(A.S, sub(rat(1n), K.B)),
    sub(add(A.B, mul(K.B, dB)), o.B),
  ].map((x) => div(x, o.S))
  const L = lcmDen(r)
  const c = r.map((x) => scaleInt(x, L))
  const range = (x: bigint, lo: bigint, hi: bigint) => maxAbs(x * lo, x * hi)
  const prod = (X: IntT, Y: IntT) => {
    const p = [X.min * Y.min, X.min * Y.max, X.max * Y.min, X.max * Y.max]
    return [p.reduce((u, v) => (u < v ? u : v)), p.reduce((u, v) => (u > v ? u : v))] as const
  }
  const m =
    range(c[0], ...prod(K, B)) + range(c[1], ...prod(K, A)) + range(c[2], K.min, K.max) + range(c[3], B.min, B.max) + range(c[4], A.min, A.max) + absB(c[5])
  if (m >= LIMIT64) fail('intermediate result too wide for 64 bits: use smaller types')
  return { op: 'blend', a, b, k, c, d: L, rnd, ovf }
}

/** Division of two integer-stored values: Q = (V1 - Bo·V2) / (So·V2), V = S·Q + B. */
export function quotient(x: Operand, X: IntT, y: Operand, Y: IntT, t: IntT, rnd: Rnd, ovf: Ovf, fail: (m: string) => never): Record<string, unknown> {
  const n1 = X.S
  const n2 = mul(rat(-1n), mul(t.B, Y.S))
  const n0 = sub(X.B, mul(t.B, Y.B))
  const m1 = mul(t.S, Y.S)
  const m0 = mul(t.S, Y.B)
  const L = lcmDen([n1, n2, n0, m1, m0])
  const o = { n1: scaleInt(n1, L), n2: scaleInt(n2, L), n0: scaleInt(n0, L), m1: scaleInt(m1, L), m0: scaleInt(m0, L) }
  const num = maxAbs(o.n1 * X.min, o.n1 * X.max) + maxAbs(o.n2 * Y.min, o.n2 * Y.max) + absB(o.n0)
  const den = maxAbs(o.m1 * Y.min, o.m1 * Y.max) + absB(o.m0)
  if (num >= LIMIT64 || den >= LIMIT64) fail('intermediate result too wide for 64 bits: use smaller types')
  return { op: 'div', x, y, ...o, rnd, ovf }
}

/** Physical value as f32 (for blocks with an f32 output and integer inputs). */
function floatOf(x: Operand, tx: T, tmp: string, ops: Op[], types: Map<string, T>, note: string): Operand {
  if (tx.k === 'f32') return x
  const t = toT({ k: 'f32' })
  types.set(tmp, t)
  ops.push({ dst: tmp, t, note: note + ' (input as f32)', op: 'f_from', x, s: Number(tx.S.n) / Number(tx.S.d), b: Number(tx.B.n) / Number(tx.B.d) })
  return { v: tmp }
}

