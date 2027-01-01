// Random block diagrams for npm test: blockModel() builds a task with a random chain of math, logic, limit, discrete
// and lookup table blocks (with their curve and map calibrations) and of Enabled, Triggered and If Action subsystems
// (with random blocks inside), with random types (integer, fixed point, sometimes f32), rounding and overflow. npm test
// compares its C code with the simulator.
import type { Block, Diagram, Project } from '../src/model/project'
import { Rng } from './chart_fuzz'

const INTS = ['u8', 's8', 'u16', 's16', 'u32', 's32']
const FIXED = ['fix(u16, 1/1024)', 'fix(s16, 1/4)', 'fix(u16, 0.1, -40)', 'fix(s32, 0.001)', 'fix(u8, 1/256)', 'fix(u16, 5/4096)', 'fix(s16, 0.01)', 'fix(u32, 0.01)']
const SMALL = ['u8', 's8', 'u16', 's16', 'fix(u16, 1/1024)', 'fix(s16, 1/4)', 'fix(u16, 0.1, -40)', 'fix(u8, 1/256)'] // types of calibrations
const ROUNDING = ['floor', 'ceil', 'nearest', 'zero']
const OVERFLOW = ['saturate', 'wrap']
const LUT_MODES = ['linear', 'floor', 'ceil', 'nearest']
const RELS = ['==', '!=', '<', '<=', '>', '>=']

/** Slope (as a fraction), bias and stored range of a numeric type (f32: a range of values). */
function info(t: string): { n: number; d: number; bias: number; lo: number; hi: number } {
  if (t === 'f32') return { n: 1, d: 1, bias: 0, lo: -1000, hi: 1000 }
  const m = /^fix\((\w+), ([\d./]+)(?:, (-?\d+))?\)$/.exec(t)
  const base = m ? m[1] : t
  const bits = Number(base.slice(1))
  const signed = base[0] === 's'
  const [n, d] = m ? (m[2].includes('/') ? m[2].split('/').map(Number) : [Math.round(Number(m[2]) * 1000), 1000]) : [1, 1]
  return { n, d, bias: m?.[3] ? Number(m[3]) : 0, lo: signed ? -(2 ** (bits - 1)) : 0, hi: signed ? 2 ** (bits - 1) - 1 : 2 ** bits - 1 }
}
/** Physical value of stored integer q in type t. */
const phys = (t: string, q: number) => {
  const { n, d, bias } = info(t)
  return Number((t === 'f32' ? q / 8 : (q * n) / d + bias).toPrecision(12))
}
/** A stored integer of type t inside [from, to] of its range (0 … 1); small values: the interesting cases are near zero. */
function stored(R: Rng, t: string, from = 0, to = 1): number {
  const { lo, hi } = info(t)
  const span = Math.min(hi - lo, 20000)
  return Math.round(lo + (hi - lo > 20000 ? (hi - lo) / 2 - 10000 : 0) + span * (from + (to - from) * R.random()))
}
const value = (R: Rng, t: string, from = 0, to = 1) => String(phys(t, stored(R, t, from, to)))
/** n increasing physical values of type t (an axis). */
function axis(R: Rng, t: string, n: number): number[] {
  const q = new Set<number>()
  while (q.size < n) q.add(stored(R, t))
  return [...q].sort((a, b) => a - b).map((x) => phys(t, x))
}

interface Sig {
  b: string
  p: number
  t: string // type; 'bool' for a logic signal
}
type Link = Diagram['links'][number]
type Calibration = Project['calibrations'][number]

/** A task with random blocks; inputs and outputs are connected to In and Out blocks of the root. */
export function blockModel(seed: number): Project {
  const R = new Rng(seed * 7919 + 17)
  const f32 = R.random() < 0.25
  const pool = [...INTS, ...FIXED, ...(f32 ? ['f32', 'f32'] : [])]
  const cals: Calibration[] = []
  let id = 0
  const rnd = () => ({ rounding: R.pick(ROUNDING), overflow: R.pick(OVERFLOW) })
  const type = () => R.pick(pool)
  const cal = (c: Record<string, unknown>) => {
    const name = `C${cals.length + 1}`
    cals.push({ id: name, name, unit: '', desc: '', ...c } as unknown as Calibration)
    return name
  }

  /** A diagram: its blocks, lines and signals; fill() adds k random blocks. */
  function diagram(sigs: Sig[], blocks: Block[], depth: number) {
    const links: Link[] = []
    const used = new Set<string>()
    const blk = (kind: string, params: Block['params'], more: Partial<Block> = {}): Block => {
      const b: Block = { id: `b${++id}`, kind, name: `${kind.toLowerCase()}${id}`, x: 0, y: 0, params, ...more }
      blocks.push(b)
      return b
    }
    const wire = (s: Sig, b: Block, p: number) => {
      used.add(`${s.b}:${s.p}`)
      links.push({ id: `l${++id}`, src: { b: s.b, p: s.p }, dst: { b: b.id, p } })
    }
    const out = (b: Block, t: string, p = 0) => sigs.push({ b: b.id, p, t })
    // a signal of the diagram (none of this kind yet: a Constant)
    const pickOr = (ok: (s: Sig) => boolean, t: string): Sig => {
      const l = sigs.filter(ok)
      if (l.length) return R.pick(l)
      out(blk('Constant', { value: t === 'bool' ? String(R.int(0, 1)) : value(R, t), type: t }), t)
      return sigs[sigs.length - 1]
    }
    const num = () => pickOr((s) => s.t !== 'bool', type())
    const bool = () => pickOr((s) => s.t === 'bool', 'bool')

    /** A subsystem with random blocks inside, run by control (the enable, trigger or action input, connected by the caller). */
    const conditional = (control: Block | null): Block => {
      const ins = R.sample(sigs, R.int(1, 2))
      const inner: Block[] = []
      const innerSigs = ins.map((s, i): Sig => {
        const b: Block = { id: `b${++id}`, kind: 'In', name: `in${i + 1}`, x: 0, y: 0, params: { port: i + 1, type: 'inherit', dims: 1 } }
        inner.push(b)
        return { b: b.id, p: 0, t: s.t }
      })
      if (control) inner.push(control)
      const d = diagram(innerSigs, inner, depth + 1)
      d.fill(R.int(2, 5))
      const outs = innerSigs.slice(ins.length).slice(-R.int(1, 2))
      outs.forEach((s, j) => {
        const o: Block = { id: `b${++id}`, kind: 'Out', name: `out${j + 1}`, x: 0, y: 0, params: { port: j + 1, type: 'inherit', dims: 1, disabled: R.pick(['held', 'reset']), init: s.t === 'bool' ? '0' : value(R, s.t, 0.4, 0.6) } }
        inner.push(o)
        d.wire(s, o, 0)
      })
      const sub = blk('Subsystem', {}, { diagram: { blocks: inner, links: d.links } })
      ins.forEach((s, i) => wire(s, sub, i))
      outs.forEach((s, j) => out(sub, s.t, j))
      return sub
    }

    function fill(k: number) {
      for (; k > 0; k--) {
        const kinds = ['Add', 'Add', 'Mul', 'Div', 'Blend', 'Abs', 'MinMax', 'Compare', 'Compare', 'And', 'Or', 'Xor', 'Not', 'Limit', 'Hysteresis', 'RateLimiter', 'Delay', 'Filter', 'Counter', 'Switch', 'Constant', 'Convert', 'LUT1D', 'LUT2D']
        if (depth === 0) kinds.push('Enabled', 'Triggered', 'IfAction')
        const kind = R.pick(kinds)
        let b: Block
        let t = type()
        switch (kind) {
          case 'Add': {
            const signs = R.pick(['++', '+-', '-+', '+++', '+-+'])
            b = blk('Add', { signs, type: t, ...rnd() })
            ;[...signs].forEach((_, i) => wire(num(), b, i))
            break
          }
          case 'Mul':
          case 'Div':
          case 'MinMax':
            b = blk(kind, kind === 'MinMax' ? { op: R.pick(['min', 'max']), inputs: 2, type: t } : { inputs: 2, type: t, ...rnd() })
            wire(num(), b, 0)
            wire(num(), b, 1)
            break
          case 'Blend':
            b = blk('Blend', { type: t, ...rnd() })
            for (let i = 0; i < 3; i++) wire(num(), b, i)
            break
          case 'Abs':
          case 'Convert':
            b = blk(kind, { type: t, ...rnd() })
            wire(num(), b, 0)
            break
          case 'Compare':
            b = blk('Compare', { op: R.pick(RELS) })
            wire(num(), b, 0)
            wire(num(), b, 1)
            t = 'bool'
            break
          case 'And':
          case 'Or':
          case 'Xor':
            b = blk(kind, kind === 'Xor' ? {} : { inputs: 2 })
            wire(bool(), b, 0)
            wire(bool(), b, 1)
            t = 'bool'
            break
          case 'Not':
            b = blk('Not', {})
            wire(bool(), b, 0)
            t = 'bool'
            break
          case 'Limit':
            b = blk('Limit', { type: t, lower: value(R, t, 0.2, 0.45), upper: value(R, t, 0.55, 0.8) })
            wire(num(), b, 0)
            break
          case 'Hysteresis':
            b = blk('Hysteresis', { type: t, off: value(R, t, 0.2, 0.45), on: value(R, t, 0.55, 0.8), init: R.pick(['false', 'true']) })
            wire(num(), b, 0)
            t = 'bool'
            break
          case 'RateLimiter': {
            if (t === 'f32') t = R.pick(FIXED)
            const step = () => String(phys(t, R.int(1, 20)) - phys(t, 0))
            b = blk('RateLimiter', { type: t, rise: step(), fall: step(), init: value(R, t, 0.4, 0.6) })
            wire(num(), b, 0)
            break
          }
          case 'Delay': {
            const u = num() // a Delay keeps the type of its input
            t = u.t
            b = blk('Delay', { type: t, init: value(R, t, 0.4, 0.6) })
            wire(u, b, 0)
            break
          }
          case 'Filter':
            if (t === 'f32') t = R.pick(FIXED)
            b = blk('Filter', { type: t, factor: R.pick(['0.5', '0.25', '0.125', '0.1']), init: value(R, t, 0.4, 0.6), rounding: R.pick(ROUNDING) })
            wire(num(), b, 0)
            break
          case 'Counter':
            t = R.pick(INTS)
            b = blk('Counter', { type: t })
            wire(bool(), b, 0)
            wire(bool(), b, 1)
            break
          case 'Switch':
            b = blk('Switch', { type: t })
            wire(num(), b, 0)
            wire(bool(), b, 1)
            wire(num(), b, 2)
            break
          case 'Constant':
            b = blk('Constant', { value: value(R, t), type: t })
            break
          case 'LUT1D': {
            const [xt, ct] = f32 && R.random() < 0.3 ? ['f32', 'f32'] : [R.pick(SMALL), R.pick(SMALL)] // f32: table and axis
            const n = R.int(2, 6)
            const ax = cal({ kind: 'axis', type: xt, values: axis(R, xt, n) })
            const table = cal({ kind: 'curve', type: ct, axis: ax, values: Array.from({ length: n }, () => phys(ct, stored(R, ct))) })
            t = ct
            b = blk('LUT1D', { table, x_type: xt, type: ct, x_mode: R.pick(LUT_MODES), rounding: R.pick(ROUNDING) })
            wire(num(), b, 0)
            break
          }
          case 'LUT2D': {
            const [xt, yt, ct] = f32 && R.random() < 0.3 ? ['f32', 'f32', 'f32'] : [R.pick(SMALL), R.pick(SMALL), R.pick(SMALL)]
            const [nx, ny] = [R.int(2, 5), R.int(2, 4)]
            const xa = cal({ kind: 'axis', type: xt, values: axis(R, xt, nx) })
            const ya = cal({ kind: 'axis', type: yt, values: axis(R, yt, ny) })
            const table = cal({ kind: 'map', type: ct, xAxis: xa, yAxis: ya, table: Array.from({ length: ny }, () => Array.from({ length: nx }, () => phys(ct, stored(R, ct)))) })
            t = ct
            b = blk('LUT2D', { table, x_type: xt, y_type: yt, type: ct, x_mode: R.pick(LUT_MODES), y_mode: R.pick(LUT_MODES), rounding: R.pick(ROUNDING) })
            wire(num(), b, 0)
            wire(num(), b, 1)
            break
          }
          case 'Enabled': {
            const en: Block = { id: `b${++id}`, kind: 'EnablePort', name: 'enable', x: 0, y: 0, params: { states: R.pick(['held', 'reset']), show_output: 'off' } }
            const c = R.random() < 0.6 ? bool() : num() // picked first: not an output of the subsystem (a loop)
            const sub = conditional(en)
            wire(c, sub, sub.diagram!.blocks.filter((x) => x.kind === 'In').length)
            continue
          }
          case 'Triggered': {
            const tr: Block = { id: `b${++id}`, kind: 'TriggerPort', name: 'trigger', x: 0, y: 0, params: { trigger: R.pick(['rising', 'falling', 'either']) } }
            const c = num()
            const sub = conditional(tr)
            wire(c, sub, sub.diagram!.blocks.filter((x) => x.kind === 'In').length)
            continue
          }
          default: {
            // If with an if and an else action, each running an If Action Subsystem
            const u = num()
            const iff = blk('If', { inputs: 1, ifexpr: `u1 ${R.pick(RELS)} ${value(R, u.t, 0.3, 0.7)}`, elseif: '', else: 'on' })
            wire(u, iff, 0)
            for (let a = 0; a < 2; a++) {
              const ap: Block = { id: `b${++id}`, kind: 'ActionPort', name: 'action', x: 0, y: 0, params: { states: R.pick(['held', 'reset']) } }
              const sub = conditional(ap)
              wire({ b: iff.id, p: a, t: 'action' }, sub, sub.diagram!.blocks.filter((x) => x.kind === 'In').length)
            }
            continue
          }
        }
        out(b, t)
      }
    }
    return { links, used, wire, fill }
  }

  // inputs: numbers of random types, a bool, and sometimes an f32 when the model uses f32
  const rootBlocks: Block[] = []
  const rootLinks: Link[] = []
  const blocks: Block[] = []
  const sigs: Sig[] = []
  const ins = [...Array.from({ length: R.int(2, 4) }, type), 'bool', ...(f32 && R.random() < 0.5 ? ['f32'] : [])]
  ins.forEach((t, i) => {
    const b: Block = { id: `b${++id}`, kind: 'In', name: `u${i + 1}`, x: 0, y: 0, params: { port: i + 1, type: t, dims: 1 } }
    blocks.push(b)
    sigs.push({ b: b.id, p: 0, t })
    rootBlocks.push({ ...b, id: `r${b.id}`, params: { ...b.params } })
    rootLinks.push({ id: `ri${i}`, src: { b: `r${b.id}`, p: 0 }, dst: { b: 'task', p: i } })
  })
  const d = diagram(sigs, blocks, 0)
  d.fill(R.int(6, 14))
  // outputs: the signals nobody reads (the last one at least), up to 6
  const outs = sigs.slice(ins.length).filter((s) => !d.used.has(`${s.b}:${s.p}`)).slice(-6)
  outs.forEach((s, i) => {
    const o: Block = { id: `b${++id}`, kind: 'Out', name: `y${i + 1}`, x: 0, y: 0, params: { port: i + 1, type: 'inherit', dims: -1 } }
    blocks.push(o)
    d.wire(s, o, 0)
    rootBlocks.push({ id: `r${o.id}`, kind: 'Out', name: o.name, x: 0, y: 0, params: { port: i + 1, type: s.t, dims: 1 } })
    rootLinks.push({ id: `ro${i}`, src: { b: 'task', p: i }, dst: { b: `r${o.id}`, p: 0 } })
  })
  const task: Block = { id: 'task', kind: 'Task', name: 'f', x: 0, y: 0, params: { preemption: 0 }, diagram: { blocks, links: d.links } }
  return { format: 'mcu-coder', version: 1, root: { blocks: [task, ...rootBlocks], links: rootLinks }, calibrations: cals, variants: [] }
}
