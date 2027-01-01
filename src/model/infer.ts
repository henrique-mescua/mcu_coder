// Types in a diagram: works out the type of each wire, resolves the inherit types and checks that each input
// receives a type its block accepts. Operation blocks convert inputs of other types, as in Simulink (MIXED_KINDS);
// blocks that only store or pass a signal (Delay, Merge, Out, Goto) need it in their own type.
//
// A wire carries a value, a vector or a bus (see Sig in dtype.ts). Blocks that compute work element by element
// on vectors, as in Simulink: their inputs have the same size or are single values (used for every element),
// and their type parameter is the type of each element.

import { type DataType, elemOf, INT_INFO, type IntBase, isData, isIdent, portSig, parseType, sameSig, sameType, type Sig, sigLabel, slopeRat, withSlope, typeLabel, typeRange, widthOf } from './dtype'
import { type Calibration, calType, checkCal } from './calib'
import { chartEvents, chartOutputs, checkChart, triggerOfEvent } from './chart'
import { blockExprs, type Expr, parseExpr } from './expr'
import { busNames, busSelected, constVector, demuxSpec, expectedInput, forEachParts, ifInputs, isInherit, isPort, isSubOrTask, isVariant, LIB, portBlocks, selectorIndex, variantLinks } from './library'
import { choiceCond, DEFAULT_CHOICE } from './variant'
import { type Block, type Diagram, measuredOf, type Project, rootLinks } from './project'
import { div, mul, rat } from './rational'

const BOOL: DataType = { k: 'bool' }
const BOOL_KINDS = new Set(['Compare', 'And', 'Or', 'Xor', 'Not', 'Hysteresis'])
/** Blocks whose number inputs may have another type than the block: converted inside, as in Simulink.
 *  Hysteresis converts only u (its thresholds are compared exactly). */
const MIXED_KINDS = new Set(['Add', 'Abs', 'MinMax', 'Limit', 'Switch', 'IfValue', 'Hysteresis', 'RateLimiter', 'Filter', 'LUT1D', 'LUT2D'])
const converts = (b: Block, i: number) => {
  if (!MIXED_KINDS.has(b.kind)) return false
  const e = expectedInput(b, i)
  if (b.kind === 'LUT1D' || b.kind === 'LUT2D') return e === 'x_type' || e === 'y_type'
  return e === 'type' && !(b.kind === 'Hysteresis' && i > 0)
}
/** Blocks that only route signals: no element-by-element rule for their inputs. */
const ROUTING = new Set(['Mux', 'Demux', 'Selector', 'BusCreator', 'BusSelector', 'Subsystem', 'Task', 'Out', 'Goto', 'Note', 'In', 'From', 'If', 'ActionPort', 'EnablePort', 'TriggerPort', 'FcnCallGen', 'Chart', 'DataStoreMemory', 'DataStoreRead', 'DataStoreWrite'])

export interface Inference {
  out: Map<string, Sig | null> // "<blockId>:<port>" -> type of that output (null: not known)
  errors: Map<string, string> // blockId -> what is wrong with it (the C generator refuses to run)
  warnings: Map<string, string> // blockId -> what may go wrong at run time (overflow of the result)
  badLinks: Set<string> // links whose type is not the one the input requires, or whose signal properties are wrong
  signalErrors: Map<string, string> // "<blockId>:<port>" -> what is wrong with the properties of that line
  inputOf: (b: Block, i?: number) => Sig | null // type arriving at an input
  expected: (b: Block, i: number) => Sig | null // type an input requires (null: any); for blocks that compute, the element type
  inputIssue: (b: Block, i: number) => string | null // why the signal at input i is not accepted
  width: (b: Block) => number // elements computed by a block (1 for a single value)
  paramType: (b: Block, key: string) => DataType | null // a type parameter (inherit: the type it takes)
  portShape: (b: Block) => Sig | null // In, Out, Goto: the signal (inherit and -1 resolved)
  child: (b: Block) => Inference // the diagram inside subsystem b (its In blocks get the signals that arrive here)
}

/** fn: the diagram is a function (a task); outer: the signal arriving from outside at In i (sorted by port). */
interface InferOpts {
  fn?: string
  outer?: (i: number) => Sig | null
  enable?: () => Sig | null // Enabled Subsystem: the signal arriving at its enable input
  stores?: Map<string, Block> // Data Store Memory blocks of the diagrams above, by name
}

export const storeName = (b: Block) => String(b.params.store ?? '').trim()

/** Inference of the diagram at path (block ids from the root), with the signals arriving from outside. */
export function inferAt(p: Project, path: string[]): Inference | null {
  let inf = inferTypes(p.root, p.calibrations, true)
  let d = p.root
  for (const id of path) {
    const b = d.blocks.find((x) => x.id === id)
    if (!b?.diagram) return null
    inf = inf.child(b)
    d = b.diagram
  }
  return inf
}

const ports = (b: Block, kind: 'In' | 'Out') => portBlocks(b.diagram, kind)

/** A subsystem with an Action Port block inside is an If action subsystem: one more input, the action. */
// blocks that make a subsystem conditional, a For Each or a Variant: not directly in a Task
const TASK_NO = new Set(['EnablePort', 'ActionPort', 'TriggerPort', 'ForEach', 'Variant'])
const isAction = (b: Block) => b.kind === 'Subsystem' && (b.diagram?.blocks ?? []).some((x) => x.kind === 'ActionPort')
/** A subsystem with an Enable block inside is an Enabled Subsystem: one more input, the enable. */
export const isEnabled = (b: Block) => b.kind === 'Subsystem' && (b.diagram?.blocks ?? []).some((x) => x.kind === 'EnablePort')
/** Trigger type of the Trigger block inside a subsystem (null: none). */
const triggerOf = (b: Block): string | null => {
  const t = b.kind === 'Subsystem' ? (b.diagram?.blocks ?? []).find((x) => x.kind === 'TriggerPort') : undefined
  return t ? String(t.params.trigger ?? 'function-call') : null
}
/** A subsystem with a Trigger block (function-call) inside is a Function-Call Subsystem: one more input, function(). */
export const isFcall = (b: Block) => triggerOf(b) === 'function-call'
/** A subsystem with a Trigger block (rising, falling, either) inside is a Triggered Subsystem: one more input, trigger. */
export const isTriggered = (b: Block) => { const t = triggerOf(b); return t !== null && t !== 'function-call' }
/** If Action, Enabled, Triggered or Function-Call Subsystem: runs only in some steps. */
export const isConditional = (b: Block) => isAction(b) || isEnabled(b) || triggerOf(b) !== null
/** Input index of the enable (or action) of a subsystem: after its In ports. */
export const controlInput = (b: Block) => (b.diagram?.blocks ?? []).filter((x) => x.kind === 'In').length

const vecOf = (el: DataType, n: number): Sig => (n > 1 ? { k: 'vec', el, n } : el)

/** Element of a bus by name ("outer.inner" for a bus inside the bus). */
function busField(s: Sig | null, path: string): Sig | null {
  let cur: Sig | null = s
  for (const name of path.split('.')) {
    if (!cur || cur.k !== 'bus') return null
    cur = cur.fields.find((f) => f.name === name)?.t ?? null
  }
  return cur
}

export function inferTypes(d: Diagram, cals: Calibration[] = [], isRoot = false, opts: InferOpts = {}): Inference {
  const byId = new Map(d.blocks.map((b) => [b.id, b]))
  const vlinks = variantLinks(d) // a Variant Subsystem: its choices take its In blocks and give its Out blocks by name
  const driver = new Map([...d.links, ...vlinks].map((l) => [`${l.dst.b}:${l.dst.p}`, l.src]))
  const gotoOf = new Map(d.blocks.filter((b) => b.kind === 'Goto').map((b) => [String(b.params.tag), b]))
  // Data Store Memory blocks seen here: the ones above and the ones of this diagram (a name is declared once on a path)
  const stores = new Map(opts.stores ?? [])
  const twice = new Set<Block>()
  for (const m of d.blocks.filter((b) => b.kind === 'DataStoreMemory')) {
    if (stores.has(storeName(m))) twice.add(m)
    else stores.set(storeName(m), m)
  }
  const storeOf = (b: Block) => stores.get(storeName(b))
  const storeSig = (m: Block): Sig | null => {
    const t = parseType(String(m.params.type ?? 'u16'))
    return typeof t === 'string' ? null : vecOf(t, Math.max(1, Math.round(Number(m.params.dims ?? 1)) || 1))
  }
  let out = new Map<string, Sig | null>()
  let prev = new Map<string, Sig | null>()
  const errors = new Map<string, string[]>()
  const badLinks = new Set<string>()
  const busy = new Set<string>()

  const addError = (b: Block, m: string) => {
    const list = errors.get(b.id) ?? []
    if (!list.includes(m)) errors.set(b.id, [...list, m])
  }

  /** A type parameter of a block (null when invalid or not known; the error is reported once, in the loop below). */
  const param = (b: Block, key: string): DataType | null => {
    const text = String(b.params[key] ?? LIB[b.kind]?.params.find((p) => p.key === key)?.default ?? '')
    if (isInherit(text) && LIB[b.kind]?.params.find((p) => p.key === key)?.inherit) {
      const r = inherited(b, key)
      return r && typeof r !== 'string' ? r : null
    }
    const t = parseType(text)
    return typeof t === 'string' ? null : t
  }

  /** Type of an inherit parameter (string: error; null: unknown). LUT: X / Y from the inputs, output from the table;
   *  Multiply / Divide: internal rule (slopes multiplied / divided, bits added up to 32, signed if any input is);
   *  Integrator / Derivative: input u; other blocks: first connected input of the block type. */
  function inherited(b: Block, key: string): DataType | string | null {
    const el = (i: number): DataType | string | null => {
      const t = inputType(b, i)
      if (!t) return null
      return elemOf(t) ?? `input ${i + 1} is ${sigLabel(t)}: there is no type to inherit`
    }
    if (key === 'x_type') return el(0)
    if (key === 'y_type') return el(1)
    if (b.kind === 'LUT1D' || b.kind === 'LUT2D') {
      const name = String(b.params.table ?? '').trim()
      const c = cals.find((x) => x.name === name)
      return c ? calType(c) : null
    }
    if (b.kind === 'Mul' || b.kind === 'Div') {
      const xs: DataType[] = []
      for (let i = 0; i < nInputs(b); i++) {
        const e = el(i)
        if (e === null || typeof e === 'string') return e
        xs.push(e)
      }
      if (xs.some((x) => x.k === 'bool')) return 'a bool input: choose the output type'
      if (xs.some((x) => x.k === 'f32')) return { k: 'f32' }
      const fx = xs as Extract<DataType, { k: 'fix' }>[]
      if (fx.some((x) => x.bias !== 0)) return 'an input has a bias (offset): choose the output type'
      const bits = b.kind === 'Mul' ? fx.reduce((a, x) => a + INT_INFO[x.base].bits, 0) : Math.max(...fx.map((x) => INT_INFO[x.base].bits))
      const slope = b.kind === 'Mul' ? fx.reduce((a, x) => a * x.slope, 1) : fx[0].slope / fx[1].slope
      const signed = fx.some((x) => INT_INFO[x.base].signed)
      const base = `${signed ? 's' : 'u'}${bits <= 8 ? 8 : bits <= 16 ? 16 : 32}` as IntBase
      if (fx.some((x) => x.sr)) return withSlope(base, b.kind === 'Mul' ? fx.reduce((a, x) => mul(a, slopeRat(x)), rat(1n)) : div(slopeRat(fx[0]), slopeRat(fx[1])))
      return { k: 'fix', base, slope: Number(slope.toPrecision(12)), bias: 0 }
    }
    if (b.kind === 'Blend') return el(0)
    if (b.kind === 'Integrator' || b.kind === 'Derivative') {
      const i = LIB[b.kind].inputs(b).findIndex((x) => (x.id ?? x.label) === 'u')
      return el(Math.max(i, 0))
    }
    for (let i = 0; i < nInputs(b); i++) if (expectedInput(b, i) === 'type' && inputType(b, i)) return el(i)
    return null
  }

  const inherits = (b: Block) => Number(b.params.dims ?? 1) === -1 || isInherit(b.params.type)
  /** Signal of an In, Out or Goto block; inherit and -1 come from the arriving signal (In: from outside). */
  const shape = (b: Block): Sig | null => {
    if (b.kind === 'In' && inherits(b)) return !opts.outer ? null : opts.outer(ports({ diagram: d } as Block, 'In').indexOf(b))
    const t = portSig(String(b.params.type ?? 'u16'), Number(b.params.dims ?? 1), inherits(b) ? inputType(b, 0) : undefined)
    return typeof t === 'string' ? null : t
  }
  /** Signal of Out block o inside subsystem b. */
  const innerOut = (b: Block, o: Block): Sig | null => {
    if (!inherits(o)) return shape(o)
    const t = portSig(String(o.params.type ?? 'u16'), Number(o.params.dims ?? 1), child(b).inputOf(o, 0))
    return typeof t === 'string' ? null : t
  }
  /** Signal of the In block of input i inside subsystem b (partitioned input: one partition; -1 = 1 element). */
  const innerIn = (b: Block, i: number): Sig | null => {
    const inner = ports(b, 'In')[i]
    if (!inner) return null
    const text = String(inner.params.type ?? 'u16')
    const dims = Number(inner.params.dims ?? 1)
    if (partitioned(b, i)) {
      const n = dims === -1 ? 1 : dims
      const got = inputType(b, i)
      const el = isInherit(text) ? got && elemOf(got) : null
      const t = isInherit(text) ? (el ? vecOf(el, n) : null) : portSig(text, n)
      return typeof t === 'string' ? null : t
    }
    const t = portSig(text, dims, inherits(inner) ? inputType(b, i) : undefined)
    return typeof t === 'string' ? null : t
  }
  const children = new Map<Block, Inference>()
  let looped = false // a feedback loop used the previous pass: another pass is needed
  function child(b: Block): Inference {
    let c = children.get(b)
    if (!c) children.set(b, (c = inferTypes(b.diagram!, cals, false, { fn: isRoot ? b.name : undefined, outer: (i) => innerIn(b, i), enable: () => inputType(b, controlInput(b)), stores })))
    return c
  }

  const inputType = (b: Block, p = 0): Sig | null => {
    const src = driver.get(`${b.id}:${p}`)
    return src ? portType(src.b, src.p) : null
  }
  const nInputs = (b: Block) => LIB[b.kind].inputs(b).length
  /** Inputs that follow the element-by-element rule (the u inputs of If Value are single values). */
  const elemInputs = (b: Block): number[] => {
    const all = Array.from({ length: nInputs(b) }, (_, i) => i)
    return b.kind === 'IfValue' ? all.filter((i) => i >= ifInputs(b)) : all
  }
  /** Elements computed by a block: the largest input (or the Constant vector). */
  const width = (b: Block): number => {
    if (b.kind === 'Constant') {
      const c = cals.find((x) => x.kind === 'array' && x.name === String(b.params.value ?? '').trim())
      return c ? (c.values ?? []).length || 1 : (constVector(String(b.params.value ?? ''))?.length ?? 1)
    }
    if (ROUTING.has(b.kind)) return 1
    let w = 1
    for (const i of elemInputs(b)) {
      const t = inputType(b, i)
      if (t && t.k === 'vec') w = Math.max(w, t.n)
    }
    return w
  }

  /** For Each Subsystem: is input i partitioned; number of iterations (null: not known or not equal). */
  const partitioned = (b: Block, i: number) => {
    const inner = ports(b, 'In')[i]
    return !!inner && !!forEachParts(b)?.has(Number(inner.params.port))
  }
  const iterations = (b: Block): number | null => {
    let n: number | null = null
    ports(b, 'In').forEach((_, i) => {
      if (!partitioned(b, i)) return
      const got = inputType(b, i)
      const s = innerIn(b, i)
      if (!got || !s || !elemOf(got) || !elemOf(s)) return
      const k = widthOf(got) / widthOf(s)
      n = n === null ? k : n === k ? n : NaN
    })
    return n !== null && Number.isInteger(n) && n > 0 ? n : null
  }

  /** Type of a chart data (null: inherit or not valid). */
  const chartData = (b: Block, scope: 'input' | 'output', i: number): DataType | null => {
    const d = (b.chart?.data ?? []).filter((x) => x.scope === scope)[i]
    if (!d || isInherit(d.type)) return null
    const t = parseType(d.type)
    return typeof t === 'string' ? null : t
  }

  const expected = (b: Block, i: number): Sig | null => {
    if (b.kind === 'Chart') {
      const evs = chartEvents(b.chart, 'input')
      if (i === (b.chart?.data ?? []).filter((x) => x.scope === 'input').length && evs.length) return triggerOfEvent(evs[0]) === 'function-call' ? { k: 'fcall' } : null
      return chartData(b, 'input', i)
    }
    if (b.kind === 'DataStoreWrite') {
      const m = storeOf(b)
      return m ? storeSig(m) : null
    }
    if (b.kind === 'Task') return innerIn(b, i)
    if (b.kind === 'Subsystem') {
      const inner = ports(b, 'In')[i]
      if (inner || i !== controlInput(b)) return inner ? innerIn(b, i) : null
      return isAction(b) ? { k: 'action' } : isFcall(b) ? { k: 'fcall' } : null
    }
    const e = expectedInput(b, i)
    if (e === null) return null
    if (e === 'bool') return BOOL
    return LIB[b.kind].params.find((p) => p.key === e)?.shape ? shape(b) : param(b, e)
  }

  function portType(id: string, p: number): Sig | null {
    const key = `${id}:${p}`
    if (out.has(key)) return out.get(key)!
    if (busy.has(key)) {
      looped = true
      return prev.get(key) ?? null // a loop (through a Delay): the previous pass
    }
    busy.add(key)
    const b = byId.get(id)
    let t: Sig | null = null
    if (b) t = blockOut(b, p)
    busy.delete(key)
    out.set(key, t)
    return t
  }

  function blockOut(b: Block, p: number): Sig | null {
    switch (b.kind) {
      case 'From': {
        const g = gotoOf.get(String(b.params.tag))
        return g ? shape(g) : null
      }
      case 'Task':
      case 'Subsystem': {
        const o = ports(b, 'Out')[p]
        const s = o ? innerOut(b, o) : null
        if (!s || !forEachParts(b)) return s
        // For Each: the outputs of the iterations, concatenated
        const n = iterations(b)
        return n && elemOf(s) ? vecOf(elemOf(s)!, n * widthOf(s)) : null
      }
      case 'In':
        return shape(b)
      case 'DataStoreRead': {
        const m = storeOf(b)
        return m ? storeSig(m) : null
      }
      case 'If':
        return { k: 'action' }
      case 'FcnCallGen':
        return { k: 'fcall' }
      case 'Chart':
      {
        const d = chartOutputs(b.chart)[p]
        return d?.scope !== 'event' ? chartData(b, 'output', p) : triggerOfEvent(d) === 'function-call' ? { k: 'fcall' } : BOOL
      }
      case 'EnablePort':
        return opts.enable?.() ?? null
      case 'Mux': {
        // function calls joined for the trigger port of a chart
        if (inputType(b, 0)?.k === 'fcall') return { k: 'fcall' }
        let el: DataType | null = null
        let n = 0
        for (let i = 0; i < nInputs(b); i++) {
          const t = inputType(b, i)
          const e = t && elemOf(t)
          if (!t || !e) return null
          el = el ?? e
          n += widthOf(t)
        }
        return el ? vecOf(el, n) : null
      }
      case 'Demux': {
        const t = inputType(b, 0)
        const e = t && elemOf(t)
        const spec = demuxSpec(b)
        if (!t || !e || typeof spec === 'string') return null
        const w = widthOf(t)
        const widths = 'n' in spec ? Array(spec.n).fill(w / spec.n) : spec.widths
        return Number.isInteger(widths[p]) ? vecOf(e, widths[p]) : null
      }
      case 'Selector': {
        const t = inputType(b, 0)
        const e = t && elemOf(t)
        const idx = selectorIndex(b)
        return t && e && typeof idx !== 'string' ? vecOf(e, idx.length) : null
      }
      case 'BusCreator': {
        const names = busNames(b)
        const fields: { name: string; t: Sig }[] = []
        for (let i = 0; i < names.length; i++) {
          const t = inputType(b, i)
          if (!t || t.k === 'action' || t.k === 'fcall') return null
          fields.push({ name: names[i], t })
        }
        return { k: 'bus', fields }
      }
      case 'BusSelector':
        return busField(inputType(b, 0), busSelected(b)[p] ?? '')
    }
    if (BOOL_KINDS.has(b.kind)) return vecOf(BOOL, width(b))
    if ('type' in b.params || LIB[b.kind].params.some((x) => x.key === 'type')) {
      const t = param(b, 'type')
      return t ? vecOf(t, width(b)) : null
    }
    return null
  }

  /** Why the signal arriving at input i of b is not accepted (null: accepted or not connected). */
  const inputIssue = (b: Block, i: number): string | null => {
    const got = inputType(b, i)
    if (!got) return null
    const label = LIB[b.kind].inputs(b)[i]?.label ?? String(i + 1)
    const want = expected(b, i)
    if (got.k === 'action' && !(want && want.k === 'action')) return `input ${label}: an action signal goes only to the action input of an If action subsystem`
    if (want && want.k === 'action') return got.k === 'action' ? null : `input ${label}: connect an output of an If block`
    const fcallIn = (isFcall(b) && i === controlInput(b)) || (b.kind === 'Chart' && want?.k === 'fcall')
    if (b.kind === 'Mux' && (got.k === 'fcall') !== (inputType(b, 0)?.k === 'fcall')) return `input ${label}: a Mux joins function calls only with function calls`
    if (b.kind === 'Mux' && got.k === 'fcall') return null
    if (got.k === 'fcall' && b.kind === 'Chart' && i === nInputs(b) - 1 && chartEvents(b.chart, 'input').length && want?.k !== 'fcall') return `input ${label}: the input events of the chart are edges: connect a signal (a function call goes to a chart with function-call input events)`
    if (got.k === 'fcall' && !fcallIn && b.kind !== 'Mux') return `input ${label}: a function call goes only to the function() input of a Function-Call Subsystem or to the trigger port of a chart`
    if (want && want.k === 'fcall') return got.k === 'fcall' ? null : `input ${label}: connect the output of a Function-Call Generator or an output event of a Chart`
    if (b.kind === 'Chart' && i === nInputs(b) - 1 && chartEvents(b.chart, 'input').length) return got.k !== 'bus' ? null : `input ${label}: the trigger is a value or a vector, not a bus`
    if (b.kind === 'Chart' && !isData(got)) return `input ${label}: a chart input is a single value, not ${sigLabel(got)}`
    if (isEnabled(b) && i === controlInput(b)) return got.k === 'bus' ? `input ${label}: the enable is a value or a vector, not a bus` : null
    if (isTriggered(b) && i === controlInput(b)) return got.k === 'bus' ? `input ${label}: the trigger is a value or a vector, not a bus` : null
    if (b.kind === 'Subsystem' && partitioned(b, i) && want) {
      if (!elemOf(got) || !elemOf(want)) return `input ${label}: a partitioned input of a For Each Subsystem is a value or a vector, not ${sigLabel(got)}`
      if (!sameType(elemOf(got)!, elemOf(want)!)) return `input ${label} has elements ${typeLabel(elemOf(got)!)} but the In block inside is ${typeLabel(elemOf(want)!)}`
      if (widthOf(got) % widthOf(want) !== 0) return `input ${label} has ${widthOf(got)} elements: it cannot be split in partitions of ${widthOf(want)} (the In block type inside)`
      return iterations(b) === null ? `input ${label}: the partitioned inputs give different numbers of iterations (${widthOf(got) / widthOf(want)} here)` : null
    }
    const exact = isSubOrTask(b) || b.kind === 'DataStoreWrite' || (expectedInput(b, i) && LIB[b.kind].params.find((p) => p.key === expectedInput(b, i))?.shape)
    if (exact) return want && !sameSig(want, got) ? `input ${label} arrives as ${sigLabel(got)} but must be ${sigLabel(want)}` : null
    switch (b.kind) {
      case 'Mux':
      case 'Demux':
      case 'Selector': {
        if (!elemOf(got)) return `input ${label}: a bus cannot go into a ${LIB[b.kind].label} (use Bus Selector)`
        if (b.kind === 'Mux') {
          const first = inputType(b, 0)
          const e0 = first && elemOf(first)
          if (e0 && !sameType(e0, elemOf(got)!)) return `input ${label} is ${typeLabel(elemOf(got)!)} but input 1 is ${typeLabel(e0)}: a vector has one type (use Bus Creator for different types)`
        }
        return null
      }
      case 'BusCreator':
        return null
      case 'BusSelector':
        return got.k === 'bus' ? null : `input: a Bus Selector needs a bus (from a Bus Creator), not ${sigLabel(got)}`
      case 'If':
      case 'IfValue':
        if ((b.kind === 'If' || i < ifInputs(b)) && !isData(got)) return `input ${label}: the conditions use single values, not ${sigLabel(got)} (use Selector or Bus Selector)`
    }
    if (got.k === 'bus') return `input ${label}: a bus cannot go into ${LIB[b.kind].label}: take its elements with Bus Selector`
    const el = elemOf(got)!
    if (want && !isData(want)) return null
    if (want && !sameType(want, el)) {
      // as in Simulink, these blocks convert their inputs: any number type is accepted (bool only for bool)
      if (!converts(b, i) || (want as DataType).k === 'bool' || el.k === 'bool')
        return `input ${label} arrives as ${typeLabel(el)} but must be ${typeLabel(want as DataType)}: add a Change Type before it`
    }
    const w = width(b)
    if (got.k === 'vec' && got.n !== w) return `input ${label} has ${got.n} elements but another input has ${w}: element by element, the sizes must be equal (or 1)`
    return null
  }

  // types of every output; a loop through a Delay can need a second pass (its width comes from the loop)
  for (let pass = 0; pass < 4; pass++) {
    if (pass > 0) children.clear() // the subsystems saw the types of the previous pass
    looped = false
    for (const b of d.blocks) {
      const nOut = LIB[b.kind].outputs(b).length
      for (let p = 0; p < nOut; p++) portType(b.id, p)
    }
    const same = [...out].every(([k, v]) => {
      const w = prev.get(k)
      return (v === null && w == null) || (v !== null && w != null && sameSig(v, w))
    })
    if ((pass === 0 && !looped) || (pass > 0 && same)) break
    prev = out
    out = new Map()
  }
  if (!out.size) out = prev

  for (const b of d.blocks) {
    const def = LIB[b.kind]
    // type parameters must be valid
    for (const p of def.params)
      if (p.kind === 'type' && (!p.showIf || p.showIf(b))) {
        const text = String(b.params[p.key] ?? p.default)
        if (p.shape && isRoot && (b.kind === 'In' || b.kind === 'Out') && inherits(b)) {
          addError(b, 'a port of the root gives the type of the function argument: inherit and Port dimensions -1 are not allowed')
          continue
        }
        if (isInherit(text)) {
          const r = !p.inherit ? 'inherit is not allowed here' : p.shape ? null : inherited(b, p.key)
          if (typeof r === 'string') addError(b, `${p.label}: ${r}`)
          continue
        }
        const t = p.shape ? portSig(text, Number(b.params.dims ?? 1)) : parseType(text)
        if (typeof t === 'string') addError(b, t.startsWith('Port dimensions') ? t : `${p.label}: ${t}`)
        if (t === null || typeof t === 'string') continue
        else if ((p.key === 'step_type' || p.key === 'factor_type') && t.k !== 'fix')
          addError(b, `${p.label}: an integer or fixed point type is needed`)
      }
  }
  // inputs must arrive in the required type
  for (const l of [...d.links, ...vlinks]) {
    const b = byId.get(l.dst.b)
    if (!b) continue
    const issue = inputIssue(b, l.dst.p)
    if (issue) {
      badLinks.add(l.id)
      addError(b, issue)
    }
  }
  // routing blocks: sizes and names
  for (const b of d.blocks) {
    if (b.kind === 'Demux') {
      const spec = demuxSpec(b)
      const t = inputType(b, 0)
      if (typeof spec === 'string') addError(b, spec)
      else if (t && elemOf(t)) {
        const w = widthOf(t)
        if ('n' in spec && w % spec.n !== 0) addError(b, `the input has ${w} elements: they cannot be split in ${spec.n} equal outputs (give the widths, e.g. [${Math.ceil(w / spec.n)} ${w - Math.ceil(w / spec.n)}])`)
        if ('widths' in spec && spec.widths.reduce((a, c) => a + c, 0) !== w) addError(b, `the widths add up to ${spec.widths.reduce((a, c) => a + c, 0)} but the input has ${w} elements`)
      }
    }
    if (b.kind === 'Selector') {
      const idx = selectorIndex(b)
      const t = inputType(b, 0)
      if (typeof idx === 'string') addError(b, idx)
      else if (t && elemOf(t) && idx.some((i) => i > widthOf(t))) addError(b, `index ${Math.max(...idx)} is outside the input (${widthOf(t)} element${widthOf(t) > 1 ? 's' : ''})`)
    }
    if (b.kind === 'BusCreator') {
      const names = busNames(b)
      names.forEach((nm, i) => {
        if (!isIdent(nm)) addError(b, `Element names: "${nm}" must be letters, digits and _`)
        if (names.indexOf(nm) !== i) addError(b, `Element names: "${nm}" appears twice`)
      })
      const given = String(b.params.names ?? '').split(',').filter((x) => x.trim()).length
      if (given > names.length) addError(b, `Element names: ${given} names for ${names.length} inputs`)
    }
    if (b.kind === 'BusSelector') {
      const t = inputType(b, 0)
      if (t && t.k === 'bus') for (const nm of busSelected(b)) if (!busField(t, nm)) addError(b, `Output signals: the bus has no element "${nm}" (it has ${t.fields.map((f) => f.name).join(', ')})`)
      if (busSelected(b)[0] === '?') addError(b, 'Output signals: write the names of the elements to take')
    }
    if (b.kind === 'Out' && !Number.isFinite(Number(String(b.params.init ?? '0').trim()))) addError(b, 'Initial output: a number')
    if (b.kind === 'Integrator' || b.kind === 'Derivative') {
      const k = Number(String(b.params.gain ?? '').trim())
      if (String(b.params.gain ?? '').trim() === '' || !Number.isFinite(k) || k === 0) addError(b, 'Gain value K: a number other than 0')
      const ts = String(b.params.ts ?? '').trim()
      if (!isPort(b, 'ts') && ts !== '' && Number.isFinite(Number(ts)) && !(Number(ts) > 0)) addError(b, 'Sample time: a number greater than 0')
      const t = param(b, 'type')
      if (t?.k === 'bool') addError(b, 'Output type: bool cannot integrate or derive')
      if (b.kind === 'Derivative' && !Number.isFinite(Number(String(b.params.init ?? '').trim()))) addError(b, 'Initial condition: a number')
      if (b.kind === 'Integrator' && b.params.limit === 'on') {
        const lo = Number(b.params.lower)
        const hi = Number(b.params.upper)
        if (Number.isFinite(lo) && Number.isFinite(hi) && lo > hi) addError(b, 'Lower saturation limit is above the upper one')
      }
    }
    if (b.kind === 'Constant') {
      const v = constVector(String(b.params.value ?? ''))
      if (v && (!v.length || v.some((x) => !Number.isFinite(Number(x))))) addError(b, 'Value: a vector of numbers, e.g. [1 2.5 3]')
    }
  }
  // calibrations used by blocks: they must exist, be of the right kind and have exactly the block's type
  const calByName = new Map(cals.map((c) => [c.name, c]))
  for (const b of d.blocks) {
    const def = LIB[b.kind]
    for (const p of def.params) {
      const text = String(b.params[p.key] ?? '').trim()
      if (p.port && isPort(b, p.key)) continue // comes from an input
      if (p.showIf && !p.showIf(b)) continue
      if (p.kind === 'value' && (text === '' || Number.isFinite(Number(text)))) continue
      if (b.kind === 'Constant' && constVector(text)) continue // a vector of numbers (checked above)
      if (p.kind !== 'value' && p.kind !== 'cal') continue
      if (p.kind === 'cal' && text === '') {
        addError(b, `${p.label}: choose a calibration`)
        continue
      }
      const c = calByName.get(text)
      if (!c) {
        addError(b, `${p.label}: no calibration "${text}"`)
        continue
      }
      const kindOk = c.kind === p.calKind || (b.kind === 'Constant' && c.kind === 'array')
      if (p.calKind && !kindOk) {
        addError(b, `${p.label}: "${text}" is ${/^[aeiou]/.test(c.kind) ? 'an' : 'a'} ${c.kind}, a ${p.calKind}${b.kind === 'Constant' ? ' or an array' : ''} is needed`)
        continue
      }
      if (checkCal(c, cals).errors.length) addError(b, `${p.label}: calibration "${text}" has errors (see Calibrations)`)
      const ct = calType(c)
      const sameAs = (label: string, key: string, t: DataType | null) => {
        const want = param(b, key)
        if (t && want && !sameType(t, want)) addError(b, `${label} is ${typeLabel(t)} but ${LIB[b.kind].params.find((x) => x.key === key)?.label} is ${typeLabel(want)}`)
      }
      // Limit converts its bounds to the block type (floor, saturate), as the Simulink Saturation does
      if (p.kind === 'value' && !(b.kind === 'Filter' && p.key === 'factor') && p.key !== 'ts' && b.kind !== 'Limit') sameAs(`calibration "${text}"`, 'type', ct)
      const bt = param(b, 'type')
      if (b.kind === 'Limit' && ct && bt && (ct.k === 'bool') !== (bt.k === 'bool')) addError(b, `calibration "${text}" is ${typeLabel(ct)} but Type is ${typeLabel(bt)}`)
      if (b.kind === 'LUT1D') {
        sameAs(`curve "${text}"`, 'type', ct)
        const ax = calByName.get(c.axis ?? '')
        if (ax) sameAs(`its axis "${ax.name}"`, 'x_type', calType(ax))
      }
      if (b.kind === 'LUT2D') {
        sameAs(`map "${text}"`, 'type', ct)
        const ax = calByName.get(c.xAxis ?? '')
        const ay = calByName.get(c.yAxis ?? '')
        if (ax) sameAs(`its X axis "${ax.name}"`, 'x_type', calType(ax))
        if (ay) sameAs(`its Y axis "${ay.name}"`, 'y_type', calType(ay))
      }
    }
  }
  // Goto/From: a From needs its Goto
  for (const b of d.blocks) {
    const tag = String(b.params.tag ?? '')
    if (b.kind === 'From' && !tag) addError(b, 'Tag: choose the Goto (there is no Goto in this diagram yet)')
    else if (b.kind === 'From' && !gotoOf.has(tag)) addError(b, `no Goto with tag "${tag}" in this diagram`)
    if (b.kind === 'Goto') {
      if (!isIdent(tag)) addError(b, 'Tag: letters, digits and _, not starting with a digit')
      const same = d.blocks.filter((o) => o.kind === 'Goto' && String(o.params.tag) === tag)
      if (same.length > 1) addError(b, `tag "${tag}" is used by ${same.length} Goto blocks: each tag has one Goto`)
    }
  }

  // Data stores: a name declared once on a path, Reads and Writes of a declared store
  for (const b of d.blocks) {
    const nm = storeName(b)
    if (b.kind === 'DataStoreMemory') {
      if (!isIdent(nm)) addError(b, 'Data store name: letters, digits and _, not starting with a digit')
      else if (twice.has(b)) addError(b, opts.stores?.has(nm) ? `data store "${nm}" is already declared in a diagram above` : `data store "${nm}" is declared twice in this diagram`)
      else if (d.blocks.some((o) => o !== b && o.kind === 'DataStoreMemory' && storeName(o) === nm)) addError(b, `data store "${nm}" is declared twice in this diagram`)
    }
    if ((b.kind === 'DataStoreRead' || b.kind === 'DataStoreWrite') && !storeOf(b))
      addError(b, nm ? `no Data Store Memory "${nm}" in this diagram or in one above` : 'Data store name: choose the Data Store Memory')
    if (b.kind === 'Subsystem' && !/^(-?\d+)?$/.test(String(b.params.priority ?? '').trim())) addError(b, 'Priority: empty or an integer')
  }

  // If Value: the expressions must be valid; inputs compared together must have the same type
  for (const b of d.blocks)
    if (b.kind === 'IfValue' || b.kind === 'If') {
      const nu = ifInputs(b)
      blockExprs(String(b.params.ifexpr ?? ''), String(b.params.elseif ?? '')).forEach((text, k) => {
        const label = k ? `Elseif expression ${k}` : 'If expression'
        const e = parseExpr(text, nu)
        if (typeof e === 'string') return addError(b, `${label} "${text}": ${e}`)
        const pairs: [number, number][] = []
        const walk = (x: Expr) => {
          if (x.k === 'and' || x.k === 'or') (walk(x.a), walk(x.b))
          else if (x.k === 'not') walk(x.a)
          else if (x.k === 'rel' && 'u' in x.a && 'u' in x.b) pairs.push([x.a.u, x.b.u])
        }
        walk(e)
        for (const [i, j] of pairs) {
          const [ti, tj] = [inputType(b, i - 1), inputType(b, j - 1)]
          if (ti && tj && isData(ti) && isData(tj) && !sameType(ti, tj)) addError(b, `${label}: u${i} (${typeLabel(ti)}) and u${j} (${typeLabel(tj)}) have different types: add a Change Type before one of them`)
        }
      })
    }

  // If action subsystems
  for (const b of d.blocks) {
    if (b.kind === 'ActionPort' && d.blocks.filter((x) => x.kind === 'ActionPort').length > 1) addError(b, 'one Action Port per subsystem')
    if (b.kind === 'ForEach' && d.blocks.filter((x) => x.kind === 'ForEach').length > 1) addError(b, 'one For Each block per subsystem')
    if (b.kind === 'ForEach' && d.blocks.some((x) => x.kind === 'ActionPort')) addError(b, 'a subsystem cannot be both a For Each and an If Action Subsystem: put one inside the other')
    if (b.kind === 'Subsystem' && forEachParts(b)) {
      if (!forEachParts(b)!.size) addError(b, 'For Each: no partitioned input (Partitioned inputs of the For Each block)')
      for (const o of ports(b, 'Out')) {
        const s = shape(o)
        if (s && !elemOf(s)) addError(b, `output ${o.name}: a For Each Subsystem concatenates values or vectors, not a bus`)
      }
    }
    if (isRoot ? LIB[b.kind].notAtRoot : LIB[b.kind].onlyAtRoot) addError(b, isRoot ? `${LIB[b.kind].label} goes inside a Task` : 'a Task goes only at the root: inside, use a Subsystem')
    const kinds = b.kind === 'Task' ? [...new Set((b.diagram?.blocks ?? []).filter((x) => TASK_NO.has(x.kind)).map((x) => LIB[x.kind].label))] : []
    if (kinds.length) addError(b, `a Task is called by your code: put the ${kinds.join(', ')} block${kinds.length > 1 ? 's' : ''} in a subsystem inside it`)
    if (b.kind === 'Chart') {
      const scalars = cals.filter((c) => c.kind === 'scalar').map((c) => c.name)
      for (const e of checkChart(b.chart ?? { data: [], states: [], trans: [] }, (t) => { const r = parseType(t); return typeof r === 'string' ? r : null }, (n) => scalars.includes(n))) addError(b, e)
    }
    if (b.kind === 'TriggerPort' && d.blocks.filter((x) => x.kind === 'TriggerPort').length > 1) addError(b, 'one Trigger block per subsystem')
    if (b.kind === 'TriggerPort' && d.blocks.some((x) => x.kind === 'EnablePort' || x.kind === 'ActionPort' || x.kind === 'ForEach'))
      addError(b, 'a Triggered or Function-Call Subsystem cannot also be an Enabled, If Action or For Each Subsystem: put one inside the other')
    if (b.kind === 'FcnCallGen') {
      const to = d.links.filter((l) => l.src.b === b.id)
      if (to.length > 1) addError(b, `the output goes to ${to.length} blocks: a Function-Call Generator calls one Function-Call Subsystem or chart`)
    }
    if (b.kind === 'Chart')
      chartOutputs(b.chart).forEach((x, p) => {
        const to = d.links.filter((l) => l.src.b === b.id && l.src.p === p)
        if (x.scope === 'event' && triggerOfEvent(x) === 'function-call' && to.length > 1) addError(b, `event ${x.name} goes to ${to.length} blocks: an output event calls one Function-Call Subsystem or chart`)
      })
    if (b.kind === 'EnablePort' && d.blocks.filter((x) => x.kind === 'EnablePort').length > 1) addError(b, 'one Enable block per subsystem')
    if (b.kind === 'EnablePort' && d.blocks.some((x) => x.kind === 'ActionPort')) addError(b, 'a subsystem cannot be both an Enabled and an If Action Subsystem: put one inside the other')
    if (b.kind === 'EnablePort' && d.blocks.some((x) => x.kind === 'ForEach')) addError(b, 'a For Each Subsystem cannot be an Enabled Subsystem: put one inside the other')
    if (b.kind === 'If')
      LIB.If.outputs(b).forEach((port, p) => {
        const to = d.links.filter((l) => l.src.b === b.id && l.src.p === p)
        if (to.length > 1) addError(b, `output ${port.label} goes to ${to.length} blocks: each output of an If activates one If Action Subsystem`)
      })
    if (b.kind === 'Merge')
      for (let i = 0; i < nInputs(b); i++) {
        const src = driver.get(`${b.id}:${i}`)
        const from = src && byId.get(src.b)
        if (from && !isConditional(from)) addError(b, `input ${i + 1}: a Merge input comes from an output of an Enabled, If Action, Triggered or Function-Call Subsystem`)
      }
  }

  // measured signals: a C name, one per variable (the other diagrams are checked by the C generator)
  const signalErrors = new Map<string, string>()
  const measuredHere = d.blocks.flatMap((b) => measuredOf(b).map(([p, sg]) => ({ b, p, v: sg.name.trim() })))
  for (const { b, p, v } of measuredHere) {
    const m = !v
      ? 'Signal name: type the name of the measured variable'
      : !isIdent(v)
        ? 'Signal name: letters, digits and _, not starting with a digit'
        : measuredHere.some((o) => o.v === v && (o.b !== b || o.p !== p))
          ? `signal "${v}" is measured on another line`
          : null
    if (!m) continue
    signalErrors.set(`${b.id}:${p}`, m)
    addError(b, `output ${p + 1}: ${m}`)
    for (const l of d.links) if (l.src.b === b.id && l.src.p === p) badLinks.add(l.id)
  }

  // parameter limits
  const numOrCal = (b: Block, key: string): number | undefined => {
    if (isPort(b, key)) return undefined
    const text = String(b.params[key] ?? '').trim()
    return Number.isFinite(Number(text)) && text !== '' ? Number(text) : calByName.get(text)?.value
  }
  for (const b of d.blocks) {
    if (b.kind === 'Hysteresis') {
      const on = numOrCal(b, 'on')
      const off = numOrCal(b, 'off')
      if (on !== undefined && off !== undefined && !(off < on)) addError(b, `Off (${off}) must be below On (${on})`)
    }
    if (b.kind === 'RateLimiter')
      for (const k of ['rise', 'fall']) {
        const v = numOrCal(b, k)
        if (v !== undefined && v < 0) addError(b, `${k === 'rise' ? 'Rise' : 'Fall'} must be ≥ 0`)
      }
    if (b.kind === 'Filter') {
      const f = numOrCal(b, 'factor')
      if (f !== undefined && (f < 0 || f > 1)) addError(b, `Factor ${f} must be from 0 to 1`)
    }
    if (b.kind === 'LUT1D' || b.kind === 'LUT2D') {
      const t = param(b, 'type')
      const axes = (b.kind === 'LUT1D' ? ['x_type'] : ['x_type', 'y_type']).map((k) => param(b, k))
      const modes = (b.kind === 'LUT1D' ? ['x_mode'] : ['x_mode', 'y_mode']).map((k) => String(b.params[k] ?? 'linear'))
      if (axes.some((a) => a?.k === 'bool')) addError(b, 'an axis cannot be bool')
      else if (t?.k === 'f32' && axes.some((a) => a && a.k !== 'f32')) addError(b, 'f32 table: X' + (b.kind === 'LUT2D' ? ' and Y' : '') + ' type must be f32 too')
      else if (t?.k === 'fix' && axes.some((a) => a?.k === 'f32')) addError(b, 'f32 axis: the table (output type) must be f32 or bool')
      if (t?.k === 'bool' && modes.includes('linear')) addError(b, 'bool table: the mode cannot be linear (floor, ceil or nearest)')
    }
    if (b.kind === 'Counter') {
      const t = param(b, 'type')
      if (t && !(t.k === 'fix' && t.slope === 1 && t.bias === 0)) addError(b, 'Output type: an integer type (u8 … s32) is needed')
    }
  }
  // every input connected
  for (const b of d.blocks) {
    const ins = LIB[b.kind].inputs(b)
    ins.forEach((port, i) => {
      if (!driver.has(`${b.id}:${i}`)) addError(b, `input ${port.label ?? i + 1} is not connected`)
    })
  }
  // root: In blocks to the inputs of the functions (the fields of <name>_in_t), the outputs of the functions to Out
  // blocks (the fields of <name>_out_t), with lines or through Goto/From; between functions, data stores
  if (isRoot) {
    const rl = rootLinks(d)
    for (const l of d.links) {
      const src = byId.get(l.src.b)
      const dst = byId.get(l.dst.b)
      if (dst?.kind === 'Goto' && src && src.kind !== 'In' && src.kind !== 'Task') addError(dst, 'a Goto at the root takes a root In or an output of a task')
      if (src?.kind === 'From' && dst && dst.kind !== 'Task' && dst.kind !== 'Out') addError(src, 'a From at the root goes to inputs of tasks or to a root Out')
    }
    for (const l of rl) {
      const src = byId.get(l.src.b)
      const dst = byId.get(l.dst.b)
      if (!src || !dst) continue
      if (dst.kind === 'Task' && src.kind !== 'In') addError(dst, `input ${LIB.Task.inputs(dst)[l.dst.p]?.label ?? l.dst.p + 1} comes from another task: share values between tasks with a Data Store`)
      if (dst.kind === 'Out' && src.kind !== 'Task') addError(dst, 'a root Out takes an output of a task')
    }
    for (const b of d.blocks) {
      if (b.kind === 'In' && !rl.some((l) => l.src.b === b.id)) addError(b, 'not connected: connect it to an input of a task, or delete it')
      if (b.kind !== 'Task') continue
      const srcs = rl.filter((l) => l.dst.b === b.id).map((l) => l.src.b)
      if (new Set(srcs).size < srcs.length) addError(b, 'one root In connected to two inputs: each input of the task has its own In')
      LIB.Task.outputs(b).forEach((port, p) => {
        const n = rl.filter((l) => l.src.b === b.id && l.src.p === p && byId.get(l.dst.b)?.kind === 'Out').length
        if (!n) addError(b, `output ${port.label ?? p + 1} is not connected: connect it to a root Out`)
        else if (n > 1) addError(b, `output ${port.label ?? p + 1} goes to more than one root Out: one Out for each output`)
      })
    }
  }
  // port numbers of In and Out blocks unique in their diagram
  for (const kind of ['In', 'Out']) {
    const list = d.blocks.filter((b) => b.kind === kind)
    for (const b of list) {
      const n = list.filter((o) => Number(o.params.port) === Number(b.params.port)).length
      if (n > 1) addError(b, `port number ${b.params.port} is used by ${n} ${kind} blocks`)
    }
  }
  // Variant Subsystems: inside, only In, Out and the choices, joined by name
  const variantBlock = d.blocks.find((x) => x.kind === 'Variant')
  if (variantBlock && !opts.fn) {
    const choices = d.blocks.filter((x) => x.kind === 'Subsystem')
    const ins = new Set(d.blocks.filter((x) => x.kind === 'In').map((x) => x.name))
    const outs = d.blocks.filter((x) => x.kind === 'Out')
    if (d.blocks.filter((x) => x.kind === 'Variant').length > 1) addError(variantBlock, 'one Variant block per subsystem')
    if (!choices.length) addError(variantBlock, 'no choice: put the subsystems of the choices in this Variant Subsystem')
    if (choices.filter((x) => choiceCond(x) === null).length > 1) addError(variantBlock, `more than one choice is ${DEFAULT_CHOICE}`)
    for (const b of d.blocks) {
      if (!['In', 'Out', 'Subsystem', 'Variant', 'Note'].includes(b.kind)) addError(b, 'a Variant Subsystem holds only its In and Out blocks and its choices (subsystems)')
      if (['EnablePort', 'ActionPort', 'TriggerPort', 'ForEach'].includes(b.kind)) addError(variantBlock, `a Variant Subsystem cannot also have ${LIB[b.kind].label}: put it inside a choice`)
    }
    for (const l of d.links) {
      const b = byId.get(l.dst.b)
      if (b) addError(b, 'no lines inside a Variant Subsystem: the choices take the In and give the Out blocks of the same names')
    }
    for (const ch of choices) {
      const e = choiceCond(ch)
      if (typeof e === 'string') addError(ch, `Variant control: ${e}`)
      if (isConditional(ch) || forEachParts(ch) || isVariant(ch)) addError(ch, 'a choice is a plain subsystem (put Enabled, If Action, Triggered, For Each or Variant Subsystems inside it)')
      for (const x of ports(ch, 'In')) if (!ins.has(x.name)) addError(ch, `input ${x.name}: the Variant Subsystem has no In named ${x.name}`)
      const chOuts = ports(ch, 'Out')
      for (const o of outs) {
        const j = chOuts.findIndex((x) => x.name === o.name)
        if (j < 0) addError(ch, `no Out named ${o.name}: each choice gives every output of the Variant Subsystem`)
        else {
          const got = portType(ch.id, j)
          const want = shape(o)
          if (got && want && !sameSig(got, want)) addError(ch, `output ${o.name} is ${sigLabel(got)} but the Out block of the Variant Subsystem is ${sigLabel(want)}`)
        }
      }
      for (const x of chOuts) if (!outs.some((o) => o.name === x.name)) addError(ch, `output ${x.name}: the Variant Subsystem has no Out named ${x.name}`)
    }
  }

  // subsystems: not empty, with at least one Out (a Data Store Write is a result too)
  const writes = (x: Block): boolean => (x.diagram?.blocks ?? []).some((y) => y.kind === 'DataStoreWrite' || writes(y))
  for (const b of d.blocks)
    if (isSubOrTask(b)) {
      const what = b.kind === 'Task' ? 'task' : 'subsystem'
      const inner = b.diagram?.blocks.filter((x) => x.kind !== 'Note') ?? []
      if (!inner.length) addError(b, `empty ${what}`)
      else if (!inner.some((x) => x.kind === 'Out') && !writes(b)) addError(b, `no Out block: the ${what} has no result`)
    }

  // overflow of Multiply results: physical range reachable from the input types vs the output type
  const warnings = new Map<string, string>()
  const rangeOf = (t: DataType | null) => (t && t.k === 'fix' ? typeRange(t) : null)
  for (const b of d.blocks) {
    if (b.kind !== 'Mul') continue
    const outT = param(b, 'type')
    const or = rangeOf(outT)
    if (!or) continue
    let lo: number | null = null
    let hi: number | null = null
    const n = LIB[b.kind].inputs(b).length
    for (let i = 0; i < n; i++) {
      const it = inputType(b, i)
      const r = rangeOf(it && elemOf(it))
      if (!r) {
        lo = null
        break
      }
      if (lo === null || hi === null) [lo, hi] = [r.min, r.max]
      else {
        const c: number[] = [lo * r.min, lo * r.max, hi * r.min, hi * r.max]
        ;[lo, hi] = [Math.min(...c), Math.max(...c)]
      }
    }
    const how = 'product of the input ranges'
    if (lo === null || hi === null) continue
    if (lo < or.min || hi > or.max) {
      const f = (v: number) => String(Number(v.toPrecision(6)))
      warnings.set(
        b.id,
        `the result can reach ${f(lo)} … ${f(hi)} (${how}), outside the output type ${typeLabel(outT!)} (${f(or.min)} … ${f(or.max)}): it will ${b.params.overflow === 'wrap' ? 'wrap' : 'saturate'}`,
      )
    }
  }

  return {
    out,
    warnings,
    errors: new Map([...errors].map(([k, v]) => [k, v.join('\n')])),
    badLinks,
    signalErrors,
    inputOf: inputType,
    expected,
    inputIssue,
    width,
    paramType: param,
    portShape: shape,
    child,
  }
}
