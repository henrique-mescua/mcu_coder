// Model file contents (saved as JSON, one file per project): diagrams and calibrations.

import type { Calibration } from './calib'
import type { Chart } from './chart'
import { LIB, migratePort, PORT_KINDS } from './library'
import { autoRoute } from './lines'
import type { VariantControl } from './variant'

export type ParamValue = string | number | boolean

/** Properties of the line leaving an output port, as the Simulink signal properties: a name shown on the line and,
 *  with measure, a global variable updated by <name>_step() and listed as MEASUREMENT in the .a2l file. */
export interface Signal {
  name: string
  measure: boolean
  unit: string
  desc: string
}

export interface Block {
  id: string
  kind: string // key in the block library
  name: string // unique inside its diagram; tasks name the generated C functions
  x: number
  y: number
  params: Record<string, ParamValue>
  diagram?: Diagram // Task and Subsystem only
  chart?: Chart // Chart only
  signals?: Record<number, Signal> // output port -> properties of its line
}

/** Output ports of b whose line is measured. */
export const measuredOf = (b: Block): [number, Signal][] => Object.entries(b.signals ?? {}).filter(([, s]) => s.measure).map(([p, s]) => [Number(p), s])

export interface PortRef {
  b: string // block id
  p: number // port index, from 0
}

/** A line from an output to an input, drawn as saved (as in Simulink). A branch starts at from, a point of another line
 *  of the same output (a branch point); the others start at the output. */
export interface Link {
  id: string
  src: PortRef // output port
  dst: PortRef // input port (one link per input)
  points?: [number, number][] // corners between the start and the input
  from?: [number, number]
}

export interface Diagram {
  blocks: Block[]
  links: Link[]
}

export interface Project {
  format: 'mcu-coder'
  version: 1
  root: Diagram
  calibrations: Calibration[]
  variants: VariantControl[] // macros of the C code that choose the choices of the Variant Subsystems
  critical?: { enter: string; exit: string } // macros around the copies of the Protected data stores
}

export const CRITICAL = { enter: 'MCU_ENTER_CRITICAL', exit: 'MCU_EXIT_CRITICAL' }

export function newProject(): Project {
  return { format: 'mcu-coder', version: 1, root: { blocks: [], links: [] }, calibrations: [], variants: [] }
}

export function newId(prefix: string): string {
  return prefix + Math.random().toString(36).slice(2, 10)
}

/** Diagram reached by following subsystem ids from the root, or null if the path no longer exists. */
export function diagramAt(p: Project, path: string[]): Diagram | null {
  let d: Diagram = p.root
  for (const id of path) {
    const b = d.blocks.find((x) => x.id === id)
    if (!b || !b.diagram) return null
    d = b.diagram
  }
  return d
}

export function blockPath(p: Project, path: string[]): Block[] {
  const out: Block[] = []
  let d: Diagram = p.root
  for (const id of path) {
    const b = d.blocks.find((x) => x.id === id)
    if (!b || !b.diagram) break
    out.push(b)
    d = b.diagram
  }
  return out
}

/** Data Store Memory blocks seen from the diagram at path: the ones of the root and of each diagram on the path. */
export function storesAt(p: Project, path: string[]): Block[] {
  return [p.root, ...blockPath(p, path).map((b) => b.diagram!)].flatMap((d) => d.blocks.filter((x) => x.kind === 'DataStoreMemory'))
}

/** Lines of the root as the functions see them: a line leaving a From starts where the line into its Goto starts. */
export function rootLinks(d: Diagram): Link[] {
  const byId = new Map(d.blocks.map((b) => [b.id, b]))
  const gotoSrc = new Map<string, PortRef>()
  for (const l of d.links) {
    const g = byId.get(l.dst.b)
    if (g?.kind === 'Goto') gotoSrc.set(String(g.params.tag), l.src)
  }
  const out: Link[] = []
  for (const l of d.links) {
    const src = byId.get(l.src.b)
    if (byId.get(l.dst.b)?.kind === 'Goto') continue
    if (src?.kind !== 'From') out.push(l)
    else if (gotoSrc.has(String(src.params.tag))) out.push({ ...l, src: gotoSrc.get(String(src.params.tag))! })
  }
  return out
}

export function uniqueName(d: Diagram, base: string): string {
  const names = new Set(d.blocks.map((b) => b.name))
  if (!names.has(base)) return base
  const stem = base.replace(/\d+$/, '')
  for (let i = 1; ; i++) if (!names.has(stem + i)) return stem + i
}

/** Checks a file read from disk; throws with a readable message when it is not a model. */
/** Calls f for each block of d and of the diagrams inside it, with the diagram holding it and its path ("a › b › "). */
export function eachBlock(d: Diagram, f: (b: Block, d: Diagram, path: string) => void, path = '') {
  for (const b of d.blocks) {
    f(b, d, path)
    if (b.diagram) eachBlock(b.diagram, f, path + b.name + ' › ')
  }
}

export function checkProject(data: unknown): Project {
  const p = data as Project
  if (!p || p.format !== 'mcu-coder' || p.version !== 1 || !p.root || !Array.isArray(p.root.blocks))
    throw new Error('not an MCU Coder model (format "mcu-coder", version 1)')
  delete (p as { settings?: unknown }).settings // older files: options no longer used
  if (!Array.isArray(p.calibrations)) p.calibrations = []
  if (!Array.isArray(p.variants)) p.variants = []
  const unknown = new Set<string>()
  eachBlock(p.root, (b) => {
    if (!LIB[b.kind]) return unknown.add(b.kind)
    if (PORT_KINDS.has(b.kind)) migratePort(b)
    if (b.kind === 'Compare') delete b.params.type
    if (b.kind === 'DataStoreRead' || b.kind === 'DataStoreWrite') delete b.params.priority // older files: the Priority is on the subsystems // older files: the inputs are compared exactly, whatever their types
  })
  if (unknown.size) throw new Error(`unknown block kind: ${[...unknown].join(', ')}`)
  for (const b of p.root.blocks) if (b.kind === 'Subsystem') b.kind = 'Task' // older files: the root held subsystems
  // older files: lines without a saved route are routed once
  const route = (d: Diagram) => {
    if (!Array.isArray(d.links)) d.links = []
    autoRoute(d, 'unrouted')
    for (const b of d.blocks) if (b.diagram) route(b.diagram)
  }
  route(p.root)
  return p
}
