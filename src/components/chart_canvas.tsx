// Chart editor, as the Stateflow editor: states (rounded rectangles; a state drawn inside another is its child;
// parallel ones dashed, with their execution order), boxes (square corners), junctions (small circles, H for
// history), transitions drawn from the border of a state or junction to another one, default transitions (a dot and
// an arrow).

import { Background, BackgroundVariant, Controls, type Node, type NodeChangeset, type NodeProps, NodeResizer, ReactFlow, useReactFlow, ViewportPortal } from '@xyflow/react'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { type Chart, type ChartJunction, type ChartState, type ChartTrans, chartTree, JUNCTION_R, stateName } from '../model/chart'
import { blockPath, diagramAt, newId } from '../model/project'
import { GRID } from '../model/router'
import { simState } from '../simstate'
import { useEditor } from '../store'
import { MAX_ZOOM, MIN_ZOOM, useWheelZoom } from './canvas'

interface StateData extends Record<string, unknown> {
  s: ChartState
  active: boolean
  order: number // execution order of a parallel state (0: not parallel)
  onEdge: (id: string, e: React.PointerEvent) => void
  onResized: (id: string, r: { x: number; y: number; w: number; h: number }) => void
}
interface JunctionData extends Record<string, unknown> {
  j: ChartJunction
  onEdge: (id: string, e: React.PointerEvent) => void
}
type StateNode = Node<StateData, 'state'> | Node<JunctionData, 'junction'>
type Pt = { x: number; y: number }

const snap = (v: number) => Math.round(v / GRID) * GRID

function StateView({ data, selected }: NodeProps<Node<StateData, 'state'>>) {
  const { s } = data
  const [first, ...rest] = s.label.split('\n')
  const edge = (side: string) => <div className={`cedge ${side} nodrag`} onPointerDown={(e) => data.onEdge(s.id, e)} title="Drag to another state or junction to draw a transition" />
  return (
    <div className={'cstate' + (s.box ? ' box' : '') + (data.order ? ' par' : '') + (selected ? ' sel' : '') + (data.active ? ' active' : '')}>
      <NodeResizer isVisible={selected} minWidth={60} minHeight={40} onResizeEnd={(_, r) => data.onResized(s.id, { x: r.x, y: r.y, w: r.width, h: r.height })} />
      <div className="cname">{first}</div>
      {rest.length && !s.box ? <div className="cacts">{rest.join('\n')}</div> : null}
      {data.order ? <div className="corder">{data.order}</div> : null}
      {s.box ? null : (
        <>
          {edge('t')}
          {edge('r')}
          {edge('b')}
          {edge('l')}
        </>
      )}
    </div>
  )
}
function JunctionView({ data, selected }: NodeProps<Node<JunctionData, 'junction'>>) {
  const { j } = data
  return (
    <div className={'cjunc' + (j.history ? ' hist' : '') + (selected ? ' sel' : '')} title={j.history ? 'History junction' : 'Junction: drag from its ring to draw a transition'}>
      {j.history ? 'H' : <div className="cring nodrag" onPointerDown={(e) => data.onEdge(j.id, e)} />}
    </div>
  )
}
const nodeTypes = { state: memo(StateView), junction: memo(JunctionView) }

// ---- transition geometry: each end is a point of a state border, the line leaves and enters square to the border
const center = (s: ChartState): Pt => ({ x: s.x + s.w / 2, y: s.y + s.h / 2 })
/** Where the segment from the center of s toward p leaves its rectangle, as fractions of its size. */
function towards(s: ChartState, p: Pt): [number, number] {
  const c = center(s)
  const dx = p.x - c.x
  const dy = p.y - c.y
  if (!dx && !dy) return [0.5, 0]
  const k = Math.min(dx ? s.w / 2 / Math.abs(dx) : Infinity, dy ? s.h / 2 / Math.abs(dy) : Infinity)
  return border(s, { x: c.x + dx * k, y: c.y + dy * k })
}
/** The border point of s nearest to p, as fractions of its size. */
function border(s: ChartState, p: Pt): [number, number] {
  const fx = Math.min(1, Math.max(0, (p.x - s.x) / s.w))
  const fy = Math.min(1, Math.max(0, (p.y - s.y) / s.h))
  const d = [fx * s.w, (1 - fx) * s.w, fy * s.h, (1 - fy) * s.h]
  const m = d.indexOf(Math.min(...d))
  return m === 0 ? [0, fy] : m === 1 ? [1, fy] : m === 2 ? [fx, 0] : [fx, 1]
}
/** f moved along its side by d px (transitions without set ends between the same states do not overlap). */
function slide(s: ChartState, f: [number, number], d: number): [number, number] {
  if (!d) return f
  const clamp = (v: number) => Math.min(0.9, Math.max(0.1, v))
  return f[0] === 0 || f[0] === 1 ? [f[0], clamp(f[1] + d / s.h)] : [clamp(f[0] + d / s.w), f[1]]
}
const at = (s: ChartState, f: [number, number]): Pt => ({ x: s.x + f[0] * s.w, y: s.y + f[1] * s.h })
/** Outward direction of the border at f. */
const normal = (f: [number, number]): Pt => (f[0] === 0 ? { x: -1, y: 0 } : f[0] === 1 ? { x: 1, y: 0 } : f[1] === 0 ? { x: 0, y: -1 } : { x: 0, y: 1 })
interface Geo {
  d: string // path
  p: Pt // start
  q: Pt // arrow tip
  dir: Pt // direction at the tip
  lab: Pt // label position
  mid: boolean // label centered above the line (a line more horizontal than vertical), else on its right
}
type End = { s: ChartState } | { j: Pt }
const centerOf = (o: End): Pt => ('j' in o ? o.j : center(o.s))
const contains = (a: ChartState, b: ChartState) => b !== a && b.x >= a.x && b.y >= a.y && b.x + b.w <= a.x + a.w && b.y + b.h <= a.y + a.h
/** Point of an end and the direction the line leaves it (into: the line goes inside the state). */
function endPoint(o: End, f: [number, number] | undefined, toward: Pt, into: boolean, k: number): { p: Pt; n: Pt } {
  if ('j' in o) {
    const dx = toward.x - o.j.x
    const dy = toward.y - o.j.y
    const l = Math.hypot(dx, dy) || 1
    const n = l > 1 ? { x: dx / l, y: dy / l } : { x: 0, y: -1 }
    return { p: { x: o.j.x + n.x * JUNCTION_R, y: o.j.y + n.y * JUNCTION_R }, n }
  }
  const ff = f ?? slide(o.s, into ? border(o.s, toward) : towards(o.s, toward), 16 * k)
  const n = normal(ff)
  return { p: at(o.s, ff), n: into ? { x: -n.x, y: -n.y } : n }
}
function transGeo(t: ChartTrans, ends: Map<string, End>, k: number): Geo | null {
  const dst = ends.get(t.dst)
  const src = ends.get(t.src)
  if (!dst || (t.src && !src)) return null
  const off = (o: Pt) => (t.l ? { x: o.x + t.l[0], y: o.y + t.l[1] } : o)
  if (!src) {
    const e = 'j' in dst ? { p: { x: dst.j.x, y: dst.j.y - JUNCTION_R }, n: { x: 0, y: -1 } } : endPoint(dst, t.b ?? slide(dst.s, [Math.min(0.5, 20 / dst.s.w), 0], 16 * k), centerOf(dst), false, 0)
    const p = { x: e.p.x + e.n.x * 30, y: e.p.y + e.n.y * 30 }
    return { d: `M ${p.x} ${p.y} L ${e.p.x} ${e.p.y}`, p, q: e.p, dir: { x: -e.n.x, y: -e.n.y }, lab: off({ x: p.x + 8, y: p.y + 4 }), mid: false }
  }
  let a: { p: Pt; n: Pt }
  let b: { p: Pt; n: Pt }
  if ('s' in src && 's' in dst && src.s === dst.s) {
    a = endPoint(src, t.a ?? slide(src.s, [0.45, 0], -16 * k), centerOf(dst), false, 0)
    b = endPoint(dst, t.b ?? slide(dst.s, [0.75, 0], 16 * k), centerOf(src), false, 0)
  } else {
    // a transition into a state inside its source leaves the source inward; one to the state around it enters inward
    const inner = 's' in src && ('s' in dst ? contains(src.s, dst.s) : inRect(src.s, dst.j))
    const outward = 's' in dst && ('s' in src ? contains(dst.s, src.s) : inRect(dst.s, src.j))
    if (outward) {
      b = endPoint(dst, t.b, centerOf(src), true, k)
      a = endPoint(src, t.a, b.p, false, -k)
    } else {
      a = endPoint(src, t.a, centerOf(dst), inner, -k)
      b = endPoint(dst, t.b, inner ? a.p : centerOf(src), false, k)
    }
  }
  const { p } = a
  const q = b.p
  const len = Math.hypot(q.x - p.x, q.y - p.y)
  const r = Math.max(20, Math.min(120, len * 0.4))
  const c1 = { x: p.x + a.n.x * r, y: p.y + a.n.y * r }
  const c2 = { x: q.x + b.n.x * r, y: q.y + b.n.y * r }
  const mid = { x: (p.x + 3 * c1.x + 3 * c2.x + q.x) / 8, y: (p.y + 3 * c1.y + 3 * c2.y + q.y) / 8 }
  const flat = Math.abs(q.x + c2.x - c1.x - p.x) >= Math.abs(q.y + c2.y - c1.y - p.y)
  const lab = flat ? { x: mid.x, y: mid.y - 6 } : { x: mid.x + 8, y: mid.y + 4 }
  return { d: `M ${p.x} ${p.y} C ${c1.x} ${c1.y} ${c2.x} ${c2.y} ${q.x} ${q.y}`, p, q, dir: { x: -b.n.x, y: -b.n.y }, lab: off(lab), mid: flat }
}
const inRect = (s: ChartState, p: Pt) => p.x > s.x && p.x < s.x + s.w && p.y > s.y && p.y < s.y + s.h
const arrow = (a: Pt, d: Pt) => {
  const b = { x: a.x - d.x * 9, y: a.y - d.y * 9 }
  return `M ${a.x} ${a.y} L ${b.x - d.y * 4.5} ${b.y + d.x * 4.5} L ${b.x + d.y * 4.5} ${b.y - d.x * 4.5} Z`
}

/** Active states in the simulation (null: not simulating this chart). */
function activeStates(c: Chart, base: string): Set<string> | null {
  const sim = simState.sim
  if (!sim || !sim.env.has(`${base}__is`)) return null
  const tree = chartTree(c)
  const out = new Set<string>()
  const walk = (level: string) => {
    const kids = tree.children.get(level) ?? []
    const st = c.states.find((s) => s.id === level)
    if (st ? st.and : c.and) {
      if (!level && sim.env.get(`${base}__is`) !== 1n) return
      for (const k of kids) out.add(k.id), walk(k.id)
      return
    }
    const v = sim.env.get(`${base}__is${st ? '_' + stateName(st) : ''}`)
    const s = typeof v === 'bigint' && v ? kids[Number(v) - 1] : null
    if (s) out.add(s.id), walk(s.id)
  }
  walk('')
  return out
}

export function ChartCanvas() {
  const project = useEditor((s) => s.project)
  const path = useEditor((s) => s.path)
  const chartId = useEditor((s) => s.chart)
  const sel = useEditor((s) => s.chartSel)
  const simOn = useEditor((s) => s.simOn)
  const simTick = useEditor((s) => s.simTick)
  const { screenToFlowPosition, setViewport, fitView } = useReactFlow()
  const wrap = useRef<HTMLDivElement>(null)
  useWheelZoom(wrap, MIN_ZOOM, MAX_ZOOM)
  const block = diagramAt(project, path)?.blocks.find((b) => b.id === chartId)
  const chart = block?.chart

  // C names of the chart in the simulated function (not inside For Each Subsystems)
  const chain = blockPath(project, path)
  const base = block && chain.length ? `${chain[0].name}_${chain.slice(1).map((b) => b.name + '__').join('')}${block.name}` : ''
  const fname = chain[0]?.name
  const activeKey = useMemo(() => {
    const a = simOn && chart && simState.sim?.fn.name === fname ? activeStates(chart, base) : null
    return a ? [...a].join(' ') : null
  }, [simOn, chart, base, fname, simTick])

  const edit = useEditor((s) => s.editChart)
  const onResized = useCallback(
    (id: string, r: { x: number; y: number; w: number; h: number }) =>
      edit((c) => {
        const s = c.states.find((x) => x.id === id)
        if (s) Object.assign(s, { x: snap(r.x), y: snap(r.y), w: Math.max(60, snap(r.w)), h: Math.max(40, snap(r.h)) })
      }),
    [edit],
  )

  // ---- drawing a transition: from the border of a state (or a junction) to another one (or back to itself)
  const [draw, setDraw] = useState<{ from: Pt; to: Pt } | null>(null)
  const chartRef = useRef(chart)
  chartRef.current = chart
  /** A junction at p, or else the smallest state at p (or with its border within 8 px); boxes are not ends. */
  const endAt = (p: Pt): { id: string; s?: ChartState } | null => {
    const j = (chartRef.current?.junctions ?? []).find((x) => !x.history && Math.hypot(x.x - p.x, x.y - p.y) <= JUNCTION_R + 6)
    if (j) return { id: j.id }
    let best: ChartState | null = null
    for (const s of chartRef.current?.states ?? [])
      if (!s.box && p.x >= s.x - 8 && p.x <= s.x + s.w + 8 && p.y >= s.y - 8 && p.y <= s.y + s.h + 8 && (!best || s.w * s.h < best.w * best.h)) best = s
    return best ? { id: best.id, s: best } : null
  }
  const anchor = (e: { s?: ChartState }, p: Pt) => (e.s ? border(e.s, p) : undefined)
  /** Follows a drag with the pointer (flow coordinates); done gets the drop point, or null for a click. */
  const follow = (e: React.PointerEvent, live: (p: Pt) => void, done: (p: Pt | null) => void) => {
    e.stopPropagation()
    e.preventDefault()
    const from = screenToFlowPosition({ x: e.clientX, y: e.clientY })
    let moved = false
    const move = (ev: PointerEvent) => {
      const p = screenToFlowPosition({ x: ev.clientX, y: ev.clientY })
      if (Math.hypot(p.x - from.x, p.y - from.y) > 6) moved = true
      if (moved) live(p)
    }
    const up = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      done(moved ? screenToFlowPosition({ x: ev.clientX, y: ev.clientY }) : null)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    return from
  }
  const onEdge = useCallback(
    (id: string, e: React.PointerEvent) => {
      if (e.button !== 0) return
      const from = follow(
        e,
        (to) => setDraw({ from, to }),
        (to) => {
          setDraw(null)
          const src = chartRef.current?.states.find((x) => x.id === id)
          const dst = to && endAt(to)
          if (!dst || !to) return
          const tid = newId('t')
          useEditor.getState().editChart((cc) => {
            const order = Math.max(0, ...cc.trans.filter((t) => t.src === id).map((t) => t.order)) + 1
            cc.trans.push({ id: tid, src: id, dst: dst.id, label: '', order, a: src ? border(src, from) : undefined, b: anchor(dst, to) })
          })
          useEditor.getState().selectChart([tid])
        },
      )
    },
    [screenToFlowPosition],
  )

  // ---- a selected transition: its ends can be moved (also to another state or junction), its label too
  const [live, setLive] = useState<ChartTrans | null>(null)
  const dragEnd = (t: ChartTrans, end: 'a' | 'b', e: React.PointerEvent) =>
    follow(
      e,
      (p) => {
        const o = endAt(p)
        if (o) setLive({ ...t, ...(end === 'a' ? { src: o.id, a: anchor(o, p) } : { dst: o.id, b: anchor(o, p) }) })
      },
      (p) => {
        setLive(null)
        const o = p && endAt(p)
        if (!o || !p || (end === 'a' && !t.src)) return
        useEditor.getState().editChart((c) => {
          const x = c.trans.find((y) => y.id === t.id)
          if (!x) return
          if (end === 'b') Object.assign(x, { dst: o.id, b: anchor(o, p) })
          else {
            if (x.src !== o.id) x.order = Math.max(0, ...c.trans.filter((y) => y.src === o.id).map((y) => y.order)) + 1
            Object.assign(x, { src: o.id, a: anchor(o, p) })
          }
        })
      },
    )
  const dragLabel = (t: ChartTrans, e: React.PointerEvent) => {
    const l0 = t.l ?? [0, 0]
    const from = follow(
      e,
      (p) => setLive({ ...t, l: [l0[0] + p.x - from.x, l0[1] + p.y - from.y] }),
      (p) => {
        setLive(null)
        if (p) useEditor.getState().editChart((c) => (c.trans.find((y) => y.id === t.id)!.l = [Math.round(l0[0] + p.x - from.x), Math.round(l0[1] + p.y - from.y)]))
      },
    )
  }

  // ---- states, boxes and junctions as nodes: the larger first (what is inside is drawn over them)
  const tree = useMemo(() => (chart ? chartTree(chart) : null), [chart])
  const built = useMemo<StateNode[]>(() => {
    if (!chart || !tree) return []
    const order = (s: ChartState) => {
      const level = tree.parent.get(s.id) ?? ''
      const par = level ? chart.states.find((x) => x.id === level)?.and : chart.and
      return par && !s.box ? (tree.children.get(level) ?? []).indexOf(s) + 1 : 0
    }
    const states: StateNode[] = [...chart.states]
      .sort((a, b) => b.w * b.h - a.w * a.h)
      .map((s) => ({ id: s.id, type: 'state', position: { x: s.x, y: s.y }, width: s.w, height: s.h, selected: sel.includes(s.id), data: { s, active: !!activeKey?.split(' ').includes(s.id), order: order(s), onEdge, onResized } }))
    const R = JUNCTION_R
    const js: StateNode[] = (chart.junctions ?? []).map((j) => ({ id: j.id, type: 'junction', position: { x: j.x - R, y: j.y - R }, width: 2 * R, height: 2 * R, selected: sel.includes(j.id), data: { j, onEdge } }))
    return [...states, ...js]
  }, [chart, tree, sel, activeKey, onEdge, onResized])
  const [nodes, setNodes] = useState<StateNode[]>(built)
  useEffect(() => setNodes(built), [built])

  // dragging a state or a box moves what is inside it
  const drag = useRef<{ orig: Map<string, Pt>; kids: Map<string, string[]> } | null>(null)
  const onDragStart = useCallback(() => {
    const c = chartRef.current
    if (!c) return
    const inside = chartTree(c).inside
    const kids = new Map<string, string[]>()
    for (const [id, p] of inside) if (p) kids.set(p, [...(kids.get(p) ?? []), id])
    const all = (id: string): string[] => (kids.get(id) ?? []).flatMap((k) => [k, ...all(k)])
    const deep = new Map(c.states.map((s) => [s.id, all(s.id)]))
    const R = JUNCTION_R
    drag.current = { orig: new Map([...c.states.map((s) => [s.id, { x: s.x, y: s.y }] as const), ...(c.junctions ?? []).map((j) => [j.id, { x: j.x - R, y: j.y - R }] as const)]), kids: deep }
  }, [])
  const onNodesChange = useCallback((cs: NodeChangeset<StateNode>) => {
    const changes = cs.toArray()
    let ids: Set<string> | null = null
    const moves = new Map<string, Pt>()
    for (const c of changes) {
      if (c.type === 'position' && c.position && c.dragging && drag.current) {
        const o = drag.current.orig.get(c.id)!
        const dx = snap(c.position.x) - snap(o.x)
        const dy = snap(c.position.y) - snap(o.y)
        moves.set(c.id, { x: o.x + dx, y: o.y + dy })
        for (const k of drag.current.kids.get(c.id) ?? []) {
          const ok = drag.current.orig.get(k)!
          if (!moves.has(k)) moves.set(k, { x: ok.x + dx, y: ok.y + dy })
        }
      }
      if (c.type === 'select') {
        ids ??= new Set(useEditor.getState().chartSel)
        if (c.selected) ids.add(c.id)
        else ids.delete(c.id)
      }
    }
    if (moves.size) setNodes((ns) => ns.map((n) => (moves.has(n.id) ? { ...n, position: moves.get(n.id)! } : n)))
    else setNodes((ns) => cs.applyTo(ns))
    if (ids) useEditor.getState().selectChart([...ids])
  }, [])
  const nodesRef = useRef(nodes)
  nodesRef.current = nodes
  const onDragStop = useCallback(() => {
    const c = chartRef.current
    drag.current = null
    if (!c) return
    const pos = new Map(nodesRef.current.map((n) => [n.id, n.position]))
    const R = JUNCTION_R
    const same = c.states.every((s) => pos.get(s.id)?.x === s.x && pos.get(s.id)?.y === s.y) && (c.junctions ?? []).every((j) => pos.get(j.id)?.x === j.x - R && pos.get(j.id)?.y === j.y - R)
    if (same) return
    useEditor.getState().editChart((cc) => {
      for (const s of cc.states) {
        const p = pos.get(s.id)
        if (p) Object.assign(s, { x: snap(p.x), y: snap(p.y) })
      }
      for (const j of cc.junctions ?? []) {
        const p = pos.get(j.id)
        if (p) Object.assign(j, { x: p.x + R, y: p.y + R })
      }
    })
  }, [])

  // ---- new state, box or junction from the palette
  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      const what = e.dataTransfer.getData('application/x-mcu-chart')
      if (!['state', 'box', 'junction', 'history'].includes(what)) return
      const p = screenToFlowPosition({ x: e.clientX, y: e.clientY })
      const id = newId(what === 'state' || what === 'box' ? 's' : 'j')
      useEditor.getState().editChart((c) => {
        if (what === 'junction' || what === 'history') {
          c.junctions = [...(c.junctions ?? []), { id, x: snap(p.x), y: snap(p.y), ...(what === 'history' ? { history: true } : {}) }]
        } else {
          const names = new Set(c.states.map(stateName))
          const stem = what === 'box' ? 'Box' : 'State'
          let k = 1
          while (names.has(stem + k)) k++
          c.states.push({ id, label: stem + k, x: snap(p.x - 60), y: snap(p.y - 30), w: what === 'box' ? 200 : 120, h: what === 'box' ? 120 : 60, ...(what === 'box' ? { box: true } : {}) })
        }
        // the first state of an exclusive level gets its default transition (a junction too, in a chart without states)
        const t = chartTree(c)
        const level = t.parent.get(id) ?? ''
        const and = level ? c.states.find((s) => s.id === level)?.and : c.and
        const first = what === 'state' || (what === 'junction' && !c.states.some((s) => !s.box))
        if (first && !and && !c.trans.some((x) => !x.src && (t.parent.get(x.dst) ?? '') === level)) c.trans.push({ id: newId('t'), src: '', dst: id, label: '', order: 1 })
      })
      useEditor.getState().selectChart([id])
    },
    [screenToFlowPosition],
  )

  // Delete key: the selected states, boxes, junctions and transitions
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input, textarea, select')) return
      if (e.key === 'Delete' || e.key === 'Backspace') useEditor.getState().removeChartSel()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  // an opened chart is framed (an empty one at zoom 1)
  useEffect(() => {
    const c = chartRef.current
    if (!c?.states.length && !c?.junctions?.length) return void setViewport({ x: 0, y: 0, zoom: 1 })
    const t = setTimeout(() => fitView({ padding: 0.15, maxZoom: 1, duration: 200 }), 50)
    return () => clearTimeout(t)
  }, [chartId, setViewport, fitView])

  if (!block || !chart) return <div className="canvas-empty">Chart not found</div>
  // ends of the transitions, as they are being dragged
  const at0 = new Map(nodes.map((n) => [n.id, n.position]))
  const ends = new Map<string, End>([
    ...chart.states.map((s) => [s.id, { s: at0.has(s.id) ? { ...s, ...at0.get(s.id)! } : s }] as const),
    ...(chart.junctions ?? []).map((j) => [j.id, { j: at0.has(j.id) ? { x: at0.get(j.id)!.x + JUNCTION_R, y: at0.get(j.id)!.y + JUNCTION_R } : j }] as const),
  ])
  const pairs = new Map<string, number>()
  const nOut = new Map<string, number>()
  for (const t of chart.trans) if (t.src) nOut.set(t.src, (nOut.get(t.src) ?? 0) + 1)
  const pick = (id: string, e: React.MouseEvent) => {
    e.stopPropagation()
    useEditor.getState().selectChart(e.shiftKey ? [...new Set([...sel, id])] : [id])
  }
  return (
    <div className="canvas chart" ref={wrap} onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
      <ReactFlow
        nodes={nodes}
        edges={[]}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onNodeDragStart={onDragStart}
        onNodeDragStop={onDragStop}
        onNodeDoubleClick={() => document.getElementById('chart-label')?.focus()}
        onPaneClick={() => useEditor.getState().selectChart([])}
        elevateNodesOnSelect={false}
        snapToGrid
        snapGrid={[GRID, GRID]}
        deleteKeyCode={null}
        multiSelectionKeyCode={['Shift', 'Control', 'Meta']}
        selectionOnDrag
        panOnDrag={[1, 2]}
        minZoom={MIN_ZOOM}
        maxZoom={MAX_ZOOM}
        zoomOnScroll={false}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={GRID * 2} size={1.2} color="#cbd5e1" />
        <Controls showInteractive={false} />
        <ViewportPortal>
          <svg className="ctrans">
            {chart.trans.map((t0) => {
              const t = live?.id === t0.id ? live : t0
              const pair = [t.src, t.dst].sort().join('|')
              const k = pairs.get(pair) ?? 0
              pairs.set(pair, k + 1)
              const g = transGeo(t, ends, k)
              if (!g) return null
              const on = sel.includes(t.id)
              const order = t.src && (nOut.get(t.src) ?? 0) > 1 ? `${t.order}: ` : ''
              const lines = (order + t.label).split('\n')
              return (
                <g key={t.id} className={on ? 'sel' : ''} onClick={(e) => pick(t.id, e)} onDoubleClick={() => document.getElementById('chart-label')?.focus()}>
                  <path className="hit" d={g.d} />
                  <path className="line" d={g.d} />
                  <path className="head" d={arrow(g.q, g.dir)} />
                  {!t.src ? <circle className="dot" cx={g.p.x} cy={g.p.y} r={4} /> : null}
                  {order || t.label ? (
                    <text x={g.lab.x} y={g.lab.y - 14 * (lines.length - 1) * (g.mid ? 1 : 0)} textAnchor={g.mid ? 'middle' : 'start'} onPointerDown={(e) => on && e.button === 0 && dragLabel(t0, e)} className={on ? 'move' : ''}>
                      {lines.map((x, k) => (
                        <tspan key={k} x={g.lab.x} dy={k ? 14 : 0}>
                          {x}
                        </tspan>
                      ))}
                    </text>
                  ) : null}
                  {on && t.src ? <circle className="end" cx={g.p.x} cy={g.p.y} r={5} onPointerDown={(e) => e.button === 0 && dragEnd(t0, 'a', e)} /> : null}
                  {on ? <circle className="end" cx={g.q.x} cy={g.q.y} r={5} onPointerDown={(e) => e.button === 0 && dragEnd(t0, 'b', e)} /> : null}
                </g>
              )
            })}
            {draw ? <path className="drawing" d={`M ${draw.from.x} ${draw.from.y} L ${draw.to.x} ${draw.to.y}`} /> : null}
          </svg>
        </ViewportPortal>
      </ReactFlow>
    </div>
  )
}
