// Simulator: executes the operations of a compiled function with the integer rules of the generated C code
// (BigInt for integers, Math.fround after each f32 operation), so its results are the ones of the C code.

import { type CalVar, type Cond, type CT, type CX, type Delta, elName, type Fn, type Op, type Operand, type Program, type Rnd, type T } from './compile'
import { wrapTo } from './chart_compile'
import { toNumber } from './rational'
import { evalVariant } from './variant'

export type Val = bigint | number // bigint: stored integer; number: f32

const FLT_MAX = 3.4028234663852886e38
const F = Math.fround

/** Division with the rounding of the block (d > 0). nearest: ties away from zero. */
function rdiv(n: bigint, d: bigint, rnd: Rnd): bigint {
  const q = n / d // truncates toward zero, like C
  const r = n % d
  if (r === 0n) return q
  switch (rnd) {
    case 'zero':
      return q
    case 'floor':
      return n < 0n ? q - 1n : q
    case 'ceil':
      return n > 0n ? q + 1n : q
    case 'nearest':
      return n >= 0n ? (n + d / 2n) / d : -((-n + d / 2n) / d)
  }
}

function fit(v: bigint, t: T, ovf: 'saturate' | 'wrap'): bigint {
  if (t.k !== 'int') throw new Error('integer expected')
  if (v >= t.min && v <= t.max) return v
  if (ovf === 'saturate') return v < t.min ? t.min : t.max
  if (t.base === 'bool') return v & 1n
  const bits = Number(t.base.slice(1))
  return t.base[0] === 's' ? BigInt.asIntN(bits, v) : BigInt.asUintN(bits, v)
}

const roundF = (r: number, rnd: Rnd) =>
  rnd === 'floor' ? Math.floor(r) : rnd === 'ceil' ? Math.ceil(r) : rnd === 'zero' ? Math.trunc(r) : Math.sign(r) * Math.floor(Math.abs(r) + 0.5)

/** a rel b, with rel one of < <= > >= == != */
const relation = <V extends bigint | number>(rel: string, a: V, b: V) =>
  rel === '<' ? a < b : rel === '<=' ? a <= b : rel === '>' ? a > b : rel === '>=' ? a >= b : rel === '==' ? a === b : a !== b

const FR = 65536n

const S32_MIN = -2147483648n
const S32_MAX = 2147483647n
const U32_MAX = 4294967295n
/** Result of a 32-bit C operation: saturated (sat), wrapped (unsigned) or, for a signed overflow, an error. */
function fit32(r: bigint, t: CT, sat: boolean, what: string): bigint {
  const [lo, hi] = t === 'u32' ? [0n, U32_MAX] : [S32_MIN, S32_MAX]
  if (r >= lo && r <= hi) return r
  if (sat) return r < lo ? lo : hi
  if (t === 'u32') return BigInt.asUintN(32, r)
  throw new Error(`${what}: signed overflow (int32), undefined in C: enable Saturate on integer overflow or use other types`)
}

/** Binary operation on 32-bit integers, as C. Undefined behavior (division by 0, signed overflow, bad shift) is an error. */
function intBin(o: string, a: bigint, b: bigint, t: CT, sat: boolean): bigint {
  const shift = () => {
    if (b < 0n || b >= 32n) throw new Error(`shift by ${b}, undefined in C (0 … 31)`)
  }
  switch (o) {
    case '+':
      return fit32(a + b, t, sat, `${a} + ${b}`)
    case '-':
      return fit32(a - b, t, sat, `${a} - ${b}`)
    case '*':
      return fit32(a * b, t, sat, `${a} * ${b}`)
    case '/':
      if (b === 0n) throw new Error(`${a} / 0: division by 0`)
      return fit32(a / b, t, sat, `${a} / ${b}`)
    case '%':
      if (b === 0n) throw new Error(`${a} % 0: division by 0`)
      if (t === 's32' && a === S32_MIN && b === -1n) {
        if (sat) return 0n
        throw new Error(`${a} % -1: overflow, undefined in C`)
      }
      return a % b
    case '<<': {
      shift()
      if (t === 'u32') return BigInt.asUintN(32, a << b)
      if (a < 0n) throw new Error(`${a} << ${b}: left shift of a negative number, undefined in C`)
      const r = a << b
      if (r > S32_MAX) throw new Error(`${a} << ${b}: the result does not fit in int32, undefined in C`)
      return r
    }
    case '>>':
      shift()
      return a >> b
    case '&':
      return a & b
    case '|':
      return a | b
    default:
      return a ^ b
  }
}

/** Prelookup: segment search from the previous position, edges saturate, fraction u16 (see the C code). */
function prelookup(ax: bigint[], x: bigint, seg: bigint, mode: string): { i: bigint; f: bigint; seg: bigint } {
  const n = BigInt(ax.length)
  let s = seg > n - 2n ? 0n : seg
  if (x <= ax[0]) return { i: 0n, f: 0n, seg: 0n }
  if (x >= ax[ax.length - 1]) return { i: n - 1n, f: 0n, seg: n - 2n }
  while (x < ax[Number(s)]) s--
  while (x >= ax[Number(s) + 1]) s++
  const lo = ax[Number(s)]
  const span = ax[Number(s) + 1] - lo
  const dx = x - lo
  switch (mode) {
    case 'floor':
      return { i: s, f: 0n, seg: s }
    case 'ceil':
      return { i: dx > 0n ? s + 1n : s, f: 0n, seg: s }
    case 'nearest':
      return { i: 2n * dx >= span ? s + 1n : s, f: 0n, seg: s }
    default:
      return { i: s, f: (dx * FR) / span, seg: s }
  }
}

function interp1(t: bigint[], i: bigint, f: bigint, rnd: Rnd): bigint {
  const k = Number(i)
  if (f === 0n) return t[k]
  return rdiv(t[k] * FR + (t[k + 1] - t[k]) * f, FR, rnd)
}

/** Map: along X, then along Y, each rounded (as Simulink). */
function interp2(t: bigint[], nx: number, ix: bigint, fx: bigint, iy: bigint, fy: bigint, rnd: Rnd): bigint {
  const r = Number(iy) * nx + Number(ix)
  const r0 = fx ? rdiv(t[r] * (FR - fx) + t[r + 1] * fx, FR, rnd) : t[r]
  if (!fy) return r0
  const r1 = fx ? rdiv(t[r + nx] * (FR - fx) + t[r + nx + 1] * fx, FR, rnd) : t[r + nx]
  return rdiv(r0 * (FR - fy) + r1 * fy, FR, rnd)
}

/** f32 prelookup: as the integer one, fraction as a float in [0, 1) (each operation rounded to float). */
function fprelookup(ax: number[], x: number, seg: bigint, mode: string): { i: bigint; f: number; seg: bigint } {
  const n = ax.length
  let s = Number(seg) > n - 2 ? 0 : Number(seg)
  if (!(x > ax[0])) return { i: 0n, f: 0, seg: 0n } // also NaN
  if (x >= ax[n - 1]) return { i: BigInt(n - 1), f: 0, seg: BigInt(n - 2) }
  while (x < ax[s]) s--
  while (x >= ax[s + 1]) s++
  const dx = F(x - ax[s])
  const span = F(ax[s + 1] - ax[s])
  const S = BigInt(s)
  switch (mode) {
    case 'floor':
      return { i: S, f: 0, seg: S }
    case 'ceil':
      return { i: dx > 0 ? S + 1n : S, f: 0, seg: S }
    case 'nearest':
      return { i: F(2 * dx) >= span ? S + 1n : S, f: 0, seg: S }
    default:
      return { i: S, f: F(dx / span), seg: S }
  }
}
/** a + (b - a)·f, each operation rounded to float. */
const flerp = (a: number, b: number, f: number) => F(a + F(F(b - a) * f))

export class Sim {
  readonly fn: Fn
  readonly env = new Map<string, Val>() // every variable: inputs (in->x), locals, states, calibrations
  steps = 0
  private cal = new Map<string, CalVar>()

  private subs = new Map<string, Op[]>()
  private stores: Program['stores']
  private variants: Map<string, number>

  constructor(prog: Program, fn: Fn) {
    this.fn = fn
    this.variants = prog.variants
    this.stores = prog.stores.filter((x) => fn.stores.includes(x.name))
    for (const s of fn.subs) this.subs.set(s.name, s.body)
    for (const c of prog.cals) {
      this.cal.set(c.cal.name, c)
      if (c.cal.kind === 'scalar') this.env.set(c.cal.name, c.t.k === 'f32' ? F(c.cal.value ?? 0) : c.q[0])
      if (c.cal.kind === 'array') (c.cal.values ?? []).forEach((v, k) => this.env.set(`${c.cal.name}[${k}]`, c.t.k === 'f32' ? F(v) : c.q[k]))
    }
    for (const v of fn.inputs) this.env.set('in->' + v.name, v.t.k === 'f32' ? 0 : clampZero(v.t))
    // startup: the variables that <name>_init() does not set take their initial values once
    for (const s of fn.states) if (s.noInit) this.env.set(s.name, this.get(s.init))
    for (const x of this.stores) if (x.noInit) for (let k = 0; k < x.n; k++) this.env.set(elName(x.name, x.n, k), this.get(x.init))
    this.init()
  }

  init() {
    for (const m of this.fn.measures) this.env.set(m.name, m.t.k === 'f32' ? 0 : 0n)
    for (const s of this.fn.states) if (!s.noInit) this.env.set(s.name, this.get(s.init))
    for (const x of this.stores) if (!x.noInit) for (let k = 0; k < x.n; k++) this.env.set(elName(x.name, x.n, k), this.get(x.init))
    for (const c of this.fn.consts) c.values.forEach((v, k) => this.env.set(`${c.name}[${k}]`, this.get(v)))
    const clear = (ops: Op[]) => ops.forEach((o) => (o.op === 'when' ? (clear(o.body), clear(o.els)) : o.op === 'set' || (o.op === 'cset' && !o.decl) ? null : this.env.delete(o.dst)))
    clear(this.fn.ops)
    for (const s of this.fn.subs) clear(s.body)
    this.last = []
    this.lastMeasures = []
    this.steps = 0
  }

  get(a: Operand): Val {
    if ('q' in a) return a.q
    if ('f' in a) return a.f
    const v = this.env.get(a.v)
    if (v === undefined) throw new Error('no value for ' + a.v)
    return v
  }

  /** Outputs and measured signals of the last step (read before the Delay states change, as in the C code). */
  private last: Val[] = []
  private lastMeasures: Val[] = []

  private at = '' // Chart statement or condition being computed (for its errors)

  private run(ops: Op[]) {
    for (const o of ops)
      if (o.op === 'when') {
        this.at = o.note
        if (!this.test(o.cond)) {
          if (o.noDefault && !o.els.length) throw new Error(o.noDefault)
          this.run(o.els)
        }
        else for (let k = 0; k < (o.times ?? 1); k++) this.run(o.body)
      } else if (o.op === 'call') this.run(this.subs.get(o.fn)!)
      else if (o.op === 'cset') {
        this.at = o.note
        this.env.set(o.dst, this.cx(o.e))
      } else this.env.set(o.dst, this.exec(o))
  }

  /** Chart expression, computed as C does; undefined behavior of C stops the simulation. */
  private cx(x: CX): Val {
    switch (x.k) {
      case 'v':
        return this.get(x.a)
      case 'q':
        return x.q
      case 'f':
        return x.f
      case 'q2f':
        return x.b ? F(F(F(Number(this.cx(x.x))) * F(x.s)) + F(x.b)) : F(F(Number(this.cx(x.x))) * F(x.s)) // (float)Q is never -0
      case 'cast': {
        const v = this.cx(x.x)
        if (x.t === 'f32') return typeof v === 'number' ? v : F(Number(v))
        const q = v as bigint
        if (x.t === 'bool') return q !== 0n ? 1n : 0n
        if (!x.sat) return wrapTo(q, x.t)
        const t = { u8: [0n, 255n], s8: [-128n, 127n], u16: [0n, 65535n], s16: [-32768n, 32767n], u32: [0n, U32_MAX], s32: [S32_MIN, S32_MAX] }[x.t]
        return q < t[0] ? t[0] : q > t[1] ? t[1] : q
      }
      case 'un': {
        const v = this.cx(x.x)
        if (x.o === '!') return (typeof v === 'number' ? v === 0 : v === 0n) ? 1n : 0n
        if (x.t === 'f32') return -(v as number)
        const a = v as bigint
        if (x.o === '~') return x.t === 'u32' ? U32_MAX - a : -a - 1n
        return this.guard(() => fit32(-a, x.t, x.sat, `-(${a})`))
      }
      case 'bin': {
        const a = this.cx(x.a)
        const b = this.cx(x.b)
        if (x.t === 'f32') {
          const p = a as number
          const q = b as number
          return F(x.o === '+' ? p + q : x.o === '-' ? p - q : x.o === '*' ? p * q : p / q)
        }
        return this.guard(() => intBin(x.o, a as bigint, b as bigint, x.t, x.sat))
      }
      case 'rel': {
        return relation(x.o, this.cx(x.a), this.cx(x.b)) ? 1n : 0n
      }
      case 'log': {
        const t = (v: Val) => (typeof v === 'number' ? v !== 0 : v !== 0n)
        const a = t(this.cx(x.a))
        if (x.o === '&&' ? !a : a) return a ? 1n : 0n
        return t(this.cx(x.b)) ? 1n : 0n
      }
    }
  }
  private guard(f: () => bigint): bigint {
    try {
      return f()
    } catch (e) {
      throw new Error(`step ${this.steps + 1}, ${this.at}: ${(e as Error).message}`)
    }
  }

  step() {
    // Protected data stores: the step works on copies, written back at its end
    for (const c of this.fn.copies) for (let k = 0; k < c.n; k++) this.env.set(elName(c.local, c.n, k), this.env.get(elName(c.store, c.n, k))!)
    this.run(this.fn.ops)
    this.last = this.fn.outputs.map((o) => this.get(o.src))
    for (const m of this.fn.measures) if (!m.guarded) this.env.set(m.name, this.get(m.src))
    this.lastMeasures = this.fn.measures.map((m) => this.get({ v: m.name }))
    const next = this.fn.updates.map((u) => [u.dst, this.get(u.src)] as const)
    for (const [k, v] of next) this.env.set(k, v)
    for (const c of this.fn.copies) if (c.back) for (let k = 0; k < c.n; k++) this.env.set(elName(c.store, c.n, k), this.env.get(elName(c.local, c.n, k))!)
    this.steps++
  }

  outputs(): Val[] {
    return this.last
  }

  measures(): Val[] {
    return this.lastMeasures
  }

  private table(name: string): bigint[] {
    return this.cal.get(name)!.q
  }
  private ftable(name: string): number[] {
    const c = this.cal.get(name)!.cal
    return (c.kind === 'map' ? (c.table ?? []).flat() : (c.values ?? [])).map((v) => F(v))
  }
  /** Prelookup on an integer or f32 axis. */
  private pre(axis: string, base: string, x: Operand, seg: string, mode: string): { i: bigint; f: bigint | number } {
    const p = base === 'f32' ? fprelookup(this.ftable(axis), this.get(x) as number, this.get({ v: seg }) as bigint, mode) : prelookup(this.table(axis), this.get(x) as bigint, this.get({ v: seg }) as bigint, mode)
    this.env.set(seg, p.seg)
    return p
  }

  private test(c: Cond): boolean {
    switch (c.k) {
      case 'const':
        return c.v
      case 'pp':
        return evalVariant(c.e, this.variants) !== 0
      case 'truth':
        return (this.get(c.x) as bigint) !== 0n
      case 'not':
        return !this.test(c.a)
      case 'and':
        return this.test(c.a) && this.test(c.b)
      case 'or':
        return this.test(c.a) || this.test(c.b)
      case 'cmp': {
        return relation(c.rel, this.get(c.x), this.get(c.y))
      }
      case 'cx': {
        const v = this.cx(c.e)
        return typeof v === 'number' ? v !== 0 : v !== 0n
      }
    }
  }

  private exec(o: Op): Val {
    const g = (a: Operand) => this.get(a)
    const gi = (a: Operand) => g(a) as bigint
    const gf = (a: Operand) => {
      const v = g(a)
      return typeof v === 'number' ? v : F(Number(v))
    }
    switch (o.op) {
      case 'copy':
        return g(o.a)
      case 'lin': {
        let n = o.c
        for (const t of o.terms) n += t.k * gi(t.x)
        return fit(rdiv(n, o.d, o.rnd), o.t, o.ovf)
      }
      case 'mul': {
        const x = gi(o.x)
        const y = gi(o.y)
        return fit(rdiv(o.c1 * x * y + o.c2 * x + o.c3 * y + o.c4, o.d, o.rnd), o.t, o.ovf)
      }
      case 'blend': {
        const [a, b, k] = [gi(o.a), gi(o.b), gi(o.k)]
        const c = o.c
        return fit(rdiv(c[0] * k * b + c[1] * k * a + c[2] * k + c[3] * b + c[4] * a + c[5], o.d, o.rnd), o.t, o.ovf)
      }
      case 'div': {
        let num = o.n1 * gi(o.x) + o.n2 * gi(o.y) + o.n0
        let den = o.m1 * gi(o.y) + o.m0
        if (den === 0n) return o.t.k === 'int' ? (num >= 0n ? o.t.max : o.t.min) : 0n
        if (den < 0n) [num, den] = [-num, -den]
        return fit(rdiv(num, den, o.rnd), o.t, o.ovf)
      }
      case 'abs': {
        const v = o.a * gi(o.x) + o.c
        return fit(rdiv((v < 0n ? -v : v) - o.e, o.d, o.rnd), o.t, o.ovf)
      }
      case 'tobool':
        return o.k * gi(o.x) + o.c !== 0n ? 1n : 0n
      case 'minmax': {
        const xs = o.xs.map(g)
        return xs.reduce((a, b) => (o.max ? (b > a ? b : a) : b < a ? b : a))
      }
      case 'cmpl': {
        return relation(o.rel, o.ka * gi(o.a) + o.c, o.kb * gi(o.b)) ? 1n : 0n
      }
      case 'cmp': {
        return relation(o.rel, g(o.a), g(o.b)) ? 1n : 0n
      }
      case 'limit': {
        const x = g(o.x)
        const lo = g(o.lo)
        const hi = g(o.hi)
        const y = x < lo ? lo : x
        return y > hi ? hi : y // Lower above Upper: Upper wins
      }
      case 'switch':
        return gi(o.c) !== 0n ? g(o.a) : g(o.b)
      case 'logic': {
        const xs = o.xs.map((a) => gi(a) !== 0n)
        const r = o.fn === 'and' ? xs.every(Boolean) : o.fn === 'or' ? xs.some(Boolean) : o.fn === 'xor' ? xs[0] !== xs[1] : !xs[0]
        return r ? 1n : 0n
      }
      case 'lut1': {
        const p = this.pre(o.axis, o.axisBase, o.x, o.seg, o.mode)
        const k = Number(p.i)
        if (o.t.k === 'f32') {
          const t = this.ftable(o.table)
          return p.f === 0 ? t[k] : flerp(t[k], t[k + 1], p.f as number)
        }
        if (o.t.base === 'bool') return this.table(o.table)[k] // never interpolates
        return interp1(this.table(o.table), p.i, p.f as bigint, o.rnd)
      }
      case 'lut2': {
        const px = this.pre(o.xAxis, o.xBase, o.x, o.segX, o.xMode)
        const py = this.pre(o.yAxis, o.yBase, o.y, o.segY, o.yMode)
        const r = Number(py.i) * o.nx + Number(px.i)
        if (o.t.k === 'f32') {
          // along X, then along Y
          const t = this.ftable(o.table)
          const fx = px.f as number
          const fy = py.f as number
          const r0 = fx !== 0 ? flerp(t[r], t[r + 1], fx) : t[r]
          if (fy === 0) return r0
          const r1 = fx !== 0 ? flerp(t[r + o.nx], t[r + o.nx + 1], fx) : t[r + o.nx]
          return flerp(r0, r1, fy)
        }
        if (o.t.base === 'bool') return this.table(o.table)[r] // never interpolates
        return interp2(this.table(o.table), o.nx, px.i, px.f as bigint, py.i, py.f as bigint, o.rnd)
      }
      case 'zc': {
        // state: last sign (0 zero, 1 positive, 2 negative, 3 not yet known) | 4: last event negative to zero | 8: positive to zero
        const s = Number(gi({ v: o.st }))
        const prev = s & 3
        const cur = this.test(o.pos) ? 1 : this.test(o.neg) ? 2 : 0
        let ev = false
        if (prev !== 3 && prev !== cur) {
          const up = prev === 2 || cur === 1
          if (up && o.dir !== 'falling') ev = !(prev === 0 && s & 4)
          if (!up && o.dir !== 'rising') ev = !(prev === 0 && s & 8)
        }
        const keep = ev && cur === 0 ? (prev === 2 ? 4 : 8) : 0
        this.env.set(o.st, BigInt(cur | keep))
        return ev ? 1n : 0n
      }
      case 'hyst': {
        if (g(o.x) >= g(o.on)) this.env.set(o.st, 1n)
        else if (g(o.xo) <= g(o.off)) this.env.set(o.st, 0n)
        return gi({ v: o.st })
      }
      case 'ratelim': {
        const dv = (d: Delta) => ('q' in d ? d.q : rdiv(d.k * gi(d.x) + d.c, d.d, 'nearest'))
        let up = dv(o.rise)
        let dn = dv(o.fall)
        if (up < 0n) up = 0n
        if (dn < 0n) dn = 0n
        const st = gi({ v: o.st })
        let dl = gi(o.x) - st
        if (dl > up) dl = up
        else if (dl < -dn) dl = -dn
        this.env.set(o.st, st + dl)
        return st + dl
      }
      case 'filt': {
        const st = gi({ v: o.st })
        let f = o.fx ? o.fa * gi(o.fx) + o.fb : o.fb
        if (f < 0n) f = 0n // factor clamped to 0 … 1
        else if (f > o.fd) f = o.fd
        const y = fit(st + rdiv(f * (gi(o.x) - st), o.fd, o.rnd), o.t, 'saturate')
        this.env.set(o.st, y)
        return y
      }
      case 'count': {
        const t = o.t as Extract<T, { k: 'int' }>
        let st = gi({ v: o.st })
        if (gi(o.rst) !== 0n) st = 0n
        else if (gi(o.en) !== 0n && st < t.max) st += 1n
        this.env.set(o.st, st)
        return st
      }
      case 'ifv': {
        const k = o.conds.findIndex((c) => this.test(c))
        return g(o.vals[k < 0 ? o.vals.length - 1 : k])
      }
      case 'set':
        return g(o.a)
      case 'when':
      case 'cset':
      case 'call':
        throw new Error(`${o.op} is run by run()`)
      case 'f_from':
        return F(F(F(Number(gi(o.x))) * F(o.s)) + F(o.b))
      case 'f_to': {
        const t = o.t as Extract<T, { k: 'int' }>
        const r = roundF(F(F(gf(o.x) - F(o.b)) / F(o.s)), o.rnd)
        if (Number.isNaN(r)) return 0n
        if (r >= F(Number(t.max))) return t.max
        if (r <= F(Number(t.min))) return t.min
        return BigInt(r)
      }
      case 'f_sum': {
        let acc = 0
        o.terms.forEach((t, i) => {
          const v = gf(t.x)
          acc = i === 0 ? (t.neg ? -v : v) : F(t.neg ? acc - v : acc + v)
        })
        return acc
      }
      case 'f_mul':
        return o.xs.map(gf).reduce((a, b) => F(a * b))
      case 'f_div': {
        const x = gf(o.x)
        const y = gf(o.y)
        return y === 0 ? (x >= 0 ? FLT_MAX : -FLT_MAX) : F(x / y)
      }
      case 'f_abs':
        return Math.abs(gf(o.x))
    }
  }
}

/** Value of an operation whose operands are all constants (no state, no table), as a step computes it. */
export const evalConst = (o: Op): Val => (Object.create(Sim.prototype) as Sim)['exec'](o)

/** 0 if the type contains it, else its minimum (an input before the user sets it). */
function clampZero(t: T): bigint {
  if (t.k !== 'int') return 0n
  return t.min > 0n ? t.min : t.max < 0n ? t.max : 0n
}

/** Physical value of a stored value. */
export function physical(v: Val, t: T): number {
  if (t.k === 'f32') return Number(v)
  return toNumber(t.S) * Number(v) + toNumber(t.B)
}
