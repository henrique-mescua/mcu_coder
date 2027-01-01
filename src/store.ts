// Editor state: the project, where we are in it (subsystem path), selection, undo/redo, clipboard.

import { create } from 'zustand'
import { type CalKind, type Calibration, fitToAxes, newCal } from './model/calib'
import { type Chart, chartEvents, chartOutputs, chartTree, newChart } from './model/chart'
import { defaultParams, isPort, isSubOrTask, LIB, ROOT_HOLDS } from './model/library'
import { isIdent } from './model/dtype'
import { type VariantControl } from './model/variant'
import { autoRoute, dropLinks, followMoves, Lines, obstaclesOf, placeLink, type Pt, takenOf } from './model/lines'
import {
  type Block,
  CRITICAL,
  type Diagram,
  eachBlock,
  type Link,
  type Project,
  type ParamValue,
  type Signal,
  diagramAt,
  newId,
  newProject,
  uniqueName,
} from './model/project'

const HISTORY = 200

interface Clip {
  blocks: Block[]
  links: Link[]
  pastes: number // each paste lands 40 px further, so repeated pastes do not stack
}

interface EditorState {
  project: Project
  path: string[] // ids of the subsystems opened from the root
  chart: string | null // Chart block of the current diagram that is open (its states and transitions are shown)
  chartSel: string[] // selected states and transitions of the open chart
  selected: string[] // block ids in the current diagram
  wires: string[] // selected link ids in the current diagram
  past: string[]
  future: string[]
  dirty: boolean
  fileName: string
  clip: Clip | null
  moveStart: string | null // project before the drag, saved as an undo step only if a block really moves
  message: string
  loads: number // counts files loaded / new projects (the canvas frames the diagram again)
  view: 'diagram' | 'cal' | 'variants' | 'code' // what the center shows
  marks: Map<string, string> // errors of the last C generation on blocks (block id -> error), until the next change
  simOn: boolean // simulation panel on the right, values on the wires
  simTick: number // changes after each simulation step (redraw)
  calSel: string | null // selected calibration id

  // edits (each one is a step of undo)
  addBlock: (kind: string, x: number, y: number) => string | null
  setParam: (id: string, key: string, value: ParamValue) => void
  rename: (id: string, name: string) => string | null
  setSignal: (id: string, port: number, sg: Signal) => void
  connect: (src: { b: string; p: number }, dst: { b: string; p: number }, from?: Pt) => void
  removeLinks: (ids: string[]) => void
  autoRouteSelected: () => void
  removeSelected: () => void
  paste: () => void

  // the open chart (each change is a step of undo); renamed: data renamed, so that their lines follow them
  editChart: (fn: (c: Chart) => void, renamed?: [string, string][]) => void
  selectChart: (ids: string[]) => void
  removeChartSel: () => void

  // moving blocks or lines: changes without history; one undo step per drag that changes something
  beginMove: () => void
  moveBlocks: (pos: Map<string, Pt>) => void
  setLinks: (links: Link[]) => void

  select: (ids: string[]) => void
  selectWires: (ids: string[]) => void
  copy: () => void
  enter: (id: string) => void
  goTo: (depth: number) => void
  undo: () => void
  redo: () => void
  load: (p: Project, fileName: string) => void
  markSaved: (fileName: string) => void
  say: (m: string) => void
  setView: (v: EditorState['view']) => void
  setMarks: (m: Map<string, string>) => void
  setSim: (on: boolean) => void
  bumpSim: () => void
  selectCal: (id: string | null) => void
  addCal: (kind: CalKind) => void
  updateCal: (id: string, patch: Partial<Calibration>) => string | null
  removeCal: (id: string) => void
  addVariant: () => void
  updateVariant: (i: number, patch: Partial<VariantControl>) => string | null
  removeVariant: (i: number) => void
  setCritical: (key: 'enter' | 'exit', name: string) => string | null
}

/** Runs fn on a copy of the current diagram, saving the previous project for undo. */
function edit(s: EditorState, fn: (d: Diagram, p: Project) => void): Partial<EditorState> {
  const before = JSON.stringify(s.project)
  const p: Project = JSON.parse(before)
  const d = diagramAt(p, s.path)
  if (!d) return {}
  fn(d, p)
  dropOrphanSignals(d)
  return { project: p, past: [...s.past.slice(-HISTORY), before], future: [], dirty: true, marks: new Map() }
}

export const useEditor = create<EditorState>((set, get) => ({
  project: newProject(),
  path: [],
  chart: null,
  chartSel: [],
  selected: [],
  wires: [],
  past: [],
  future: [],
  dirty: false,
  fileName: '', // no model open
  clip: null,
  moveStart: null,
  message: '',
  loads: 0,
  view: 'diagram',
  marks: new Map(),
  simOn: false,
  simTick: 0,
  calSel: null,

  addBlock: (kind, x, y) => {
    const s = get()
    const def = LIB[kind]
    const atRoot = s.path.length === 0
    if (atRoot && def.notAtRoot) {
      set({ message: `${def.label} goes inside a Task. ${ROOT_HOLDS}` })
      return null
    }
    if (!atRoot && def.onlyAtRoot) {
      set({ message: `${def.label} goes only at the root: inside, use a Subsystem.` })
      return null
    }
    const id = newId('b')
    set(
      edit(s, (d) => {
        const b: Block = { id, kind, name: uniqueName(d, kind === 'Subsystem' ? 'subsystem' : kind === 'Task' ? 'task' : kind), x, y, params: defaultParams(def) }
        if (isSubOrTask(b)) b.diagram = { blocks: [], links: [] }
        if (kind === 'Chart') b.chart = newChart()
        if (kind === 'In' || kind === 'Out') {
          const used = d.blocks.filter((o) => o.kind === kind).map((o) => Number(o.params.port))
          b.params.port = used.length ? Math.max(...used) + 1 : 1
          if (atRoot) b.params.dims = 1 // a root port gives the type
          b.name = uniqueName(d, kind === 'In' ? 'in1' : 'out1')
        }
        // a new Goto gets a free tag; a new From takes the tag of a Goto of this diagram (the last one added)
        const gotos = d.blocks.filter((o) => o.kind === 'Goto')
        if (kind === 'Goto') {
          let n = gotos.length + 1
          while (gotos.some((g) => g.params.tag === 'tag' + n)) n++
          b.params.tag = 'tag' + n
        }
        if (kind === 'From' && gotos.length) b.params.tag = gotos[gotos.length - 1].params.tag
        d.blocks.push(b)
      }),
    )
    set({ selected: [id] })
    return id
  },

  setParam: (id, key, value) =>
    set((s) =>
      edit(s, (d) => {
        const b = d.blocks.find((x) => x.id === id)
        if (!b) return
        // renaming the tag of a Goto: its From blocks follow
        if (b.kind === 'Goto' && key === 'tag')
          for (const f of d.blocks) if (f.kind === 'From' && f.params.tag === b.params.tag) f.params.tag = value
        const keyOf = (p: { key?: string; id?: string }, i: number) => p.key ?? p.id ?? `#${i}`
        const before = LIB[b.kind].inputs(b).map(keyOf)
        b.params[key] = value
        // a LUT with a bool table never interpolates: linear modes become nearest
        if ((b.kind === 'LUT1D' || b.kind === 'LUT2D') && key === 'type' && String(value).trim() === 'bool')
          for (const m of ['x_mode', 'y_mode']) if (m in b.params && b.params[m] === 'linear') b.params[m] = 'nearest'
        // inputs may have moved (a parameter became / stopped being a port) or disappeared (fewer inputs):
        // links follow their input, and those whose input is gone are dropped
        const after = LIB[b.kind].inputs(b).map(keyOf)
        const gone = new Set<string>()
        for (const l of d.links) {
          if (l.dst.b !== id) continue
          const j = after.indexOf(before[l.dst.p])
          if (j < 0) gone.add(l.id)
          else l.dst = { ...l.dst, p: j }
        }
        dropLinks(d, gone)
      }),
    ),

  rename: (id, name) => {
    const s = get()
    const d = diagramAt(s.project, s.path)
    if (!d) return null
    const clean = name.trim()
    if (!isIdent(clean)) return 'use letters, digits and _ (C identifier)'
    if (d.blocks.some((b) => b.id !== id && b.name === clean)) return 'another block already has this name'
    set(
      edit(s, (dd) => {
        const b = dd.blocks.find((x) => x.id === id)
        if (b) b.name = clean
      }),
    )
    return null
  },

  setSignal: (id, port, sg) =>
    set((s) =>
      edit(s, (d) => {
        const b = d.blocks.find((x) => x.id === id)
        if (!b) return
        const signals = { ...b.signals }
        if (sg.name.trim() || sg.measure) signals[port] = sg
        else delete signals[port]
        b.signals = signals
        if (!Object.keys(signals).length) delete b.signals
      }),
    ),

  connect: (src, dst, from) =>
    set((s) =>
      edit(s, (d) => {
        // one link per input: a new link replaces the old one
        dropLinks(d, new Set(d.links.filter((l) => l.dst.b === dst.b && l.dst.p === dst.p).map((l) => l.id)))
        const l: Link = { id: newId('l'), src, dst }
        d.links.push(l)
        const lines = new Lines(d)
        lines.paths.delete(l.id)
        placeLink(l, obstaclesOf(d), lines, takenOf(lines), from)
      }),
    ),

  editChart: (fn, renamed = []) =>
    set((s) =>
      edit(s, (d) => {
        const b = d.blocks.find((x) => x.id === s.chart && x.kind === 'Chart')
        if (!b) return
        b.chart ??= newChart()
        // the inputs: the data, then the trigger port of the input events
        const names = (scope: string) => [
          ...b.chart!.data.filter((x) => x.scope === scope).map((x) => x.name),
          ...(chartEvents(b.chart, 'input').length ? [' trigger'] : []),
        ]
        const ins = names('input')
        const outs = chartOutputs(b.chart).map((x) => x.name)
        fn(b.chart)
        // lines follow their data (by name), the others are dropped
        const ren = new Map(renamed)
        const ins2 = names('input')
        const outs2 = chartOutputs(b.chart).map((x) => x.name)
        const gone = new Set<string>()
        const signals: Record<number, Signal> = {}
        for (const l of d.links) {
          if (l.dst.b === b.id) {
            const j = ins2.indexOf(ren.get(ins[l.dst.p]) ?? ins[l.dst.p])
            if (j < 0) gone.add(l.id)
            else l.dst = { ...l.dst, p: j }
          }
          if (l.src.b === b.id) {
            const j = outs2.indexOf(ren.get(outs[l.src.p]) ?? outs[l.src.p])
            if (j < 0) gone.add(l.id)
            else {
              if (b.signals?.[l.src.p]) signals[j] = b.signals[l.src.p]
              l.src = { ...l.src, p: j }
            }
          }
        }
        if (b.signals) b.signals = signals
        dropLinks(d, gone)
      }),
    ),

  selectChart: (ids) => set({ chartSel: ids }),

  // the selected states and boxes (with what is inside them), junctions and transitions, and the transitions left
  // without an end
  removeChartSel: () => {
    const s = get()
    if (!s.chartSel.length) return
    s.editChart((c) => {
      const inside = chartTree(c).inside
      const del = new Set(s.chartSel)
      for (let more = true; more; ) {
        more = false
        for (const [id, p] of inside) if (p && del.has(p) && !del.has(id)) (del.add(id), (more = true))
      }
      c.states = c.states.filter((x) => !del.has(x.id))
      if (c.junctions) c.junctions = c.junctions.filter((x) => !del.has(x.id))
      c.trans = c.trans.filter((t) => !del.has(t.id) && !del.has(t.dst) && !(t.src && del.has(t.src)))
    })
    set({ chartSel: [] })
  },

  removeLinks: (ids) => set((s) => edit(s, (d) => dropLinks(d, new Set(ids)))),

  // the lines of the selected links, and all the lines at the selected blocks
  autoRouteSelected: () =>
    set((s) =>
      edit(s, (d) => {
        const sel = new Set([...s.selected, ...s.wires])
        autoRoute(d, new Set(d.links.filter((l) => sel.has(l.id) || sel.has(l.src.b) || sel.has(l.dst.b)).map((l) => `${l.src.b}:${l.src.p}`)))
      }),
    ),

  removeSelected: () => {
    const s = get()
    if (!s.selected.length) return
    set(
      edit(s, (d) => {
        const del = new Set(s.selected)
        dropLinks(d, new Set(d.links.filter((l) => del.has(l.src.b) || del.has(l.dst.b)).map((l) => l.id)))
        d.blocks = d.blocks.filter((b) => !del.has(b.id))
      }),
    )
    set({ selected: [] })
  },

  copy: () => {
    const s = get()
    const d = diagramAt(s.project, s.path)
    if (!d || !s.selected.length) return
    const sel = new Set(s.selected)
    const copy: Diagram = JSON.parse(JSON.stringify(d))
    // the links kept take the parts they need of the lines left out
    dropLinks(copy, new Set(copy.links.filter((l) => !sel.has(l.src.b) || !sel.has(l.dst.b)).map((l) => l.id)))
    set({ clip: { blocks: copy.blocks.filter((b) => sel.has(b.id)), links: copy.links, pastes: 0 } })
  },

  paste: () => {
    const s = get()
    if (!s.clip) return
    const atRoot = s.path.length === 0
    const ids: string[] = []
    let skipped = 0
    const shift = 40 * (s.clip.pastes + 1)
    set(
      edit(s, (d) => {
        const map = new Map<string, string>()
        // pasted In / Out blocks take the next free port numbers of this diagram (keeping their order)
        const port = new Map<string, number>()
        for (const kind of ['In', 'Out']) {
          let next = Math.max(0, ...d.blocks.filter((o) => o.kind === kind).map((o) => Number(o.params.port)))
          for (const src of s.clip!.blocks.filter((x) => x.kind === kind).sort((x, y) => Number(x.params.port) - Number(y.params.port))) port.set(src.id, ++next)
        }
        for (const src of s.clip!.blocks) {
          if (atRoot ? LIB[src.kind].notAtRoot : LIB[src.kind].onlyAtRoot) {
            skipped++
            continue
          }
          const b: Block = JSON.parse(JSON.stringify(src))
          b.id = newId('b')
          b.name = uniqueName(d, b.name)
          if (port.has(src.id)) b.params.port = port.get(src.id)!
          b.x += shift
          b.y += shift
          renewIds(b)
          map.set(src.id, b.id)
          ids.push(b.id)
          d.blocks.push(b)
        }
        for (const l of s.clip!.links) {
          const sb = map.get(l.src.b)
          const db = map.get(l.dst.b)
          const move = (q: [number, number]): [number, number] => [q[0] + shift, q[1] + shift]
          if (sb && db) d.links.push({ ...l, id: newId('l'), src: { b: sb, p: l.src.p }, dst: { b: db, p: l.dst.p }, points: l.points?.map(move), from: l.from && move(l.from) })
        }
      }),
    )
    set({ selected: ids, clip: { ...s.clip, pastes: s.clip.pastes + 1 }, message: skipped ? `${skipped} block(s) not pasted: ${atRoot ? ROOT_HOLDS : 'a Task goes only at the root'}` : s.message })
  },

  beginMove: () => set((s) => ({ moveStart: JSON.stringify(s.project) })),

  moveBlocks: (pos) =>
    set((s) => {
      const d = diagramAt(s.project, s.path)
      if (!d) return {}
      const moved = new Map([...pos].filter(([id, q]) => d.blocks.some((b) => b.id === id && (b.x !== q.x || b.y !== q.y))))
      if (!moved.size) return {}
      return quiet(s, (dd) => {
        const links = dd.links.map((l) => ({ ...l }))
        followMoves({ blocks: dd.blocks, links }, moved)
        return { blocks: dd.blocks.map((b) => (moved.has(b.id) ? { ...b, ...moved.get(b.id)! } : b)), links }
      })
    }),

  setLinks: (links) => set((s) => quiet(s, (d) => ({ ...d, links }))),

  select: (ids) => set({ selected: ids }),
  selectWires: (ids) => set({ wires: ids }),

  enter: (id) => {
    const s = get()
    const d = diagramAt(s.project, s.path)
    const b = d?.blocks.find((x) => x.id === id)
    if (b && isSubOrTask(b)) set({ path: [...s.path, id], selected: [], wires: [], chart: null })
    if (b?.kind === 'Chart') set({ chart: id, chartSel: [], selected: [], wires: [] })
  },

  goTo: (depth) => set((s) => ({ path: s.path.slice(0, depth), selected: [], wires: [], chart: null, chartSel: [] })),

  undo: () =>
    set((s) => {
      if (!s.past.length) return {}
      const prev = s.past[s.past.length - 1]
      const p: Project = JSON.parse(prev)
      return {
        project: p,
        past: s.past.slice(0, -1),
        future: [JSON.stringify(s.project), ...s.future],
        path: validPath(p, s.path),
        ...validChart(p, s),
        selected: [],
        wires: [],
        dirty: true,
        marks: new Map(),
      }
    }),

  redo: () =>
    set((s) => {
      if (!s.future.length) return {}
      const p: Project = JSON.parse(s.future[0])
      return {
        project: p,
        past: [...s.past, JSON.stringify(s.project)],
        future: s.future.slice(1),
        path: validPath(p, s.path),
        ...validChart(p, s),
        selected: [],
        wires: [],
        dirty: true,
        marks: new Map(),
      }
    }),

  // New, Open and Close: back to the Diagram tab
  load: (p, fileName) => set((s) => ({ project: p, path: [], chart: null, chartSel: [], selected: [], wires: [], past: [], future: [], dirty: false, fileName, view: 'diagram', calSel: null, marks: new Map(), loads: s.loads + 1 })),
  markSaved: (fileName) => set({ dirty: false, fileName }),
  say: (m) => set({ message: m }),
  setView: (v) => set({ view: v }),
  setMarks: (m) => set((s) => (s.marks.size === 0 && m.size === 0 ? {} : { marks: m })),
  setSim: (on) => set({ simOn: on, view: on ? 'diagram' : get().view }),
  bumpSim: () => set((s) => ({ simTick: s.simTick + 1 })),
  selectCal: (id) => set({ calSel: id }),

  addCal: (kind) =>
    set((s) => {
      const cals = s.project.calibrations
      const base = { scalar: 'K_NEW', array: 'ARR_NEW', axis: 'AX_NEW', curve: 'CUR_NEW', map: 'MAP_NEW' }[kind]
      let name = base
      for (let i = 2; cals.some((c) => c.name === name); i++) name = base + '_' + i
      const c = newCal(kind, name, newId('c'))
      return { ...edit(s, (_d, p) => p.calibrations.push(c)), calSel: c.id }
    }),

  // rename: references in blocks (all diagrams) and in curves/maps follow
  updateCal: (id, patch) => {
    const s = get()
    const old = s.project.calibrations.find((c) => c.id === id)
    if (!old) return null
    if (patch.name !== undefined && patch.name !== old.name) {
      if (!isIdent(patch.name)) return 'letters, digits and _, not starting with a digit'
      if (s.project.calibrations.some((c) => c.name === patch.name)) return 'another calibration has this name'
    }
    set(
      edit(s, (_d, p) => {
        const c = p.calibrations.find((x) => x.id === id)!
        Object.assign(c, patch)
        if (patch.name !== undefined && patch.name !== old.name) {
          eachBlock(p.root, (b) => {
            for (const pd of LIB[b.kind].params)
              if ((pd.kind === 'cal' || pd.kind === 'value') && !isPort(b, pd.key) && String(b.params[pd.key]).trim() === old.name) b.params[pd.key] = patch.name!
          })
          for (const o of p.calibrations) {
            if (o.axis === old.name) o.axis = patch.name
            if (o.xAxis === old.name) o.xAxis = patch.name
            if (o.yAxis === old.name) o.yAxis = patch.name
          }
        }
        fitToAxes(p.calibrations)
      }),
    )
    return null
  },

  removeCal: (id) =>
    set((s) => ({ ...edit(s, (_d, p) => (p.calibrations = p.calibrations.filter((c) => c.id !== id))), calSel: null })),

  addVariant: () =>
    set((s) => {
      let name = 'VARIANT'
      for (let i = 2; s.project.variants.some((v) => v.name === name); i++) name = 'VARIANT_' + i
      return edit(s, (_d, p) => p.variants.push({ name, value: 1, desc: '' }))
    }),

  // rename: the Variant controls of the choices follow
  updateVariant: (i, patch) => {
    const s = get()
    const old = s.project.variants[i]
    if (!old) return null
    if (patch.name !== undefined && patch.name !== old.name) {
      if (!isIdent(patch.name)) return 'letters, digits and _, not starting with a digit'
      if (s.project.variants.some((v) => v.name === patch.name)) return 'another variant control has this name'
    }
    if (patch.value !== undefined && !Number.isInteger(patch.value)) return 'an integer'
    set(
      edit(s, (_d, p) => {
        Object.assign(p.variants[i], patch)
        if (patch.name === undefined || patch.name === old.name) return
        const re = new RegExp(`\\b${old.name}\\b`, 'g')
        eachBlock(p.root, (b) => {
          if (b.kind === 'Subsystem' && typeof b.params.variant === 'string') b.params.variant = b.params.variant.replace(re, patch.name!)
        })
      }),
    )
    return null
  },

  removeVariant: (i) => set((s) => edit(s, (_d, p) => p.variants.splice(i, 1))),

  setCritical: (key, name) => {
    if (!isIdent(name)) return 'letters, digits and _, not starting with a digit'
    set((s) => edit(s, (_d, p) => (p.critical = { ...CRITICAL, ...p.critical, [key]: name })))
    return null
  },
}))

/** Changes the current diagram without a step of undo (except the first change of a drag): only the objects on the
 *  path are rebuilt. */
function quiet(s: EditorState, fn: (d: Diagram) => Diagram): Partial<EditorState> {
  const history = s.moveStart ? { past: [...s.past.slice(-HISTORY), s.moveStart], future: [], moveStart: null } : {}
  return { ...history, project: { ...s.project, root: cloneTo(s.project.root, s.path, fn) }, dirty: true }
}

/** Signal properties belong to a line: an output left without links loses them. */
function dropOrphanSignals(d: Diagram) {
  for (const b of d.blocks) {
    if (!b.signals) continue
    for (const p of Object.keys(b.signals)) if (!d.links.some((l) => l.src.b === b.id && l.src.p === Number(p))) delete b.signals[Number(p)]
    if (!Object.keys(b.signals).length) delete b.signals
  }
}

function renewIds(b: Block) {
  if (!b.diagram) return
  const map = new Map<string, string>()
  for (const c of b.diagram.blocks) {
    const id = newId('b')
    map.set(c.id, id)
    c.id = id
    renewIds(c)
  }
  for (const l of b.diagram.links) {
    l.id = newId('l')
    l.src.b = map.get(l.src.b) ?? l.src.b
    l.dst.b = map.get(l.dst.b) ?? l.dst.b
  }
}

function cloneTo(d: Diagram, path: string[], fn: (d: Diagram) => Diagram): Diagram {
  if (!path.length) return fn(d)
  return {
    ...d,
    blocks: d.blocks.map((b) => (b.id === path[0] && b.diagram ? { ...b, diagram: cloneTo(b.diagram, path.slice(1), fn) } : b)),
  }
}

/** After undo / redo: the open chart, if it is still there (and only the selection that still exists). */
function validChart(p: Project, s: EditorState): Partial<EditorState> {
  const b = diagramAt(p, validPath(p, s.path))?.blocks.find((x) => x.id === s.chart && x.kind === 'Chart')
  if (!b) return { chart: null, chartSel: [] }
  const ids = new Set([...(b.chart?.states ?? []), ...(b.chart?.trans ?? []), ...(b.chart?.junctions ?? [])].map((x) => x.id))
  return { chartSel: s.chartSel.filter((id) => ids.has(id)) }
}

function validPath(p: Project, path: string[]): string[] {
  const out: string[] = []
  for (const id of path) {
    if (!diagramAt(p, [...out, id])) break
    out.push(id)
  }
  return out
}
