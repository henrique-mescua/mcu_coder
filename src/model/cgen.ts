// C generator: prints the compiled program as C99.
//
//   <model>.h / <model>.c          one <name>_init() / <name>_step() per task
//   <model>_cal.h / <model>_cal.c  calibrations (stored integers, physical values in comments)
//
// The operations are the ones the simulator executes (see sim.ts): same formulas, same rounding, same overflow.

import { fuse, type Item, localize, markers, render, roll, tokenize } from './loops'
import { base, C_TYPE, type CalVar, type Cond, type CT, cType, type CX, type Delta, type Edge, elName, type Fn, namesIn, type Op, type Operand, type Program, type Rnd, type T, toT } from './compile'
import { INT_INFO, type IntBase, isData, type Sig, typeLabel } from './dtype'
import { toNumber } from './rational'
import { evalConst } from './sim'
import { variantNames } from './variant'

export interface CFile {
  name: string
  text: string
}

// ---- integer arithmetic in 32 bits only (int32_t, uint32_t): a 64-bit type is never used

const I32_MIN = -(1n << 31n)
const I32_MAX = (1n << 31n) - 1n
const U32_MAX = (1n << 32n) - 1n
type Iv = [bigint, bigint]
const absB = (x: bigint) => (x < 0n ? -x : x)
const addIv = (a: Iv, b: Iv): Iv => [a[0] + b[0], a[1] + b[1]]
const negIv = (a: Iv): Iv => [-a[1], -a[0]]
const mulIv = (a: Iv, b: Iv): Iv => {
  const ps = [a[0] * b[0], a[0] * b[1], a[1] * b[0], a[1] * b[1]]
  return [ps.reduce((m, x) => (x < m ? x : m)), ps.reduce((m, x) => (x > m ? x : m))]
}
const magIv = (a: Iv) => (absB(a[0]) > absB(a[1]) ? absB(a[0]) : absB(a[1]))
const fits32 = (a: Iv) => a[0] >= I32_MIN && a[1] <= I32_MAX
const fitsU32 = (a: Iv) => a[0] >= 0n && a[1] <= U32_MAX
const floorDiv = (n: bigint, d: bigint) => (n >= 0n ? n / d : -((-n + d - 1n) / d))
const ceilDiv = (n: bigint, d: bigint) => -floorDiv(-n, d)
/** Range of rnd(n / d) for n in a, whatever the rounding. */
const divIv = (a: Iv, d: bigint): Iv => [floorDiv(a[0], d), ceilDiv(a[1], d)]

/** An operation of the model that has no exact form in 32 bits (reported, no C code). */
class NoFit extends Error {}
/** The operations that have no exact form in 32 bits. */
export class CGenError extends Error {
  readonly errors: string[]
  constructor(errors: string[]) {
    super(errors.join('\n'))
    this.errors = errors
  }
}

const ROUNDED: Record<Rnd, string> = {
  floor: 'rounded toward minus infinity',
  ceil: 'rounded toward plus infinity',
  nearest: 'rounded to the nearest integer, ties away from zero',
  zero: 'rounded toward zero',
}

/** int32_t n / d (d > 0, constant when given), from the truncated quotient and the remainder: no overflow. */
function srcDiv32(name: string, rnd: Rnd, d?: bigint): string {
  const D = d === undefined ? 'd' : `${d}`
  const HH = d === undefined ? '(d - (d / 2))' : `${d - d / 2n}`
  const args = d === undefined ? 'int32_t n, int32_t d' : 'int32_t n'
  const body =
    rnd === 'zero'
      ? `    return n / ${D};`
      : `    int32_t q = n / ${D};\n    int32_t r = n % ${D};\n` +
        (rnd === 'floor'
          ? `    return (r < 0) ? (q - 1) : q;`
          : rnd === 'ceil'
            ? `    return (r > 0) ? (q + 1) : q;`
            : `    return (r >= ${HH}) ? (q + 1) : ((-r >= ${HH}) ? (q - 1) : q);`)
  return `/* n / ${D} ${ROUNDED[rnd]} */\nstatic int32_t ${name}(${args})\n{\n${body}\n}`
}

/** uint32_t n / d (d > 0, constant when given), rounded (floor is zero). */
function srcDivU(name: string, rnd: Rnd, d?: bigint): string {
  const D = d === undefined ? 'd' : `${d}u`
  const HH = d === undefined ? '(d - (d / 2u))' : `${d - d / 2n}u`
  const args = d === undefined ? 'uint32_t n, uint32_t d' : 'uint32_t n'
  const body =
    rnd === 'ceil'
      ? `    return (n / ${D}) + (((n % ${D}) != 0u) ? 1u : 0u);`
      : rnd === 'nearest'
        ? `    return (n / ${D}) + (((n % ${D}) >= ${HH}) ? 1u : 0u);`
        : `    return n / ${D};`
  return `/* n / ${d === undefined ? 'd' : d} ${ROUNDED[rnd === 'floor' ? 'zero' : rnd]} */\nstatic uint32_t ${name}(${args})\n{\n${body}\n}`
}

/** Rounding of n / d with n = a·d + r (a, r int32_t, |r| small): fl / ce are floor / ceil of r / d. */
function roundTail(rnd: Rnd, d: bigint, fl: string, ce: string): string {
  const H = d / 2n
  switch (rnd) {
    case 'floor':
      return `    return a + ${fl}(r);`
    case 'ceil':
      return `    return a + ${ce}(r);`
    case 'zero':
      return `    f = a + ${fl}(r);\n    return (f >= 0) ? f : (a + ${ce}(r));`
    case 'nearest':
      return `    f = a + ${fl}(r);\n    return (f >= 0) ? (a + ${fl}(r + ${H})) : (a + ${ce}(r - ${H}));`
  }
}

/** (p + q) / d rounded, p and q int32_t: p is split as a·d + r first. */
function srcDivS(name: string, rnd: Rnd, d: bigint, fl: string, ce: string): string {
  const f = rnd === 'zero' || rnd === 'nearest' ? '    int32_t f;\n' : ''
  return `/* (p + q) / ${d} ${ROUNDED[rnd]}, without overflow: p = a * ${d} + r first */
static int32_t ${name}(int32_t p, int32_t q)
{
    int32_t a = p / ${d};
    int32_t r = p % ${d};
${f}    if (r < 0) { r += ${d}; a -= 1; }
    r += q;
${roundTail(rnd, d, fl, ce)}
}`
}

/** (±u + q) / d rounded, u uint32_t (the sign in neg), q int32_t: ±u is split as a·d + r first. */
function srcDivX(name: string, rnd: Rnd, d: bigint, fl: string, ce: string): string {
  const f = rnd === 'zero' || rnd === 'nearest' ? '    int32_t f;\n' : ''
  return `/* ((neg ? -u : u) + q) / ${d} ${ROUNDED[rnd]}, without overflow: -u or u = a * ${d} + r first */
static int32_t ${name}(uint32_t u, bool neg, int32_t q)
{
    int32_t a;
    int32_t r;
${f}    uint32_t c = u / ${d}u;
    uint32_t m = u % ${d}u;
    if (!neg) {
        a = (int32_t)c;
        r = (int32_t)m;
    } else {
        r = 0;
        if (m != 0u) {
            uint32_t k = ${d}u - m;
            c += 1u;
            r = (int32_t)k;
        }
        if (c == 0u) {
            a = 0;
        } else {
            uint32_t c1 = c - 1u;
            a = -(int32_t)c1 - 1;
        }
    }
    r += q;
${roundTail(rnd, d, fl, ce)}
}`
}

const SRC_S32 = `/* value of -2^31 .. 2^31 - 1 held modulo 2^32 in a uint32_t -> int32_t (two's complement) */
static int32_t mcu_s32(uint32_t u)
{
    int32_t r;
    if (u <= 2147483647u) {
        r = (int32_t)u;
    } else {
        uint32_t n = ~u;
        r = -(int32_t)n - 1;
    }
    return r;
}`
const SRC_U32 = `/* int32_t -> uint32_t modulo 2^32 (a cast of a value, not of an expression) */
static uint32_t mcu_u32(int32_t v)
{
    return (uint32_t)v;
}`
const SRC_SAR = `/* a >> n rounded toward minus infinity (arithmetic shift), n < 32, on unsigned values */
static int32_t mcu_sar32(int32_t a, uint32_t n)
{
    int32_t r;
    if (a >= 0) {
        uint32_t u = (uint32_t)a >> n;
        r = (int32_t)u;
    } else {
        int32_t na = -(a + 1);
        uint32_t m = (uint32_t)na >> n;
        r = -(int32_t)m - 1;
    }
    return r;
}`
const SRC_UABS = `/* |v| (also of -2^31) */
static uint32_t mcu_uabs32(int32_t v)
{
    return (v < 0) ? (0u - (uint32_t)v) : (uint32_t)v;
}`

/** The integer type base (slope 1, bias 0): its range. */
const intT = (base: IntBase) => toT({ k: 'fix', base, slope: 1, bias: 0 }) as Extract<T, { k: 'int' }>

const INT_LIMITS: Record<IntBase, [string, string]> = {
  u8: ['0', '255'],
  s8: ['-128', '127'],
  u16: ['0', '65535'],
  s16: ['-32768', '32767'],
  u32: ['0', '4294967295'],
  s32: ['(-2147483647 - 1)', '2147483647'],
}

/** The limits of an integer type as literals of that type (with u when unsigned). */
const limits = (base: IntBase): [string, string] => (base.startsWith('u') ? [INT_LIMITS[base][0] + 'u', INT_LIMITS[base][1] + 'u'] : INT_LIMITS[base])

/** Integer literal of a stored value in its type. */
function lit(q: bigint, base: string): string {
  if (base === 'bool') return q ? 'true' : 'false'
  if (base === 's32' && q === -2147483648n) return '(-2147483647 - 1)'
  return base.startsWith('u') ? `${q}u` : `${q}`
}

/** f32 literal that reads back as the same float. */
/** x * s + b in float, the precedence explicit (MISRA C), without * 1 or + 0. */
function affine(x: string, s: number, b: number): string {
  const m = s === 1 ? x : `${x} * ${flit(s)}`
  return b === 0 ? m : `${s === 1 ? m : `(${m})`} + ${flit(b)}`
}

function flit(f: number): string {
  if (f === 3.4028234663852886e38) return 'FLT_MAX'
  if (f === -3.4028234663852886e38) return '(-FLT_MAX)'
  let s = Math.fround(f).toPrecision(9)
  s = s.includes('e') ? s.replace(/0+e/, 'e').replace('.e', '.0e') : s.replace(/0+$/, '').replace(/\.$/, '.0')
  return f < 0 ? `(${s}f)` : `${s}f`
}

/** User text (unit, description) inside a C comment: one line, and no end of comment. */
const safe = (s: string) => s.replace(/[\r\n]+/g, ' ').replace(/\*\//g, '* /')
const comment = (t: T) => (t.k === 'f32' ? 'f32' : t.base === 'bool' ? 'bool' : scaling(t))
/** Initializer of a C variable set only at startup (one value per element). */
const initializer = (els: { t: T; init: Operand }[]) => {
  const vs = els.map((e) => ('q' in e.init ? lit(e.init.q, e.t.k === 'int' ? e.t.base : 'f32') : 'f' in e.init ? flit(e.init.f) : e.init.v))
  return ` = ${vs.length > 1 ? `{ ${vs.join(', ')} }` : vs[0]}`
}

function scaling(t: Extract<T, { k: 'int' }>): string {
  const S = toNumber(t.S)
  const B = toNumber(t.B)
  if (S === 1 && B === 0) return t.base
  return `${typeLabel(t.dt)}: V = ${S} * Q${B ? (B < 0 ? ' - ' + -B : ' + ' + B) : ''}`
}

/** Every operation of a function, also those inside Enabled, If Action and Function-Call Subsystems. */
const allOps = (ops: Op[]): Op[] => ops.flatMap((o) => (o.op === 'when' ? [o, ...allOps(o.body), ...allOps(o.els)] : [o]))

/** C declaration of a value, an array or a struct (bus). */
function declSig(name: string, s: Sig, ind: string): string[] {
  if (isData(s)) {
    const t = toT(s)
    return [`${ind}${cType(t)} ${name}; /* ${comment(t)} */`]
  }
  if (s.k === 'vec') {
    const t = toT(s.el)
    return [`${ind}${cType(t)} ${name}[${s.n}]; /* ${comment(t)} */`]
  }
  if (s.k === 'bus') return [`${ind}struct {`, ...s.fields.flatMap((f) => declSig(f.name, f.t, ind + '    ')), `${ind}} ${name};`]
  return []
}

/** Edge of a trigger signal, as Simulink detects it: no edge at the first call, and a signal that stops at zero and
 *  then goes on in the same direction gives one edge. */
function srcTrig(name: string, dir: Edge): string {
  const up = dir !== 'falling' ? '!((prev == 0u) && ((*zc & 4u) != 0u))' : 'false'
  const dn = dir !== 'rising' ? '!((prev == 0u) && ((*zc & 8u) != 0u))' : 'false'
  return `/* ${dir} edge of a trigger signal; *zc: last sign (0 zero, 1 positive, 2 negative, 3 not known yet),
   4: last edge negative to zero, 8: last edge positive to zero */
static bool ${name}(uint8_t *zc, bool pos, bool neg)
{
    uint8_t prev = (uint8_t)(*zc & 3u);
    uint8_t cur = pos ? 1u : (neg ? 2u : 0u);
    bool ev = false;
    uint8_t keep = 0u;
    if ((prev != 3u) && (prev != cur)) {
        ev = ((prev == 2u) || (cur == 1u)) ? ${up} : ${dn};
        if (ev && (cur == 0u)) {
            keep = (prev == 2u) ? 4u : 8u;
        }
    }
    *zc = (uint8_t)(cur | keep);
    return ev;
}`
}

// ---- preprocessor guards (Variant Subsystems): a static declaration used only under some #if is declared under the
// same condition, so no configuration of the macros leaves it unused
type Guard = string[][] // OR of ANDs of conditions; [[]]: always; []: never
const ALWAYS: Guard = [[]]
const isAlways = (g: Guard) => g.some((c) => !c.length)
const negAtom = (a: string) => (/^!\((.*)\)$/.exec(a)?.[1] ?? `!(${a})`)
function simplify(g: Guard): Guard {
  let cs = [...new Map(g.map((c) => [c.join('\x00'), c])).values()]
  for (let changed = true; changed; ) {
    changed = false
    // a || (a && b) = a; (a && x) || (a && !x) = a
    cs = cs.filter((c) => !cs.some((d) => d !== c && d.length < c.length && d.every((x) => c.includes(x))))
    outer: for (let i = 0; i < cs.length; i++)
      for (let j = i + 1; j < cs.length; j++) {
        const a = cs[i]
        const b = cs[j]
        if (a.length !== b.length) continue
        const da = a.filter((x) => !b.includes(x))
        const db = b.filter((x) => !a.includes(x))
        if (da.length === 1 && db.length === 1 && negAtom(da[0]) === db[0]) {
          cs = [...cs.filter((_, k) => k !== i && k !== j), a.filter((x) => x !== da[0])]
          cs = [...new Map(cs.map((c) => [c.join('\x00'), c])).values()]
          changed = true
          break outer
        }
      }
  }
  return cs
}
const orG = (a: Guard, b: Guard): Guard => simplify([...a, ...b])
const andG = (a: Guard, b: Guard): Guard => simplify(a.flatMap((x) => b.map((y) => [...new Set([...x, ...y])].sort())))
const sameG = (a: Guard, b: Guard) => JSON.stringify(a) === JSON.stringify(b)
/** a, or (a) when it is not a name or a whole parenthesis (with or without !) */
const atomC = (a: string) => {
  if (/^!?\w+$/.test(a)) return a
  const o = a.indexOf('(')
  if (o < 0 || a.slice(0, o).replace('!', '') !== '') return `(${a})`
  let depth = 0
  for (let i = o; i < a.length; i++) {
    depth += a[i] === '(' ? 1 : a[i] === ')' ? -1 : 0
    if (depth === 0) return i === a.length - 1 ? a : `(${a})`
  }
  return `(${a})`
}
const guardC = (g: Guard) => g.map((c) => (g.length > 1 && c.length > 1 ? `(${c.map(atomC).join(' && ')})` : c.map((a) => (c.length > 1 || g.length > 1 ? atomC(a) : a)).join(' && '))).join(' || ')
const guarded = (g: Guard, lines: string[]) => (isAlways(g) || !g.length ? lines : [`#if ${guardC(g)}`, ...lines, '#endif'])
/** Declarations, each under its guard; the ones side by side with the same guard under one #if. */
const guardedList = (list: { g: Guard; line: string }[]): string[] => {
  const out: string[] = []
  for (let i = 0; i < list.length; ) {
    let j = i + 1
    while (j < list.length && sameG(list[j].g, list[i].g)) j++
    out.push(...guarded(list[i].g, list.slice(i, j).map((x) => x.line)))
    i = j
  }
  return out
}

/** Names used in C text (comments left out), each with the #if conditions it is under (and base). */
function usesOf(text: string, base: Guard, out: Map<string, Guard>) {
  const lines = text.replace(/\/\*[\s\S]*?\*\//g, (m) => (m.includes('\n') ? m.replace(/[^\n]+/g, '') : '')).split('\n')
  const stack: { prev: string[]; cur: string | null }[] = []
  const raw = new Map<string, Guard>()
  const last = new Map<string, Guard>() // the guard last added to a name: not added again for each line
  let g = base
  for (const l of lines) {
    const d = /^\s*#\s*(if|elif|else|endif|error)\b\s*(.*)$/.exec(l)
    if (d) {
      if (d[1] === 'if') stack.push({ prev: [], cur: d[2].trim() })
      else if (d[1] === 'elif' || d[1] === 'else') {
        const t = stack[stack.length - 1]
        if (t.cur !== null) t.prev.push(t.cur)
        t.cur = d[1] === 'elif' ? d[2].trim() : null
      } else if (d[1] === 'endif') stack.pop()
      g = andG(base, [stack.flatMap((x) => [...x.prev.map(negAtom), ...(x.cur === null ? [] : [x.cur])])])
      continue
    }
    const ids = l.replace(/"(\\.|[^"\\])*"/g, '').match(/[A-Za-z_]\w*/g)
    if (!ids) continue
    for (const id of ids) {
      if (last.get(id) === g) continue
      last.set(id, g)
      const r = raw.get(id)
      if (!r) raw.set(id, [...g])
      else if (!isAlways(r)) r.push(...g)
    }
  }
  for (const [id, r] of raw) out.set(id, orG(out.get(id) ?? [], r))
}

/** Uses of names in C units (functions, helpers) called by name: the code that is always compiled (main), and each
 *  unit under the conditions of the places that call it (a unit can call another). */
function unitGuards(main: Map<string, Guard>, units: [string, Map<string, Guard>][]): { uses: Map<string, Guard>; unitG: Map<string, Guard> } {
  const unitG = new Map<string, Guard>()
  for (let changed = true; changed; ) {
    changed = false
    for (const [k] of units) {
      let g = main.get(k) ?? []
      for (const [o, rel] of units) if (o !== k && rel.has(k) && unitG.has(o)) g = orG(g, andG(unitG.get(o)!, rel.get(k)!))
      if (!sameG(g, unitG.get(k) ?? [])) (unitG.set(k, g), (changed = true))
    }
  }
  const uses = new Map(main)
  for (const [k, rel] of units) {
    const g = unitG.get(k) ?? []
    for (const [id, r] of rel) uses.set(id, orG(uses.get(id) ?? [], isAlways(g) ? r : andG(g, r)))
  }
  return { uses, unitG }
}

/** The operations whose result nothing reads (a block output not connected) are left out of the C code, as the block
 *  reduction of Embedded Coder; the simulation still runs them (they change no output). */
function dropUnread(fn: Fn): Fn {
  const fixed = new Set([...fn.states, ...fn.measures].map((x) => base(x.name)).concat(fn.stores, fn.copies.map((c) => c.local)))
  let { ops, subs } = fn
  // local variables of a chart (a flag, a temporary): all their writes go when nothing reads them
  const locals = new Set<string>()
  const findLocals = (list: Op[]): void => list.forEach((o) => (o.op === 'when' ? (findLocals(o.body), findLocals(o.els)) : o.op === 'cset' && o.decl && locals.add(o.dst)))
  findLocals([...ops, ...subs.flatMap((s) => s.body)])
  for (;;) {
    const read = new Set<string>()
    namesIn([...ops, ...subs.flatMap((s) => s.body), ...fn.updates, ...fn.outputs, ...fn.measures], (n, written) => written || read.add(base(n)))
    let dropped = false
    const prune = (list: Op[]): Op[] =>
      list.flatMap((o): Op[] => {
        if (o.op === 'when') {
          const body = prune(o.body)
          const els = prune(o.els)
          return body.length || els.length || o.cond.k === 'pp' ? [{ ...o, body, els }] : []
        }
        if (locals.has(o.dst) && !read.has(base(o.dst))) {
          dropped = true
          return []
        }
        if (o.op === 'set' || o.op === 'cset' || o.op === 'call' || !o.dst || fixed.has(base(o.dst)) || read.has(base(o.dst))) return [o]
        dropped = true
        return []
      })
    ops = prune(ops)
    subs = subs.map((s) => ({ ...s, body: prune(s.body) }))
    if (!dropped) return { ...fn, ops, subs }
  }
}

/** The range of the integer a of fn: a value computed once by (Σ k·x + c) / d (Sum, Gain, conversions) from the
 *  ranges of the x (rounded outward), else its type. */
const RANGES = new WeakMap<Fn, Map<string, Iv>>()
function rangeOf(a: Operand, fn: Fn): Iv | null {
  if ('q' in a) return [a.q, a.q]
  const t = 'v' in a ? fn.types.get(a.v) : undefined
  if (!('v' in a) || t?.k !== 'int') return null
  let known = RANGES.get(fn)
  if (!known) {
    known = new Map()
    RANGES.set(fn, known)
  }
  const had = known.get(a.v)
  if (had) return had
  const tIv: Iv = [t.min, t.max]
  known.set(a.v, tIv)
  const w = [...allOps(fn.ops), ...fn.subs.flatMap((s) => allOps(s.body))].filter((o) => o.op !== 'when' && o.dst === a.v)
  const fixed = [...fn.states, ...fn.measures].some((x) => base(x.name) === base(a.v)) || fn.stores.includes(base(a.v))
  const o = w[0]
  if (fixed || w.length !== 1 || o.op !== 'lin' || o.d <= 0n) return tIv
  let n: Iv = [o.c, o.c]
  for (const x of o.terms) {
    const r = rangeOf(x.x, fn)
    if (!r) return tIv
    n = addIv(n, mulIv([x.k, x.k], r))
  }
  let r: Iv = divIv(n, o.d)
  if (r[0] < t.min || r[1] > t.max) r = o.ovf === 'saturate' ? [r[0] < t.min ? t.min : r[0] > t.max ? t.max : r[0], r[1] > t.max ? t.max : r[1] < t.min ? t.min : r[1]] : tIv
  known.set(a.v, r)
  return r
}

/** x rel y for values in the ranges x and y: true or false when the same for all of them, else null. */
function decideIv(x: Iv | null, rel: string, y: Iv | null): boolean | null {
  if (!x || !y || x[1] - x[0] > 1n << 64n || y[1] - y[0] > 1n << 64n) return null
  if (rel === '>' || rel === '>=') return decideIv(y, rel === '>' ? '<' : '<=', x)
  if (rel === '==' || rel === '!=') {
    const eq = x[0] === x[1] && y[0] === y[1] && x[0] === y[0] ? true : x[1] < y[0] || y[1] < x[0] ? false : null
    return eq === null ? null : eq === (rel === '==')
  }
  if (rel === '<') return x[1] < y[0] ? true : x[0] >= y[1] ? false : null
  return x[1] <= y[0] ? true : x[0] > y[1] ? false : null
}

/** Values and conditions known from the operations before them (a value set to a constant, the condition of an if
 *  around them) replace what reads them: an operation with all its operands known becomes its value, and conditions
 *  known are left out of the C code, e.g. the "still active" checks of a chart after actions that send no event (MISRA C
 *  rule 14.3: no invariant condition). Only the inputs and the values the function writes are known, not the shared
 *  data stores. */
function foldKnown(fn: Fn, calTypes: Map<string, T>): Fn {
  type Fact = { eq?: bigint; ne: bigint[]; f?: number } // f: the value of a float
  type Facts = Map<string, Fact>
  const shared = new Set(fn.stores)
  const writesOf = (list: Op[], subW: Map<string, Set<string>>): Set<string> => {
    const w = new Set<string>()
    const walk = (x: unknown, key: string): void => {
      if (typeof x === 'string') {
        if (x && ['dst', 'st', 'seg', 'segX', 'segY'].includes(key)) w.add(x)
        if (key === 'fn') for (const n of subW.get(x) ?? []) w.add(n)
      } else if (Array.isArray(x)) x.forEach((y) => walk(y, key))
      else if (x && typeof x === 'object') for (const [k, y] of Object.entries(x)) if (k !== 'note') walk(y, k)
    }
    walk(list, '')
    return w
  }
  const subW = new Map<string, Set<string>>()
  for (const s of fn.subs) subW.set(s.name, writesOf(s.body, subW))
  const written = writesOf([...fn.ops, ...fn.subs.flatMap((s) => s.body)], subW)
  const knowable = (n: string) => n.startsWith('in->') || (written.has(n) && !shared.has(base(n)))
  const value = (a: Operand, F: Facts): bigint | null => ('q' in a ? a.q : 'v' in a ? (F.get(a.v)?.eq ?? null) : null)
  /** a, or its value when it is known. */
  const known = (a: Operand, F: Facts): Operand => {
    const f = 'v' in a ? F.get(a.v) : undefined
    return f?.eq !== undefined ? { q: f.eq, t: fn.types.get((a as { v: string }).v) } : f?.f !== undefined ? { f: f.f } : a
  }
  const isVar = (x: unknown): x is { v: string } => !!x && typeof x === 'object' && typeof (x as { v?: unknown }).v === 'string' && Object.keys(x).length === 1
  /** x with each operand it reads replaced by m (not inside a chart expression). */
  const mapOperands = <X>(x: X, m: (a: Operand) => Operand): X => {
    if (isVar(x)) return m(x) as X
    if (Array.isArray(x)) return x.map((y) => mapOperands(y, m)) as X
    if (!x || typeof x !== 'object') return x
    return Object.fromEntries(Object.entries(x).map(([k, y]) => [k, k === 'e' || k === 't' ? y : mapOperands(y, m)])) as X
  }
  const hasVar = (x: unknown): boolean => {
    let r = false
    mapOperands(x, (a) => ((r ||= 'v' in a), a))
    return r
  }
  // operations computed from their operands alone (no state, no table)
  const PURE = new Set(['copy', 'lin', 'mul', 'blend', 'div', 'abs', 'tobool', 'minmax', 'cmp', 'cmpl', 'limit', 'logic', 'f_from', 'f_to', 'f_sum', 'f_mul', 'f_div', 'f_abs'])
  const iv = (a: Operand): Iv | null => {
    const t = 'v' in a ? calTypes.get(a.v) : undefined
    return rangeOf(a, fn) ?? (t?.k === 'int' ? [t.min, t.max] : null)
  }
  /** o with the values known in F: an operation whose operands are all known becomes a copy of its value; a selection
   *  (Switch, the value of an If) whose condition is known becomes a copy of the value selected. */
  const reduce = (o: Op, F: Facts): Op => {
    if (o.op === 'when' || o.op === 'cset' || o.op === 'call') return o
    const k = o.op === 'ifv' ? { ...o, conds: o.conds.map((c) => simp(c, F)), vals: o.vals.map((a) => known(a, F)) } : mapOperands(o, (a) => known(a, F))
    const copy = (a: Operand): Op => ({ dst: o.dst, t: o.t, note: o.note, op: 'copy', a }) as Op
    if (k.op === 'switch' && 'q' in k.c) return copy(k.c.q !== 0n ? k.a : k.b)
    if (k.op === 'ifv') {
      const i = k.conds.findIndex((c) => c.k !== 'const' || c.v)
      if (i < 0) return copy(k.vals[k.vals.length - 1])
      if (k.conds[i].k === 'const') return copy(k.vals[i])
    }
    if (k.op === 'hyst') {
      // a limit the input always or never reaches (from their ranges): constants with that result (the input unread)
      const on = decideIv(iv(k.x), '>=', iv(k.on))
      const off = decideIv(iv(k.xo), '<=', iv(k.off))
      return { ...k, ...(on === null ? {} : { x: { q: on ? 1n : 0n }, on: { q: 1n } }), ...(off === null ? {} : { xo: { q: off ? 0n : 1n }, off: { q: 0n } }) }
    }
    if (k.op === 'copy' || !PURE.has(k.op)) return k
    if ((k.op === 'mul' || k.op === 'blend' || k.op === 'lin') && hasVar(k)) {
      // a sum of products: the constant factors in the coefficients, the products of the same values together; of
      // degree 1: a Sum (lin), without the values whose coefficients cancel
      const P: { c: bigint; xs: Operand[] }[] =
        k.op === 'mul'
          ? [{ c: k.c1, xs: [k.x, k.y] }, { c: k.c2, xs: [k.x] }, { c: k.c3, xs: [k.y] }, { c: k.c4, xs: [] }]
          : k.op === 'blend'
            ? [{ c: k.c[0], xs: [k.k, k.b] }, { c: k.c[1], xs: [k.k, k.a] }, { c: k.c[2], xs: [k.k] }, { c: k.c[3], xs: [k.b] }, { c: k.c[4], xs: [k.a] }, { c: k.c[5], xs: [] }]
            : [...k.terms.map((t) => ({ c: t.k, xs: [t.x] })), { c: k.c, xs: [] }]
      const by = new Map<string, { c: bigint; xs: Operand[] }>()
      for (const t of P) {
        const xs = t.xs.filter((x) => 'v' in x)
        const c = t.xs.reduce((c, x) => ('q' in x ? c * x.q : c), t.c)
        const key = xs.map((x) => (x as { v: string }).v).sort().join('*')
        by.set(key, { c: (by.get(key)?.c ?? 0n) + c, xs })
      }
      const live = [...by.values()].filter((t) => t.c && t.xs.length)
      const lin = { dst: o.dst, t: o.t, note: o.note, op: 'lin', terms: live.map((t) => ({ k: t.c, x: t.xs[0] })), c: by.get('')?.c ?? 0n, d: k.d, rnd: k.rnd, ovf: k.ovf } as Op
      if (live.every((t) => t.xs.length === 1) && (k.op !== 'lin' || live.length < k.terms.length)) return live.length ? lin : reduce(lin, F)
    }
    if (k.op === 'cmp' || k.op === 'cmpl') {
      // a comparison whose result is the same for all values in the ranges of its operands: that result
      const lin = (a: Operand, ka: bigint, c: bigint): Iv | null => {
        const r = iv(a)
        return r && [ka * r[ka < 0n ? 1 : 0] + c, ka * r[ka < 0n ? 0 : 1] + c]
      }
      const r = k.op === 'cmp' ? decideIv(iv(k.a), k.rel, iv(k.b)) : decideIv(lin(k.a, k.ka, k.c), k.rel, lin(k.b, k.kb, 0n))
      if (r !== null) return copy({ q: r ? 1n : 0n })
    }
    if (!hasVar(k)) {
      const v = evalConst(k)
      return copy(typeof v === 'number' ? { f: v } : { q: v })
    }
    if (k.op === 'logic' && k.fn !== 'not' && k.xs.some((x) => 'q' in x)) {
      // a known input of And / Or: the result, or left out; of Xor: the other input, or its negation
      const on = (x: Operand) => 'q' in x && x.q !== 0n
      const xs = k.xs.filter((x) => !('q' in x))
      if (k.fn === 'xor') return k.xs.some(on) ? { ...k, fn: 'not', xs } : copy(xs[0])
      if (k.xs.some((x) => 'q' in x && on(x) === (k.fn === 'or'))) return copy({ q: k.fn === 'or' ? 1n : 0n })
      return xs.length === 1 ? copy(xs[0]) : { ...k, xs }
    }
    return k
  }
  const rel = (o: string, a: bigint, b: bigint) => (o === '==' ? a === b : o === '!=' ? a !== b : o === '<' ? a < b : o === '<=' ? a <= b : o === '>' ? a > b : a >= b)
  const Q = (q: bigint, t: CT): CX => ({ k: 'q', q, t })
  const boolish = (x: CX) => x.k === 'rel' || x.k === 'log' || (x.k === 'un' && x.o === '!') || ('t' in x && x.t === 'bool')
  const S32 = (v: boolean) => Q(v ? 1n : 0n, 's32')
  // a condition known as a whole (a comparison already checked): 'cx:' and its text, with the names it reads
  const cxKey = (e: CX) => `cx:${JSON.stringify(e, (k, v) => (k === 'note' ? undefined : typeof v === 'bigint' ? `${v}n` : v))}`
  const namesOfKey = (k: string) => [...k.matchAll(/"v":"([^"]+)"/g)].map((m) => m[1])
  const kill = (F: Facts, names: Set<string>) => {
    for (const k of [...F.keys()]) if (names.has(k) || (k.startsWith('cx:') && namesOfKey(k).some((n) => names.has(n)))) F.delete(k)
  }
  const learnWhole = (e: CX, v: boolean, F: Facts) => {
    const k = cxKey(e)
    if (namesOfKey(k).every(knowable)) F.set(k, { eq: v ? 1n : 0n, ne: [] })
  }
  const range = (t: CT): [bigint, bigint] => (t === 'bool' ? [0n, 1n] : [BigInt(INT_INFO[t as IntBase].min), BigInt(INT_INFO[t as IntBase].max)])
  /** e with the values known replaced (a && b with a known: b). */
  const simpCx = (e: CX, F: Facts): CX => {
    if (e.k === 'rel') {
      const w = F.get(cxKey(e))?.eq
      if (w !== undefined) return S32(w !== 0n)
    }
    switch (e.k) {
      case 'v': {
        const x = value(e.a, F)
        if (x !== null) return Q(x, e.t)
        return e.t === 'bool' && 'v' in e.a && F.get(e.a.v)?.ne.includes(0n) ? Q(1n, 'bool') : e
      }
      case 'cast': {
        const x = simpCx(e.x, F)
        if (x.k === 'q' && e.t !== 'f32') {
          if (e.t === 'bool') return Q(x.q !== 0n ? 1n : 0n, 'bool')
          const r = INT_INFO[e.t as IntBase]
          if (x.q >= BigInt(r.min) && x.q <= BigInt(r.max)) return Q(x.q, e.t)
        }
        return x === e.x ? e : { ...e, x }
      }
      case 'un': {
        const x = simpCx(e.x, F)
        if (e.o === '!' && x.k === 'q') return Q(x.q === 0n ? 1n : 0n, e.t)
        return x === e.x ? e : { ...e, x }
      }
      case 'rel': {
        const a = simpCx(e.a, F)
        const b = simpCx(e.b, F)
        if (a.k === 'q' && b.k === 'q') return S32(rel(e.o, a.q, b.q))
        return a === e.a && b === e.b ? e : { ...e, a, b }
      }
      case 'log': {
        const and = e.o === '&&'
        // the value of x as 0 / 1 (x itself when it is one already)
        const truth = (x: CX): CX | null => (x.k === 'q' ? S32(x.q !== 0n) : boolish(x) ? x : null)
        const a = simpCx(e.a, F)
        if (a.k === 'q') {
          if ((a.q !== 0n) !== and) return S32(!and)
          const b = simpCx(e.b, F)
          return truth(b) ?? { ...e, a, b }
        }
        const F2 = new Map(F)
        learnCx(e.a, and, F2)
        const b = simpCx(e.b, F2)
        if (b.k === 'q') return (b.q !== 0n) !== and ? S32(!and) : (truth(a) ?? { ...e, a, b })
        return a === e.a && b === e.b ? e : { ...e, a, b }
      }
      case 'bin': {
        const a = simpCx(e.a, F)
        const b = simpCx(e.b, F)
        // / and % truncate, as in C (a divisor 0 left to the C code)
        if (a.k === 'q' && b.k === 'q' && ['+', '-', '*', '/', '%'].includes(e.o) && e.t !== 'f32' && !(b.q === 0n && (e.o === '/' || e.o === '%'))) {
          const v = e.o === '+' ? a.q + b.q : e.o === '-' ? a.q - b.q : e.o === '*' ? a.q * b.q : e.o === '/' ? a.q / b.q : a.q % b.q
          const [lo, hi] = range(e.t)
          if (v >= lo && v <= hi) return Q(v, e.t)
        }
        return a === e.a && b === e.b ? e : { ...e, a, b }
      }
      default:
        return e
    }
  }
  const truthOf = (a: Operand, F: Facts): boolean | null => {
    const x = value(a, F)
    if (x !== null) return x !== 0n
    return 'v' in a && F.get(a.v)?.ne.includes(0n) ? true : null
  }
  const K = (v: boolean): Cond => ({ k: 'const', v })
  /** c with the parts known replaced: a constant when all of it is known. */
  const simp = (c: Cond, F: Facts): Cond => {
    switch (c.k) {
      case 'truth': {
        const v = truthOf(c.x, F)
        return v === null ? c : K(v)
      }
      case 'not': {
        const a = simp(c.a, F)
        return a.k === 'const' ? K(!a.v) : a === c.a ? c : { k: 'not', a }
      }
      case 'and':
      case 'or': {
        const stop = c.k === 'or'
        const a = simp(c.a, F)
        if (a.k === 'const') return a.v === stop ? a : simp(c.b, F)
        const F2 = new Map(F)
        learn(c.a, !stop, F2)
        const b = simp(c.b, F2)
        if (b.k === 'const') return b.v === stop ? b : a
        return a === c.a && b === c.b ? c : { k: c.k, a, b }
      }
      case 'cmp': {
        const x = value(c.x, F)
        const y = value(c.y, F)
        if (x !== null && y !== null) return K(rel(c.rel, x, y))
        const [v, q] = 'v' in c.x && y !== null ? [c.x.v, y] : 'v' in c.y && x !== null ? [c.y.v, x] : [null, null]
        if (v !== null && (c.rel === '==' || c.rel === '!=') && F.get(v)?.ne.includes(q!)) return K(c.rel === '!=')
        return c
      }
      case 'cx': {
        const e = simpCx(c.e, F)
        return e.k === 'q' ? K(e.q !== 0n) : e === c.e ? c : { k: 'cx', e }
      }
      default:
        return c
    }
  }
  const setEq = (F: Facts, n: string, q: bigint) => {
    if (knowable(n)) F.set(n, { eq: q, ne: [] })
  }
  const setNe = (F: Facts, n: string, q: bigint) => {
    if (!knowable(n)) return
    const f = F.get(n) ?? { ne: [] }
    if (f.eq === undefined && !f.ne.includes(q)) F.set(n, { ne: [...f.ne, q] })
  }
  const learnEq = (F: Facts, n: string, q: bigint, eq: boolean) => (eq ? setEq(F, n, q) : setNe(F, n, q))
  /** What holds when c is v. */
  const learn = (c: Cond, v: boolean, F: Facts): void => {
    if (c.k === 'truth' && 'v' in c.x) return learnEq(F, c.x.v, 0n, !v)
    if (c.k === 'not') return learn(c.a, !v, F)
    if ((c.k === 'and' && v) || (c.k === 'or' && !v)) {
      learn(c.a, v, F)
      return learn(c.b, v, F)
    }
    if (c.k === 'cmp' && (c.rel === '==' || c.rel === '!=')) {
      const eq = (c.rel === '==') === v
      if ('v' in c.x && 'q' in c.y) learnEq(F, c.x.v, c.y.q, eq)
      else if ('v' in c.y && 'q' in c.x) learnEq(F, c.y.v, c.x.q, eq)
    }
    if (c.k === 'cx') learnCx(c.e, v, F)
  }
  const learnCx = (e: CX, v: boolean, F: Facts): void => {
    if (e.k === 'v' && 'v' in e.a) return learnEq(F, e.a.v, 0n, !v)
    if (e.k === 'un' && e.o === '!') return learnCx(e.x, !v, F)
    if (e.k === 'cast' && e.x.k !== 'f' && (e.t === 'bool' || cxTypeOf(e.x) === 'bool')) return learnCx(e.x, v, F)
    if (e.k === 'log' && (e.o === '&&') === v) {
      learnCx(e.a, v, F)
      return learnCx(e.b, v, F)
    }
    if (e.k === 'rel') learnWhole(e, v, F)
    if (e.k === 'rel' && (e.o === '==' || e.o === '!=')) {
      const eq = (e.o === '==') === v
      const [a, b] = [plainVar(e.a), plainVar(e.b)]
      if (a !== null && e.b.k === 'q') learnEq(F, a, e.b.q, eq)
      else if (b !== null && e.a.k === 'q') learnEq(F, b, e.a.q, eq)
    }
  }
  const cxTypeOf = (x: CX): CT | null => ('t' in x ? x.t : null)
  /** The variable x is, through casts that keep its value. */
  const plainVar = (x: CX): string | null => {
    if (x.k === 'v') return 'v' in x.a ? x.a.v : null
    if (x.k !== 'cast' || x.t === 'f32') return null
    const from = cxTypeOf(x.x)
    if (!from || from === 'f32') return null
    const [a, b] = [range(from), range(x.t)]
    return b[0] <= a[0] && a[1] <= b[1] ? plainVar(x.x) : null
  }
  /** The facts true after one of two paths. */
  const both = (A: Facts, B: Facts): Facts => {
    const r: Facts = new Map()
    for (const [n, a] of A) {
      const b = B.get(n)
      if (!b) continue
      if ((a.eq !== undefined && a.eq === b.eq) || (a.f !== undefined && Object.is(a.f, b.f))) r.set(n, a)
      else {
        const ne = a.ne.filter((q) => b.ne.includes(q) || (b.eq !== undefined && b.eq !== q))
        const ne2 = b.ne.filter((q) => a.eq !== undefined && a.eq !== q && !ne.includes(q))
        if (ne.length + ne2.length) r.set(n, { ne: [...ne, ...ne2] })
      }
    }
    return r
  }
  const walk = (list: Op[], F: Facts): Op[] => {
    const out: Op[] = []
    for (const o of list) {
      if (o.op === 'when') {
        const loop = (o.times ?? 1) > 1
        if (loop) kill(F, writesOf([o], subW))
        const cond = o.cond.k === 'pp' || loop ? o.cond : simp(o.cond, F)
        if (cond.k === 'const' && !loop) {
          out.push(...walk(cond.v ? o.body : o.els, F))
          continue
        }
        const Fb = new Map(F)
        const Fe = new Map(F)
        if (o.cond.k !== 'pp') {
          learn(o.cond, true, Fb)
          learn(o.cond, false, Fe)
        }
        const body = walk(o.body, Fb)
        const els = walk(o.els, Fe)
        const after = both(Fb, Fe)
        F.clear()
        for (const [n, f] of after) F.set(n, f)
        if (loop) kill(F, writesOf([o], subW))
        if (body.length || els.length || o.cond.k === 'pp') out.push({ ...o, cond, body, els })
        continue
      }
      const op: Op = o.op === 'cset' ? { ...o, e: simpCx(o.e, F) } : reduce(o, F)
      kill(F, writesOf([o], subW))
      const q = op.op === 'set' || op.op === 'copy' ? value(op.a, F) : op.op === 'cset' && op.e.k === 'q' ? op.e.q : null
      if (q !== null && op.dst && op.t.k === 'int') setEq(F, op.dst, q)
      if ((op.op === 'set' || op.op === 'copy') && 'f' in op.a && knowable(op.dst)) F.set(op.dst, { ne: [], f: op.a.f })
      out.push(op)
    }
    return out
  }
  const ops = walk(fn.ops, new Map())
  const subs = fn.subs.map((s) => ({ ...s, body: walk(s.body, new Map()) }))
  // the subroutines no longer called (their calls were in a branch that cannot run) are left out
  const called = new Set<string>()
  namesIn(ops, () => {}, (f) => called.add(f))
  for (let i = subs.length - 1; i >= 0; i--) if (called.has(subs[i].name)) namesIn(subs[i].body, () => {}, (f) => called.add(f))
  return { ...fn, ops, subs: subs.filter((s) => called.has(s.name)) }
}

export function generateC(model: Program): CFile[] {
  const prog = { ...model, fns: model.fns.map((f) => dropUnread(foldKnown(f, model.calTypes))) }
  const helperSrc = new Map<string, string>() // division, saturation and wrap helpers used
  const noFit: string[] = [] // operations with no exact 32-bit form
  const luts = new Map<string, string>()
  const opsOf = (f: Fn) => allOps([...f.ops, ...f.subs.flatMap((x) => x.body)])
  const usesFloat = prog.fns.some((f) => opsOf(f).some((o) => o.op.startsWith('f_')) || [...f.types.values()].some((t) => t.k === 'f32'))
  const usesMath = prog.fns.some((f) => opsOf(f).some((o) => o.op === 'f_to' || o.op === 'f_abs'))
  const H = prog.name
  const today = new Date().toISOString().slice(0, 10)
  const banner = (what: string) => `/* ${what}\n * Generated by MCU Coder on ${today} from ${H}.mcu.json. Do not edit: change the model and generate again. */\n`

  // ---- operands and fitting
  const opnd = (a: Operand, t?: T): string => {
    if ('v' in a) return a.v
    if ('f' in a) return flit(a.f)
    const tq = t ?? a.t
    return tq && tq.k === 'int' ? lit(a.q, tq.base) : `${a.q}`
  }
  const sum = (parts: string[]) => (parts.length ? parts.join(' + ').replace(/\+ -/g, '- ') : '0')

  // ---- Chart expressions (see CX): the operators of C; saturated operations call helpers
  const PREC: Record<string, number> = { '||': 1, '&&': 2, '|': 3, '^': 4, '&': 5, '==': 6, '!=': 6, '<': 7, '<=': 7, '>': 7, '>=': 7, '<<': 8, '>>': 8, '+': 9, '-': 9, '*': 10, '/': 10, '%': 10 }
  const cxRange = (t: CT): [bigint, bigint] => (t === 'bool' ? [0n, 1n] : [BigInt(INT_INFO[t as IntBase].min), BigInt(INT_INFO[t as IntBase].max)])
  const cxType = (x: CX): CT => (x.k === 'f' || x.k === 'q2f' ? 'f32' : x.k === 'rel' || x.k === 'log' ? 's32' : x.t)
  const SAT_NAME: Record<string, string> = { '+': 'add', '-': 'sub', '*': 'mul', '/': 'div', '%': 'mod', neg: 'neg' }
  /** Saturated operation on int32_t / uint32_t (null: the plain operator cannot overflow). */
  const satOp = (o: string, t: CT): string | null => {
    const T_ = C_TYPE[t]
    const [MIN, MAX] = t === 'u32' ? ['0u', `${U32_MAX}u`] : [lit(I32_MIN, 's32'), lit(I32_MAX, 's32')]
    const body: Record<string, string> =
      t === 'u32'
        ? {
            '+': `return (a > (${MAX} - b)) ? ${MAX} : (a + b);`,
            '-': 'return (a < b) ? 0u : (a - b);',
            '*': `return ((a != 0u) && (b > (${MAX} / a))) ? ${MAX} : (a * b);`,
          }
        : {
            '+': `int32_t r;
    if ((b > 0) && (a > (${MAX} - b))) {
        r = ${MAX};
    } else if ((b < 0) && (a < (${MIN} - b))) {
        r = ${MIN};
    } else {
        r = a + b;
    }
    return r;`,
            '-': `int32_t r;
    if ((b < 0) && (a > (${MAX} + b))) {
        r = ${MAX};
    } else if ((b > 0) && (a < (${MIN} + b))) {
        r = ${MIN};
    } else {
        r = a - b;
    }
    return r;`,
            '*': `int32_t r;
    if ((a > 0) && ((b > 0) ? (a > (${MAX} / b)) : (b < (${MIN} / a)))) {
        r = (b > 0) ? ${MAX} : ${MIN};
    } else if ((a < 0) && ((b > 0) ? (a < (${MIN} / b)) : ((b != 0) && (b < (${MAX} / a))))) {
        r = (b > 0) ? ${MIN} : ${MAX};
    } else {
        r = a * b;
    }
    return r;`,
            '/': `return ((a == ${MIN}) && (b == -1)) ? ${MAX} : (a / b);`,
            '%': 'return (b == -1) ? 0 : (a % b);',
            neg: `return (a == ${MIN}) ? ${MAX} : -a;`,
          }
    if (!body[o]) return null
    const name = `mcu_sat_${SAT_NAME[o]}_${t}`
    const args = o === 'neg' ? `${T_} a` : `${T_} a, ${T_} b`
    return helper(name, () => `/* ${o === 'neg' ? '-a' : 'a ' + o + ' b'} saturated to ${T_} */
static ${T_} ${name}(${args})
{
    ${body[o]}
}`)
  }
  /** Saturated conversion of an integer to a smaller type. */
  const satCast = (from: CT, to: CT): string => {
    if ((from === 's32' || from === 'u32') && to !== 'bool' && to !== 'f32') return satH(to as IntBase, from === 's32' ? 'i' : 'u')
    const [flo, fhi] = cxRange(from)
    const [tlo, thi] = cxRange(to)
    const name = `mcu_sat_${to}_${from}`
    const lo = flo < tlo ? `(v < ${lit(tlo, from)}) ? ${lit(tlo, to)} : ` : ''
    const hi = fhi > thi ? `(v > ${lit(thi, from)}) ? ${lit(thi, to)} : ` : ''
    return helper(name, () => `/* ${C_TYPE[from]} saturated to ${C_TYPE[to]} */
static ${C_TYPE[to]} ${name}(${C_TYPE[from]} v)
{
    return ${lo}${hi}(${C_TYPE[to]})v;
}`)
  }
  /** The value of a Chart expression of integer constants (+, - and * in its type, no overflow), else null. */
  const fold = (x: CX): bigint | null => {
    if (x.k === 'q') return x.q
    if (x.k === 'cast' && x.t !== 'f32' && x.t !== 'bool' && cxType(x.x) !== 'f32' && cxType(x.x) !== 'bool') {
      const v = fold(x.x)
      const [lo, hi] = cxRange(x.t)
      return v !== null && v >= lo && v <= hi ? v : null
    }
    if (x.k !== 'bin' || !['+', '-', '*'].includes(x.o) || x.t === 'f32') return null
    const a = fold(x.a)
    const b = a === null ? null : fold(x.b)
    if (a === null || b === null) return null
    const v = x.o === '+' ? a + b : x.o === '-' ? a - b : a * b
    const [lo, hi] = cxRange(x.t)
    return v >= lo && v <= hi ? v : null
  }
  /** C text of a Chart expression and its precedence (12: primary, 11: unary or cast). */
  const cxC = (x: CX, fn: Fn): { s: string; p: number; o?: string } => {
    const paren = (r: { s: string; p: number }, p: number) => (r.p < p ? `(${r.s})` : r.s)
    // operands of an operator: parentheses when needed, and where gcc asks for them (-Wparentheses)
    const side = (r: { s: string; p: number; o?: string }, o: string, right: boolean) => {
      const p = PREC[o]
      // an operand that is an operation of another precedence in parentheses (MISRA C: the precedence explicit)
      const mixed = r.o !== undefined && r.o !== o && (PREC[r.o] !== p || ['&', '|', '^', '<<', '>>'].includes(o))
      return r.p < p || (right && r.p === p) || mixed ? `(${r.s})` : r.s
    }
    switch (x.k) {
      case 'v':
        return { s: opnd(x.a), p: 12 }
      case 'q': {
        const s = lit(x.q, x.t)
        return { s, p: s.startsWith('-') ? 11 : 12 }
      }
      case 'f':
        return { s: flit(x.f), p: 12 }
      case 'q2f':
        return { s: affine(`(float)${paren(cxC(x.x, fn), 11)}`, x.s, x.b), p: x.b ? 9 : x.s !== 1 ? 10 : 11, o: x.b ? '+' : x.s !== 1 ? '*' : undefined }
      case 'cast': {
        const r = cxC(x.x, fn)
        const from = cxType(x.x)
        if (x.t === 'f32') return { s: `(float)${paren(r, 11)}`, p: 11 }
        if (from === x.t) return r
        const uns = x.t.startsWith('u')
        // MISRA C: each conversion written; a bool is not a number (no cast of it); an operation goes to the other
        // signedness through mcu_u32 / mcu_s32 (the cast of a value). The operations are 32-bit: no cast widens one.
        if (from === 'bool') return { s: `(${r.s} ? ${uns ? '1u' : '1'} : ${uns ? '0u' : '0'})`, p: 12 }
        if (x.sat) return { s: `${satCast(from, x.t)}(${r.s})`, p: 12 }
        const op = r.p <= 10 || (r.p === 11 && /^[-~]/.test(r.s))
        if (op && uns !== from.startsWith('u')) {
          const v = uns ? `${u32()}(${r.s})` : `${s32()}(${r.s})`
          return (uns ? x.t === 'u32' : x.t === 's32') ? { s: v, p: 12 } : { s: `(${C_TYPE[x.t]})${v}`, p: 11 }
        }
        return { s: `(${C_TYPE[x.t]})${paren(r, 11)}`, p: 11 }
      }
      case 'un': {
        const r = cxC(x.x, fn)
        if (x.o === '-' && x.sat && x.t === 'u32') return { s: '0u', p: 12 } // -a saturated to an unsigned type
        if (x.o === '-' && x.sat) return { s: `${satOp('neg', x.t)}(${r.s})`, p: 12 }
        const s = paren(r, 11)
        return { s: `${x.o}${s.startsWith('-') || s.startsWith('!') ? `(${s})` : s}`, p: 11 }
      }
      case 'bin': {
        const a = cxC(x.a, fn)
        const b = cxC(x.b, fn)
        // constants: the value (MISRA C: no operation of constants cast); 0 - x: -x
        const v = fold(x)
        if (v !== null) {
          const t = lit(v, x.t)
          return { s: t, p: t.startsWith('-') ? 11 : 12 }
        }
        if (x.o === '-' && !x.sat && x.t.startsWith('s') && x.a.k === 'q' && x.a.q === 0n) {
          const nb = paren(b, 11)
          return { s: nb.startsWith('-') ? `-(${nb})` : `-${nb}`, p: 11 }
        }
        // x * 1, x / 1, x + 0, x - 0: x (MISRA C: no operation without effect)
        const unit = (e: CX, q: bigint) => e.k === 'q' && e.q === q
        if ((x.o === '*' && unit(x.a, 1n)) || (x.o === '+' && unit(x.a, 0n))) return b
        if (((x.o === '*' || x.o === '/') && unit(x.b, 1n)) || ((x.o === '+' || x.o === '-') && unit(x.b, 0n))) return a
        const h = x.sat ? satOp(x.o, x.t) : null
        if (h) return { s: `${h}(${a.s}, ${b.s})`, p: 12 }
        // bitwise operations and shifts on unsigned values only (MISRA C): a signed value as its two's complement
        // bits, the result back to int32_t
        if (['&', '|', '^', '<<', '>>'].includes(x.o)) {
          const U = (e: CX, r: { s: string; p: number }): string => {
            if (e.k === 'q' && e.q >= 0n) return `${e.q}u`
            const asU32 = (t: CT, q: { s: string; p: number }) => (t === 'u32' ? paren(q, 11) : `(uint32_t)${paren(q, 11)}`)
            if (e.k === 'cast' && cxType(e.x).startsWith('u')) return asU32(cxType(e.x), cxC(e.x, fn)) // an unsigned value promoted
            return cxType(e).startsWith('u') ? asU32(cxType(e), r) : `${u32()}(${r.s})`
          }
          const shift = x.o === '<<' || x.o === '>>'
          const cnt = shift ? U(x.b, b) : ''
          if (x.t.startsWith('s')) {
            if (x.o === '>>') return { s: `${helper('mcu_sar32', () => SRC_SAR)}(${a.s}, ${cnt})`, p: 12 }
            return { s: `${s32()}(${U(x.a, a)} ${x.o} ${shift ? cnt : U(x.b, b)})`, p: 12 }
          }
          if (shift && !cxType(x.b).startsWith('u')) return { s: `${side(a, x.o, false)} ${x.o} ${cnt}`, p: PREC[x.o], o: x.o }
        }
        return { s: `${side(a, x.o, false)} ${x.o} ${side(b, x.o, true)}`, p: PREC[x.o], o: x.o }
      }
      case 'rel':
      case 'log': {
        const a = cxC(x.a, fn)
        const b = cxC(x.b, fn)
        return { s: `${side(a, x.o, false)} ${x.o} ${side(b, x.o, true)}`, p: PREC[x.o], o: x.o }
      }
    }
  }

  // ---- conditions of If blocks
  const condC = (c: Cond, fn: Fn, top = false): string => {
    switch (c.k) {
      case 'pp':
        return c.c
      case 'cx':
        return top ? cxC(c.e, fn).s : `(${cxC(c.e, fn).s})`
      case 'const':
        return c.v ? 'true' : 'false'
      case 'truth':
        return opnd(c.x)
      case 'not':
        return c.a.k === 'truth' ? `!${opnd(c.a.x)}` : `!(${condC(c.a, fn)})`
      case 'and':
      case 'or':
        return top ? `${condC(c.a, fn)} ${c.k === 'and' ? '&&' : '||'} ${condC(c.b, fn)}` : `(${condC(c.a, fn)} ${c.k === 'and' ? '&&' : '||'} ${condC(c.b, fn)})`
      case 'cmp': {
        const xt = 'v' in c.x ? fn.types.get(c.x.v) : undefined
        const e = `${opnd(c.x)} ${c.rel} ${opnd(c.y, xt)}`
        return top ? e : `(${e})`
      }
    }
  }

  // ---- 32-bit integer arithmetic (see srcDiv32 …): helpers generated on first use
  const helper = (name: string, src: () => string) => {
    if (!helperSrc.has(name)) helperSrc.set(name, src())
    return name
  }
  const s32 = () => helper('mcu_s32', () => SRC_S32)
  const u32 = () => helper('mcu_u32', () => SRC_U32)
  const div32 = (rnd: Rnd, d?: bigint) => {
    const name = `mcu_div32_${rnd}${d === undefined ? '' : '_' + d}`
    return helper(name, () => srcDiv32(name, rnd, d))
  }
  const divU = (rnd: Rnd, d?: bigint) => {
    const r = rnd === 'floor' ? 'zero' : rnd
    const name = `mcu_divu32_${r}${d === undefined ? '' : '_' + d}`
    return helper(name, () => srcDivU(name, r, d))
  }
  const divS = (rnd: Rnd, d: bigint) => {
    const [fl, ce] = [div32('floor', d), div32('ceil', d)]
    return helper(`mcu_divs_${rnd}_${d}`, () => srcDivS(`mcu_divs_${rnd}_${d}`, rnd, d, fl, ce))
  }
  const divX = (rnd: Rnd, d: bigint) => {
    const [fl, ce] = [div32('floor', d), div32('ceil', d)]
    return helper(`mcu_divx_${rnd}_${d}`, () => srcDivX(`mcu_divx_${rnd}_${d}`, rnd, d, fl, ce))
  }
  /** int32_t (from 'i') or uint32_t (from 'u') -> base, saturated; the bounds the source type cannot pass are not tested. */
  const satH = (base: IntBase, from: 'i' | 'u') => {
    const name = `mcu_sat${from === 'i' ? '32' : 'u32'}_${base}`
    return helper(name, () => {
      const [mn, mx] = INT_LIMITS[base] // compared with v
      const [tmn, tmx] = limits(base) // values of the result
      const t = intT(base)
      const W_ = C_TYPE[base]
      const lo = from === 'i' && t.min > I32_MIN ? `(v < ${mn}) ? ${tmn} : ` : ''
      const hiOk = from === 'i' ? t.max < I32_MAX : t.max < U32_MAX
      const hi = hiOk ? `((v > ${from === 'u' ? mx + 'u' : mx}) ? ${tmx} : (${W_})v)` : `(${W_})v`
      return `/* saturate to ${base} */\nstatic ${W_} ${name}(${from === 'i' ? 'int32_t' : 'uint32_t'} v)\n{\n    return ${lo}${hi};\n}`
    })
  }
  /** uint32_t -> base, keeping the low bits (two's complement), without implementation-defined conversions. */
  const wrapH = (base: IntBase) => {
    const name = `mcu_wrapu32_${base}`
    const bits = Number(base.slice(1))
    const W_ = C_TYPE[base]
    const lo = `0x${((1 << bits) - 1).toString(16).toUpperCase()}u`, sg = `0x${(1 << (bits - 1)).toString(16).toUpperCase()}u`
    const body =
      base === 's32'
        ? `    return ${s32()}(v);`
        : base.startsWith('u')
          ? `    return (${W_})v;`
          : `    uint32_t lo = v & ${lo};\n    uint32_t sg = (v & ${sg}) << 1;\n    return (${W_})((int32_t)lo - (int32_t)sg);`
    return helper(name, () => `/* wrap to ${base}: the low ${bits} bits, two's complement */\nstatic ${W_} ${name}(uint32_t v)\n{\n${body}\n}`)
  }
  /** p + q (int32_t) -> base, saturated, also when the sum passes the int32_t range. */
  const addSat = (base: IntBase) => {
    const name = `mcu_addsat32_${base}`
    return helper(name, () => {
      const [mn, mx] = INT_LIMITS[base]
      const W_ = C_TYPE[base]
      const t = intT(base)
      const [tmn, tmx] = limits(base)
      const clamp = (lo: boolean, hi: boolean) => `${lo ? `(s < ${mn}) ? ${tmn} : ` : ''}${hi ? `((s > ${mx}) ? ${tmx} : (${W_})s)` : `(${W_})s`}`
      const body = base.startsWith('u')
        ? `    ${W_} r;
    if ((p >= 0) && (q >= 0)) {
        uint32_t s = (uint32_t)p + (uint32_t)q;
        r = ${t.max < U32_MAX ? `(s > ${mx}u) ? ${tmx} : (${W_})s` : 's'};
    } else if ((p < 0) && (q < 0)) {
        r = 0u;
    } else {
        int32_t s = p + q;
        r = (s < 0) ? 0u : ${t.max < I32_MAX ? `((s > ${mx}) ? ${tmx} : (${W_})s)` : `(${W_})s`};
    }
    return r;`
        : `    ${W_} r;
    if ((q > 0) && (p > (2147483647 - q))) {
        r = ${tmx};
    } else if ((q < 0) && (p < ((-2147483647 - 1) - q))) {
        r = ${tmn};
    } else {
        int32_t s = p + q;
        r = ${clamp(t.min > I32_MIN, t.max < I32_MAX)};
    }
    return r;`
      return `/* p + q saturated to ${base} */\nstatic ${W_} ${name}(int32_t p, int32_t q)\n{\n${body}\n}`
    })
  }

  // ---- integer expressions c0 + Σ c·x·y…: their range, and C text in int32_t (no partial result overflows) or in
  // uint32_t (modulo 2^32: exact when the final value is in 0 .. 2^32 - 1)
  type X = Operand | { raw: string; iv: Iv; u32?: boolean } // raw: C text of a value computed apart (u32: of type uint32_t)
  type Term = { c: bigint; xs: X[] }
  const UNKNOWN: Iv = [-(1n << 80n), 1n << 80n] // a float or a value of unknown type: never fits
  const typeOfX = (a: X, fn: Fn) => ('v' in a ? (fn.types.get(a.v) ?? prog.calTypes.get(a.v)) : undefined)
  const ivOf = (a: X, fn: Fn): Iv => {
    if ('raw' in a) return a.iv
    const r = rangeOf(a, fn)
    if (r) return r
    const t = typeOfX(a, fn)
    return t?.k === 'int' ? [t.min, t.max] : UNKNOWN
  }
  const decide = (a: Operand, rel: string, b: Operand, fn: Fn) => decideIv(ivOf(a, fn), rel, ivOf(b, fn))
  const xText = (a: X, fn: Fn) => ('raw' in a ? a.raw : opnd(a, typeOfX(a, fn)))
  /** x as an int32_t or uint32_t value (a constant: its literal). */
  const to32 = (x: X, fn: Fn, u: boolean) => ('q' in x ? (u ? `${x.q}u` : x.q === I32_MIN ? '(-2147483647 - 1)' : `${x.q}`) : `(${u ? 'uint32_t' : 'int32_t'})${xText(x, fn)}`)
  const scan = (terms: Term[], c0: bigint, fn: Fn): { iv: Iv; ok32: boolean } => {
    let ok32 = true
    let acc: Iv | null = null
    const see = (iv: Iv) => {
      if (!fits32(iv)) ok32 = false
      return iv
    }
    for (const t of terms) {
      if (!t.c) continue
      let iv = see([t.c, t.c])
      for (const x of t.xs) iv = see(mulIv(iv, ivOf(x, fn)))
      acc = see(acc ? addIv(acc, iv) : iv)
    }
    if (c0) acc = see(acc ? addIv(acc, [c0, c0]) : [c0, c0])
    return { iv: acc ?? [0n, 0n], ok32 }
  }
  /** A raw value in uint32_t (u) or int32_t: an expression of the other type through mcu_u32 / mcu_s32 (MISRA C: no
   *  cast of a composite expression to another type). */
  const rawC = (x: { raw: string; u32?: boolean }, u: boolean) => {
    if (u === !!x.u32) return x.raw
    if (atom(x.raw) && !x.raw.startsWith('(')) return `${u ? '(uint32_t)' : '(int32_t)'}${x.raw}`
    return u ? `${u32()}(${x.raw})` : `${s32()}(${x.raw})`
  }
  /** The same sum with the constant factors in the coefficients, the constant terms in c0 and the terms of the same
   *  values together. */
  const norm = (terms: Term[], c0: bigint, fn: Fn): [Term[], bigint] => {
    const by = new Map<string, Term>()
    for (const t of terms) {
      const c = t.xs.reduce((c, x) => ('q' in x ? c * x.q : c), t.c)
      const xs = t.xs.filter((x) => !('q' in x))
      if (!xs.length) c0 += c
      else {
        const key = xs.map((x) => xText(x, fn)).join('*')
        const had = by.get(key)
        by.set(key, { c: (had?.c ?? 0n) + c, xs })
      }
    }
    return [[...by.values()].filter((t) => t.c), c0]
  }
  const sumC = (terms: Term[], c0: bigint, fn: Fn, u: boolean): string => {
    const cast = u ? '(uint32_t)' : '(int32_t)'
    const k = (c: bigint) => (u ? `${c}u` : `${c}`)
    let live: Term[]
    ;[live, c0] = norm(terms, c0, fn)
    const many = live.length + (c0 ? 1 : 0) > 1
    // a product among other terms in parentheses (the precedence explicit), no factor 1
    const parts = live.map((t) => {
      const fs = [...(t.c === 1n || t.c === -1n ? [] : [k(t.c)]), ...t.xs.map((x) => ('raw' in x ? rawC(x, u) : cast + xText(x, fn)))]
      const p = fs.length > 1 && many ? `(${fs.join(' * ')})` : fs.join(' * ')
      return t.c === -1n ? `-${p}` : p
    })
    if (c0) parts.push(k(c0))
    return parts.length ? sum(parts) : k(0n)
  }
  /** a >= b in C, or its value when the same for all values in their ranges. */
  const geC = (a: X, b: X, fn: Fn): string | boolean | null => {
    const [ia, ib] = [ivOf(a, fn), ivOf(b, fn)]
    const k = decideIv(ia, '>=', ib)
    if (k !== null) return k
    const [Au, Bu, Ai, Bi] = [to32(a, fn, true), to32(b, fn, true), to32(a, fn, false), to32(b, fn, false)]
    if (ia[0] >= 0n && ib[0] >= 0n && fitsU32(ia) && fitsU32(ib)) return `${Au} >= ${Bu}`
    if (fits32(ia) && fits32(ib)) return `${Ai} >= ${Bi}`
    if (fitsU32(ia) && fitsU32(ib)) return `${Au} >= ${Bu}`
    if (fitsU32(ia) && fits32(ib)) return `(${Bi} < 0) || (${Au} >= ${Bu})`
    if (fits32(ia) && fitsU32(ib)) return `(${Ai} >= 0) && (${Au} >= ${Bu})`
    return null
  }

  /** if (c) { a } else { b } in a block, or a or b alone when c is known. */
  const ifElse = (c: string | boolean, a: string[], b: string[]): string[] =>
    typeof c === 'boolean' ? (c ? a : b).map((l) => `        ${l}`) : [`        if (${c}) {`, ...a.map((l) => `            ${l}`), `        } else {`, ...b.map((l) => `            ${l}`), `        }`]

  /** How a numerator is computed: int32_t ('i'), uint32_t ('u', value >= 0), or split in two parts p + q, q in int32_t
   *  with margin to spare: p in int32_t ('si'), or p = ±u with u in uint32_t ('sx'). */
  type Num = { k: 'i' | 'u'; t: string; iv: Iv } | { k: 'si'; p: string; q: string; iv: Iv } | { k: 'sx'; u: string; neg: string; q: string; iv: Iv }
  const numC = (terms: Term[], c0: bigint, fn: Fn, margin: bigint, preferU = false): Num | null => {
    let live: Term[]
    ;[live, c0] = norm(terms, c0, fn)
    const s = scan(live, c0, fn)
    // preferU, terms that are all >= 0: in uint32_t (no conversion to a signed type and back)
    const pos = preferU && c0 >= 0n && live.every((t) => t.c > 0n && t.xs.every((x) => ivOf(x, fn)[0] >= 0n))
    if (pos && fitsU32(s.iv)) return { k: 'u', t: sumC(live, c0, fn, true), iv: s.iv }
    if (s.ok32) return { k: 'i', t: sumC(live, c0, fn, false), iv: s.iv }
    if (fitsU32(s.iv)) return { k: 'u', t: sumC(live, c0, fn, true), iv: s.iv }
    if (fits32(s.iv)) return { k: 'i', t: `${s32()}(${sumC(live, c0, fn, true)})`, iv: s.iv }
    const qOk = (ts: Term[]) => {
      const r = scan(ts, c0, fn)
      return r.ok32 && r.iv[0] - margin >= I32_MIN && r.iv[1] + margin <= I32_MAX
    }
    const n = live.length
    for (let size = n; size >= 1; size--)
      for (let mask = 1; mask < 1 << n; mask++) {
        let bits = 0
        for (let i = 0; i < n; i++) if (mask & (1 << i)) bits++
        if (bits !== size) continue
        const P = live.filter((_, i) => mask & (1 << i))
        const Q = live.filter((_, i) => !(mask & (1 << i)))
        if (!qOk(Q)) continue
        const p = scan(P, 0n, fn)
        const q = sumC(Q, c0, fn, false)
        if (p.ok32) return { k: 'si', p: sumC(P, 0n, fn, false), q, iv: s.iv }
        if (fitsU32(p.iv)) return { k: 'sx', u: sumC(P, 0n, fn, true), neg: 'false', q, iv: s.iv }
        if (fitsU32(negIv(p.iv))) return { k: 'sx', u: sumC(P.map((t) => ({ ...t, c: -t.c })), 0n, fn, true), neg: 'true', q, iv: s.iv }
      }
    // c·k·b - c·k·a = c·k·(b - a) with k >= 0: magnitude in uint32_t, sign from b >= a
    for (let i = 0; i < n; i++)
      for (let j = 0; j < n; j++) {
        const [ti, tj] = [live[i], live[j]]
        if (i === j || ti.xs.length !== 2 || tj.xs.length !== 2 || ti.c !== -tj.c) continue
        for (const ki of [0, 1])
          for (const kj of [0, 1]) {
            const k = ti.xs[ki]
            if (xText(k, fn) !== xText(tj.xs[kj], fn) || ivOf(k, fn)[0] < 0n) continue
            const [b, a] = [ti.xs[1 - ki], tj.xs[1 - kj]]
            const dIv = addIv(ivOf(b, fn), negIv(ivOf(a, fn)))
            if (magIv(dIv) > U32_MAX || absB(ti.c) * ivOf(k, fn)[1] * magIv(dIv) > U32_MAX) continue
            const ge = geC(b, a, fn)
            const Q = live.filter((_, x) => x !== i && x !== j)
            if (typeof ge !== 'string' || !qOk(Q)) continue
            const [B, A] = [xText(b, fn), xText(a, fn)]
            const c = absB(ti.c) === 1n ? '' : `${absB(ti.c)}u * `
            const u = `${c}(uint32_t)${xText(k, fn)} * ((${ge}) ? ((uint32_t)${B} - (uint32_t)${A}) : ((uint32_t)${A} - (uint32_t)${B}))`
            return { k: 'sx', u, neg: ti.c > 0n ? `!(${ge})` : `(${ge})`, q: sumC(Q, c0, fn, false), iv: s.iv }
          }
      }
    return null
  }
  /** rnd(n / d) in int32_t or uint32_t. */
  const quotC = (n: Num, d: bigint, rnd: Rnd): { k: 'i' | 'u'; t: string; iv: Iv } => {
    const iv = divIv(n.iv, d)
    if (n.k === 'si' || n.k === 'sx') {
      if (d === 1n || !fits32(iv)) throw new NoFit()
      return { k: 'i', t: n.k === 'si' ? `${divS(rnd, d)}(${n.p}, ${n.q})` : `${divX(rnd, d)}(${n.u}, ${n.neg}, ${n.q})`, iv }
    }
    return d === 1n ? n : { k: n.k, t: `${n.k === 'i' ? div32(rnd, d) : divU(rnd, d)}(${n.t})`, iv }
  }
  /** A value (int32_t or uint32_t, in range iv) in type t: a cast when iv is inside t, else saturated or wrapped. */
  /** A name or a call (no parentheses needed around it). */
  const atom = (e: string) => {
    if (e.startsWith('(')) return closes(e, 0)
    const m = /^[A-Za-z_][\w.>-]*/.exec(e)
    if (!m) return false
    if (m[0].length === e.length) return !e.includes('-') || /^[\w]+->[\w.]+$/.test(e)
    return e[m[0].length] === '(' && closes(e, m[0].length)
  }
  /** The parenthesis at i closes at the end of e. */
  const closes = (e: string, i: number) => {
    let depth = 0
    for (let j = i; j < e.length; j++) {
      if (e[j] === '(') depth++
      else if (e[j] === ')' && --depth === 0) return j === e.length - 1
    }
    return false
  }
  const fitC = (r: { k: 'i' | 'u'; t: string; iv: Iv }, t: T, ovf: string): string => {
    if (t.k !== 'int') throw new Error('integer expected')
    // a value of the other signedness through a helper: no cast of an expression to another kind of type
    const asU = r.k === 'u' ? r.t : `${u32()}(${r.t})`
    if (t.base === 'bool') return ovf === 'wrap' ? `(((${asU}) & 1u) != 0u)` : `((${r.t}) > ${r.k === 'u' ? '0u' : '0'})`
    if (r.iv[0] >= t.min && r.iv[1] <= t.max) {
      const same = (r.k === 'u') === t.base.startsWith('u')
      if (same && (t.base === 'u32' || t.base === 's32')) return r.t // already of that type
      const bare = /^\((?:u?int32_t)\)(.+)$/.exec(r.t)?.[1] // a value converted to the 32-bit type only
      if (same && bare && atom(bare)) return `(${cType(t)})${bare}`
      return same ? `(${cType(t)})${atom(r.t) ? r.t : `(${r.t})`}` : r.k === 'u' ? `(${cType(t)})${s32()}(${r.t})` : `(${cType(t)})${u32()}(${r.t})`
    }
    if (ovf === 'wrap') return `${wrapH(t.base)}(${asU})`
    return `${satH(t.base, r.k)}(${r.t})`
  }
  /** ±(x·m + c0) / d rounded (of the signed value), then in base, saturated or wrapped; x, m, c0 >= 0, d > 0 (constant,
   *  or the argument d), the sign in neg; m·(d - 1) + c0 fits uint32_t: x = a·d + x % d, and only m·(x % d) + c0 is
   *  divided. */
  const mulDivH = (rnd: Rnd, d: bigint | undefined, c0: bigint, base: IntBase, ovf: string, signed: boolean) => {
    if (!signed && rnd === 'zero') rnd = 'floor' // the same on values >= 0: one helper
    const name = `mcu_muldiv${signed ? 's' : ''}_${base}_${rnd}_${d ?? 'v'}${c0 ? '_' + c0 : ''}${ovf === 'wrap' ? '_wrap' : ''}`
    return helper(name, () => {
      const W_ = C_TYPE[base]
      const t = intT(base)
      const wrap = ovf === 'wrap'
      const D = d === undefined ? 'd' : `${d}u`
      const args = `uint32_t x, uint32_t m${d === undefined ? ', uint32_t d' : ''}${signed ? ', bool neg' : ''}`
      // the magnitude is rounded up when: (r: remainder of the division)
      const up =
        d === 1n
          ? null
          : rnd === 'nearest'
            ? `(r >= (${D} - (${D} / 2u)))`
            : rnd === 'ceil'
              ? signed ? '(!neg && (r != 0u))' : '(r != 0u)'
              : rnd === 'floor' && signed
                ? '(neg && (r != 0u))'
                : null
      const [tmn, tmx] = limits(base)
      const posOut = wrap ? `${wrapH(base)}(q)` : `(over || (q > ${t.max}u)) ? ${tmx} : (${W_})q`
      // -q: from q - 1 (q - 1 < 2^31), so that no value is out of the range of int32_t
      const negOut = wrap
        ? `${wrapH(base)}(0u - q)`
        : base.startsWith('u')
          ? '0u'
          : `(over || (q > ${-t.min}u)) ? ${tmn} : ((q == 0u) ? 0 : (${W_})(-(int32_t)q1 - 1))`
      const ret = signed
        ? `    ${W_} v;\n${!wrap && !base.startsWith('u') ? '    uint32_t q1 = q - 1u; /* used when q != 0 */\n' : ''}    if (neg) {\n        v = ${negOut};\n    } else {\n        v = ${posOut};\n    }\n    return v;`
        : `    return ${posOut};`
      const what = `${signed ? '+-' : ''}(x * m${c0 ? ' + ' + c0 : ''})${d === 1n ? '' : ` / ${d ?? 'd'} ${ROUNDED[rnd]}`}, ${wrap ? 'wrapped' : 'saturated'} to ${base}`
      const head_ =
        d === 1n
          ? `    uint32_t a = x;\n    uint32_t lo = ${c0}u;\n`
          : `    uint32_t a = x / ${D};\n    uint32_t s = (m * (x % ${D}))${c0 ? ` + ${c0}u` : ''};\n    uint32_t lo = s / ${D};\n    uint32_t r = s % ${D};\n` +
            (up ? `    if (${up}) { lo += 1u; }\n` : '    (void)r;\n')
      const body = `${head_}    bool over = (m != 0u) && (a > ((0xFFFFFFFFu - lo) / m));
    uint32_t q = (m * a) + lo;
${wrap ? '    (void)over;\n' : ''}${ret}`
      return `/* ${what} */\nstatic ${W_} ${name}(${args})\n{\n${body}\n}`
    })
  }
  /** |x| in uint32_t and the C test of x < 0 (null: x >= 0), for x whose range fits int32_t or uint32_t. */
  const isU32 = (x: X, fn: Fn) => {
    if ('raw' in x) return !!x.u32
    const t = typeOfX(x, fn)
    return t?.k === 'int' && t.base === 'u32'
  }
  const magC = (x: X, fn: Fn): [string, string | null] | null => {
    const iv = ivOf(x, fn)
    if (iv[0] >= 0n && iv[1] <= U32_MAX) return [isU32(x, fn) ? xText(x, fn) : `(uint32_t)${xText(x, fn)}`, null]
    if (!fits32(iv)) return null
    if (iv[1] <= 0n) return [`(0u - (uint32_t)${xText(x, fn)})`, 'true']
    return [`${helper('mcu_uabs32', () => SRC_UABS)}((int32_t)${xText(x, fn)})`, `((int32_t)${xText(x, fn)} < 0)`]
  }
  /** The sign test of a product: c < 0 and the tests of its factors. */
  const signC = (c: bigint, tests: (string | null)[]): string | null => {
    const ts = tests.filter((x): x is string => x !== null)
    const e = ts.length === 0 ? null : ts.length === 1 ? ts[0] : ts.slice(1).reduce((a, b) => `(${a} != ${b})`, ts[0])
    if (c > 0n) return e
    return e === null ? 'true' : `!${e}`
  }
  /** A single product c·x·y (+ c0 >= 0 when it is never negative) divided by a small d: magnitudes in uint32_t (see mulDivH). */
  const productC = (terms: Term[], c0: bigint, d: bigint, rnd: Rnd, t: T, ovf: string, fn: Fn): string | null => {
    const live = terms.filter((x) => x.c)
    if (live.length !== 1 || t.k !== 'int' || t.base === 'bool') return null
    const { c, xs } = live[0]
    if (xs.length < 1 || xs.length > 2) return null
    const bi = xs.length === 2 && magIv(ivOf(xs[1], fn)) > magIv(ivOf(xs[0], fn)) ? 1 : 0
    const X = magC(xs[bi], fn)
    const Y = xs.length === 2 ? magC(xs[1 - bi], fn) : (['1u', null] as [string, null])
    if (!X || !Y) return null
    const mMax = absB(c) * (xs.length === 2 ? magIv(ivOf(xs[1 - bi], fn)) : 1n)
    if (mMax > U32_MAX) return null
    const neg = signC(c, [X[1], Y[1]])
    if (neg !== null ? c0 !== 0n : c0 < 0n || c0 > U32_MAX) return null
    const m = xs.length === 2 ? (absB(c) === 1n ? Y[0] : `${absB(c)}u * ${Y[0]}`) : `${absB(c)}u`
    if (mMax * (d - 1n) + c0 > U32_MAX) return null
    const h = mulDivH(d === 1n ? 'floor' : rnd, d, c0, t.base, ovf, neg !== null) // no rounding without a division
    return `${h}(${X[0]}, ${m}${neg !== null ? `, ${neg}` : ''})`
  }
  /** k·x + c0 saturated (d = 1): x is compared with the bounds where the value leaves the type; inside them the value
   *  is formed modulo 2^32. */
  const affineSatC = (terms: Term[], c0: bigint, t: T, fn: Fn): string | null => {
    const live = terms.filter((x) => x.c)
    if (live.length !== 1 || live[0].xs.length !== 1 || t.k !== 'int' || t.base === 'bool') return null
    const { c, xs } = live[0]
    const x = xs[0]
    const iv = ivOf(x, fn)
    const signed = fits32(iv)
    if (!signed && !fitsU32(iv)) return null
    // values of x with c·x + c0 in [t.min, t.max]
    const ac = absB(c)
    const [lo, hi] = c > 0n ? [ceilDiv(t.min - c0, ac), floorDiv(t.max - c0, ac)] : [ceilDiv(c0 - t.max, ac), floorDiv(c0 - t.min, ac)]
    const [atLo, atHi] = c > 0n ? limits(t.base) : [limits(t.base)[1], limits(t.base)[0]]
    if (lo > hi || hi < iv[0] || lo > iv[1]) return null
    const X_ = to32(x, fn, !signed)
    const k = (v: bigint) => (signed ? `${v === I32_MIN ? '(-2147483647 - 1)' : v}` : `${v}u`)
    const inHi = hi < iv[1] ? `(${X_} > ${k(hi)}) ? ${atHi} : ` : ''
    const inLo = lo > iv[0] ? `(${X_} < ${k(lo)}) ? ${atLo} : ` : ''
    if (!inHi && !inLo) return fromU(sumC(live, c0, fn, true), t)
    // the bounds and the value in int32_t or uint32_t, converted once
    const value = t.base.startsWith('s') ? `${s32()}(${sumC(live, c0, fn, true)})` : sumC(live, c0, fn, true)
    return `(${C_TYPE[t.base]})(${inHi}${inLo}${/\s/.test(value) ? `(${value})` : value})`
  }
  /** p - q (int32_t) saturated to base: |p - q| in uint32_t. */
  const subSat = (base: IntBase) => {
    const name = `mcu_subsat32_${base}`
    return helper(name, () => {
      const W_ = C_TYPE[base]
      const t = intT(base)
      const [tmn, tmx] = limits(base)
      const neg = base.startsWith('u')
        ? '        r = 0u;'
        : `        uint32_t d = (uint32_t)q - (uint32_t)p;
        uint32_t d1 = d - 1u; /* used when d != 0 */
        r = (d > ${-t.min}u) ? ${tmn} : ((d == 0u) ? 0 : (${W_})(-(int32_t)d1 - 1));`
      return `/* p - q saturated to ${base} */
static ${W_} ${name}(int32_t p, int32_t q)
{
    ${W_} r;
    if (p >= q) {
        uint32_t d = (uint32_t)p - (uint32_t)q;
        r = ${t.max < U32_MAX ? `(d > ${t.max}u) ? ${tmx} : (${W_})d` : 'd'};
    } else {
${neg}
    }
    return r;
}`
    })
  }

  // ---- last resort: values up to 64 bits held in two uint32_t words (mcu_w_t), only where no form above fits
  const W_SRC: Record<string, [string[], string]> = {
    mcu_w_t: [[], `/* value hi * 2^32 + lo (two's complement), in two 32-bit words: only where no 32-bit form of an operation exists */
typedef struct { uint32_t hi; uint32_t lo; } mcu_w_t;`],
    mcu_w_s: [['mcu_w_t'], `static mcu_w_t mcu_w_s(int32_t v)
{
    mcu_w_t r;
    r.lo = (uint32_t)v;
    r.hi = (v < 0) ? 0xFFFFFFFFu : 0u;
    return r;
}`],
    mcu_w_u: [['mcu_w_t'], `static mcu_w_t mcu_w_u(uint32_t v)
{
    mcu_w_t r;
    r.lo = v;
    r.hi = 0u;
    return r;
}`],
    mcu_w_k: [['mcu_w_t'], `static mcu_w_t mcu_w_k(uint32_t hi, uint32_t lo)
{
    mcu_w_t r;
    r.lo = lo;
    r.hi = hi;
    return r;
}`],
    mcu_w_add: [['mcu_w_t'], `static mcu_w_t mcu_w_add(mcu_w_t a, mcu_w_t b)
{
    mcu_w_t r;
    r.lo = a.lo + b.lo;
    r.hi = a.hi + b.hi + ((r.lo < a.lo) ? 1u : 0u);
    return r;
}`],
    mcu_w_neg: [['mcu_w_t'], `static mcu_w_t mcu_w_neg(mcu_w_t a)
{
    mcu_w_t r;
    r.lo = 0u - a.lo;
    r.hi = (0u - a.hi) - ((a.lo | r.lo) >> 31u); /* borrow: 1 when a.lo != 0 */
    return r;
}`],
    mcu_w_mulk: [['mcu_w_t'], `/* a * (mhi * 2^32 + m), modulo 2^64 (16-bit partial products) */
static mcu_w_t mcu_w_mulk(mcu_w_t a, uint32_t mhi, uint32_t m)
{
    uint32_t p00 = (a.lo & 0xFFFFu) * (m & 0xFFFFu);
    uint32_t p01 = (a.lo & 0xFFFFu) * (m >> 16);
    uint32_t p10 = (a.lo >> 16) * (m & 0xFFFFu);
    uint32_t mid = (p00 >> 16) + (p01 & 0xFFFFu) + (p10 & 0xFFFFu);
    mcu_w_t r;
    r.lo = (p00 & 0xFFFFu) | (mid << 16);
    r.hi = ((a.lo >> 16) * (m >> 16)) + (p01 >> 16) + (p10 >> 16) + (mid >> 16) + (a.hi * m) + (a.lo * mhi);
    return r;
}`],
    mcu_w_mulu: [['mcu_w_mulk'], `static mcu_w_t mcu_w_mulu(mcu_w_t a, uint32_t m)
{
    return mcu_w_mulk(a, 0u, m);
}`],
    mcu_w_muls: [['mcu_w_neg', 'mcu_w_mulu'], `static mcu_w_t mcu_w_muls(mcu_w_t a, int32_t m)
{
    return (m < 0) ? mcu_w_neg(mcu_w_mulu(a, 0u - (uint32_t)m)) : mcu_w_mulu(a, (uint32_t)m);
}`],
    mcu_w_lt: [['mcu_w_t'], `static bool mcu_w_lt(mcu_w_t a, mcu_w_t b)
{
    return ((a.hi ^ 0x80000000u) < (b.hi ^ 0x80000000u)) || ((a.hi == b.hi) && (a.lo < b.lo));
}`],
    mcu_w_eq: [['mcu_w_t'], `static bool mcu_w_eq(mcu_w_t a, mcu_w_t b)
{
    return (a.hi == b.hi) && (a.lo == b.lo);
}`],
  }
  /** A two-word helper (and the ones it calls). */
  const wH = (name: string): string => {
    const [deps, src] = W_SRC[name]
    deps.forEach(wH)
    return helper(name, () => src)
  }
  /** n / d rounded (d > 0, constant when given): the high word directly, the low word in 16-bit digits (d < 2^16)
   *  or bit by bit (remainder kept below d). */
  const wDiv = (rnd: Rnd, d?: bigint) => {
    const name = `mcu_w_div_${rnd}${d === undefined ? '' : '_' + d}`
    return helper(name, () => {
      wH('mcu_w_neg')
      const D = d === undefined ? 'd' : `${d}u`
      const digits = `        uint32_t c = (r << 16) | (m.lo >> 16);
        uint32_t q1 = c / ${D};
        r = c % ${D};
        c = (r << 16) | (m.lo & 0xFFFFu);
        q.lo = (q1 << 16) | (c / ${D});
        r = c % ${D};`
      const bits = `        uint16_t k;
        q.lo = 0u;
        for (k = 0u; k < 32u; k++) {
            uint32_t bit = (m.lo >> (31u - k)) & 1u;
            uint32_t s = ${D} - r;
            q.lo <<= 1;
            if (r >= s) { r = (r - s) + bit; q.lo |= 1u; }
            else if (((r + r) + bit) >= ${D}) { r = 0u; q.lo |= 1u; }
            else { r = (r + r) + bit; }
        }`
      const low = d === undefined ? `    if (d <= 0xFFFFu) {\n${digits}\n    } else {\n${bits}\n    }` : d <= 0xFFFFn ? `    {\n${digits}\n    }` : `    {\n${bits}\n    }`
      const up = rnd === 'nearest' ? `r >= (${D} - (${D} / 2u))` : rnd === 'ceil' ? '!neg && (r != 0u)' : rnd === 'floor' ? 'neg && (r != 0u)' : null
      return `/* n / ${d ?? 'd'} ${ROUNDED[rnd]} (two-word n) */
static mcu_w_t ${name}(mcu_w_t n${d === undefined ? ', uint32_t d' : ''})
{
    bool neg = (n.hi & 0x80000000u) != 0u;
    mcu_w_t m = neg ? mcu_w_neg(n) : n;
    mcu_w_t q;
    uint32_t r;
    q.hi = m.hi / ${D};
    r = m.hi % ${D};
${low}
${up ? `    if (${up}) {\n        q.lo += 1u;\n        if (q.lo == 0u) { q.hi += 1u; }\n    }\n` : '    (void)r;\n'}    return neg ? mcu_w_neg(q) : q;
}`
    })
  }
  /** n / d rounded, both two-word (d > 0), bit by bit (remainder kept below d). */
  const wDivW = (rnd: Rnd) => {
    const name = `mcu_w_divw_${rnd}`
    return helper(name, () => {
      wH('mcu_w_neg')
      const up = rnd === 'nearest' ? '(r.hi > h.hi) || ((r.hi == h.hi) && (r.lo >= h.lo))' : rnd === 'ceil' ? '!neg && ((r.hi | r.lo) != 0u)' : rnd === 'floor' ? 'neg && ((r.hi | r.lo) != 0u)' : null
      return `/* n / d ${ROUNDED[rnd]} (two-word n and d, d > 0) */
static mcu_w_t ${name}(mcu_w_t n, mcu_w_t d)
{
    bool neg = (n.hi & 0x80000000u) != 0u;
    mcu_w_t m = neg ? mcu_w_neg(n) : n;
    mcu_w_t q;
    mcu_w_t r;
    uint16_t k;
${rnd === 'nearest' ? '    mcu_w_t h;\n' : ''}    q.hi = 0u;
    q.lo = 0u;
    r.hi = 0u;
    r.lo = 0u;
    for (k = 0u; k < 64u; k++) {
        uint32_t bit = (k < 32u) ? ((m.hi >> (31u - k)) & 1u) : ((m.lo >> (63u - k)) & 1u);
        r.hi = (r.hi << 1) | (r.lo >> 31);
        r.lo = (r.lo << 1) | bit;
        q.hi = (q.hi << 1) | (q.lo >> 31);
        q.lo <<= 1;
        if ((r.hi > d.hi) || ((r.hi == d.hi) && (r.lo >= d.lo))) {
            r.hi = (r.hi - d.hi) - ((r.lo < d.lo) ? 1u : 0u);
            r.lo -= d.lo;
            q.lo |= 1u;
        }
    }
${rnd === 'nearest' ? '    /* h = d - d / 2 */\n    h.lo = d.lo - ((d.lo >> 1) | (d.hi << 31));\n    h.hi = (d.hi - (d.hi >> 1)) - ((d.lo < ((d.lo >> 1) | (d.hi << 31))) ? 1u : 0u);\n' : ''}${up ? `    if (${up}) {
        q.lo += 1u;
        if (q.lo == 0u) { q.hi += 1u; }
    }
` : ''}    return neg ? mcu_w_neg(q) : q;
}`
    })
  }
  /** two-word value -> base, saturated. */
  const wSat = (base: IntBase | 'bool') => {
    const name = `mcu_w_sat_${base}`
    return helper(name, () => {
      wH('mcu_w_t')
      if (base === 'bool') return `/* saturate to bool */\nstatic bool ${name}(mcu_w_t v)\n{\n    return ((v.hi & 0x80000000u) == 0u) && ((v.hi | v.lo) != 0u);\n}`
      const [tmn, tmx] = limits(base)
      const W_ = C_TYPE[base]
      const t = intT(base)
      const body = base.startsWith('u')
        ? `    ${W_} r;
    if ((v.hi & 0x80000000u) != 0u) {
        r = 0u;
    } else if ((v.hi != 0u) || (v.lo > ${t.max}u)) {
        r = ${tmx};
    } else {
        r = (${W_})v.lo;
    }
    return r;`
        : `    ${W_} r;
    if ((v.hi & 0x80000000u) != 0u) {
        if ((v.hi != 0xFFFFFFFFu) || (v.lo < ${(1n << 32n) + t.min}u)) {
            r = ${tmn};
        } else {
${base === 's32' ? `            r = ${s32()}(v.lo);` : `            uint32_t m = 0u - v.lo;
            r = (${W_})(-(int32_t)m);`}
        }
    } else if ((v.hi != 0u) || (v.lo > ${t.max}u)) {
        r = ${tmx};
    } else {
        r = (${W_})v.lo;
    }
    return r;`
      return `/* saturate to ${base} (two-word value) */\nstatic ${W_} ${name}(mcu_w_t v)\n{\n${body}\n}`
    })
  }
  /** Σ c·x·y… + c0 as a two-word value (null: an operand of unknown range). */
  const wideC = (terms: Term[], c0: bigint, fn: Fn): string | null => {
    const lit = (v: bigint) => {
      const u = v < 0n ? (1n << 64n) + v : v
      return `${wH('mcu_w_k')}(${u >> 32n}u, ${u & U32_MAX}u)`
    }
    const parts: string[] = []
    for (const t of terms.filter((x) => x.c)) {
      let e: string | null = null
      for (const x of t.xs) {
        const iv = ivOf(x, fn)
        const s = fits32(iv) && iv[0] < 0n
        if (!s && !fitsU32(iv)) return null
        const v = `(${s ? 'int32_t' : 'uint32_t'})${xText(x, fn)}`
        e = e === null ? `${wH(s ? 'mcu_w_s' : 'mcu_w_u')}(${v})` : `${wH(s ? 'mcu_w_muls' : 'mcu_w_mulu')}(${e}, ${v})`
      }
      const a = absB(t.c)
      if (a >= 1n << 63n) return null
      if (e === null) e = lit(t.c)
      else {
        if (a !== 1n) e = a <= U32_MAX ? `${wH('mcu_w_mulu')}(${e}, ${a}u)` : `${wH('mcu_w_mulk')}(${e}, ${a >> 32n}u, ${a & U32_MAX}u)`
        if (t.c < 0n) e = `${wH('mcu_w_neg')}(${e})`
      }
      parts.push(e)
    }
    if (c0 || !parts.length) parts.push(lit(c0))
    return parts.reduce((a, b) => `${wH('mcu_w_add')}(${a}, ${b})`)
  }
  /** fit(rnd(w / d)) for a two-word w. */
  const wideFit = (w: string, d: bigint, rnd: Rnd, t: T, ovf: string): string => {
    if (t.k !== 'int' || d > U32_MAX) throw new NoFit()
    const q = d === 1n ? w : `${wDiv(rnd, d)}(${w})`
    if (ovf !== 'wrap') return `${wSat(t.base)}(${q})`
    return t.base === 'bool' ? `((((${q}).lo & 1u) != 0u) ? true : false)` : `${wrapH(t.base)}((${q}).lo)`
  }
  /** fit(rnd((Σ terms + c0) / d)) in type t. */
  const linC = (terms: Term[], c0: bigint, d: bigint, rnd: Rnd, t: T, ovf: string, fn: Fn): string => {
    ;[terms, c0] = norm(terms, c0, fn)
    // the value itself (in the range of t)
    const x = terms.length === 1 && terms[0].c === 1n && terms[0].xs.length === 1 && !c0 && d === 1n ? terms[0].xs[0] : null
    const tx = x && typeOfX(x, fn)
    if (x && tx?.k === 'int' && t.k === 'int' && ivOf(x, fn)[0] >= t.min && ivOf(x, fn)[1] <= t.max) return cType(tx) === cType(t) ? xText(x, fn) : `(${cType(t)})${xText(x, fn)}`
    // an unsigned result: terms all >= 0 computed in uint32_t (no conversion to int32_t and back)
    const preferU = t.k === 'int' && t.base.startsWith('u')
    if (ovf === 'wrap' && d === 1n && t.k === 'int') {
      // wrap without division: the low bits of the value, computed modulo 2^32
      const s = scan(terms, c0, fn)
      const nu = preferU ? numC(terms, c0, fn, 0n, true) : null
      if (nu?.k === 'u') return fitC(nu, t, ovf)
      // wrapped anyway: the same low bits in uint32_t (modulo 2^32), without a leading minus of an unsigned value
      const live = terms.filter((x) => x.c)
      const mod = live.length > 0 && live[0].c > 0n && live.every((x) => x.c > 0n || x.c === -1n)
      const inT = s.iv[0] >= t.min && s.iv[1] <= t.max
      if (s.ok32 && !inT && mod && t.base !== 'bool') return fitC({ k: 'u', t: sumC(terms, c0, fn, true), iv: [0n, U32_MAX] }, t, ovf)
      if (s.ok32) return fitC({ k: 'i', t: sumC(terms, c0, fn, false), iv: s.iv }, t, ovf)
      if (s.iv[0] > UNKNOWN[0]) return t.base === 'bool' ? fitC({ k: 'u', t: sumC(terms, c0, fn, true), iv: [0n, U32_MAX] }, t, ovf) : `${wrapH(t.base as IntBase)}(${sumC(terms, c0, fn, true)})`
    }
    const n = numC(terms, c0, fn, d === 1n ? 0n : 2n * d, preferU)
    if (n && d === 1n && n.k === 'si' && ovf !== 'wrap' && t.k === 'int' && t.base !== 'bool') return `${addSat(t.base)}(${n.p}, ${n.q})`
    if (n && (n.k === 'i' || n.k === 'u' || (d !== 1n && fits32(divIv(n.iv, d))))) return fitC(quotC(n, d, rnd), t, ovf)
    if (d === 1n && ovf !== 'wrap' && t.k === 'int' && t.base !== 'bool') {
      const live = terms.filter((x) => x.c)
      if (!c0 && live.length === 2 && live.every((x) => x.xs.length === 1 && fits32(ivOf(x.xs[0], fn))) && live[0].c === -live[1].c && absB(live[0].c) === 1n) {
        const [p_, q_] = live[0].c > 0n ? [live[0].xs[0], live[1].xs[0]] : [live[1].xs[0], live[0].xs[0]]
        return `${subSat(t.base)}((int32_t)${xText(p_, fn)}, (int32_t)${xText(q_, fn)})`
      }
      const a = affineSatC(terms, c0, t, fn)
      if (a) return a
    }
    const p = productC(terms, c0, d, rnd, t, ovf, fn)
    if (p) return p
    const w = wideC(terms, c0, fn)
    if (!w) throw new NoFit()
    return wideFit(w, d, rnd, t, ovf)
  }
  /** uint32_t value of the type T_ (st, x, …) -> T_ (the value is in its range). */
  const fromU = (e: string, t: T) => (t.k === 'int' && t.base.startsWith('s') ? `(${cType(t)})${s32()}(${e})` : `(${cType(t)})(${e})`)

  // ---- one operation
  const emitOp = (o: Op, fn: Fn): string[] => {
    const T_ = cType(o.t)
    const d = o.dst
    const extra = o.op === 'lut1' ? `, curve ${o.table} on ${o.axis}` : o.op === 'lut2' ? `, map ${o.table} on ${o.xAxis} x ${o.yAxis}` : ''
    const head = `    /* ${o.note}${extra} -> ${comment(o.t)} */`
    const tOf = (a: Operand) => ('v' in a ? (fn.types.get(a.v) ?? prog.calTypes.get(a.v)) : undefined)
    switch (o.op) {
      case 'copy':
        return [head, `    ${T_} ${d} = ${opnd(o.a, o.t)};`]
      case 'lin':
        return [head, `    ${T_} ${d} = ${linC(o.terms.map((t) => ({ c: t.k, xs: [t.x] })), o.c, o.d, o.rnd, o.t, o.ovf, fn)};`]
      case 'mul': {
        const terms = [{ c: o.c1, xs: [o.x, o.y] }, { c: o.c2, xs: [o.x] }, { c: o.c3, xs: [o.y] }]
        return [head, `    ${T_} ${d} = ${linC(terms, o.c4, o.d, o.rnd, o.t, o.ovf, fn)};`]
      }
      case 'blend': {
        const terms = [
          { c: o.c[0], xs: [o.k, o.b] },
          { c: o.c[1], xs: [o.k, o.a] },
          { c: o.c[2], xs: [o.k] },
          { c: o.c[3], xs: [o.b] },
          { c: o.c[4], xs: [o.a] },
        ]
        return [head, `    ${T_} ${d} = ${linC(terms, o.c[5], o.d, o.rnd, o.t, o.ovf, fn)};`]
      }
      case 'div': {
        const n = numC([{ c: o.n1, xs: [o.x] }, { c: o.n2, xs: [o.y] }], o.n0, fn, 0n, true)
        const m = numC([{ c: o.m1, xs: [o.y] }], o.m0, fn, 0n, true)
        // a divisor never 0: no test; always 0: the limit of the type, with the sign of the numerator
        const dz = !m || (m.k !== 'i' && m.k !== 'u') ? 'maybe' : m.iv[0] > 0n || m.iv[1] < 0n ? 'never' : m.iv[0] === 0n && m.iv[1] === 0n ? 'always' : 'maybe'
        /** if (den == 0) { zero } else { rest } (indented in the block), or rest alone when den is never 0 */
        const guard0 = (k: string, zero: string[], rest: string[]) =>
          dz === 'never'
            ? rest.map((l) => `        ${l}`)
            : [`        if (den == 0${k === 'u' ? 'u' : ''}) {`, ...zero.map((l) => `            ${l}`), `        } else {`, ...rest.map((l) => `            ${l}`), `        }`]
        if (dz === 'always' && n && (n.k === 'i' || n.k === 'u')) {
          const tb = (o.t as Extract<T, { k: 'int' }>).base
          const [mn, mx] = tb === 'bool' ? ['false', 'true'] : limits(tb)
          const v = n.iv[0] >= 0n ? mx : n.iv[1] < 0n ? mn : `(${n.t} >= 0) ? ${mx} : ${mn}`
          return [head, `    ${T_} ${d} = ${v}; /* division by zero: limit of the type, sign of u1 */`]
        }
        // (n1·x + n0) / den, or (n1·x + n2·y) / (m1·y) = n1·x / (m1·y) + n2 / m1 (floor, ceil: the integer shift is exact),
        // den >= 0 in uint32_t: |n1·x| formed without overflow (see mulDivH)
        const k2 = !o.n2 ? 0n : !o.m0 && o.n2 % o.m1 === 0n && !o.n0 && (o.rnd === 'floor' || o.rnd === 'ceil') ? o.n2 / o.m1 : null
        const X = magC(o.x, fn)
        const tt = o.t as Extract<T, { k: 'int' }>
        if (m && (m.k === 'i' || m.k === 'u') && fitsU32(m.iv) && (!n || n.k === 'si' || n.k === 'sx') && k2 !== null && X && o.n1 && tt.base !== 'bool') {
          const neg = signC(o.n1, [X[1]])
          const ok0 = neg === null ? o.n0 >= 0n && o.n0 <= U32_MAX : !o.n0
          const shiftOk = !k2 || o.ovf === 'wrap' || (tt.min >= I32_MIN + absB(k2) && tt.max <= I32_MAX - absB(k2))
          if (ok0 && shiftOk && absB(o.n1) * (m.iv[1] - 1n) + o.n0 <= U32_MAX) {
            const [mn, mx] = limits(tt.base)
            const xs = xText(o.x, fn)
            const numNeg = X[1] === null ? null : o.n1 > 0n ? `((int32_t)${xs} < 0)` : `((int32_t)${xs} > 0)`
            const qBase: IntBase = k2 ? 's32' : tt.base
            const call = `${mulDivH(o.rnd, undefined, o.n0, qBase, o.ovf, neg !== null)}(${X[0]}, ${absB(o.n1)}u, den${neg !== null ? `, ${neg}` : ''})`
            const val = !k2 ? call : o.ovf === 'wrap' ? `${wrapH(tt.base)}((uint32_t)${call} + ${k2 < 0n ? `(0u - ${-k2}u)` : `${k2}u`})` : `${addSat(tt.base)}(${call}, ${k2})`
            return [
              head,
              `    ${T_} ${d};`,
              `    {`,
              `        uint32_t den = ${m.k === 'u' ? m.t : `${u32()}(${m.t})`};`,
              dz === 'never'
                ? `        ${d} = ${val};`
                : `        ${d} = (den == 0u) ? ${numNeg ? `(${numNeg} ? ${mn} : ${mx})` : mx} : ${val}; /* division by zero: limit of the type, sign of u1 */`,
              `    }`,
            ]
          }
        }
        if (m && (m.k === 'i' || m.k === 'u') && (!n || n.k === 'si' || n.k === 'sx')) {
          // two-word numerator (see mcu_w_t) / |den|, the sign of den moved to the numerator
          const w = wideC([{ c: o.n1, xs: [o.x] }, { c: o.n2, xs: [o.y] }], o.n0, fn)
          if (!w) throw new NoFit()
          const tt = o.t as Extract<T, { k: 'int' }>
          const [mn, mx] = tt.base === 'bool' ? ['false', 'true'] : limits(tt.base)
          const sd = m.k === 'i' && m.iv[0] < 0n
          return [
            head,
            `    ${T_} ${d};`,
            `    {`,
            `        mcu_w_t num = ${w};`,
            `        ${m.k === 'i' ? 'int32_t' : 'uint32_t'} den = ${m.t};`,
            ...guard0(
              m.k,
              [`${d} = ((num.hi & 0x80000000u) != 0u) ? ${mn} : ${mx}; /* division by zero: limit of the type, sign of u1 */`],
              [
                ...(sd ? [`if (den < 0) { num = ${wH('mcu_w_neg')}(num); }`] : []),
                `${d} = ${wideFit(`${wDiv(o.rnd)}(num, ${sd ? `${helper('mcu_uabs32', () => SRC_UABS)}(den)` : m.k === 'u' ? 'den' : '(uint32_t)den'})`, 1n, o.rnd, o.t, o.ovf)};`,
              ],
            ),
            `    }`,
          ]
        }
        if (!m || m.k === 'si' || m.k === 'sx') {
          // two-word numerator and denominator (see mcu_w_t), the sign of den moved to the numerator
          const wn = wideC([{ c: o.n1, xs: [o.x] }, { c: o.n2, xs: [o.y] }], o.n0, fn)
          const wd = wideC([{ c: o.m1, xs: [o.y] }], o.m0, fn)
          if (!wn || !wd) throw new NoFit()
          const tt = o.t as Extract<T, { k: 'int' }>
          const [mn, mx] = tt.base === 'bool' ? ['false', 'true'] : limits(tt.base)
          const neg = wH('mcu_w_neg')
          return [
            head,
            `    ${T_} ${d};`,
            `    {`,
            `        mcu_w_t num = ${wn};`,
            `        mcu_w_t den = ${wd};`,
            `        if ((den.hi | den.lo) == 0u) {`,
            `            ${d} = ((num.hi & 0x80000000u) != 0u) ? ${mn} : ${mx}; /* division by zero: limit of the type, sign of u1 */`,
            `        } else {`,
            `            if ((den.hi & 0x80000000u) != 0u) { num = ${neg}(num); den = ${neg}(den); }`,
            `            ${d} = ${wideFit(`${wDivW(o.rnd)}(num, den)`, 1n, o.rnd, o.t, o.ovf)};`,
            `        }`,
            `    }`,
          ]
        }
        if (!n || n.k === 'si' || n.k === 'sx') throw new NoFit()
        // |num| / |den| in uint32_t, rounded for the sign of the quotient (|quotient| <= |num| <= 2^31 or 2^32 - 1)
        const t = o.t as Extract<T, { k: 'int' }>
        const [mn, mx] = t.base === 'bool' ? ['false', 'true'] : limits(t.base)
        const sn = n.k === 'i' && n.iv[0] < 0n
        const sd = m.k === 'i' && m.iv[0] < 0n
        const M = magIv(n.iv)
        const DN: Record<Rnd, Rnd> = { floor: 'ceil', ceil: 'floor', zero: 'zero', nearest: 'nearest' } // rounding of a value < 0
        const uabs = (v: string, signed: boolean) => (signed ? `${helper('mcu_uabs32', () => SRC_UABS)}(${v})` : `(uint32_t)${v}`)
        // the quotient is negative when num < 0 differs from den < 0 (each known when its range says it)
        const [A, B] = [decideIv(n.iv, '<', [0n, 0n]) ?? 'num < 0', decideIv(m.iv, '<', [0n, 0n]) ?? 'den < 0']
        const not = (x: string) => x.replace(' < 0', ' >= 0')
        const negQ: boolean | string =
          typeof A === 'boolean' ? (typeof B === 'boolean' ? A !== B : A ? not(B) : B) : typeof B === 'boolean' ? (B ? not(A) : A) : `(${A}) != (${B})`
        const un = sn || n.k !== 'u' ? 'un' : 'num'
        const ud = sd || m.k !== 'u' ? 'ud' : 'den'
        const quo = (r: Rnd) => (r === 'zero' || r === 'floor' ? `${un} / ${ud}` : `${divU(r)}(${un}, ${ud})`) // of values >= 0
        const pos = fitC({ k: 'u', t: quo(o.rnd), iv: [0n, M] }, o.t, o.ovf)
        // -uq: below -2^31 (num of type u32) it is saturated to the minimum, or wrapped modulo 2^32
        const negI = fitC({ k: 'i', t: M < 1n << 31n ? '-(int32_t)uq' : '((uq == 0u) ? 0 : (-(int32_t)uq1 - 1))', iv: [M > 1n << 31n ? I32_MIN : -M, 0n] }, o.t, o.ovf)
        const neg =
          M <= 1n << 31n ? negI : o.ovf === 'wrap' ? fitC({ k: 'u', t: '0u - uq', iv: [0n, U32_MAX] }, o.t, o.ovf) : `(uq > 2147483648u) ? ${mn} : ${negI}`
        const body = guard0(
          m.k,
          [`${d} = ${sn ? `(num >= 0) ? ${mx} : ${mn}` : mx}; /* division by zero: limit of the type, sign of u1 */`],
          [
            // the magnitudes in uint32_t (a value of type uint32_t as it is)
            ...(sn ? [`uint32_t un = ${uabs('num', sn)};`] : n.k === 'u' ? [] : [`uint32_t un = ${uabs('num', sn)};`]),
            ...(sd || m.k !== 'u' ? [`uint32_t ud = ${m.iv[0] === m.iv[1] ? `${absB(m.iv[0])}u` : uabs('den', sd)};`] : []),
            ...(negQ === false
              ? [`${d} = ${pos};`]
              : negQ === true
                ? [
                    `uint32_t uq = ${quo(DN[o.rnd])};`,
                    ...(neg.includes('uq1') ? ['uint32_t uq1 = uq - 1u; /* used when uq != 0 */'] : []),
                    `${d} = ${neg};`,
                  ]
                : [
                    `if (${negQ}) {`,
                    `    uint32_t uq = ${quo(DN[o.rnd])};`,
                    ...(neg.includes('uq1') ? ['    uint32_t uq1 = uq - 1u; /* used when uq != 0 */'] : []),
                    `    ${d} = ${neg};`,
                    `} else {`,
                    `    ${d} = ${pos};`,
                    `}`,
                  ]),
          ],
        )
        return [
          head,
          `    ${T_} ${d};`,
          `    {`,
          `        ${n.k === 'i' ? 'int32_t' : 'uint32_t'} num = ${n.t};`,
          ...(body.some((l) => /\bden\b/.test(l)) ? [`        ${m.k === 'i' ? 'int32_t' : 'uint32_t'} den = ${m.t};`] : []),
          ...body,
          `    }`,
        ]
      }
      case 'abs': {
        const v = numC([{ c: o.a, xs: [o.x] }], o.c, fn, 0n)
        if (!v || (v.k !== 'i' && v.k !== 'u')) {
          // |a·x| = |a|·|x|: the magnitude of x first
          const X = o.c === 0n ? magC(o.x, fn) : null
          if (!X) throw new NoFit()
          const ix = ivOf(o.x, fn)
          const mag: X = { raw: X[0], iv: [ix[0] >= 0n ? ix[0] : ix[1] <= 0n ? -ix[1] : 0n, magIv(ix)], u32: true }
          return [head, `    ${T_} ${d} = ${linC([{ c: absB(o.a), xs: [mag] }], -o.e, o.d, o.rnd, o.t, o.ovf, fn)};`]
        }
        const [lo, hi] = v.iv
        const iv: Iv = lo >= 0n ? [lo, hi] : hi <= 0n ? [-hi, -lo] : [0n, -lo > hi ? -lo : hi]
        const u: X = v.k === 'u' ? { raw: `(${v.t})`, iv, u32: true } : lo >= 0n ? { raw: `(${v.t})`, iv } : { raw: `${helper('mcu_uabs32', () => SRC_UABS)}(${v.t})`, iv, u32: true }
        return [head, `    ${T_} ${d} = ${linC([{ c: 1n, xs: [u] }], -o.e, o.d, o.rnd, o.t, o.ovf, fn)};`]
      }
      case 'tobool': {
        // k·x + c != 0: x differs from -c / k (always true when that is not an integer of the type of x)
        const xt = tOf(o.x)
        const r = o.k === 0n ? null : -o.c / o.k
        const ivx = ivOf(o.x, fn)
        const e =
          o.k === 0n ? (o.c !== 0n ? 'true' : 'false') : o.c % o.k !== 0n || r! < ivx[0] || r! > ivx[1] ? 'true' : `(${opnd(o.x)} != ${opnd({ q: r! }, xt)})`
        return [head, `    bool ${d} = ${e};`]
      }
      case 'minmax': {
        const lines = [head, `    ${T_} ${d} = ${opnd(o.xs[0])};`]
        for (const x of o.xs.slice(1)) lines.push(`    if (${opnd(x)} ${o.max ? '>' : '<'} ${d}) { ${d} = ${opnd(x)}; }`)
        return lines
      }
      case 'cmp':
        return [head, `    bool ${d} = (${opnd(o.a)} ${o.rel} ${opnd(o.b)});`]
      case 'cmpl': {
        // values of different types, compared exactly on a common integer scale: (ka·a + c) rel (kb·b)
        const L = [{ c: o.ka, xs: [o.a] }]
        const R = [{ c: o.kb, xs: [o.b] }]
        const l = scan(L, o.c, fn)
        const r = scan(R, 0n, fn)
        let e: string | null = null
        // a side with an operator in parentheses; both sides >= 0: in uint32_t
        const P = (x: string) => (/\s/.test(x) ? `(${x})` : x)
        const pos = (T: Term[], c0: bigint) => c0 >= 0n && T.every((t) => t.c > 0n && t.xs.every((x) => ivOf(x, fn)[0] >= 0n))
        if (pos(L, o.c) && pos(R, 0n) && fitsU32(l.iv) && fitsU32(r.iv)) e = `${P(sumC(L, o.c, fn, true))} ${o.rel} ${P(sumC(R, 0n, fn, true))}`
        else if (l.ok32 && r.ok32) e = `${P(sumC(L, o.c, fn, false))} ${o.rel} ${P(sumC(R, 0n, fn, false))}`
        else if (fitsU32(l.iv) && fitsU32(r.iv)) e = `${P(sumC(L, o.c, fn, true))} ${o.rel} ${P(sumC(R, 0n, fn, true))}`
        else if (l.ok32 && o.kb > 0n && fits32(ivOf(o.b, fn))) {
          // L / kb rel b, b an integer: floor(L / kb) for < >=, ceil(L / kb) for <= >
          const Lt = sumC(L, o.c, fn, false)
          const B = `(int32_t)${opnd(o.b)}`
          if (o.rel === '==' || o.rel === '!=') e = `${o.rel === '!=' ? '!' : ''}((((${Lt}) % ${o.kb}) == 0) && (((${Lt}) / ${o.kb}) == ${B}))`
          else e = `${div32(o.rel === '<' || o.rel === '>=' ? 'floor' : 'ceil', o.kb)}(${Lt}) ${o.rel} ${B}`
        } else {
          // ka·a rel kb·b - c, a an integer: a against ceil or floor of (kb·b - c) / ka
          const xs = scan(R, -o.c, fn)
          if (xs.ok32 && o.ka > 0n && fits32(ivOf(o.a, fn))) {
            const Xt = sumC(R, -o.c, fn, false)
            const A = `(int32_t)${opnd(o.a)}`
            if (o.rel === '==' || o.rel === '!=') e = `${o.rel === '!=' ? '!' : ''}((((${Xt}) % ${o.ka}) == 0) && (${A} == ((${Xt}) / ${o.ka})))`
            else e = `${A} ${o.rel} ${div32(o.rel === '<' || o.rel === '>=' ? 'ceil' : 'floor', o.ka)}(${Xt})`
          }
        }
        if (!e) {
          const A = wideC(L, o.c, fn)
          const B = wideC(R, 0n, fn)
          if (!A || !B) throw new NoFit()
          const lt = (x: string, y: string) => `${wH('mcu_w_lt')}(${x}, ${y})`
          const eq = `${o.rel === '!=' ? '!' : ''}${wH('mcu_w_eq')}(${A}, ${B})`
          e = o.rel === '<' ? lt(A, B) : o.rel === '<=' ? `!${lt(B, A)}` : o.rel === '>' ? lt(B, A) : o.rel === '>=' ? `!${lt(A, B)}` : eq
        }
        return [head, `    bool ${d} = (${e});`]
      }
      case 'limit': {
        // a bound the value always or never passes (from their ranges): no test
        const lines = [head, `    ${T_} ${d} = ${opnd(o.x, o.t)};`]
        const bound = (k: boolean | null, rel: string, b: Operand) => {
          if (k) lines.push(`    ${d} = ${opnd(b, o.t)};`)
          else if (k === null) lines.push(`    if (${d} ${rel} ${opnd(b, o.t)}) { ${d} = ${opnd(b, o.t)}; }`)
        }
        const lo = decide(o.x, '<', o.lo, fn)
        bound(lo, '<', o.lo)
        const above = (x: Operand) => decide(x, '>', o.hi, fn)
        bound(lo ? above(o.lo) : lo === false ? above(o.x) : above(o.x) === false && above(o.lo) === false ? false : null, '>', o.hi)
        return lines
      }
      case 'switch':
        return [head, `    ${T_} ${d} = ${opnd(o.c)} ? ${opnd(o.a)} : ${opnd(o.b)};`]
      case 'logic': {
        const xs = o.xs.map((x) => opnd(x))
        const e = o.fn === 'and' ? xs.join(' && ') : o.fn === 'or' ? xs.join(' || ') : o.fn === 'xor' ? `${xs[0]} != ${xs[1]}` : `!${xs[0]}`
        return [head, `    bool ${d} = (${e});`]
      }
      case 'lut1': {
        const pre = needPre(o.axisBase, o.mode)
        const F_ = o.axisBase === 'f32' ? 'float' : 'uint16_t'
        if (o.t.k === 'f32' || o.t.base === 'bool') {
          const get = o.t.k === 'f32' ? `${needInterp1F()}(${o.table}, i, f)` : `${o.table}[i]`
          return [
            head,
            `    ${T_} ${d};`,
            `    {`,
            `        ${F_} f;`,
            `        uint16_t i = ${pre}(${o.axis}, ${o.n}u, ${opnd(o.x)}, &${o.seg}, &f);`,
            ...(o.t.k === 'f32' ? [] : [`        (void)f; /* bool table: never interpolates */`]),
            `        ${d} = ${get};`,
            `    }`,
          ]
        }
        const tb = o.t.base as IntBase
        const ip = needInterp1(tb, o.rnd)
        return [
          head,
          `    ${T_} ${d};`,
          `    {`,
          `        uint16_t f;`,
          `        uint16_t i = ${pre}(${o.axis}, ${o.n}u, ${opnd(o.x)}, &${o.seg}, &f);`,
          `        ${d} = ${ip}(${o.table}, i, f);`,
          `    }`,
        ]
      }
      case 'lut2': {
        const px = needPre(o.xBase, o.xMode)
        const py = needPre(o.yBase, o.yMode)
        if (o.t.k === 'f32' || o.t.base === 'bool') {
          const FX = o.xBase === 'f32' ? 'float' : 'uint16_t'
          const FY = o.yBase === 'f32' ? 'float' : 'uint16_t'
          const get =
            o.t.k === 'f32' ? `${needInterp2F()}(&${o.table}[0][0], ${o.nx}u, ix, fx, iy, fy)` : `${o.table}[iy][ix]`
          return [
            head,
            `    ${T_} ${d};`,
            `    {`,
            `        ${FX} fx;`,
            `        ${FY} fy;`,
            `        uint16_t ix = ${px}(${o.xAxis}, ${o.nx}u, ${opnd(o.x)}, &${o.segX}, &fx);`,
            `        uint16_t iy = ${py}(${o.yAxis}, ${o.ny}u, ${opnd(o.y)}, &${o.segY}, &fy);`,
            ...(o.t.k === 'f32' ? [] : [`        (void)fx; /* bool table: never interpolates */`, `        (void)fy;`]),
            `        ${d} = ${get};`,
            `    }`,
          ]
        }
        const tb = o.t.base as IntBase
        const ip = needInterp2(tb, o.rnd)
        return [
          head,
          `    ${T_} ${d};`,
          `    {`,
          `        uint16_t fx;`,
          `        uint16_t fy;`,
          `        uint16_t ix = ${px}(${o.xAxis}, ${o.nx}u, ${opnd(o.x)}, &${o.segX}, &fx);`,
          `        uint16_t iy = ${py}(${o.yAxis}, ${o.ny}u, ${opnd(o.y)}, &${o.segY}, &fy);`,
          `        ${d} = ${ip}(&${o.table}[0][0], ${o.nx}u, ix, fx, iy, fy);`,
          `    }`,
        ]
      }
      case 'zc': {
        const name = `mcu_trig_${o.dir}`
        helper(name, () => srcTrig(name, o.dir))
        return [head, `    bool ${d} = ${name}(&${o.st}, ${condC(o.pos, fn, true)}, ${condC(o.neg, fn, true)});`]
      }
      case 'hyst': {
        // a limit the input always or never reaches: constants (see foldKnown), no test
        const known = (x: Operand, rel: string, q: Operand) => ('q' in x && 'q' in q ? decide(x, rel, q, fn) : null)
        const kOn = known(o.x, '>=', o.on)
        const kOff = known(o.xo, '<=', o.off)
        const lines = [head]
        if (kOn) lines.push(`    ${o.st} = true;`)
        else {
          const ifs = [
            ...(kOn === null ? [`if (${opnd(o.x)} >= ${opnd(o.on, tOf(o.x)!)}) { ${o.st} = true; }`] : []),
            ...(kOff === null ? [`if (${opnd(o.xo)} <= ${opnd(o.off, tOf(o.xo)!)}) { ${o.st} = false; }`] : []),
          ]
          if (kOff && !ifs.length) lines.push(`    ${o.st} = false;`)
          else if (kOff) lines.push(`    ${ifs[0]}`, `    else { ${o.st} = false; }`)
          else if (ifs.length) lines.push(...ifs.map((l, i) => `    ${i ? 'else ' : ''}${l}`), `    else { /* held */ }`)
        }
        lines.push(`    bool ${d} = ${o.st};`)
        return lines
      }
      case 'ratelim': {
        // st moves toward x by at most rise (up) or fall (down); |x - st| in uint32_t
        const ot = o.t as Extract<T, { k: 'int' }>
        const st: X = { raw: o.st, iv: [ot.min, ot.max] }
        const ge = geC(o.x, st, fn)
        if (ge === null) throw new NoFit()
        // a step (rounded to nearest) saturated to 0 .. 2^32 - 1: |x - st| never passes it
        const U32T = intT('u32')
        const step = (x: Delta, name: string): string[] => {
          if ('q' in x) return [`        uint32_t ${name} = ${x.q < 0n ? 0n : x.q > U32_MAX ? U32_MAX : x.q}u;`]
          return [`        uint32_t ${name} = ${linC([{ c: x.k, xs: [x.x] }], x.c, x.d, 'nearest', U32T, 'saturate', fn)};`]
        }
        const X_ = to32(o.x, fn, true)
        const S_ = `(uint32_t)${o.st}`
        const xT = 'q' in o.x ? opnd(o.x, o.t) : `(${T_})${opnd(o.x)}`
        return [
          head,
          `    ${T_} ${d};`,
          `    {`,
          ...(ge !== false ? step(o.rise, 'up') : []),
          ...(ge !== true ? step(o.fall, 'dn') : []),
          ...ifElse(
            ge,
            [`${o.st} = ((${X_} - ${S_}) > up) ? ${fromU(`${S_} + up`, o.t)} : ${xT};`],
            [`${o.st} = ((${S_} - ${X_}) > dn) ? ${fromU(`${S_} - dn`, o.t)} : ${xT};`],
          ),
          `        ${d} = ${o.st};`,
          `    }`,
        ]
      }
      case 'filt': {
        // st + rnd(f·(x - st) / fd), 0 <= f <= fd: stays between st and x; with D = |x - st| in uint32_t,
        // f·D / fd = f·(D / fd) + f·(D % fd) / fd (the second product is below fd^2)
        const ot = o.t as Extract<T, { k: 'int' }>
        const st: X = { raw: o.st, iv: [ot.min, ot.max] }
        const ge = geC(o.x, st, fn)
        if (ge === null || o.fd * (o.fd - 1n) > U32_MAX) throw new NoFit()
        const DN: Record<Rnd, Rnd> = { floor: 'ceil', ceil: 'floor', zero: 'zero', nearest: 'nearest' } // rounding of a value < 0
        const fd = `${o.fd}u`
        let fl: string[]
        if (!o.fx) fl = [`        uint32_t f = ${o.fb}u;`]
        else {
          const n = numC([{ c: o.fa, xs: [o.fx] }], o.fb, fn, 0n, true)
          if (!n || (n.k !== 'i' && n.k !== 'u')) throw new NoFit()
          // the limits its range can reach only (no invariant condition)
          const [lo, hi] = n.iv
          const top = hi > o.fd
          if (n.k === 'u' || lo >= 0n) {
            const u = n.k === 'u' ? n.t : `(uint32_t)${n.t}`
            fl = top ? [`        uint32_t f = ${u};`, `        if (f > ${fd}) { f = ${fd}; }`] : [`        uint32_t f = ${u};`]
          } else fl = [`        int32_t fs = ${n.t};`, `        uint32_t f = (fs < 0) ? 0u : ${top ? `((fs > ${o.fd}) ? ${fd} : (uint32_t)fs)` : '(uint32_t)fs'};`]
        }
        const X_ = to32(o.x, fn, true)
        const S_ = `(uint32_t)${o.st}`
        const part = (r: Rnd) => `((f * (dd / ${fd})) + ${divU(r, o.fd)}(f * (dd % ${fd})))`
        return [
          head,
          `    ${T_} ${d};`,
          `    {`,
          ...fl,
          `        uint32_t dd;`,
          ...ifElse(ge, [`dd = ${X_} - ${S_};`, `${o.st} = ${fromU(`${S_} + ${part(o.rnd)}`, o.t)};`], [`dd = ${S_} - ${X_};`, `${o.st} = ${fromU(`${S_} - ${part(DN[o.rnd])}`, o.t)};`]),
          `        ${d} = ${o.st};`,
          `    }`,
        ]
      }
      case 'count': {
        const t = o.t as Extract<T, { k: 'int' }>
        const mx = limits(t.base as IntBase)[1]
        // reset or enable known, or both the same signal (it never counts): no test
        const k = (x: Operand) => ('q' in x ? x.q !== 0n : null)
        const [rst, en] = [k(o.rst), opnd(o.en) === opnd(o.rst) ? false : k(o.en)]
        const ifs = [
          ...(rst === null ? [`if (${opnd(o.rst)}) { ${o.st} = ${lit(0n, t.base)}; }`] : []),
          ...(rst || en === false ? [] : [`if (${en ? `${o.st} < ${mx}` : `${opnd(o.en)} && (${o.st} < ${mx})`}) { ${o.st}++; }`]),
        ]
        return [
          head,
          ...(rst ? [`    ${o.st} = ${lit(0n, t.base)};`] : ifs.length ? [...ifs.map((l, i) => `    ${i ? 'else ' : ''}${l}`), `    else { /* held */ }`] : []),
          `    ${T_} ${d} = ${o.st};`,
        ]
      }
      case 'ifv': {
        const cond = (c: Cond, top = false) => condC(c, fn, top)
        const lines = [head, `    ${T_} ${d};`]
        o.conds.forEach((c, i) => lines.push(`    ${i ? 'else if' : 'if'} (${cond(c, true)}) { ${d} = ${opnd(o.vals[i], o.t)}; }`))
        lines.push(`    else { ${d} = ${opnd(o.vals[o.vals.length - 1], o.t)}; }`)
        return lines
      }
      case 'set':
        return [`    ${d} = ${opnd(o.a, o.t)}; /* ${o.note} */`]
      case 'when':
      case 'call':
        throw new Error(`${o.op} is printed by itemOf`)
      case 'cset':
        return o.decl ? [`    /* ${safe(o.note)} */`, `    ${T_} ${d} = ${cxC(o.e, fn).s};`] : [`    ${d} = ${cxC(o.e, fn).s}; /* ${safe(o.note)} */`]
      case 'f_from':
        return [head, `    float ${d} = ${affine(`(float)${opnd(o.x)}`, o.s, o.b)};`]
      case 'f_to': {
        const t = o.t as Extract<T, { k: 'int' }>
        const { min: mn, max: mx } = INT_INFO[t.base as IntBase]
        const [tmn, tmx] = limits(t.base as IntBase)
        const fr = { floor: 'floorf', ceil: 'ceilf', nearest: 'roundf', zero: 'truncf' }[o.rnd]
        return [
          head,
          `    ${T_} ${d};`,
          `    {`,
          `        float r = ${fr}((${opnd(o.x)} - ${flit(o.b)}) / ${flit(o.s)});`,
          `        if (r != r) { ${d} = ${lit(0n, t.base as IntBase)}; } /* NaN */`,
          `        else if (r >= ${flit(Number(mx))}) { ${d} = ${tmx}; }`,
          `        else if (r <= ${flit(Number(mn))}) { ${d} = ${tmn}; }`,
          `        else { ${d} = (${T_})r; }`,
          `    }`,
        ]
      }
      case 'f_sum':
        return [head, `    float ${d} = ${o.terms.map((t, i) => (i === 0 ? (t.neg ? '-' : '') + opnd(t.x) : `${t.neg ? '-' : '+'} ${opnd(t.x)}`)).join(' ')};`]
      case 'f_mul':
        return [head, `    float ${d} = ${o.xs.map((x) => opnd(x)).join(' * ')};`]
      case 'f_div': {
        // a divisor never or always 0 (a constant): no test
        const big = `(${opnd(o.x)} >= 0.0f) ? FLT_MAX : -FLT_MAX`
        if ('f' in o.y) return [head, `    float ${d} = ${o.y.f === 0 ? big : `${opnd(o.x)} / ${opnd(o.y)}`};`]
        return [head, `    float ${d} = (${opnd(o.y)} == 0.0f) ? (${big}) : (${opnd(o.x)} / ${opnd(o.y)});`]
      }
      case 'f_abs':
        return [head, `    float ${d} = fabsf(${opnd(o.x)});`]
    }
  }

  // ---- LUT functions (only the combinations used)
  const W = (b: IntBase) => C_TYPE[b]
  function needPre(base: IntBase | 'f32', mode: string): string {
    const name = `mcu_pre_${base}_${mode}`
    if (luts.has(name)) return name
    if (base === 'f32') {
      const tailF =
        mode === 'floor'
          ? `        (void)dx;\n        (void)span;\n        i = s;`
          : mode === 'ceil'
            ? `        (void)span;\n        i = (dx > 0.0f) ? (uint16_t)(s + 1u) : s;`
            : mode === 'nearest'
              ? `        i = ((2.0f * dx) >= span) ? (uint16_t)(s + 1u) : s;`
              : `        *frac = dx / span;\n        i = s;`
      luts.set(
        name,
        `/* Prelookup, axis f32, mode ${mode}: index i of the axis point at or below x and the fraction (0 .. <1)
 * toward point i + 1. The search starts at the previous segment (*seg); outside the axis (or NaN) the edges are kept. */
static uint16_t ${name}(const float ax[], uint16_t n, float x, uint16_t *seg, float *frac)
{
    uint16_t s = *seg;
    uint16_t i;
    *frac = 0.0f;
    if (s > (uint16_t)(n - 2u)) { s = 0u; }
    if (!(x > ax[0])) {
        s = 0u;
        i = 0u;
    } else if (x >= ax[n - 1u]) {
        s = (uint16_t)(n - 2u);
        i = (uint16_t)(n - 1u);
    } else {
        float dx;
        float span;
        while (x < ax[s]) { s--; }
        while (x >= ax[s + 1u]) { s++; }
        dx = x - ax[s];
        span = ax[s + 1u] - ax[s];
${tailF}
    }
    *seg = s;
    return i;
}`,
      )
      return name
    }
    const T_ = W(base)
    const narrow = base !== 'u32' && base !== 's32'
    // dx < span; dx and span are exact in uint32_t (x > ax[s])
    const tail =
      mode === 'floor'
        ? `        (void)dx;\n        (void)span;\n        i = s;`
        : mode === 'ceil'
          ? `        (void)span;\n        i = (dx > 0u) ? (uint16_t)(s + 1u) : s;`
          : mode === 'nearest'
            ? `        i = (dx >= (span - dx)) ? (uint16_t)(s + 1u) : s;`
            : narrow
              ? `        *frac = (uint16_t)((dx << 16) / span); /* span <= 65535 */\n        i = s;`
              : `        if (span <= 65535u) {
            *frac = (uint16_t)((dx << 16) / span);
        } else {
            /* dx * 65536 / span bit by bit, remainder kept below span */
            uint32_t q = 0u;
            uint16_t k;
            for (k = 0u; k < 16u; k++) {
                q <<= 1;
                if (dx >= (span - dx)) { dx -= span - dx; q |= 1u; } else { dx += dx; }
            }
            *frac = (uint16_t)q;
        }
        i = s;`
    luts.set(
      name,
      `/* Prelookup, axis ${base}, mode ${mode}: index i of the axis point at or below x and the fraction (0..65535)
 * toward point i + 1. The search starts at the previous segment (*seg); outside the axis the edges are kept. */
static uint16_t ${name}(const ${T_} ax[], uint16_t n, ${T_} x, uint16_t *seg, uint16_t *frac)
{
    uint16_t s = *seg;
    uint16_t i;
    *frac = 0u;
    if (s > (uint16_t)(n - 2u)) { s = 0u; }
    if (x <= ax[0]) {
        s = 0u;
        i = 0u;
    } else if (x >= ax[n - 1u]) {
        s = (uint16_t)(n - 2u);
        i = (uint16_t)(n - 1u);
    } else {
        uint32_t dx;
        uint32_t span;
        while (x < ax[s]) { s--; }
        while (x >= ax[s + 1u]) { s++; }
        dx = (uint32_t)x - (uint32_t)ax[s];
        span = (uint32_t)ax[s + 1u] - (uint32_t)ax[s];
${tail}
    }
    *seg = s;
    return i;
}`,
    )
    return name
  }
  function needLerpF(): string {
    const name = 'mcu_lerp_f32'
    if (!luts.has(name))
      luts.set(
        name,
        `/* a + (b - a) * f, each operation rounded to float. */
static float ${name}(float a, float b, float f)
{
    float d = b - a;
    float p = d * f;
    return a + p;
}`,
      )
    return name
  }
  function needInterp1F(): string {
    const name = 'mcu_interp1_f32'
    if (luts.has(name)) return name
    const L = needLerpF()
    luts.set(
      name,
      `/* Curve, table f32: t[i] + (t[i + 1] - t[i]) * f. */
static float ${name}(const float t[], uint16_t i, float f)
{
    return (f == 0.0f) ? t[i] : ${L}(t[i], t[i + 1u], f);
}`,
    )
    return name
  }
  function needInterp2F(): string {
    const name = 'mcu_interp2_f32'
    if (luts.has(name)) return name
    const L = needLerpF()
    luts.set(
      name,
      `/* Map, table f32 (row = Y point, column = X point): along X, then along Y. */
static float ${name}(const float t[], uint16_t nx, uint16_t ix, float fx, uint16_t iy, float fy)
{
    uint32_t r = ((uint32_t)iy * nx) + ix;
    float r0 = (fx != 0.0f) ? ${L}(t[r], t[r + 1u], fx) : t[r];
    if (fy != 0.0f) {
        float r1 = (fx != 0.0f) ? ${L}(t[r + nx], t[r + nx + 1u], fx) : t[r + nx];
        r0 = ${L}(r0, r1, fy);
    }
    return r0;
}`,
    )
    return name
  }
  /** a + (b - a)·f / 65536 in a table of base, rounded as rnd (of the whole value), exactly in 32 bits: with
   *  d = |b - a|, d·f / 65536 = (d >> 16)·f + (d & 0xFFFF)·f / 65536. */
  /** zero and floor are the same on an unsigned table: one helper */
  const tableRnd = (base: IntBase, rnd: Rnd): Rnd => (base.startsWith('u') && rnd === 'zero' ? 'floor' : rnd)
  function needLerp(base: IntBase, rnd: Rnd): string {
    rnd = tableRnd(base, rnd)
    const name = `mcu_lerp_${base}_${rnd}`
    if (luts.has(name)) return name
    const T_ = W(base)
    const signed = base.startsWith('s')
    const inc = (c: string) => (signed ? `((${c}) ? 1 : 0)` : `((${c}) ? 1u : 0u)`)
    const UP: Record<Rnd, string> = { floor: '', zero: '', ceil: ` + ${inc('fr != 0u')}`, nearest: ` + ${inc('fr >= 32768u')}` }
    const DN: Record<Rnd, string> = { floor: ` - ${inc('fr != 0u')}`, zero: ` - ${inc('fr != 0u')}`, ceil: '', nearest: ` - ${inc('fr > 32768u')}` }
    let body: string
    if (!signed) body = `    return (b >= a) ? (${T_})((uint32_t)a + n${UP[rnd]}) : (${T_})((uint32_t)a - n${DN[rnd]});`
    else {
      // v = a ± n in int32_t (it lies between a and b); the rounding of the whole value depends on its sign
      const v = (op: string) => (base === 's32' ? `${s32()}((uint32_t)a ${op} n)` : `(int32_t)a ${op} (int32_t)n`)
      const fl = `(v${DN.floor})` // floor of a - n - fraction
      const up: Record<Rnd, string> = {
        floor: 'v',
        ceil: `v${UP.ceil}`,
        zero: `(v >= 0) ? v : (v + ${inc('fr != 0u')})`,
        nearest: `(v >= 0) ? (v + ${inc('fr >= 32768u')}) : (v + ${inc('fr > 32768u')})`,
      }
      const dn: Record<Rnd, string> = {
        floor: fl,
        ceil: 'v',
        zero: `(${fl} >= 0) ? ${fl} : v`,
        nearest: `(${fl} >= 0) ? (v - ${inc('fr > 32768u')}) : (v - ${inc('fr >= 32768u')})`,
      }
      const then = (e: string) => (e === 'v' ? '' : `        v = ${e};\n`)
      body = `    if (b >= a) {\n        v = ${v('+')};\n${then(up[rnd])}    } else {\n        v = ${v('-')};\n${then(dn[rnd])}    }\n    return (${T_})v;`
    }
    luts.set(
      name,
      `/* a + (b - a) * f / 65536, table ${base}, ${ROUNDED[rnd]} (of the whole value); exact in 32 bits */
static ${T_} ${name}(${T_} a, ${T_} b, uint16_t f)
{
    uint32_t d = (b >= a) ? ((uint32_t)b - (uint32_t)a) : ((uint32_t)a - (uint32_t)b);
    uint32_t lo = (d & 0xFFFFu) * f;
    uint32_t n = ((d >> 16) * f) + (lo >> 16);
    uint32_t fr = lo & 0xFFFFu;
${signed ? '    int32_t v;\n' : ''}${body}
}`,
    )
    return name
  }
  function needInterp1(base: IntBase, rnd: Rnd): string {
    rnd = tableRnd(base, rnd)
    const name = `mcu_interp1_${base}_${rnd}`
    if (luts.has(name)) return name
    const T_ = W(base)
    const L = needLerp(base, rnd)
    luts.set(
      name,
      `/* Curve, table ${base}: t[i] + (t[i + 1] - t[i]) * f / 65536, ${ROUNDED[rnd]}. */
static ${T_} ${name}(const ${T_} t[], uint16_t i, uint16_t f)
{
    return (f == 0u) ? t[i] : ${L}(t[i], t[i + 1u], f);
}`,
    )
    return name
  }
  function needInterp2(base: IntBase, rnd: Rnd): string {
    rnd = tableRnd(base, rnd)
    const name = `mcu_interp2_${base}_${rnd}`
    if (luts.has(name)) return name
    const T_ = W(base)
    const L = needLerp(base, rnd)
    luts.set(
      name,
      `/* Map, table ${base} (row = Y point, column = X point): along X, then along Y, each ${ROUNDED[rnd]}. */
static ${T_} ${name}(const ${T_} t[], uint16_t nx, uint16_t ix, uint16_t fx, uint16_t iy, uint16_t fy)
{
    uint32_t r = ((uint32_t)iy * nx) + ix;
    ${T_} r0 = (fx != 0u) ? ${L}(t[r], t[r + 1u], fx) : t[r];
    if (fy != 0u) {
        ${T_} r1 = (fx != 0u) ? ${L}(t[r + nx], t[r + nx + 1u], fx) : t[r + nx];
        r0 = ${L}(r0, r1, fy);
    }
    return r0;
}`,
    )
    return name
  }

  type Locals = Map<string, { type: string; dims: number[] }>
  /** Size of each index of an array, from the elements used. */
  const addArray = (arrays: Locals, base: string, type: string, subs: string) => {
    const ks = [...subs.matchAll(/\[\x01?(\d+)\]/g)].map((x) => Number(x[1]))
    const a = arrays.get(base) ?? arrays.set(base, { type, dims: ks.map(() => 0) }).get(base)!
    ks.forEach((k, i) => (a.dims[i] = Math.max(a.dims[i], k + 1)))
  }
  const ARRAY_EL = /^([^[]+)((?:\[\x01?\d+\])+)$/
  const stmt = (l: string): Item => ({ k: 's', lines: [tokenize(markers(l))] })

  /** An operation as items of C: the iterations of For Each Subsystems become array indexes; the elements of local
   *  arrays are assigned (the arrays are declared apart); an Enabled or If Action Subsystem becomes if (…) { … } else
   *  { … }, a Function-Call Subsystem { … } or for (…) { … }. */
  const callArgs = new Map<string, string>() // the arguments of each subroutine
  const itemOf = (o: Op, fn: Fn, locals: Locals): Item => {
    if (o.op === 'call') return stmt(`${o.fn}(${callArgs.get(o.fn)}); /* ${safe(o.note)} */`)
    if (o.op === 'when' && o.cond.k === 'pp') {
      // Variant Subsystem: #if / #elif … / #else / #endif, chosen when the C code is compiled
      const conds: (string | null)[] = []
      const notes: string[] = []
      const bodies: Item[][] = []
      let err: string | undefined
      for (let w: Extract<Op, { op: 'when' }> = o; ; ) {
        conds.push(w.cond.k === 'pp' ? w.cond.c : null)
        notes.push(safe(w.note))
        bodies.push(w.body.map((x) => itemOf(x, fn, locals)))
        err = w.noDefault
        const e = w.els
        if (e.length === 1 && e[0].op === 'when' && e[0].cond.k === 'pp') {
          w = e[0]
          continue
        }
        if (e.length) {
          conds.push(null)
          notes.push(safe(w.elsNote ?? ''))
          bodies.push(e.map((x) => itemOf(x, fn, locals)))
        }
        break
      }
      return { k: 'pp', conds, notes, bodies, decls: bodies.map(() => []), err }
    }
    if (o.op === 'when')
      return {
        k: 'if',
        head: [
          `/* ${safe(o.note)} */`,
          o.cond.k === 'const' && o.cond.v ? (o.times ? `for (uint32_t fcall_k = 0u; fcall_k < ${o.times}u; fcall_k++) {` : '{') : `if (${condC(o.cond, fn, true)}) {`,
        ].map((l) => tokenize(markers(l))),
        body: o.body.map((x) => itemOf(x, fn, locals)),
        els: o.els.map((x) => itemOf(x, fn, locals)),
      }
    let lines: string[]
    try {
      lines = emitOp(o, fn).map(markers)
    } catch (e) {
      if (!(e instanceof NoFit)) throw e
      noFit.push(`${o.note}: no exact form in 32-bit integers for these types: use smaller types or slopes`)
      lines = []
    }
    const dst = markers(o.dst)
    const m = ARRAY_EL.exec(dst)
    if (m && o.op !== 'set' && !(o.op === 'cset' && !o.decl)) {
      const T_ = cType(o.t)
      lines = lines.filter((l) => l !== `    ${T_} ${dst};`).map((l) => l.replace(`    ${T_} ${dst} = `, `    ${dst} = `))
      addArray(locals, m[1], T_, m[2])
    }
    return { k: 's', lines: lines.map((l) => tokenize(l.slice(4))) }
  }

  // ---- functions
  const fnText: string[] = []
  const hText: string[] = []
  for (const fn of prog.fns) {
    const N = fn.name
    const inArg = fn.inputs.length ? `const ${N}_in_t *in` : ''
    const stepArgs = [inArg, fn.outShapes.length ? `${N}_out_t *out` : ''].filter((x) => x).join(', ') || 'void'
    hText.push(`/* ---- ${N} */`)
    if (fn.inputs.length) {
      hText.push('typedef struct {')
      for (const v of fn.inShapes) hText.push(...declSig(v.name, v.s, '    '))
      hText.push(`} ${N}_in_t;`, '')
    }
    if (fn.outShapes.length) {
      hText.push('typedef struct {')
      for (const v of fn.outShapes) hText.push(...declSig(v.name, v.s, '    '))
      hText.push(`} ${N}_out_t;`, '')
    }
    hText.push(`void ${N}_init(void);`, `void ${N}_step(${stepArgs});`, '')
    if (fn.measures.length) {
      hText.push(`/* ${N}: measured signals, updated at each call of ${N}_step() */`)
      for (const m of fn.measureShapes) {
        const info = `${m.unit ? 'unit ' + safe(m.unit) : ''}${m.desc ? (m.unit ? ': ' : '') + safe(m.desc) : ''}`
        if (m.s.k === 'bus') {
          hText.push('typedef struct {', ...m.s.fields.flatMap((f) => declSig(f.name, f.t, '    ')), `} ${m.name}_t;`)
          hText.push(`extern ${m.name}_t ${m.name};${info ? ` /* ${info} */` : ''}`)
        } else {
          const d = declSig(m.name, m.s, '')[0].replace(/ \*\/$/, info ? `, ${info} */` : ' */')
          hText.push('extern ' + d)
        }
      }
      hText.push('')
    }

    const readOnly = (base: string) => base.startsWith('in->') || prog.calTypes.has(base) || fn.consts.some((c) => c.name === base)
    // subroutines (static functions; a Function-Call Subsystem runs as its body) and _step first: with Variant
    // Subsystems, what they use only under some #if is declared under the same condition
    const subCode = fn.subs.map((sub) => {
      const one = sub.body.length === 1 && sub.body[0].op === 'when' ? sub.body[0] : null
      const ops = one && one.cond.k === 'const' && one.cond.v && !one.times ? one.body : sub.body
      const locals: Locals = new Map()
      const items = fuse(roll(ops.map((o) => itemOf(o, fn, locals))), readOnly)
      const shared = localize([items], locals)
      const code = render(items, '    ')
      const withIn = inArg !== '' && code.some((l) => l.includes('in->') || /[(,] ?in[,)]/.test(l))
      const ps = [...(withIn ? [`const ${N}_in_t *in`] : []), ...sub.params.map((x) => (x.array ? `const ${cType(x.t)} ${x.name}[]` : `${cType(x.t)} ${x.name}`))]
      callArgs.set(sub.name, [...(withIn ? ['in'] : []), ...sub.params.map((x) => x.name)].join(', '))
      const decls = [...shared].map(([b, a]) => `    ${a.type} ${b}${a.dims.map((x) => `[${x}]`).join('')};`)
      return { sub, params: [...(withIn ? ['in'] : []), ...sub.params.map((x) => x.name)], head: [`/* ${safe(sub.note)} */`, `static void ${sub.name}(${ps.join(', ') || 'void'})`, '{'], decls, code }
    })
    const locals: Locals = new Map()
    // the blocks and then the outputs: loops of the same size side by side become one loop
    const main = fuse(roll([...fn.ops.map((o) => itemOf(o, fn, locals)), ...fn.outputs.map((o) => stmt(`out->${o.name} = ${opnd(o.src, o.t)};`))]), readOnly)
    const measItems = fuse(roll(fn.measures.filter((x) => !x.guarded).map((m) => stmt(`${m.name} = ${opnd(m.src, m.t)};`))), readOnly)
    const upItems = fuse(roll(fn.updates.map((u) => stmt(`${u.dst} = ${opnd(u.src)};`))), readOnly)
    // local arrays used in more than one loop (or outside loops); the large ones are static: off the stack
    const stepShared = localize([main, measItems, upItems], locals)
    // Protected data stores: copied at the start and written back at the end, each time in a critical section
    const copy = (dst: string, src: string, n: number) => (n > 1 ? [`        for (uint32_t copy_k = 0u; copy_k < ${n}u; copy_k++) {`, `            ${dst}[copy_k] = ${src}[copy_k];`, '        }'] : [`        ${dst} = ${src};`])
    const critical = (title: string, lines: string[]) => (lines.length ? [`    /* ${title} */`, '    {', `        ${prog.critical.enter}();`, ...lines, `        ${prog.critical.exit}();`, '    }'] : [])
    const copyIn = critical('copies of the Protected data stores', fn.copies.flatMap((x) => copy(x.local, x.store, x.n)))
    const copyBack = critical('Protected data stores written back', fn.copies.filter((x) => x.back).flatMap((x) => copy(x.store, x.local, x.n)))
    const code = [
      ...(copyIn.length ? [...copyIn, ''] : []),
      ...render(main, '    '),
      ...(measItems.length ? ['', '    /* measured signals */', ...render(measItems, '    ')] : []),
      ...(upItems.length ? ['', '    /* Delay: value for the next call */', ...render(upItems, '    ')] : []),
      ...(copyBack.length ? ['', ...copyBack] : []),
    ]

    // #if conditions of the names used in the function (subroutines: as their calls); without variants, none
    const pp = opsOf(fn).some((o) => o.op === 'when' && o.cond.k === 'pp')
    const stepUses = new Map<string, Guard>()
    const subUses = subCode.map((s) => [s.sub.name, new Map<string, Guard>()] as [string, Map<string, Guard>])
    if (pp) {
      usesOf(code.join('\n'), ALWAYS, stepUses)
      subCode.forEach((s, i) => usesOf(s.code.join('\n'), ALWAYS, subUses[i][1]))
    }
    const { uses, unitG: subG } = pp ? unitGuards(stepUses, subUses) : { uses: stepUses, unitG: new Map<string, Guard>() }
    const gOf = (n: string): Guard => uses.get(n) ?? ALWAYS
    /** (void)x; for the parameters that some configurations of the variant controls do not read */
    const unread = (u: Map<string, Guard>, params: string[]) =>
      params.filter((x) => u.has(x) && !isAlways(u.get(x)!)).map((x) => `    (void)${x}; /* not read in every variant */`)

    // a state that no function reads or writes (e.g. the counter of a state that is never entered) is dropped
    const named = new Set<string>()
    for (const l of [...code, ...subCode.flatMap((x) => x.code)]) for (const w of l.match(/[A-Za-z_]\w*/g) ?? []) named.add(w)
    const states = fn.states.filter((x) => named.has(markers(x.name).replace(/\[.*$/, '')))

    const body: string[] = []
    if (fn.consts.length) {
      body.push(`/* ---- ${N}: Constant blocks with a vector value */`)
      body.push(
        ...guardedList(
          fn.consts.map((c) => ({
            g: gOf(c.name),
            line: `static const ${cType(c.t)} ${c.name}[${c.values.length}] = { ${c.values.map((v) => ('q' in v ? lit(v.q, c.t.k === 'int' ? c.t.base : 'f32') : opnd(v))).join(', ')} }; /* ${comment(c.t)} */`,
          })),
        ),
      )
      body.push('')
    }
    if (states.length) {
      body.push(`/* ---- ${N}: state kept between calls of ${N}_step() */`)
      const arrays: Locals = new Map()
      const first = new Map<string, (typeof states)[number]>()
      for (const s of states) {
        const m = ARRAY_EL.exec(markers(s.name))
        const base = m ? m[1] : markers(s.name)
        if (!first.has(base)) first.set(base, s)
        if (m) addArray(arrays, base, cType(s.t), m[2])
      }
      body.push(
        ...guardedList(
          [...first].map(([base, s]) => ({
            g: gOf(base),
            line: `static ${cType(s.t)} ${base}${(arrays.get(base)?.dims ?? []).map((x) => `[${x}]`).join('')}${s.noInit ? initializer(states.filter((x) => x.name === base || x.name.startsWith(base + '['))) : ''}; /* ${s.what}${s.what.startsWith('LUT') ? '' : ', ' + comment(s.t)} */`,
          })),
        ),
      )
      body.push('')
    }
    if (fn.measures.length) {
      body.push(`/* ---- ${N}: measured signals */`)
      for (const m of fn.measureShapes) body.push(m.s.k === 'bus' ? `${m.name}_t ${m.name};` : declSig(m.name, m.s, '')[0].replace(/ \/\*.*\*\/$/, ''))
      body.push('')
    }
    body.push(`void ${N}_init(void)`, '{')
    // the values of each #if condition together
    const inits = new Map<string, { g: Guard; items: Item[] }>()
    const init = (name: string, line: string) => {
      const g = gOf(markers(name).replace(/\[.*$/, ''))
      const k = JSON.stringify(isAlways(g) ? ALWAYS : g)
      ;(inits.get(k) ?? inits.set(k, { g, items: [] }).get(k)!).items.push(stmt(line))
    }
    for (const m of fn.measures) init(m.name, `${m.name} = ${m.t.k === 'f32' ? '0.0f' : lit(0n, m.t.base)};`)
    for (const s of states) if (!s.noInit) init(s.name, `${s.name} = ${'q' in s.init ? lit(s.init.q, s.t.k === 'int' ? s.t.base : 'f32') : opnd(s.init)};`)
    for (const x of prog.stores)
      if (fn.stores.includes(x.name) && !x.noInit)
        for (let k = 0; k < x.n; k++) init(x.name, `${elName(x.name, x.n, k)} = ${'q' in x.init ? lit(x.init.q, x.t.k === 'int' ? x.t.base : 'f32') : opnd(x.init)};`)
    const initItems = [...inits.values()].flatMap((x) => (isAlways(x.g) ? x.items : [{ k: 'pp', conds: [guardC(x.g)], notes: [''], bodies: [x.items], decls: [[]] } as Item]))
    for (const l of render(fuse(roll(initItems), readOnly), '    ')) body.push(l)
    if (!initItems.length) body.push('    /* no state */')
    body.push('}', '')
    subCode.forEach((s, i) => {
      const lines = [...s.head, ...s.decls, ...unread(subUses[i][1], s.params), ...s.code, '}']
      body.push(...guarded(subG.get(s.sub.name) ?? ALWAYS, lines), '')
    })
    body.push(`void ${N}_step(${stepArgs})`, '{')
    for (const [base, a] of stepShared) {
      const n = a.dims.reduce((x, y) => x * y, 1)
      body.push(`    ${n >= 64 ? 'static ' : ''}${a.type} ${base}${a.dims.map((x) => `[${x}]`).join('')};${n >= 64 ? ' /* static: kept off the stack */' : ''}`)
    }
    if (stepShared.size) body.push('')
    // inputs that the model does not read (its values decide nothing)
    if (inArg && !code.some((l) => l.includes('in->') || /[(,] ?in[,)]/.test(l))) body.push('    (void)in; /* no input is read */')
    else if (inArg) body.push(...unread(stepUses, ['in']))
    for (const l of code) body.push(l) // a loop: a very long function would overflow the arguments of push(...)
    body.push('}', '')
    fnText.push(body.join('\n'))
  }

  // ---- helpers actually used
  const helpers: string[] = []
  // a helper is stored after the helpers it calls; a helper registered by a form that was then not taken is dropped
  const code = fnText.join('\n') + [...luts.values()].join('\n')
  const kept = new Set(helperSrc.keys())
  for (let changed = true; changed; ) {
    changed = false
    for (const k of kept) {
      const re = new RegExp(`\\b${k}\\b`)
      const used = re.test(code) || [...kept].some((o) => o !== k && re.test(helperSrc.get(o)!))
      if (!used) {
        kept.delete(k)
        changed = true
      }
    }
  }
  // with Variant Subsystems: each helper and lookup function under the #if conditions of its uses
  const ppNames = new Set<string>()
  const walkPP = (ops: Op[]) =>
    ops.forEach((o) => {
      if (o.op !== 'when') return
      if (o.cond.k === 'pp') variantNames(o.cond.e, ppNames)
      walkPP(o.body)
      walkPP(o.els)
    })
  prog.fns.forEach((f) => (walkPP(f.ops), f.subs.forEach((x) => walkPP(x.body))))
  let unitG = new Map<string, Guard>()
  if (ppNames.size) {
    const main = new Map<string, Guard>()
    usesOf(fnText.join('\n'), ALWAYS, main)
    const units = [...[...helperSrc].filter(([k]) => kept.has(k)), ...luts].map(([k, src]) => {
      const rel = new Map<string, Guard>()
      usesOf(src, ALWAYS, rel)
      rel.delete(k) // its own name, in its definition
      return [k, rel] as [string, Map<string, Guard>]
    })
    unitG = unitGuards(main, units).unitG
  }
  const unit = (k: string, src: string) => guarded(unitG.get(k) ?? ALWAYS, [src]).join('\n')
  for (const [k, src] of helperSrc) if (kept.has(k)) helpers.push(unit(k, src))

  const stores = prog.stores.filter((x) => prog.fns.some((f) => f.stores.includes(x.name)))
  const includes = ['#include <stdint.h>', '#include <stdbool.h>']
  const cIncludes = [`#include "${H}.h"`, `#include "${H}_cal.h"`, '#include <limits.h>', ...(usesFloat ? ['#include <float.h>'] : []), ...(usesMath ? ['#include <math.h>'] : [])]
  const guard = (n: string) => n.toUpperCase().replace(/[^A-Z0-9]/g, '_') + '_H'

  const h = [
    banner(`${H}.h: functions of the model (one _init and one _step per task)`),
    `#ifndef ${guard(H)}`,
    `#define ${guard(H)}`,
    '',
    ...includes,
    '',
    ...(stores.length
      ? [
          '/* ---- data stores of the root: read and written by the functions; your code may also set them before calling a function */',
          ...stores.map((x) => `extern ${cType(x.t)} ${x.name}${x.n > 1 ? `[${x.n}]` : ''}; /* ${comment(x.t)}${x.noInit ? ', not set by _init()' : ''} */`),
          '',
        ]
      : []),
    ...hText,
    `#endif /* ${guard(H)} */`,
    '',
  ].join('\n')

  const c = [
    banner(`${H}.c: functions of the model`),
    ...cIncludes,
    '',
    '/* the integer arithmetic of this code is that of a 32-bit int (integer promotions): not for 8 or 16-bit processors */',
    '#if INT_MAX < 2147483647',
    '#error "this code needs an int of at least 32 bits"',
    '#endif',
    ...(usesFloat ? ['', '/* f32: each operation must be rounded to float, as in the simulation: compile without fused multiply-add', ' * (GCC: -ffp-contract=off) and with single precision evaluation (FLT_EVAL_METHOD 0). */'] : []),
    '',
    ...(ppNames.size
      ? [
          '/* ---- variant controls: macros set when the code is compiled (e.g. -DNAME=1); they choose the choices of the Variant Subsystems */',
          ...[...ppNames].sort().flatMap((n) => [`#ifndef ${n}`, `#error "define the variant control ${n} when compiling (e.g. -D${n}=1)"`, '#endif']),
          '',
        ]
      : []),
    ...(prog.fns.some((f) => f.copies.length)
      ? [
          `/* ---- critical section around the copies of the Protected data stores: define these macros when compiling, with the`,
          ` * functions of your MCU or RTOS that disable and enable the interrupts; without them, the copies are not protected */`,
          ...[prog.critical.enter, prog.critical.exit].flatMap((m) => [`#ifndef ${m}`, `#define ${m}()`, '#endif']),
          '',
        ]
      : []),
    ...(helpers.length ? ['/* ---- integer helpers */', helpers.join('\n\n'), ''] : []),
    ...(luts.size ? ['/* ---- lookup tables (only the type combinations used in the model) */', [...luts].map(([k, src]) => unit(k, src)).join('\n\n'), ''] : []),
    ...(stores.length
      ? [
          '/* ---- data stores of the root: set to their initial values by the _init() of the functions that use them */',
          ...stores.map((x) => `${cType(x.t)} ${x.name}${x.n > 1 ? `[${x.n}]` : ''}${x.noInit ? initializer(Array.from({ length: x.n }, () => x)) : ''}; /* ${comment(x.t)}${x.noInit ? ', not set by _init()' : ''} */`),
          '',
        ]
      : []),
    ...fnText,
  ].join('\n')

  if (noFit.length) throw new CGenError([...new Set(noFit)])
  if (/\b(u?int64_t|long long|double)\b|\d+LL\b/.test(h + c)) throw new Error('internal: a 64-bit type in the generated code')
  const { calH, calC } = calFiles(prog.cals, H, banner, guard)
  const same = sameNames([h, c, calH, calC].join('\n'))
  if (same.length) throw new CGenError(same)
  return [
    { name: `${H}.h`, text: h },
    { name: `${H}.c`, text: c },
    { name: `${H}_cal.h`, text: calH },
    { name: `${H}_cal.c`, text: calC },
  ]
}

/** MISRA C: the names declared outside functions differ in their first 63 characters (rule 5.2), and those
 *  seen from other files (not static) in their first 31 (rule 5.1). */
function sameNames(code: string): string[] {
  const groups = new Map<string, Set<string>>()
  const add = (n: number, name: string) => {
    if (name.length <= n) return
    const k = `${n}:${name.slice(0, n)}`
    ;(groups.get(k) ?? groups.set(k, new Set()).get(k)!).add(name)
  }
  for (const l of code.split('\n')) {
    const m = /^(?:(?:extern|static|const)\s+)*\w+\s+\**(\w+)\s*[[(;=]/.exec(l) ?? /^}\s*(\w+);/.exec(l)
    if (!m) continue
    add(63, m[1])
    if (!l.startsWith('static ') && !l.startsWith('}')) add(31, m[1])
  }
  return [...groups]
    .filter(([, n]) => n.size > 1)
    .map(([k, n]) => `C names equal in their first ${k.split(':')[0]} characters (MISRA C): ${[...n].join(', ')}: give shorter or different names`)
}

const CAL_ORDER = ['axis', 'scalar', 'array', 'curve', 'map']

function calFiles(cals: CalVar[], H: string, banner: (w: string) => string, guard: (n: string) => string) {
  const decl: string[] = []
  const defs: string[] = []
  const fmtQ = (c: CalVar, q: bigint, v: number) => (c.t.k === 'f32' ? flit(v) : lit(q, c.t.base))
  const phys = (v: number) => String(Number(v.toPrecision(10)))
  const sorted = cals.slice().sort((a, b) => CAL_ORDER.indexOf(a.cal.kind) - CAL_ORDER.indexOf(b.cal.kind) || a.cal.name.localeCompare(b.cal.name))
  for (const c of sorted) {
    const T_ = cType(c.t)
    const info = `${c.cal.kind}, ${comment(c.t)}${c.cal.unit ? ', unit ' + safe(c.cal.unit) : ''}${c.cal.desc ? ': ' + safe(c.cal.desc) : ''}`
    const k = c.cal.kind
    if (k === 'scalar') {
      decl.push(`extern const ${T_} ${c.cal.name}; /* ${info} */`)
      defs.push(`/* ${info}; physical ${phys(c.cal.value ?? 0)} */`, `const ${T_} ${c.cal.name} = ${fmtQ(c, c.q[0], c.cal.value ?? 0)};`, '')
    } else if (k === 'array' || k === 'axis' || k === 'curve') {
      const vals = c.cal.values ?? []
      const n = vals.length
      decl.push(`extern const ${T_} ${c.cal.name}[${n}]; /* ${info}${k === 'curve' ? ', axis ' + c.cal.axis : ''} */`)
      defs.push(
        `/* ${info}${k === 'curve' ? ', axis ' + c.cal.axis : ''}\n * physical: ${vals.map(phys).join(' ')} */`,
        `const ${T_} ${c.cal.name}[${n}] = { ${vals.map((v, i) => fmtQ(c, c.q[i], v)).join(', ')} };`,
        '',
      )
    } else {
      const t = c.cal.table ?? []
      const ny = t.length
      const nx = t[0]?.length ?? 0
      decl.push(`extern const ${T_} ${c.cal.name}[${ny}][${nx}]; /* ${info}, rows ${c.cal.yAxis}, columns ${c.cal.xAxis} */`)
      defs.push(`/* ${info}\n * rows = ${c.cal.yAxis} (${ny} points), columns = ${c.cal.xAxis} (${nx} points) */`, `const ${T_} ${c.cal.name}[${ny}][${nx}] = {`)
      t.forEach((row, r) =>
        defs.push(`    { ${row.map((v, i) => fmtQ(c, c.q[r * nx + i], v)).join(', ')} }${r < ny - 1 ? ',' : ''} /* ${row.map(phys).join(' ')} */`),
      )
      defs.push('};', '')
    }
  }
  const calH = [banner(`${H}_cal.h: calibrations`), `#ifndef ${guard(H + '_cal')}`, `#define ${guard(H + '_cal')}`, '', '#include <stdint.h>', '#include <stdbool.h>', '', ...decl, '', `#endif /* ${guard(H + '_cal')} */`, ''].join('\n')
  const calC = [banner(`${H}_cal.c: calibrations (stored integers; physical values in the comments)`), `#include "${H}_cal.h"`, '', ...defs].join('\n')
  return { calH, calC }
}
