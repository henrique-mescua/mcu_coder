// Calibrations: named values stored in the model file, each with an explicit type. Values are physical.
//
//   scalar  one value                              REV_RPM_ON = 6800
//   array   values without an axis                 HIST_RPM_BINS
//   axis    breakpoints, strictly increasing       VEC_IGN_RPM
//   curve   one value per point of its axis        CUR_DWELL (axis VEC_VBAT)
//   map     rows = points of the Y axis,            MAP_IGN (x VEC_IGN_RPM, y VEC_IGN_LOAD)
//           columns = points of the X axis
//
// Curves and maps name their axes (like COM_AXIS in an A2L file): a LUT block only names its table, so the
// axes can never be paired with the wrong table, and the table size follows the axes.

import { type DataType, isIdent, parseType, quantizeValue, typeLabel } from './dtype'

export type CalKind = 'scalar' | 'array' | 'axis' | 'curve' | 'map'

export interface Calibration {
  id: string
  name: string
  kind: CalKind
  type: string // data type text, as for blocks
  unit: string
  desc: string
  value?: number // scalar
  values?: number[] // array, axis, curve
  table?: number[][] // map: table[row = y][col = x]
  axis?: string // curve: name of its axis
  xAxis?: string // map
  yAxis?: string // map
}

export const CAL_KINDS: CalKind[] = ['scalar', 'array', 'axis', 'curve', 'map']

export function newCal(kind: CalKind, name: string, id: string): Calibration {
  const c: Calibration = { id, name, kind, type: 'u16', unit: '', desc: '' }
  if (kind === 'scalar') c.value = 0
  if (kind === 'array') c.values = [0, 0, 0, 0]
  if (kind === 'axis') c.values = [0, 1000, 2000, 3000]
  if (kind === 'curve') {
    c.axis = ''
    c.values = [0, 0, 0, 0]
  }
  if (kind === 'map') {
    c.xAxis = ''
    c.yAxis = ''
    c.table = [
      [0, 0, 0, 0],
      [0, 0, 0, 0],
      [0, 0, 0, 0],
    ]
  }
  return c
}

/** Calibrations can always be f32. */

export function calType(c: Calibration): DataType | null {
  const t = parseType(c.type)
  return typeof t === 'string' ? null : t
}

export interface CellCheck {
  level: 'ok' | 'inexact' | 'error'
  text: string
}

export interface CalCheck {
  errors: string[] // problems of the calibration itself
  cells: Map<string, CellCheck> // "r,c" (or "0,i", "0,0" for a scalar) -> per value
}

/** Everything wrong with one calibration: type, values in range, axis order, axes of curves and maps. */
export function checkCal(c: Calibration, all: Calibration[]): CalCheck {
  const errors: string[] = []
  const cells = new Map<string, CellCheck>()
  if (!isIdent(c.name)) errors.push('name: use letters, digits and _ (C identifier)')
  if (all.some((o) => o.id !== c.id && o.name === c.name)) errors.push('name: another calibration has this name')
  const pt = parseType(c.type)
  const t = typeof pt === 'string' ? null : pt
  if (typeof pt === 'string') errors.push('type: ' + pt)
  else if (c.kind === 'axis' && pt.k === 'bool') errors.push('type: an axis cannot be bool')

  const cell = (key: string, v: number) => {
    if (!Number.isFinite(v)) return cells.set(key, { level: 'error', text: 'not a number' })
    if (!t) return
    const q = quantizeValue(v, t)
    if (!q.inRange) cells.set(key, { level: 'error', text: `outside ${typeLabel(t)}` })
    else if (!q.exact) cells.set(key, { level: 'inexact', text: `stored as ${q.back} (Q = ${q.q}), error ${Number((q.back - v).toPrecision(6))}` })
  }

  if (c.kind === 'scalar') cell('0,0', c.value ?? NaN)
  if (c.kind === 'array' || c.kind === 'axis' || c.kind === 'curve') (c.values ?? []).forEach((v, i) => cell(`0,${i}`, v))
  if (c.kind === 'array' && !(c.values ?? []).length) errors.push('an array needs at least 1 value')
  if (c.kind === 'map') (c.table ?? []).forEach((row, r) => row.forEach((v, i) => cell(`${r},${i}`, v)))

  if (c.kind === 'axis') {
    const v = c.values ?? []
    if (v.length < 2) errors.push('an axis needs at least 2 points')
    // strictly increasing in the stored integers (two values can collapse to the same integer)
    const stored = t ? v.map((x) => quantizeValue(x, t).q) : v
    for (let i = 1; i < v.length; i++)
      if (!(stored[i] > stored[i - 1])) {
        cells.set(`0,${i}`, { level: 'error', text: `must be greater than point ${i} (${v[i - 1]})` + (t && v[i] > v[i - 1] ? ' after rounding to the type' : '') })
        errors.push(`point ${i + 1} (${v[i]}) is not greater than point ${i} (${v[i - 1]})`)
      }
  }
  const axisRef = (label: string, name: string | undefined, size: number) => {
    if (!name) return errors.push(`${label}: choose an axis`)
    const a = all.find((o) => o.name === name)
    if (!a) return errors.push(`${label}: no calibration "${name}"`)
    if (a.kind !== 'axis') return errors.push(`${label}: "${name}" is ${/^[aeiou]/.test(a.kind) ? 'an' : 'a'} ${a.kind}, not an axis`)
    if ((a.values ?? []).length !== size) errors.push(`${label}: "${name}" has ${(a.values ?? []).length} points, this table has ${size}`)
  }
  if (c.kind === 'curve') axisRef('axis', c.axis, (c.values ?? []).length)
  if (c.kind === 'map') {
    const rows = c.table ?? []
    axisRef('X axis', c.xAxis, rows[0]?.length ?? 0)
    axisRef('Y axis', c.yAxis, rows.length)
  }
  return { errors, cells }
}

/** After an axis changes length, its curves and maps follow (new points repeat the last value). */
export function fitToAxes(cals: Calibration[]): void {
  const len = (name?: string) => cals.find((o) => o.name === name && o.kind === 'axis')?.values?.length
  const fit = (v: number[], n: number) => (v.length >= n ? v.slice(0, n) : [...v, ...Array(n - v.length).fill(v[v.length - 1] ?? 0)])
  for (const c of cals) {
    if (c.kind === 'curve') {
      const n = len(c.axis)
      if (n) c.values = fit(c.values ?? [], n)
    }
    if (c.kind === 'map') {
      const nx = len(c.xAxis)
      const ny = len(c.yAxis)
      let t = c.table ?? [[0]]
      if (nx) t = t.map((row) => fit(row, nx))
      if (ny) t = t.length >= ny ? t.slice(0, ny) : [...t, ...Array.from({ length: ny - t.length }, () => [...t[t.length - 1]])]
      c.table = t
    }
  }
}
