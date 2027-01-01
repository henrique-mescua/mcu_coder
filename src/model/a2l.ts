// A2L (ASAP2) fragment: calibrations (CHARACTERISTIC, AXIS_PTS) and measured signals (MEASUREMENT), with the
// conversions and record layouts they need. No PROJECT, MODULE, MOD_COMMON or IF_DATA: the file is meant for
// /include inside the MODULE of the project A2L, which also sets the byte order. Every address is 0x0: an A2L
// update tool fills them from the ELF file by the symbol names, which are the C names of the generated code.

import type { CFile } from './cgen'
import type { Program, T } from './compile'
import { typeRange } from './dtype'

const DATATYPE: Record<string, string> = {
  u8: 'UBYTE',
  s8: 'SBYTE',
  u16: 'UWORD',
  s16: 'SWORD',
  u32: 'ULONG',
  s32: 'SLONG',
  bool: 'UBYTE', // sizeof(bool) is 1 on the usual compilers
  f32: 'FLOAT32_IEEE',
}
const F32_LIMIT = '3.402823466e+38' // largest float, rounded down

const num = (v: number) => String(Number(v.toPrecision(12)))
const str = (s: string) => '"' + s.replace(/[\r\n]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'

export function generateA2l(prog: Program): CFile {
  const H = prog.name
  const methods = new Map<string, string>()
  const layouts = new Map<string, string>()
  let vtab = false

  const dtype = (t: T) => DATATYPE[t.k === 'f32' ? 'f32' : t.base]
  const limits = (t: T): [string, string] => {
    if (t.k === 'f32') return ['-' + F32_LIMIT, F32_LIMIT]
    const r = typeRange(t.dt)!
    return [num(r.min), num(r.max)]
  }
  /** COMPU_METHOD of a type: physical = slope * stored + bias. */
  const method = (t: T): string => {
    if (t.k === 'int' && t.base === 'bool') {
      vtab = true
      const name = `${H}_CM_bool`
      methods.set(name, `/begin COMPU_METHOD ${name} "bool" TAB_VERB "%1.0" ""\n  COMPU_TAB_REF ${H}_VT_bool\n/end COMPU_METHOD`)
      return name
    }
    if (t.k === 'f32' || t.dt.k !== 'fix' || (t.dt.slope === 1 && t.dt.bias === 0)) {
      const f32 = t.k === 'f32'
      const name = `${H}_CM_${f32 ? 'f32' : 'int'}`
      methods.set(name, `/begin COMPU_METHOD ${name} "${f32 ? 'f32' : 'integer'}" IDENTICAL "${f32 ? '%12.6' : '%11.0'}" ""\n/end COMPU_METHOD`)
      return name
    }
    const { slope, bias } = t.dt
    const fr = t.dt.st?.split('/')
    if (fr) {
      // slope a/b written as a fraction: Q = (b * V - b * bias) / a, exact
      const [a, b] = fr.map(Number)
      const name = `${H}_CM_S${fr[0]}d${fr[1]}_B${num(bias)}`.replace(/\./g, 'p').replace(/-/g, 'm').replace(/\+/g, '')
      const r = typeRange(t.dt)!
      const len = Math.max(String(Math.round(Math.abs(r.min))).length, String(Math.round(Math.abs(r.max))).length) + 9 + 2
      methods.set(name, `/begin COMPU_METHOD ${name} "V = ${t.dt.st} * Q${bias ? (bias < 0 ? ' - ' : ' + ') + num(Math.abs(bias)) : ''}" RAT_FUNC "%${len}.9" ""\n  COEFFS 0 ${num(b)} ${num(-b * bias)} 0 0 ${num(a)}\n/end COMPU_METHOD`)
      return name
    }
    const name = `${H}_CM_S${num(slope)}_B${num(bias)}`.replace(/\./g, 'p').replace(/-/g, 'm').replace(/\+/g, '')
    const decimals = (v: number) => (num(v).split('.')[1] ?? '').length
    const dec = Math.min(9, Math.max(decimals(slope), decimals(bias)))
    const r = typeRange(t.dt)!
    const len = Math.max(String(Math.round(Math.abs(r.min))).length, String(Math.round(Math.abs(r.max))).length) + dec + 2
    methods.set(name, `/begin COMPU_METHOD ${name} "V = ${num(slope)} * Q${bias ? (bias < 0 ? ' - ' : ' + ') + num(Math.abs(bias)) : ''}" LINEAR "%${len}.${dec}" ""\n  COEFFS_LINEAR ${num(slope)} ${num(bias)}\n/end COMPU_METHOD`)
    return name
  }
  /** Record layout of values (scalar, curve, map: maps are [y][x] in C, x varies fastest = ROW_DIR) or of axis points. */
  const layout = (t: T, axis: boolean): string => {
    const d = dtype(t)
    const name = `${H}_RL_${axis ? 'AXIS' : 'VALUES'}_${d}`
    layouts.set(name, `/begin RECORD_LAYOUT ${name}\n  ${axis ? `AXIS_PTS_X 1 ${d} INDEX_INCR DIRECT` : `FNC_VALUES 1 ${d} ROW_DIR DIRECT`}\n/end RECORD_LAYOUT`)
    return name
  }
  const unit = (u: string) => (u ? `\n  PHYS_UNIT ${str(u)}` : '')

  const axes: string[] = []
  const chars: string[] = []
  const calBy = new Map(prog.cals.map((c) => [c.cal.name, c]))
  const axisDescr = (axisName: string | undefined) => {
    const a = calBy.get(axisName ?? '')!
    const [lo, hi] = limits(a.t)
    return `  /begin AXIS_DESCR COM_AXIS NO_INPUT_QUANTITY ${method(a.t)} ${a.cal.values!.length} ${lo} ${hi}\n    AXIS_PTS_REF ${a.cal.name}\n  /end AXIS_DESCR`
  }
  for (const c of prog.cals.slice().sort((a, b) => a.cal.name.localeCompare(b.cal.name))) {
    const [lo, hi] = limits(c.t)
    const cm = method(c.t)
    const k = c.cal.kind
    if (k === 'axis') {
      axes.push(`/begin AXIS_PTS ${c.cal.name} ${str(c.cal.desc)} 0x0 NO_INPUT_QUANTITY ${layout(c.t, true)} 0 ${cm} ${c.cal.values!.length} ${lo} ${hi}${unit(c.cal.unit)}\n/end AXIS_PTS`)
      continue
    }
    const kind = k === 'scalar' ? 'VALUE' : k === 'array' ? 'VAL_BLK' : k === 'curve' ? 'CURVE' : 'MAP'
    const descr = k === 'curve' ? [axisDescr(c.cal.axis)] : k === 'map' ? [axisDescr(c.cal.xAxis), axisDescr(c.cal.yAxis)] : []
    if (k === 'array') descr.push(`  MATRIX_DIM ${c.cal.values!.length}`)
    chars.push([`/begin CHARACTERISTIC ${c.cal.name} ${str(c.cal.desc)} ${kind} 0x0 ${layout(c.t, false)} 0 ${cm} ${lo} ${hi}`, ...descr].join('\n') + `${unit(c.cal.unit)}\n/end CHARACTERISTIC`)
  }
  const meas: string[] = []
  for (const fn of prog.fns)
    // one MEASUREMENT per value; the elements of an array are one MEASUREMENT with MATRIX_DIM; bus elements: var.element
    for (let i = 0; i < fn.measures.length; ) {
      const m = fn.measures[i]
      const name = m.name.replace(/\[\d+\]$/, '')
      let n = 1
      if (name !== m.name) while (i + n < fn.measures.length && fn.measures[i + n].name === `${name}[${n}]`) n++
      const [lo, hi] = limits(m.t)
      meas.push(`/begin MEASUREMENT ${name} ${str(m.desc)} ${dtype(m.t)} ${method(m.t)} 1 0 ${lo} ${hi}\n  ECU_ADDRESS 0x0${n > 1 ? `\n  MATRIX_DIM ${n}` : ''}${unit(m.unit)}\n/end MEASUREMENT`)
      i += n
    }
  // measured data stores of the root (global variables)
  for (const x of prog.stores.filter((x) => x.measure)) {
    const [lo, hi] = limits(x.t)
    meas.push(`/begin MEASUREMENT ${x.name} ${str(x.measure!.desc)} ${dtype(x.t)} ${method(x.t)} 1 0 ${lo} ${hi}\n  ECU_ADDRESS 0x0${x.n > 1 ? `\n  MATRIX_DIM ${x.n}` : ''}${unit(x.measure!.unit)}\n/end MEASUREMENT`)
  }

  const today = new Date().toISOString().slice(0, 10)
  const text = [
    `/* ${H}.a2l: calibrations and measured signals of ${H}.mcu.json`,
    ` * Generated by MCU Coder on ${today}. Do not edit: change the model and generate again.`,
    ` * Include it in the MODULE of the project A2L: /include "${H}.a2l"`,
    ` * Addresses are 0x0: fill them from the ELF file with an A2L update tool (symbols = names below). */`,
    '',
    ...(vtab ? [`/begin COMPU_VTAB ${H}_VT_bool "bool" TAB_VERB 2\n  0 "false"\n  1 "true"\n/end COMPU_VTAB`, ''] : []),
    ...[...methods.values()].flatMap((x) => [x, '']),
    ...[...layouts.values()].flatMap((x) => [x, '']),
    ...axes.flatMap((x) => [x, '']),
    ...chars.flatMap((x) => [x, '']),
    ...meas.flatMap((x) => [x, '']),
  ].join('\n')
  return { name: `${H}.a2l`, text }
}
