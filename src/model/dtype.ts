// Signal data types.
//
//   u8 s8 u16 s16 u32 s32     integers
//   fix(u16, 0.1, -40)        fixed point: physical value V = slope * Q + bias (Q = stored integer)
//   fix(u16, 1/204.6)         slope written as a fraction: kept exact (1/204.6 has no exact decimal)
//   bool                      0 / 1
//   f32                       single precision float (in blocks only if a function input or calibration is f32)
//
// Integers are fixed point with slope 1 and bias 0, so both share one representation.

import { type Rat, fromNumber, div } from './rational'

export type IntBase = 'u8' | 's8' | 'u16' | 's16' | 'u32' | 's32'

export type DataType =
  | { k: 'fix'; base: IntBase; slope: number; bias: number; sr?: Rat; st?: string } // sr, st: exact slope and its text, when written as a fraction
  | { k: 'bool' }
  | { k: 'f32' }

const INT_BASES: IntBase[] = ['u8', 's8', 'u16', 's16', 'u32', 's32']

export const INT_INFO: Record<IntBase, { bits: number; signed: boolean; min: number; max: number; c: string }> = {
  u8: { bits: 8, signed: false, min: 0, max: 255, c: 'uint8_t' },
  s8: { bits: 8, signed: true, min: -128, max: 127, c: 'int8_t' },
  u16: { bits: 16, signed: false, min: 0, max: 65535, c: 'uint16_t' },
  s16: { bits: 16, signed: true, min: -32768, max: 32767, c: 'int16_t' },
  u32: { bits: 32, signed: false, min: 0, max: 4294967295, c: 'uint32_t' },
  s32: { bits: 32, signed: true, min: -2147483648, max: 2147483647, c: 'int32_t' },
}

/** Parses "u16", "fix(u16, 0.1, -40)", "bool", "f32". Returns an error text instead of a type when invalid. */
export function parseType(text: string): DataType | string {
  const s = text.trim().replace(/\s+/g, '')
  if (s === '') return 'empty type'
  if (s === 'bool') return { k: 'bool' }
  if (s === 'f32') return { k: 'f32' }
  if (s === 'f64' || s === 'double') return '64-bit float is not supported'
  if ((INT_BASES as string[]).includes(s)) return { k: 'fix', base: s as IntBase, slope: 1, bias: 0 }
  const m = /^fix\((u8|s8|u16|s16|u32|s32),([^,]+)(?:,([^,]+))?\)$/.exec(s)
  if (!m) return 'expected u8 s8 u16 s16 u32 s32, fix(base, slope, bias), bool or f32'
  const bias = m[3] === undefined ? 0 : Number(m[3])
  if (!Number.isFinite(bias)) return 'bias must be a number'
  const f = /^([^/]+)\/([^/]+)$/.exec(m[2])
  if (f) {
    const a = Number(f[1])
    const b = Number(f[2])
    if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return 'slope must be a number > 0 or a fraction a/b of numbers > 0'
    const sr = div(fromNumber(a), fromNumber(b))
    if (sr.d === 1n) return { k: 'fix', base: m[1] as IntBase, slope: Number(sr.n), bias }
    return { k: 'fix', base: m[1] as IntBase, slope: a / b, bias, sr, st: `${a}/${b}` }
  }
  const slope = Number(m[2])
  if (!Number.isFinite(slope) || slope <= 0) return 'slope must be a number > 0 or a fraction a/b of numbers > 0'
  return { k: 'fix', base: m[1] as IntBase, slope, bias }
}

/** Canonical text, as stored in the model file. */
export function typeToText(t: DataType): string {
  if (t.k !== 'fix') return t.k
  if (t.slope === 1 && t.bias === 0 && !t.sr) return t.base
  const sl = t.st ?? num(t.slope)
  return t.bias === 0 ? `fix(${t.base}, ${sl})` : `fix(${t.base}, ${sl}, ${num(t.bias)})`
}

/** Short label for wires and blocks: "u16", "u16 S0.1 B-40". */
export function typeLabel(t: DataType): string {
  if (t.k !== 'fix') return t.k
  let s: string = t.base
  if (t.st) s += ` S${t.st}`
  else if (t.slope !== 1) s += ` S${num(t.slope)}`
  if (t.bias !== 0) s += ` B${num(t.bias)}`
  return s
}

function typeFamily(t: DataType): 'int' | 'fix' | 'bool' | 'float' {
  if (t.k === 'bool') return 'bool'
  if (t.k === 'f32') return 'float'
  return t.slope === 1 && t.bias === 0 && !t.sr ? 'int' : 'fix'
}

/** Exact slope of a fixed point type. */
export function slopeRat(t: Extract<DataType, { k: 'fix' }>): Rat {
  return t.sr ?? fromNumber(t.slope)
}

/** Fixed point type from an exact slope: a fraction keeps its exact value, a decimal is written as one. */
export function withSlope(base: IntBase, r: Rat, bias = 0): DataType {
  let e = r.d / (r.d & -r.d) // a denominator with only factors 2 and 5: the slope has an exact decimal
  while (e % 5n === 0n) e /= 5n
  if (e === 1n) return { k: 'fix', base, slope: Number((Number(r.n) / Number(r.d)).toPrecision(12)), bias }
  return { k: 'fix', base, slope: Number(r.n) / Number(r.d), bias, sr: r, st: `${r.n}/${r.d}` }
}

/** Physical range and resolution covered by the type. */
export function typeRange(t: DataType): { min: number; max: number; res: number } | null {
  if (t.k === 'bool') return { min: 0, max: 1, res: 1 }
  if (t.k === 'f32') return null
  const i = INT_INFO[t.base]
  return { min: t.slope * i.min + t.bias, max: t.slope * i.max + t.bias, res: t.slope }
}

export function sameType(a: DataType, b: DataType): boolean {
  if (a.k !== b.k) return false
  if (a.k === 'fix' && b.k === 'fix') {
    if (a.sr || b.sr) {
      const x = slopeRat(a)
      const y = slopeRat(b)
      return a.base === b.base && x.n === y.n && x.d === y.d && a.bias === b.bias
    }
    return a.base === b.base && a.slope === b.slope && a.bias === b.bias
  }
  return true
}

function num(v: number): string {
  return String(Number(v.toPrecision(12)))
}

/** What converting a signal from type a to type b does to the physical value (shown to the user). */
export function conversionInfo(a: DataType, b: DataType, rounding: string, overflow: string): { text: string; level: 'ok' | 'warn' }[] {
  const out: { text: string; level: 'ok' | 'warn' }[] = []
  if (sameType(a, b)) return [{ text: 'same type: no conversion', level: 'ok' }]
  const ra = typeRange(a)
  const rb = typeRange(b)
  // range: input values the output cannot hold
  if (ra && rb) {
    const act = overflow === 'wrap' ? 'wraps around' : 'saturates'
    if (ra.min < rb.min - 1e-12) out.push({ text: `${act} below ${fmtv(rb.min)} (input goes down to ${fmtv(ra.min)})`, level: 'warn' })
    if (ra.max > rb.max + 1e-12) out.push({ text: `${act} above ${fmtv(rb.max)} (input goes up to ${fmtv(ra.max)})`, level: 'warn' })
    if (ra.min >= rb.min - 1e-12 && ra.max <= rb.max + 1e-12) out.push({ text: 'full input range fits: no saturation', level: 'ok' })
    // resolution: every input step must be a whole number of output steps, and the biases must line up
    const ratio = ra.res / rb.res
    const offset = (ra.min - rb.min) / rb.res
    const whole = (v: number) => Math.abs(v - Math.round(v)) < 1e-9
    if (whole(ratio) && whole(offset)) out.push({ text: 'every input value is exact in the output', level: 'ok' })
    else out.push({ text: `rounded (${rounding}) to steps of ${fmtv(rb.res)}; input steps are ${fmtv(ra.res)}`, level: 'warn' })
  } else if (b.k === 'f32') {
    out.push({ text: 'to f32: exact for values up to 2^24 steps', level: 'ok' })
  } else if (a.k === 'f32' && rb) {
    out.push({ text: `from f32: rounded (${rounding}) to steps of ${fmtv(rb.res)}, ${overflow === 'wrap' ? 'wraps' : 'saturates'} outside ${fmtv(rb.min)} … ${fmtv(rb.max)}`, level: 'warn' })
  }
  return out
}

function fmtv(v: number): string {
  return String(Number(v.toPrecision(10)))
}

/** Stored integer of a physical value (nearest), the value it really represents, and whether it fits. */
export function quantizeValue(v: number, t: DataType): { q: number; back: number; exact: boolean; inRange: boolean } {
  if (t.k === 'f32') {
    const back = Math.fround(v)
    return { q: back, back, exact: back === v, inRange: Number.isFinite(back) }
  }
  if (t.k === 'bool') return { q: v ? 1 : 0, back: v ? 1 : 0, exact: v === 0 || v === 1, inRange: v === 0 || v === 1 }
  const i = INT_INFO[t.base]
  const q = Math.round((v - t.bias) / t.slope)
  const back = Number((t.slope * q + t.bias).toPrecision(12))
  return { q, back, exact: Math.abs(back - v) <= 1e-9 * Math.max(1, Math.abs(v)), inRange: q >= i.min && q <= i.max }
}

// ------------------------------------------------------------------------------------------------ signals

/** What a wire carries: one value (DataType), a vector of values of one type (C array), a bus of named
 *  elements of any type (C struct), or the activation of an If action subsystem. */
export type Sig = DataType | { k: 'vec'; el: DataType; n: number } | { k: 'bus'; fields: { name: string; t: Sig }[] } | { k: 'action' } | { k: 'fcall' }

/** A C identifier: letters, digits and _, not starting with a digit. */
export const isIdent = (s: string) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(s)

/** Parses a signal type: a data type, "u16[3]", "fix(u16, 0.1)[4]", "bus(rpm: u16, map: fix(u16, 0.1), v: s8[2])". */
export function parseSig(text: string): Sig | string {
  const s = text.trim()
  if (/^bus\s*\(/.test(s)) {
    if (!s.endsWith(')')) return 'bus(...): missing )'
    const inner = s.slice(s.indexOf('(') + 1, -1)
    // split at the commas that are not inside parentheses
    const parts: string[] = []
    let depth = 0
    let start = 0
    for (let i = 0; i < inner.length; i++) {
      const c = inner[i]
      if (c === '(') depth++
      else if (c === ')') depth--
      else if (c === ',' && depth === 0) {
        parts.push(inner.slice(start, i))
        start = i + 1
      }
    }
    parts.push(inner.slice(start))
    if (inner.trim() === '') return 'bus(...) needs at least one element: bus(name: type, ...)'
    const fields: { name: string; t: Sig }[] = []
    for (const part of parts) {
      const m = /^\s*([^:]+?)\s*:\s*(.+)$/s.exec(part)
      if (!m) return `bus element "${part.trim()}": write name: type`
      if (!isIdent(m[1])) return `bus element name "${m[1]}": letters, digits and _`
      if (fields.some((f) => f.name === m[1])) return `bus element "${m[1]}" appears twice`
      const t = parseSig(m[2])
      if (typeof t === 'string') return `bus element ${m[1]}: ${t}`
      fields.push({ name: m[1], t })
    }
    return { k: 'bus', fields }
  }
  const m = /^(.*?)\s*\[\s*(\d+)\s*\]$/s.exec(s)
  if (m) {
    const n = Number(m[2])
    if (!Number.isInteger(n) || n < 1 || n > 65535) return 'vector size: an integer from 1 to 65535'
    const el = parseType(m[1])
    if (typeof el === 'string') return el
    return n === 1 ? el : { k: 'vec', el, n }
  }
  return parseType(s)
}

export function isData(s: Sig): s is DataType {
  return s.k === 'fix' || s.k === 'bool' || s.k === 'f32'
}

/** Signal of a port block from its Type and Port dimensions. Type inherit and dims -1 take the arriving signal
 *  `inherited` (null while unknown). */
export function portSig(typeText: string, dims: number, inherited?: Sig | null): Sig | string | null {
  if (!Number.isInteger(dims) || dims === 0 || dims < -1 || dims > 65535) return 'Port dimensions: -1, or an integer from 1 to 65535'
  if (typeText.trim() === 'inherit') {
    if (!inherited) return null
    if (dims === -1) return inherited
    const el = elemOf(inherited)
    if (!el) return dims === 1 ? inherited : 'Port dimensions of a bus: 1 or -1'
    return dims > 1 ? { k: 'vec', el, n: dims } : el
  }
  const t = parseSig(typeText)
  if (typeof t === 'string') return t
  if (t.k === 'vec') return 'set the size in Port dimensions'
  if (dims === 1) return t
  if (!isData(t)) return dims === -1 ? t : 'Port dimensions of a bus: 1 or -1'
  if (dims > 1) return { k: 'vec', el: t, n: dims }
  if (!inherited) return null
  const n = widthOf(inherited)
  return n > 1 ? { k: 'vec', el: t, n } : t
}

/** Element type of a value or vector (null for a bus, an action or a function call). */
export function elemOf(s: Sig): DataType | null {
  return isData(s) ? s : s.k === 'vec' ? s.el : null
}

/** Number of elements of a value or vector (1 or n); 0 for a bus, an action or a function call. */
export function widthOf(s: Sig): number {
  return isData(s) ? 1 : s.k === 'vec' ? s.n : 0
}

/** Short label for wires: "u16[3]", "bus(rpm, map)". */
export function sigLabel(s: Sig): string {
  if (isData(s)) return typeLabel(s)
  if (s.k === 'vec') return `${typeLabel(s.el)}[${s.n}]`
  if (s.k === 'bus') return `bus(${s.fields.map((f) => f.name).join(', ')})`
  return s.k === 'fcall' ? 'fcn_call' : 'action' // fcn_call: as Simulink shows a function-call line
}

export function sigFamily(s: Sig): 'int' | 'fix' | 'bool' | 'float' | 'bus' | 'action' | 'fcall' {
  if (s.k === 'bus' || s.k === 'action' || s.k === 'fcall') return s.k
  return typeFamily(elemOf(s)!)
}

export function sameSig(a: Sig, b: Sig): boolean {
  if (isData(a) || isData(b)) return isData(a) && isData(b) && sameType(a, b)
  if (a.k !== b.k) return false
  if (a.k === 'vec' && b.k === 'vec') return a.n === b.n && sameType(a.el, b.el)
  if (a.k === 'bus' && b.k === 'bus') return a.fields.length === b.fields.length && a.fields.every((f, i) => f.name === b.fields[i].name && sameSig(f.t, b.fields[i].t))
  return true
}

/** The values of a signal, in order, with their place in C: "", "[1]", ".rpm", ".v[0]". */
export function leavesOf(s: Sig, path = ''): { path: string; t: DataType }[] {
  if (isData(s)) return [{ path, t: s }]
  if (s.k === 'vec') return Array.from({ length: s.n }, (_, i) => ({ path: `${path}[${i}]`, t: s.el }))
  if (s.k === 'bus') return s.fields.flatMap((f) => leavesOf(f.t, `${path}.${f.name}`))
  return []
}
