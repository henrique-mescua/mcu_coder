// Block library: what each block looks like, its parameters and its ports.

import { chartEvents, chartOutputs, triggerOfEvent } from './chart'
import { blockExprs } from './expr'
import type { Block, Diagram, Link, ParamValue } from './project'

export type ParamKind = 'value' | 'int' | 'type' | 'select' | 'text' | 'signs' | 'cal'

export interface ParamDef {
  key: string
  label: string
  kind: ParamKind
  default: ParamValue
  options?: string[] // select
  help?: string
  min?: number // int
  max?: number // int
  calKind?: 'scalar' | 'axis' | 'curve' | 'map' // cal / value: which calibrations fit
  port?: string // value: can come from an input port instead (Source = input port); the type key it arrives in
  showIf?: (b: Block) => boolean // shown in the inspector only when true
  optionsFor?: (b: Block) => string[] // select: options that depend on the other parameters
  noBool?: boolean // type: bool is not allowed (LUT axes, Counter, Step / Factor type)
  inherit?: boolean // type: accepts inherit (set below)
  shape?: boolean // type: also accepts a bus; the size is given by Port dimensions
}

interface PortDef {
  label?: string
  key?: string // input made from a parameter (Source = input port): the parameter key
  id?: string // stable name of the input, so that its link follows it when other inputs come and go
}

interface BlockDef {
  kind: string
  label: string // palette name
  category: string
  help: string
  params: ParamDef[]
  inputs: (b: Block) => PortDef[]
  outputs: (b: Block) => PortDef[]
  glyph: (b: Block) => string // big symbol in the block body
  summary?: (b: Block) => string // small text under the glyph
  width?: number
  notAtRoot?: boolean // not allowed at the root level
  onlyAtRoot?: boolean // allowed only at the root level
}

const ROUNDING = ['floor', 'ceil', 'nearest', 'zero']
const OVERFLOW = ['saturate', 'wrap']
const LUT_MODES = ['linear', 'floor', 'ceil', 'nearest']
const lutTable = (b: Block) => String(b.params.type ?? '').trim()
/** A LUT with a bool table never interpolates: no linear mode. */
const lutModes = (b: Block) => (lutTable(b) === 'bool' ? LUT_MODES.filter((m) => m !== 'linear') : LUT_MODES)
const lutModeParam = (key: string, label: string): ParamDef => ({
  key,
  label,
  kind: 'select',
  default: 'linear',
  options: LUT_MODES,
  optionsFor: lutModes,
  help: 'linear: interpolation; floor / ceil / nearest: breakpoint selection',
})
/** Result rounding: only for integer and fixed point tables (f32 rounds to float, bool never interpolates). */
const lutRoundParam: ParamDef = {
  key: 'rounding',
  label: 'Result rounding',
  kind: 'select',
  default: 'nearest',
  options: ROUNDING,
  showIf: (b) => lutTable(b) !== 'bool' && lutTable(b) !== 'f32',
}
const COMPARE_OPS = ['==', '!=', '<', '<=', '>', '>=']

export const CATEGORIES = [
  'Ports & Subsystems',
  'Sources',
  'Math',
  'Logic',
  'Limits',
  'Lookup Tables',
  'Discrete',
  'Signal Routing',
  'Stateflow',
  'Types',
  'Notes',
]

export const CATEGORY_COLOR: Record<string, string> = {
  'Ports & Subsystems': '#64748b',
  Sources: '#0891b2',
  Math: '#2563eb',
  Logic: '#7c3aed',
  Limits: '#db2777',
  'Lookup Tables': '#059669',
  Discrete: '#d97706',
  'Signal Routing': '#0d9488',
  Stateflow: '#0369a1',
  Types: '#4f46e5',
  Notes: '#a16207',
}

const n = (k: number, labels?: string[]): PortDef[] => Array.from({ length: k }, (_, i) => ({ label: labels?.[i] }))
const pInt = (b: Block, key: string, min: number, max: number): number => {
  const v = Math.round(Number(b.params[key]))
  return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : min
}
const str = (b: Block, key: string): string => (isPort(b, key) ? key : String(b.params[key] ?? ''))

/** Parameter `key` of block b comes from an input port (Source = input port). */
export function isPort(b: Block, key: string): boolean {
  return b.params[`${key}_src`] === 'port'
}
/** Main inputs, then one input for each parameter set to Source = input port (in parameter order). */
function withPorts(b: Block, main: PortDef[]): PortDef[] {
  const extra = LIB[b.kind].params.filter((p) => p.port && isPort(b, p.key)).map((p) => ({ label: p.key, key: p.key }))
  if (!extra.length) return main
  return [...main.map((m) => ({ ...m, label: m.label ?? 'u' })), ...extra]
}
/** Small text under the glyph, hidden when a parameter is an input port (the port labels already say it). */
const unlessPorts = (f: (b: Block) => string) => (b: Block) => (LIB[b.kind].params.some((p) => p.port && isPort(b, p.key)) ? '' : f(b))
/** Index of the input that carries parameter `key`, or -1 (Source = parameter). */
export function portIndex(b: Block, key: string): number {
  return LIB[b.kind].inputs(b).findIndex((p) => p.key === key)
}

const TYPE_HELP = 'u8 … s32, fix(base, slope, bias), bool or f32'
const SHAPE_HELP = 'u8 … s32, fix(base, slope, bias), bool, f32 or bus(name: type, …)'
const shapeParam = (): ParamDef => ({ key: 'type', label: 'Type', kind: 'type', default: 'u16', help: SHAPE_HELP, shape: true })
/** Port dimensions, as in Simulink: 1 scalar, n vector, -1 inherited. */
const dimsParam = (inherit: boolean): ParamDef => ({
  key: 'dims',
  label: 'Port dimensions',
  kind: 'int',
  default: inherit ? -1 : 1,
  min: -1,
  max: 65535,
  help: '1: scalar; n: vector of n elements; -1: inherited',
})
/** Blocks with Type and Port dimensions. */
export const PORT_KINDS = new Set(['In', 'Out', 'Goto'])
/** Files written before Port dimensions: the size was part of the type (u16[3]). */
export function migratePort(b: Block) {
  const m = /^(.*\S)\s*\[\s*(\d+)\s*\]\s*$/.exec(String(b.params.type ?? ''))
  if (m && !m[1].trim().startsWith('bus')) {
    b.params.type = m[1].trim()
    b.params.dims = Number(m[2])
  } else if (b.params.dims === undefined) b.params.dims = 1
}
const typeParam = (label = 'Output type', key = 'type'): ParamDef => ({ key, label, kind: 'type', default: 'u16', help: TYPE_HELP })
const sameParam = typeParam('Type (inputs and output)')
const roundParam: ParamDef = { key: 'rounding', label: 'Rounding', kind: 'select', default: 'floor', options: ROUNDING }
const overflowParam: ParamDef = { key: 'overflow', label: 'Overflow', kind: 'select', default: 'saturate', options: OVERFLOW }
const statesParam = (label: string): ParamDef => ({ key: 'states', label, kind: 'select', default: 'held', options: ['held', 'reset'], help: 'held: the states keep their values; reset: they return to their initial values' })
const inputsParam = (def = 2): ParamDef => ({ key: 'inputs', label: 'Inputs', kind: 'int', default: def, min: 2, max: 16 })

export const LIBRARY: BlockDef[] = [
  // ---------------------------------------------------------------- ports and subsystems
  {
    kind: 'Task',
    label: 'Task',
    category: 'Ports & Subsystems',
    help: 'Generates the C functions <name>_init() and <name>_step(), called by your code (a task of the RTOS, an interrupt or the main loop). Only at the root.',
    params: [
      { key: 'preemption', label: 'Preemption level', kind: 'int', default: 0, min: 0, max: 255, help: 'Level of the task or interrupt that calls it: a higher level can interrupt a lower one; the same level, never' },
    ],
    summary: (b) => (Number(b.params.preemption ?? 0) ? `level ${b.params.preemption}` : ''),
    inputs: (b) => subsystemPorts(b, 'In'),
    outputs: (b) => subsystemPorts(b, 'Out'),
    glyph: () => '',
    width: 180,
    onlyAtRoot: true,
  },
  {
    kind: 'Subsystem',
    label: 'Subsystem',
    category: 'Ports & Subsystems',
    help: 'Groups blocks, inside a Task or another subsystem.',
    params: [
      { key: 'priority', label: 'Priority', kind: 'text', default: '', help: 'Empty, or an integer: when this subsystem and another one in the same diagram use a data store with no line between them, the lower Priority uses it first' },
    ],
    summary: (b) => (String(b.params.priority ?? '').trim() ? `priority ${String(b.params.priority).trim()}` : ''),
    notAtRoot: true,
    inputs: (b) => [
      ...subsystemPorts(b, 'In'),
      ...((b.diagram?.blocks ?? []).some((x) => x.kind === 'EnablePort') ? [{ label: 'enable' }] : []),
      ...((b.diagram?.blocks ?? []).some((x) => x.kind === 'ActionPort') ? [{ label: 'action', id: 'action' }] : []),
      ...((b.diagram?.blocks ?? []).filter((x) => x.kind === 'TriggerPort').map((x) => ((x.params.trigger ?? 'function-call') === 'function-call' ? { label: 'function()', id: 'fcall' } : { label: 'trigger', id: 'trigger' }))),
    ],
    outputs: (b) => subsystemPorts(b, 'Out'),
    glyph: () => '',
    width: 180,
  },
  {
    kind: 'In',
    label: 'In',
    category: 'Ports & Subsystems',
    help: 'Subsystem input. At the root: an input of the functions connected to it (a field of <name>_in_t), with its type.',
    params: [{ key: 'port', label: 'Port number', kind: 'int', default: 1, min: 1, max: 99 }, shapeParam(), dimsParam(false)],
    inputs: () => [],
    outputs: () => n(1),
    glyph: (b) => String(b.params.port ?? 1),
    width: 70,
  },
  {
    kind: 'Out',
    label: 'Out',
    category: 'Ports & Subsystems',
    help: 'Subsystem output. At the root: an output of the function connected to it (a field of <name>_out_t), with its type.',
    params: [
      { key: 'port', label: 'Port number', kind: 'int', default: 1, min: 1, max: 99 },
      shapeParam(),
      dimsParam(true),
      { key: 'disabled', label: 'Output when disabled', kind: 'select', default: 'held', options: ['held', 'reset'], help: 'held: keep the last value; reset: return to the initial output (Enabled and If Action Subsystems only)' },
      { key: 'init', label: 'Initial output', kind: 'text', default: '0', help: 'Physical value before the first execution (Enabled, If Action and Function-Call Subsystems only)' },
    ],
    inputs: () => n(1),
    outputs: () => [],
    glyph: (b) => String(b.params.port ?? 1),
    width: 70,
  },
  // ---------------------------------------------------------------- sources
  {
    kind: 'Constant',
    label: 'Constant',
    category: 'Sources',
    help: 'Constant value: a number, a scalar calibration, a vector [1 2 3] or an array calibration (a vector).',
    params: [{ key: 'value', label: 'Value (physical)', kind: 'value', calKind: 'scalar', default: '0', help: 'Number, calibration, vector [1 2 3] or array calibration' }, typeParam()],
    inputs: () => [],
    outputs: () => n(1),
    glyph: (b) => str(b, 'value'),
    notAtRoot: true,
    width: 110,
  },
  // ---------------------------------------------------------------- math
  {
    kind: 'Add',
    label: 'Add',
    category: 'Math',
    help: 'Sum of the inputs with the given signs ("+-" = u1 − u2). The inputs can have different types: the sum is computed exactly and rounded once to the output type.',
    params: [{ key: 'signs', label: 'Signs', kind: 'signs', default: '++' }, sameParam, roundParam, overflowParam],
    inputs: (b) => (str(b, 'signs').match(/[+-]/g) ?? ['+', '+']).map((s) => ({ label: s })),
    outputs: () => n(1),
    glyph: () => 'Σ',
    notAtRoot: true,
  },
  {
    kind: 'Mul',
    label: 'Multiply',
    category: 'Math',
    help: 'Product of the inputs. The inputs may have any type; the result is stored in the output type.',
    params: [inputsParam(), typeParam(), roundParam, overflowParam],
    inputs: (b) => n(pInt(b, 'inputs', 2, 16)),
    outputs: () => n(1),
    glyph: () => '×',
    notAtRoot: true,
  },
  {
    kind: 'Div',
    label: 'Divide',
    category: 'Math',
    help: 'Quotient u1 / u2. The inputs may have any type; the result is stored in the output type. Division by zero returns the output limit with the sign of u1.',
    params: [typeParam(), roundParam, overflowParam],
    inputs: () => n(2, ['num', 'den']),
    outputs: () => n(1),
    glyph: () => '÷',
    notAtRoot: true,
  },
  {
    kind: 'Blend',
    label: 'Blend',
    category: 'Math',
    help: 'Blend of two values: y = a + k·(b − a). k = 0 gives a, k = 1 gives b; other values of k extrapolate. The inputs may have any type: the result is computed exactly and rounded once to the output type.',
    params: [typeParam(), roundParam, overflowParam],
    inputs: () => n(3, ['a', 'b', 'k']),
    outputs: () => n(1),
    glyph: () => 'a↔b',
    notAtRoot: true,
  },
  {
    kind: 'Abs',
    label: 'Abs',
    category: 'Math',
    help: 'Absolute value. The input can have another type: the absolute value is exact, rounded once to the output type.',
    params: [sameParam, roundParam, overflowParam],
    inputs: () => n(1),
    outputs: () => n(1),
    glyph: () => '|u|',
    notAtRoot: true,
  },
  {
    kind: 'MinMax',
    label: 'Min / Max',
    category: 'Math',
    help: 'Minimum or maximum of the inputs. Inputs of another type are converted to the output type (floor, saturate).',
    params: [{ key: 'op', label: 'Function', kind: 'select', default: 'min', options: ['min', 'max'] }, inputsParam(), sameParam],
    inputs: (b) => n(pInt(b, 'inputs', 2, 16)),
    outputs: () => n(1),
    glyph: (b) => str(b, 'op'),
    notAtRoot: true,
  },
  // ---------------------------------------------------------------- logic
  {
    kind: 'Compare',
    label: 'Compare',
    category: 'Logic',
    help: 'Relational operator u1 <op> u2, boolean output. The inputs can have different types: their values are compared exactly.',
    params: [{ key: 'op', label: 'Operator', kind: 'select', default: '>=', options: COMPARE_OPS }],
    inputs: () => n(2),
    outputs: () => n(1),
    glyph: (b) => str(b, 'op').replace('<=', '≤').replace('>=', '≥').replace('!=', '≠'),
    notAtRoot: true,
  },
  {
    kind: 'And',
    label: 'And',
    category: 'Logic',
    help: 'Logical AND of the inputs.',
    params: [inputsParam()],
    inputs: (b) => n(pInt(b, 'inputs', 2, 16)),
    outputs: () => n(1),
    glyph: () => 'AND',
    notAtRoot: true,
  },
  {
    kind: 'Or',
    label: 'Or',
    category: 'Logic',
    help: 'Logical OR of the inputs.',
    params: [inputsParam()],
    inputs: (b) => n(pInt(b, 'inputs', 2, 16)),
    outputs: () => n(1),
    glyph: () => 'OR',
    notAtRoot: true,
  },
  {
    kind: 'Xor',
    label: 'Xor',
    category: 'Logic',
    help: 'Logical XOR of the two inputs.',
    params: [],
    inputs: () => n(2),
    outputs: () => n(1),
    glyph: () => 'XOR',
    notAtRoot: true,
  },
  {
    kind: 'Not',
    label: 'Not',
    category: 'Logic',
    help: 'Logical NOT.',
    params: [],
    inputs: () => n(1),
    outputs: () => n(1),
    glyph: () => 'NOT',
    notAtRoot: true,
  },
  // ---------------------------------------------------------------- limits
  {
    kind: 'Limit',
    label: 'Limit',
    category: 'Limits',
    help: 'Limits the input to the range [Lower, Upper]. If Lower > Upper, Upper prevails. An input or bound of another type is converted to the output type (floor, saturate).',
    params: [
      sameParam,
      { key: 'lower', label: 'Lower (physical)', kind: 'value', calKind: 'scalar', default: '0', help: 'Physical value or calibration', port: 'type' },
      { key: 'upper', label: 'Upper (physical)', kind: 'value', calKind: 'scalar', default: '100', help: 'Physical value or calibration', port: 'type' },
    ],
    inputs: (b) => withPorts(b, n(1)),
    outputs: () => n(1),
    glyph: () => '⊓',
    summary: unlessPorts((b) => `${str(b, 'lower')} … ${str(b, 'upper')}`),
    notAtRoot: true,
  },
  {
    kind: 'Hysteresis',
    label: 'Hysteresis',
    category: 'Limits',
    help: 'Relay: true when the input reaches On, false when it falls to Off; held in between. Requires Off < On. The input can have another type: the tests are exact.',
    params: [
      typeParam('Input type'),
      { key: 'on', label: 'On (physical)', kind: 'value', calKind: 'scalar', default: '100', help: 'Physical value or calibration', port: 'type' },
      { key: 'off', label: 'Off (physical)', kind: 'value', calKind: 'scalar', default: '90', help: 'Physical value or calibration', port: 'type' },
      { key: 'init', label: 'Initial output', kind: 'select', default: 'false', options: ['false', 'true'] },
    ],
    inputs: (b) => withPorts(b, n(1)),
    outputs: () => n(1),
    glyph: () => '⊐⊏',
    summary: unlessPorts((b) => `${str(b, 'off')} / ${str(b, 'on')}`),
    notAtRoot: true,
  },
  {
    kind: 'RateLimiter',
    label: 'Rate Limiter',
    category: 'Limits',
    help: 'Limits the change of the output per call of <name>_step() to Rise (increase) and Fall (decrease). An input of another type is converted to the output type (floor, saturate).',
    params: [
      sameParam,
      { key: 'rise', label: 'Rise per step (physical)', kind: 'value', calKind: 'scalar', default: '1', help: 'Maximum increase per step: physical value or calibration', port: 'step_type' },
      { key: 'fall', label: 'Fall per step (physical)', kind: 'value', calKind: 'scalar', default: '1', help: 'Maximum decrease per step: physical value or calibration', port: 'step_type' },
      {
        key: 'step_type',
        noBool: true,
        label: 'Step type (rise and fall inputs)',
        kind: 'type',
        default: 'u16',
        help: 'Type of the Rise / Fall ports, e.g. fix(u16, 0.1)',
        showIf: (b) => isPort(b, 'rise') || isPort(b, 'fall'),
      },
      { key: 'init', label: 'Initial output (physical)', kind: 'value', calKind: 'scalar', default: '0', help: 'Physical value or calibration' },
    ],
    inputs: (b) => withPorts(b, n(1)),
    outputs: () => n(1),
    glyph: () => '⟋',
    summary: unlessPorts((b) => `+${str(b, 'rise')} / -${str(b, 'fall')}`),
    notAtRoot: true,
  },
  // ---------------------------------------------------------------- lookup tables
  {
    kind: 'LUT1D',
    label: 'LUT 1D',
    category: 'Lookup Tables',
    help: '1-D lookup table y = f(x) from a curve calibration. Integer tables interpolate on the stored values, f32 tables in floating point; boolean tables do not interpolate. An input of another type is converted to the axis type (with Rounding, saturate).',
    params: [
      { key: 'table', label: 'Curve', kind: 'cal', calKind: 'curve', default: '', help: 'Curve calibration (defines its axis)' },
      { ...typeParam('X type', 'x_type'), noBool: true },
      typeParam(),
      lutModeParam('x_mode', 'X mode'),
      lutRoundParam,
    ],
    inputs: () => n(1, ['x']),
    outputs: () => n(1),
    glyph: () => '1D',
    summary: (b) => str(b, 'table') || 'no table',
    width: 150,
    notAtRoot: true,
  },
  {
    kind: 'LUT2D',
    label: 'LUT 2D',
    category: 'Lookup Tables',
    help: '2-D lookup table z = f(x, y) from a map calibration. Integer tables interpolate on the stored values, f32 tables in floating point; boolean tables do not interpolate. Inputs of another type are converted to the axis types (with Rounding, saturate).',
    params: [
      { key: 'table', label: 'Map', kind: 'cal', calKind: 'map', default: '', help: 'Map calibration (defines its axes)' },
      { ...typeParam('X type', 'x_type'), noBool: true },
      { ...typeParam('Y type', 'y_type'), noBool: true },
      typeParam(),
      lutModeParam('x_mode', 'X mode'),
      lutModeParam('y_mode', 'Y mode'),
      lutRoundParam,
    ],
    inputs: () => n(2, ['x', 'y']),
    outputs: () => n(1),
    glyph: () => '2D',
    summary: (b) => str(b, 'table') || 'no table',
    width: 150,
    notAtRoot: true,
  },
  // ---------------------------------------------------------------- delays
  {
    kind: 'Delay',
    label: 'Delay',
    category: 'Discrete',
    help: 'Unit delay: the input of the previous call of <name>_step().',
    params: [sameParam, { key: 'init', label: 'Initial value (physical)', kind: 'value', calKind: 'scalar', default: '0', help: 'Physical value or calibration' }],
    inputs: () => n(1),
    outputs: () => n(1),
    glyph: () => 'z⁻¹',
    notAtRoot: true,
  },
  {
    kind: 'Integrator',
    label: 'Discrete-Time Integrator',
    category: 'Discrete',
    help: 'Discrete-time integrator, as in Simulink. Forward Euler: y(k) = y(k−1) + K·T·u(k−1); Backward Euler: y(k) = y(k−1) + K·T·u(k); Trapezoidal: y(k) = y(k−1) + K·T·(u(k) + u(k−1))/2. The output type holds the state: its resolution must resolve the smallest increment K·T·u.',
    params: [
      { key: 'method', label: 'Integrator method', kind: 'select', default: 'Forward Euler', options: ['Forward Euler', 'Backward Euler', 'Trapezoidal'] },
      { key: 'gain', label: 'Gain value K', kind: 'text', default: '1', help: 'Number' },
      { key: 'ts', label: 'Sample time T (s)', kind: 'value', calKind: 'scalar', default: '0.01', help: 'Seconds between calls: number, calibration or input port', port: 'ts_type' },
      { key: 'ts_type', noBool: true, label: 'Sample time type (input)', kind: 'type', default: 'fix(u16, 0.0001)', help: 'Type of the sample time port, e.g. fix(u16, 0.0001)', showIf: (b) => isPort(b, 'ts') },
      { key: 'init', label: 'Initial condition (physical)', kind: 'value', calKind: 'scalar', default: '0', help: 'Physical value or calibration' },
      { key: 'reset', label: 'External reset', kind: 'select', default: 'none', options: ['none', 'rising', 'falling', 'either', 'level'], help: 'Adds a reset input; the output returns to the initial condition' },
      { key: 'limit', label: 'Limit output', kind: 'select', default: 'off', options: ['off', 'on'] },
      { key: 'upper', label: 'Upper saturation limit (physical)', kind: 'value', calKind: 'scalar', default: '100', showIf: (b) => b.params.limit === 'on' },
      { key: 'lower', label: 'Lower saturation limit (physical)', kind: 'value', calKind: 'scalar', default: '0', showIf: (b) => b.params.limit === 'on' },
      typeParam('Output (state) type'),
      { ...roundParam, default: 'nearest' },
      overflowParam,
    ],
    inputs: (b) => withPorts(b, [{ label: 'u', id: 'u' }, ...(b.params.reset && b.params.reset !== 'none' ? [{ label: 'reset', id: 'reset' }] : [])]),
    outputs: () => n(1),
    glyph: (b) => (b.params.method === 'Backward Euler' ? 'KTz/(z−1)' : b.params.method === 'Trapezoidal' ? 'KT(z+1)/2(z−1)' : 'KT/(z−1)'),
    notAtRoot: true,
    width: 160,
  },
  {
    kind: 'Derivative',
    label: 'Discrete Derivative',
    category: 'Discrete',
    help: 'Discrete derivative, as in Simulink: y(k) = K·(u(k) − u(k−1)) / T.',
    params: [
      { key: 'gain', label: 'Gain value K', kind: 'text', default: '1', help: 'Number' },
      { key: 'ts', label: 'Sample time T (s)', kind: 'value', calKind: 'scalar', default: '0.01', help: 'Seconds between calls: number, calibration or input port', port: 'ts_type' },
      { key: 'ts_type', noBool: true, label: 'Sample time type (input)', kind: 'type', default: 'fix(u16, 0.0001)', help: 'Type of the sample time port, e.g. fix(u16, 0.0001)', showIf: (b) => isPort(b, 'ts') },
      { key: 'init', label: 'Initial condition for previous input (physical)', kind: 'text', default: '0', help: 'u(k−1) at the first call' },
      typeParam(),
      { ...roundParam, default: 'nearest' },
      overflowParam,
    ],
    inputs: (b) => withPorts(b, [{ label: 'u', id: 'u' }]),
    outputs: () => n(1),
    glyph: () => 'K(z−1)/Tz',
    notAtRoot: true,
    width: 120,
  },
  {
    kind: 'Filter',
    label: 'Filter',
    category: 'Discrete',
    help: 'First-order filter: y(k) = y(k−1) + Factor·(u(k) − y(k−1)), Factor from 0 (frozen) to 1 (no filtering). A small factor needs a fine output resolution, otherwise the step rounds to zero. An input of another type is converted to the output type (with Rounding, saturate).',
    params: [
      sameParam,
      { key: 'factor', label: 'Factor (0 … 1)', kind: 'value', calKind: 'scalar', default: '0.1', help: 'Number from 0 to 1, or calibration', port: 'factor_type' },
      {
        key: 'factor_type',
        noBool: true,
        label: 'Factor type (factor input)',
        kind: 'type',
        default: 'fix(u16, 1/1024)',
        help: 'Type of the factor port, e.g. fix(u16, 1/1024)',
        showIf: (b) => isPort(b, 'factor'),
      },
      { key: 'init', label: 'Initial output (physical)', kind: 'value', calKind: 'scalar', default: '0', help: 'Physical value or calibration' },
      roundParam,
    ],
    inputs: (b) => withPorts(b, n(1)),
    outputs: () => n(1),
    glyph: () => 'LPF',
    summary: unlessPorts((b) => `k ${str(b, 'factor')}`),
    notAtRoot: true,
  },
  {
    kind: 'Counter',
    label: 'Counter',
    category: 'Discrete',
    help: 'Counts the calls of <name>_step() while enable is true; reset has priority and clears it. Saturates at the type maximum. Integer types only.',
    params: [{ ...typeParam('Output type'), noBool: true }],
    inputs: () => n(2, ['enable', 'reset']),
    outputs: () => n(1),
    width: 110,
    glyph: () => '+1',
    notAtRoot: true,
  },
  // ---------------------------------------------------------------- signal routing
  {
    kind: 'Switch',
    label: 'Switch',
    category: 'Signal Routing',
    help: 'Passes the true input when cond is true, otherwise the false input. Data inputs of another type are converted to the output type (floor, saturate).',
    params: [sameParam],
    inputs: () => n(3, ['true', 'cond', 'false']),
    outputs: () => n(1),
    glyph: () => '⇄',
    notAtRoot: true,
  },
  {
    kind: 'Goto',
    label: 'Goto',
    category: 'Signal Routing',
    help: 'Sends the signal to the From blocks with the same tag in this diagram. One Goto per tag.',
    params: [{ key: 'tag', label: 'Tag', kind: 'text', default: 'tag1', help: 'Letters, digits and _' }, shapeParam(), dimsParam(true)],
    inputs: () => n(1),
    outputs: () => [],
    glyph: (b) => '[' + str(b, 'tag') + ']',
    width: 110,
  },
  {
    kind: 'From',
    label: 'From',
    category: 'Signal Routing',
    help: 'Receives the signal of the Goto block with the same tag.',
    params: [{ key: 'tag', label: 'Tag', kind: 'select', default: '', options: [] }],
    inputs: () => [],
    outputs: () => n(1),
    glyph: (b) => '[' + str(b, 'tag') + ']',
    width: 110,
  },
  {
    kind: 'DataStoreMemory',
    label: 'Data Store Memory',
    category: 'Signal Routing',
    help: 'Declares a variable shared by the Data Store Read and Write blocks of this diagram and of every diagram inside it (at the root: of every function). Set to its initial value by the <name>_init() of each function that uses it (Initialize in init() on).',
    params: [
      { key: 'store', label: 'Data store name', kind: 'text', default: 'A', help: 'Letters, digits and _: the name of the variable in C' },
      typeParam('Type'),
      { key: 'dims', label: 'Dimensions', kind: 'int', default: 1, min: 1, max: 65535, help: '1: scalar; n: vector of n elements' },
      { key: 'init', label: 'Initial value (physical)', kind: 'value', calKind: 'scalar', default: '0', help: 'Physical value or calibration, for every element' },
      { key: 'initialize', label: 'Initialize in init()', kind: 'select', default: 'on', options: ['on', 'off'], help: 'off: set only at startup' },
      { key: 'protect', label: 'Protected', kind: 'select', default: 'auto', options: ['auto', 'on', 'off'], help: 'Each task works on a copy, taken at the start of its step and written back at the end in a critical section (data store of the root). auto: when tasks of different Preemption levels use it' },
      { key: 'measure', label: 'Measure (A2L)', kind: 'select', default: 'off', options: ['off', 'on'], help: 'on: in the A2L with the data store name (data store of the root)' },
      { key: 'unit', label: 'Unit', kind: 'text', default: '', showIf: (b) => b.params.measure === 'on' },
      { key: 'desc', label: 'Description', kind: 'text', default: '', showIf: (b) => b.params.measure === 'on' },
    ],
    inputs: () => [],
    outputs: () => [],
    glyph: (b) => (b.params.measure === 'on' ? '◉ ' : '') + str(b, 'store'),
    summary: (b) => (b.params.initialize === 'off' ? 'no init' : ''),
    width: 120,
  },
  {
    kind: 'DataStoreRead',
    label: 'Data Store Read',
    category: 'Signal Routing',
    help: 'Reads the Data Store Memory with this name, declared in this diagram or in one above.',
    params: [
      { key: 'store', label: 'Data store name', kind: 'select', default: '', options: [] },
    ],
    inputs: () => [],
    outputs: () => n(1),
    glyph: (b) => str(b, 'store'),
    notAtRoot: true,
    width: 120,
  },
  {
    kind: 'DataStoreWrite',
    label: 'Data Store Write',
    category: 'Signal Routing',
    help: 'Writes the Data Store Memory with this name, declared in this diagram or in one above. The input must have the type of the store.',
    params: [
      { key: 'store', label: 'Data store name', kind: 'select', default: '', options: [] },
    ],
    inputs: () => n(1),
    outputs: () => [],
    glyph: (b) => str(b, 'store'),
    notAtRoot: true,
    width: 120,
  },
  {
    kind: 'If',
    label: 'If',
    category: 'Ports & Subsystems',
    help: 'Activates one If Action Subsystem, as in Simulink: the output of the first true expression, otherwise else. Expressions use u1, u2, … with < <= > >= == ~= && || ~ and parentheses.',
    params: [
      { key: 'inputs', label: 'Number of inputs', kind: 'int', default: 1, min: 1, max: 16 },
      { key: 'ifexpr', label: 'If expression', kind: 'text', default: 'u1 > 0' },
      { key: 'elseif', label: 'Elseif expressions', kind: 'text', default: '', help: 'Comma separated, e.g. u1 > 10, u2 == 0' },
      { key: 'else', label: 'Show else condition', kind: 'select', default: 'on', options: ['on', 'off'] },
    ],
    inputs: (b) => Array.from({ length: ifInputs(b) }, (_, i) => ({ label: `u${i + 1}` })),
    outputs: (b) => ifActions(b).map((label) => ({ label })),
    glyph: () => 'if',
    summary: (b) => String(b.params.ifexpr ?? ''),
    notAtRoot: true,
    width: 140,
  },
  {
    kind: 'ActionPort',
    label: 'Action Port',
    category: 'Ports & Subsystems',
    help: 'Turns the subsystem into an If Action Subsystem, executed only while its action input is active.',
    params: [statesParam('States when execution is resumed')],
    inputs: () => [],
    outputs: () => [],
    glyph: () => 'Action',
    notAtRoot: true,
    width: 90,
  },
  {
    kind: 'EnablePort',
    label: 'Enable',
    category: 'Ports & Subsystems',
    help: 'Turns the subsystem into an Enabled Subsystem, executed only while its enable input is greater than zero (a vector: any element).',
    params: [statesParam('States when enabling'), { key: 'show_output', label: 'Show output port', kind: 'select', default: 'off', options: ['off', 'on'], help: 'on: an output with the enable signal' }],
    inputs: () => [],
    outputs: (b) => (b.params.show_output === 'on' ? n(1) : []),
    glyph: () => 'Enable',
    notAtRoot: true,
    width: 90,
  },
  {
    kind: 'TriggerPort',
    label: 'Trigger',
    category: 'Ports & Subsystems',
    help: 'Trigger type function-call: a Function-Call Subsystem, run only when its function() input is called. rising, falling, either: a Triggered Subsystem, run in the steps where its trigger input has that edge. Its outputs keep their values between runs.',
    params: [
      {
        key: 'trigger',
        label: 'Trigger type',
        kind: 'select',
        default: 'function-call',
        options: ['function-call', 'rising', 'falling', 'either'],
        help: 'rising: from negative to zero or positive, or from zero to positive; falling: the opposite; either: both. No edge in the first step.',
      },
    ],
    inputs: () => [],
    outputs: () => [],
    glyph: (b) => ((b.params.trigger ?? 'function-call') === 'function-call' ? 'f()' : b.params.trigger === 'rising' ? '⎍ ↑' : b.params.trigger === 'falling' ? '⎍ ↓' : '⎍ ↕'),
    notAtRoot: true,
    width: 90,
  },
  {
    kind: 'FcnCallGen',
    label: 'Function-Call Generator',
    category: 'Ports & Subsystems',
    help: 'Calls the Function-Call Subsystem connected to its output, Number of iterations times in each step.',
    params: [{ key: 'iterations', label: 'Number of iterations', kind: 'int', default: 1, min: 1, max: 1000 }],
    inputs: () => [],
    outputs: () => n(1),
    glyph: () => 'f()',
    summary: (b) => `× ${Number(b.params.iterations ?? 1)}`,
    notAtRoot: true,
    width: 110,
  },
  {
    kind: 'ForEach',
    label: 'For Each',
    category: 'Ports & Subsystems',
    help: 'Turns the subsystem into a For Each Subsystem: its blocks run once per partition of the partitioned inputs. The outputs are concatenated; each iteration has its own states.',
    params: [{ key: 'partition', label: 'Partitioned inputs', kind: 'text', default: 'all', help: 'all, or port numbers, e.g. 1 3' }],
    inputs: () => [],
    outputs: () => [],
    glyph: () => 'For Each',
    notAtRoot: true,
    width: 100,
  },
  {
    kind: 'Variant',
    label: 'Variant',
    category: 'Ports & Subsystems',
    help: 'Turns the subsystem into a Variant Subsystem: each subsystem inside is a choice, with a Variant control (e.g. BUILD_TRANS == 1, or (default)). Without lines, the choices take the In blocks and give the Out blocks of the same names. In C each choice is inside #if / #elif / #else, chosen by the macros of the Variants tab when the code is compiled.',
    params: [],
    inputs: () => [],
    outputs: () => [],
    glyph: () => 'Variant',
    notAtRoot: true,
    width: 90,
  },
  {
    kind: 'Merge',
    label: 'Merge',
    category: 'Ports & Subsystems',
    help: 'Merges the outputs of If Action Subsystems: the output is the input whose subsystem executed in this step, otherwise it is held.',
    params: [
      { key: 'inputs', label: 'Number of inputs', kind: 'int', default: 2, min: 1, max: 16 },
      { key: 'init', label: 'Initial output', kind: 'value', calKind: 'scalar', default: '0' },
      typeParam(),
    ],
    inputs: (b) => n(pInt(b, 'inputs', 1, 16)),
    outputs: () => n(1),
    glyph: () => 'Merge',
    notAtRoot: true,
    width: 90,
  },
  {
    kind: 'IfValue',
    label: 'If Value',
    category: 'Signal Routing',
    help: 'Selects a value by conditions, in Simulink If syntax: the value input of the first true expression, otherwise the else input. Numbers in expressions are physical values; inputs compared with each other need the same type. Value inputs of another type are converted to the output type (floor, saturate).',
    params: [
      { key: 'inputs', label: 'Number of inputs', kind: 'int', default: 1, min: 1, max: 16, help: 'Inputs u1 … un used in the expressions' },
      { key: 'ifexpr', label: 'If expression', kind: 'text', default: 'u1 > 0', help: 'e.g. u1 > 3000 && ~u2' },
      { key: 'elseif', label: 'Elseif expressions', kind: 'text', default: '', help: 'Comma separated, e.g. u1 > 1000, u2 == 0' },
      typeParam('Type (values and output)'),
    ],
    inputs: (b) => {
      const nu = ifInputs(b)
      const ne = blockExprs(String(b.params.ifexpr ?? ''), String(b.params.elseif ?? '')).length - 1
      return [
        ...Array.from({ length: nu }, (_, i) => ({ label: `u${i + 1}`, id: `u${i + 1}` })),
        { label: 'if', id: 'v_if' },
        ...Array.from({ length: ne }, (_, i) => ({ label: ne > 1 ? `elseif${i + 1}` : 'elseif', id: `v_elseif${i + 1}` })),
        { label: 'else', id: 'v_else' },
      ]
    },
    outputs: () => n(1),
    glyph: () => 'if',
    summary: (b) => String(b.params.ifexpr ?? ''),
    notAtRoot: true,
    width: 140,
  },
  {
    kind: 'Mux',
    label: 'Mux',
    category: 'Signal Routing',
    help: 'Concatenates its inputs into a vector. The inputs must have the same type.',
    params: [{ key: 'inputs', label: 'Number of inputs', kind: 'int', default: 2, min: 1, max: 32 }],
    inputs: (b) => n(pInt(b, 'inputs', 1, 32)),
    outputs: () => n(1),
    glyph: () => '',
    notAtRoot: true,
    width: 20,
  },
  {
    kind: 'Demux',
    label: 'Demux',
    category: 'Signal Routing',
    help: 'Splits a vector into n equal outputs, or into outputs of the given widths [1 2].',
    params: [{ key: 'outputs', label: 'Number of outputs', kind: 'text', default: '2', help: 'n, or output widths [1 2]' }],
    inputs: () => n(1),
    outputs: (b) => {
      const spec = demuxSpec(b)
      return n(typeof spec === 'string' ? 1 : 'n' in spec ? spec.n : spec.widths.length)
    },
    glyph: () => '',
    notAtRoot: true,
    width: 20,
  },
  {
    kind: 'Selector',
    label: 'Selector',
    category: 'Signal Routing',
    help: 'Selects vector elements by index (one-based): 2, [1 3] or 2:4.',
    params: [{ key: 'index', label: 'Index vector (starts at 1)', kind: 'text', default: '1', help: 'e.g. 2, [1 3], 2:4' }],
    inputs: () => n(1),
    outputs: () => n(1),
    glyph: (b) => 'u(' + String(b.params.index ?? '') + ')',
    notAtRoot: true,
    width: 110,
  },
  {
    kind: 'BusCreator',
    label: 'Bus Creator',
    category: 'Signal Routing',
    help: 'Groups its inputs into a bus; each element keeps its name and type.',
    params: [
      { key: 'inputs', label: 'Number of inputs', kind: 'int', default: 2, min: 1, max: 32 },
      { key: 'names', label: 'Element names', kind: 'text', default: '', help: 'Comma separated, e.g. rpm, map, on' },
    ],
    inputs: (b) => busNames(b).map((label) => ({ label })),
    outputs: () => n(1),
    glyph: () => '',
    notAtRoot: true,
    width: 20,
  },
  {
    kind: 'BusSelector',
    label: 'Bus Selector',
    category: 'Signal Routing',
    help: 'Extracts bus elements by name (nested elements: outer.inner).',
    params: [{ key: 'signals', label: 'Output signals', kind: 'text', default: 'signal1', help: 'Comma separated, e.g. rpm, map' }],
    inputs: () => n(1),
    outputs: (b) => busSelected(b).map((label) => ({ label })),
    glyph: () => '',
    notAtRoot: true,
    width: 20,
  },
  // ---------------------------------------------------------------- types
  {
    kind: 'Convert',
    label: 'Change Type',
    category: 'Types',
    help: 'Converts the signal to the output type, preserving its physical value.',
    params: [typeParam(), roundParam, overflowParam],
    inputs: () => n(1),
    outputs: () => n(1),
    glyph: () => '⇢',
    summary: (b) => `${str(b, 'rounding')} · ${str(b, 'overflow') === 'saturate' ? 'sat' : 'wrap'}`,
    notAtRoot: true,
    width: 130,
  },
  // ---------------------------------------------------------------- stateflow
  {
    kind: 'Chart',
    label: 'Chart',
    category: 'Stateflow',
    help: 'Stateflow chart: states with entry, during and exit actions, and transitions [condition]{condition action}/transition action, written in C. Double-click to open it.',
    params: [
      {
        key: 'saturate',
        label: 'Saturate on integer overflow',
        kind: 'select',
        default: 'on',
        options: ['on', 'off'],
        help: 'on: an integer result that does not fit its type is clamped; off: it wraps (unsigned) or stops the simulation (signed overflow, undefined in C)',
      },
      { key: 'rounding', label: 'Rounding (fixed point)', kind: 'select', default: 'nearest', options: ROUNDING, help: 'Rounding of the statements with fixed point data or real numbers' },
    ],
    inputs: (b) => [
      ...(b.chart?.data ?? []).filter((d) => d.scope === 'input').map((d) => ({ label: d.name, id: d.name })),
      ...(chartEvents(b.chart, 'input').length ? [triggerOfEvent(chartEvents(b.chart, 'input')[0]) === 'function-call' ? { label: 'function()', id: 'fcall' } : { label: 'trigger', id: 'trigger' }] : []),
    ],
    outputs: (b) => chartOutputs(b.chart).map((d) => ({ label: d.name })),
    glyph: () => '◯ → ◯',
    notAtRoot: true,
    width: 140,
  },
  // ---------------------------------------------------------------- notes
  {
    kind: 'Note',
    label: 'Note',
    category: 'Notes',
    help: 'Free text annotation (no code generated).',
    params: [{ key: 'text', label: 'Text', kind: 'text', default: 'Note' }],
    inputs: () => [],
    outputs: () => [],
    glyph: () => '',
    width: 160,
  },
]

/** Parameters entered as physical values, stored in the block type ("own"). */
export const PHYSICAL_PARAMS: Record<string, string[]> = {
  Constant: ['value'],
  Limit: ['lower', 'upper'],
  Delay: ['init'],
  DataStoreMemory: ['init'],
  Hysteresis: ['on', 'off'],
  RateLimiter: ['init'],
  Filter: ['init'],
}

/** Type each input is checked against: a type parameter key, 'bool', or null (any type: Multiply, Divide,
 *  Blend, Compare, Change Type, ports of subsystems). Blocks of MIXED_KINDS (infer.ts) convert other number types. */
export function expectedInput(b: Block, i: number): string | 'bool' | null {
  const key = LIB[b.kind]?.inputs(b)[i]?.key
  if (key) return LIB[b.kind].params.find((p) => p.key === key)?.port ?? null
  switch (b.kind) {
    case 'Add':
    case 'Abs':
    case 'MinMax':
    case 'Limit':
    case 'Delay':
    case 'Out':
    case 'Goto':
    case 'Hysteresis':
    case 'RateLimiter':
    case 'Filter':
    case 'Merge':
      return 'type'
    case 'Counter':
      return 'bool'
    case 'Switch':
      return i === 1 ? 'bool' : 'type'
    case 'Integrator':
      return LIB.Integrator.inputs(b)[i]?.id === 'reset' ? 'bool' : null
    case 'IfValue':
      return i < ifInputs(b) ? null : 'type'
    case 'And':
    case 'Or':
    case 'Xor':
    case 'Not':
      return 'bool'
    case 'LUT1D':
      return 'x_type'
    case 'LUT2D':
      return i === 0 ? 'x_type' : 'y_type'
    default:
      return null
  }
}

export const LIB: Record<string, BlockDef> = Object.fromEntries(LIBRARY.map((d) => [d.kind, d]))

/** Inherit is accepted by the port types, the output type of blocks with inputs (except Constant, Counter,
 *  Change Type and Data Store Memory) and the LUT axis types; parameter types (Step, Factor, Sample time) stay explicit. */
const NO_INHERIT = new Set(['Constant', 'Counter', 'Convert', 'DataStoreMemory'])
for (const d of LIBRARY)
  for (const p of d.params)
    if (p.kind === 'type' && (p.shape || (p.key === 'type' && !NO_INHERIT.has(d.kind)) || p.key === 'x_type' || p.key === 'y_type')) p.inherit = true

const INHERIT = 'inherit'
export const isInherit = (text: unknown) => String(text ?? '').trim() === INHERIT

/** Number of outputs of a Demux: { n } (equal widths) or { widths }, or an error text. */
export function demuxSpec(b: Block): { n: number } | { widths: number[] } | string {
  const s = String(b.params.outputs ?? '').trim()
  if (/^\d+$/.test(s)) {
    const v = Number(s)
    return v >= 1 && v <= 1024 ? { n: v } : 'Number of outputs: from 1 to 1024'
  }
  const m = /^\[(.*)\]$/.exec(s)
  const parts = m ? m[1].split(/[\s,]+/).filter(Boolean) : []
  if (!parts.length || parts.some((x) => !/^\d+$/.test(x) || Number(x) < 1)) return 'Number of outputs: n, or the widths [1 2] (integers ≥ 1)'
  return { widths: parts.map(Number) }
}

/** Elements chosen by a Selector (1-based), or an error text: 2, [1 3], 2:4, [1 3:5]. */
export function selectorIndex(b: Block): number[] | string {
  const s = String(b.params.index ?? '').trim().replace(/^\[(.*)\]$/, '$1')
  const out: number[] = []
  for (const part of s.split(/[\s,]+/).filter(Boolean)) {
    const r = /^(\d+)(?::(\d+))?$/.exec(part)
    if (!r) return `Index vector: "${part}" is not an index (use 2, [1 3] or 2:4)`
    const a = Number(r[1])
    const z = r[2] === undefined ? a : Number(r[2])
    if (a < 1 || z < a) return `Index vector: "${part}" (indexes start at 1, ranges go up)`
    for (let i = a; i <= z; i++) out.push(i)
  }
  return out.length ? out : 'Index vector: choose at least one element'
}

/** Element names of a Bus Creator (one per input; missing names are signal1, signal2, …). */
export function busNames(b: Block): string[] {
  const given = String(b.params.names ?? '').split(',').map((x) => x.trim())
  return Array.from({ length: pInt(b, 'inputs', 1, 32) }, (_, i) => given[i] || `signal${i + 1}`)
}

/** Element names chosen by a Bus Selector. */
export function busSelected(b: Block): string[] {
  const names = String(b.params.signals ?? '').split(',').map((x) => x.trim()).filter(Boolean)
  return names.length ? names : ['?']
}

/** Elements of a Constant written as a vector [1 2 3], or null for one value. */
export function constVector(text: string): string[] | null {
  const m = /^\s*\[(.*)\]\s*$/.exec(text)
  return m ? m[1].split(/[\s,]+/).filter(Boolean) : null
}

/** For Each Subsystem: the In port numbers it partitions (null: not a For Each Subsystem). */
export function forEachParts(b: Block): Set<number> | null {
  const fe = (b.diagram?.blocks ?? []).find((x) => x.kind === 'ForEach')
  if (b.kind !== 'Subsystem' || !fe) return null
  const text = String(fe.params.partition ?? 'all').trim()
  const ports = (b.diagram?.blocks ?? []).filter((x) => x.kind === 'In').map((x) => Number(x.params.port))
  if (text === '' || text === 'all') return new Set(ports)
  return new Set(text.split(/[\s,]+/).map(Number).filter((x) => ports.includes(x)))
}

export const ROOT_HOLDS = 'The root holds only tasks (the C functions), In and Out blocks, Goto and From blocks, Data Store Memory blocks and notes.'

/** A Task or a Subsystem: a block holding a diagram, with its In and Out blocks as ports. */
export const isSubOrTask = (b: { kind: string }) => b.kind === 'Subsystem' || b.kind === 'Task'

/** A subsystem with a Variant block inside is a Variant Subsystem: its subsystems are the choices. */
export const isVariant = (b: Block) => b.kind === 'Subsystem' && (b.diagram?.blocks ?? []).some((x) => x.kind === 'Variant')

/** Lines that a Variant Subsystem draws by itself in its diagram d (no lines are drawn there): each In block to the
 *  input of the same name of each choice, and the output of the first choice that has it to each Out block. */
export function variantLinks(d: Diagram): Link[] {
  if (!d.blocks.some((x) => x.kind === 'Variant')) return []
  const ins = new Map(d.blocks.filter((x) => x.kind === 'In').map((x) => [x.name, x]))
  const out: Link[] = []
  const done = new Set<string>()
  for (const ch of d.blocks.filter((x) => x.kind === 'Subsystem')) {
    subsystemPorts(ch, 'In').forEach((p, i) => {
      const src = ins.get(p.label!)
      if (src) out.push({ id: `v:${ch.id}:${i}`, src: { b: src.id, p: 0 }, dst: { b: ch.id, p: i } })
    })
    subsystemPorts(ch, 'Out').forEach((p, i) => {
      const o = d.blocks.find((x) => x.kind === 'Out' && x.name === p.label)
      if (o && !done.has(o.id)) {
        done.add(o.id)
        out.push({ id: `v:${o.id}`, src: { b: ch.id, p: i }, dst: { b: o.id, p: 0 } })
      }
    })
  }
  return out
}

/** Outputs of an If block: if, elseif…, else. */
export function ifActions(b: Block): string[] {
  const e = blockExprs(String(b.params.ifexpr ?? ''), String(b.params.elseif ?? ''))
  return e.map((_, i) => (i === 0 ? 'if' : e.length > 2 ? `elseif${i}` : 'elseif')).concat(b.params.else === 'off' ? [] : ['else'])
}

/** Number of u inputs of an If block. */
export function ifInputs(b: Block): number {
  return pInt(b, 'inputs', 1, 16)
}

/** The In or Out blocks of a diagram, in port order. */
export const portBlocks = (d: Diagram | undefined, kind: 'In' | 'Out') =>
  (d?.blocks ?? []).filter((x) => x.kind === kind).sort((a, c) => Number(a.params.port) - Number(c.params.port))

const subsystemPorts = (b: Block, kind: 'In' | 'Out'): PortDef[] => portBlocks(b.diagram, kind).map((x) => ({ label: x.name }))

export function defaultParams(def: BlockDef): Record<string, ParamValue> {
  return Object.fromEntries(def.params.map((p) => [p.key, p.default]))
}

/** Block height from its number of ports: 20 px per port, so every port sits on the 10 px grid and a block
 *  with one port has it in the middle. Subsystems keep 20 px more for their title. */
export function blockSize(b: Block): { w: number; h: number } {
  const def = LIB[b.kind]
  const ports = Math.max(def.inputs(b).length, def.outputs(b).length, 1)
  if (b.kind === 'Note') return { w: def.width ?? 160, h: 60 }
  if (isSubOrTask(b)) return { w: def.width ?? 180, h: 80 * ports - 20 } // a port block, with its name and type, fits in front of each port
  const paramPorts = def.inputs(b).some((p) => p.key) // inputs named after parameters (lower, upper, ...)
  return { w: def.width ?? (paramPorts ? 110 : 90), h: 20 * ports + 20 }
}

/** Distance from the top of the block to port i of n (always a multiple of 10). */
export function portTop(kind: string, i: number, n: number, h: number): number {
  if (kind === 'Subsystem' || kind === 'Task') return 40 + 80 * i // below the title
  return Math.round((h * (i + 1)) / (n + 1) / 10) * 10
}
