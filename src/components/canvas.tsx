import {
  Background,
  BackgroundVariant,
  type Connection,
  ConnectionLineType,
  Controls,
  type Edge,
  type EdgeChangeset,
  type FinalConnectionState,
  type NodeChangeset,
  ReactFlow,
  useReactFlow,
  useViewportStore,
} from '@xyflow/react'
import { type RefObject, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { leavesOf, parseSig, sigFamily, sigLabel } from '../model/dtype'
import { toT } from '../model/compile'
import { type Inference, inferAt } from '../model/infer'
import { LIB, blockSize, constVector, isInherit, PORT_KINDS } from '../model/library'
import { dragLine, followMoves, labelAt, Lines, nearestOn, pathOf, type Pt } from '../model/lines'
import { type Block, diagramAt, type Link } from '../model/project'
import { GRID } from '../model/router'
import { useEditor } from '../store'
import { BlockNode, type BlockNodeType } from './block_node'
import { RoutedEdge, type RoutedEdgeType } from './routed_edge'
import { type Bounds, Scrollbars } from './scrollbars'
import { simState } from '../simstate'
import { fmtQ, fmtVal } from './sim_panel'

const nodeTypes = { block: BlockNode }
const edgeTypes = { routed: RoutedEdge }
const snap = (v: number) => Math.round(v / GRID) * GRID

/** Vector size shown after the type: Constant vectors and port blocks (Port dimensions, or the inherited size). */
const constSize = (b: Block, inf: Inference | null) => {
  if (PORT_KINDS.has(b.kind)) {
    const d = Number(b.params.dims ?? 1)
    const got = d === -1 && b.kind !== 'In' ? inf?.inputOf(b, 0) : null
    return d > 1 ? `[${d}]` : got && got.k === 'vec' ? `[${got.n}]` : ''
  }
  const v = b.kind === 'Constant' ? constVector(String(b.params.value)) : null
  return v && v.length > 1 ? `[${v.length}]` : ''
}

/** Type shown above a block; an inherited type is marked with ↑. */
function shownType(b: Block, inf: Inference | null): string {
  if (!isInherit(b.params.type)) return typeText(String(b.params.type)) + constSize(b, inf)
  const t = PORT_KINDS.has(b.kind) ? inf?.portShape(b) : inf?.paramType(b, 'type')
  return t ? '↑' + sigLabel(t) + (PORT_KINDS.has(b.kind) ? '' : constSize(b, inf)) : 'inherit'
}

function typeText(t: string): string {
  const d = parseSig(t)
  return typeof d === 'string' ? t : sigLabel(d)
}

const WIRE_COLOR: Record<string, string> = { int: '#334155', fix: '#2563eb', bool: '#7c3aed', float: '#ea580c', bus: '#0f766e', action: '#be123c', fcall: '#be123c', none: '#94a3b8' }

const MIN_FIT_ZOOM = 0.5 // a new diagram is framed at this zoom or more (smaller text cannot be read)

// Mouse wheel zoom around the pointer. React Flow zooms about 1.15x per wheel notch and has no setting for it:
// this replaces it (ReactFlow with zoomOnScroll off).
export const MIN_ZOOM = 0.2
export const MAX_ZOOM = 3
const SPEED = 2.5 // times the React Flow step: about 1.4x per wheel notch

export function useWheelZoom(ref: RefObject<HTMLDivElement | null>, minZoom: number, maxZoom: number) {
  const { getViewport, setViewport } = useReactFlow()
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      const flow = el.querySelector('.react-flow')
      if (!flow) return
      e.preventDefault()
      e.stopPropagation() // keeps the wheel from React Flow
      const pinch = e.ctrlKey && /Mac/.test(navigator.platform) ? 10 : 1
      const step = -e.deltaY * (e.deltaMode === 1 ? 0.05 : e.deltaMode ? 1 : 0.002) * SPEED * pinch
      const { x, y, zoom } = getViewport()
      const z = Math.min(maxZoom, Math.max(minZoom, zoom * Math.pow(2, step)))
      if (z === zoom) return
      // the point under the pointer stays where it is
      const r = flow.getBoundingClientRect()
      const px = e.clientX - r.left
      const py = e.clientY - r.top
      setViewport({ x: px - ((px - x) / zoom) * z, y: py - ((py - y) / zoom) * z, zoom: z })
    }
    el.addEventListener('wheel', onWheel, { passive: false, capture: true })
    return () => el.removeEventListener('wheel', onWheel, { capture: true })
  }, [ref, getViewport, setViewport, minZoom, maxZoom])
}

export function Canvas({ showTypes }: { showTypes: boolean }) {
  const project = useEditor((s) => s.project)
  const path = useEditor((s) => s.path)
  const selected = useEditor((s) => s.selected)
  const { screenToFlowPosition, fitView, setViewport } = useReactFlow()
  const diagram = diagramAt(project, path)
  const edgeSel = useEditor((s) => s.wires)
  const setEdgeSel = useEditor((s) => s.selectWires)

  const inference = useMemo(() => (diagram ? inferAt(project, path) : null), [project, path, diagram])
  const marks = useEditor((s) => s.marks)

  const built = useMemo<BlockNodeType[]>(() => {
    if (!diagram) return []
    const sel = new Set(selected)
    return diagram.blocks.map((b) => {
      const { w, h } = blockSize(b)
      return {
        id: b.id,
        type: 'block',
        position: { x: b.x, y: b.y },
        initialWidth: w, // known size: blocks off screen are not rendered, even before React Flow measures them
        initialHeight: h,
        selected: sel.has(b.id),
        data: { block: b, w, h, error: inference?.errors.get(b.id) ?? marks.get(b.id), warning: inference?.warnings.get(b.id), typeText: LIB[b.kind].params.some((p) => p.key === 'type') ? shownType(b, inference) : undefined },
      }
    })
  }, [diagram, selected, inference, marks])

  // local copy keeps what React Flow measures (sizes); the store keeps the model
  const [nodes, setNodes] = useState<BlockNodeType[]>(built)
  useEffect(() => {
    setNodes((prev) => {
      const old = new Map(prev.map((n) => [n.id, n]))
      return built.map((n) => ({ ...old.get(n.id), ...n }))
    })
  }, [built])

  // blocks being dragged (local positions) and lines being edited (local links): the lines follow live, the model
  // changes on the drop
  const livePos = useMemo(() => {
    const at = new Map(diagram?.blocks.map((b) => [b.id, b]))
    const m = new Map<string, Pt>()
    for (const n of nodes) {
      const b = at.get(n.id)
      if (b && (b.x !== n.position.x || b.y !== n.position.y)) m.set(n.id, { x: n.position.x, y: n.position.y })
    }
    return m
  }, [nodes, diagram])
  const [liveLinks, setLiveLinks] = useState<Link[] | null>(null)
  const lines = useMemo(() => {
    if (!diagram) return null
    if (liveLinks) return new Lines({ blocks: diagram.blocks, links: liveLinks })
    if (!livePos.size) return new Lines(diagram)
    const links = diagram.links.map((l) => ({ ...l }))
    followMoves({ blocks: diagram.blocks, links }, livePos)
    return new Lines({ blocks: diagram.blocks, links }, livePos)
  }, [diagram, livePos, liveLinks])
  const linesRef = useRef(lines)
  linesRef.current = lines

  // extent of the blocks (with their name and type labels) and of the lines, for the scroll bars
  const content = useMemo<Bounds | null>(() => {
    if (!nodes.length) return null
    const c = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }
    for (const n of nodes) {
      c.x0 = Math.min(c.x0, n.position.x)
      c.y0 = Math.min(c.y0, n.position.y - 20)
      c.x1 = Math.max(c.x1, n.position.x + n.data.w)
      c.y1 = Math.max(c.y1, n.position.y + n.data.h + 20)
    }
    for (const path of lines?.paths.values() ?? [])
      for (const q of path) {
        c.x0 = Math.min(c.x0, q.x)
        c.y0 = Math.min(c.y0, q.y)
        c.x1 = Math.max(c.x1, q.x)
        c.y1 = Math.max(c.y1, q.y)
      }
    return c
  }, [nodes, lines])
  const simOn = useEditor((s) => s.simOn)
  const simTick = useEditor((s) => s.simTick)

  const edgeCache = useRef(new Map<string, { key: string; e: RoutedEdgeType }>())
  const edges = useMemo<RoutedEdgeType[]>(() => {
    if (!diagram || !lines) return []
    const sim = simOn ? simState.sim : null
    const byId = new Map(diagram.blocks.map((b) => [b.id, b]))
    // a line is all the links leaving one output: selected, named and measured together
    const lineOf = (l: { src: { b: string; p: number } }) => `${l.src.b}:${l.src.p}`
    const selLines = new Set(diagram.links.filter((l) => edgeSel.includes(l.id)).map(lineOf))
    const named = new Set<string>()
    const cache = new Map<string, { key: string; e: RoutedEdgeType }>()
    const out: RoutedEdgeType[] = []
    for (const l of lines.d.links) {
      const pts = lines.paths.get(l.id)
      if (!pts) continue
      const line = lineOf(l)
      const sel = selLines.has(line)
      const branch = lines.parent.has(l.id)
      const sg = byId.get(l.src.b)?.signals?.[l.src.p]
      // the name is written on one link of the line, as in Simulink
      const name = sg?.name.trim() && !branch && !named.has(line) ? (sg.measure ? '◉ ' : '') + sg.name.trim() : ''
      if (name) named.add(line)
      const t = inference?.out.get(line) ?? null
      const bad = inference?.badLinks.has(l.id) ?? false
      const color = bad ? '#dc2626' : WIRE_COLOR[t ? sigFamily(t) : 'none']
      let text: string | undefined = showTypes || bad ? (t ? sigLabel(t) + (bad ? ' ✗' : '') : 'type ?') : undefined
      // simulation: value on the wire (physical, and the stored integer)
      if (sim && simState.prog) {
        const w = simState.prog.wire(path, l.src.b, l.src.p)
        if (w && w.fn === sim.fn) {
          try {
            const leaves = t ? leavesOf(t) : []
            const vals = w.a.map((a, k) => {
              const v = sim.get(a)
              const tt = ('v' in a ? (sim.fn.types.get(a.v) ?? simState.prog!.calTypes.get(a.v)) : undefined) ?? (leaves[k] ? toT(leaves[k].t) : undefined)
              return tt ? { v, tt } : null
            })
            if (vals.length === 1 && vals[0]) text = fmtVal(vals[0].v, vals[0].tt) + (fmtQ(vals[0].v, vals[0].tt) ? ` (${fmtQ(vals[0].v, vals[0].tt)})` : '')
            else if (vals.length > 1) text = '[' + vals.slice(0, 8).map((x) => (x ? fmtVal(x.v, x.tt) : '?')).join(', ') + (vals.length > 8 ? ', …' : '') + ']'
          } catch {
            text = '—'
          }
        }
      }
      if (name) text = text ? `${name}  ${text}` : name
      if (branch) text = undefined // the text is on the line it branches off
      const lab = labelAt(pts)
      const stroke = sel ? '#f59e0b' : color
      const width = (sel ? 2.5 : 1.6) + (t && (t.k === 'vec' || t.k === 'bus') ? 1.6 : 0)
      const d = pathOf(pts)
      const fill = sim ? '#15803d' : color
      const key = [d, text, stroke, width, fill, bad, edgeSel.includes(l.id), branch, t?.k].join('|')
      const old = edgeCache.current.get(l.id)
      const e: RoutedEdgeType =
        old && old.key === key
          ? old.e
          : {
              id: l.id,
              source: l.src.b,
              sourceHandle: 'o' + l.src.p,
              target: l.dst.b,
              targetHandle: 'i' + l.dst.p,
              type: 'routed',
              className: 'nopan', // right drag on a line: a branch, not a pan
              selected: edgeSel.includes(l.id),
              style: { stroke, strokeWidth: width, strokeDasharray: t?.k === 'fcall' ? '8 3 2 3' : undefined }, // function call: dash-dot, as in Simulink
              animated: bad,
              data: { text, color: fill, d, lx: lab.x, ly: lab.y, dot: branch ? pts[0] : undefined },
            }
      cache.set(l.id, { key, e })
      out.push(e)
    }
    edgeCache.current = cache
    return out
  }, [diagram, lines, inference, showTypes, edgeSel, simOn, simTick, path])

  const contentRef = useRef(content)
  contentRef.current = content
  const paneW = useViewportStore((s) => s.width)
  const paneH = useViewportStore((s) => s.height)
  const paneRef = useRef({ w: paneW, h: paneH })
  paneRef.current = { w: paneW, h: paneH }

  // a new diagram (opened subsystem, loaded file): frame it, only then
  const loads = useEditor((s) => s.loads)
  const key = path.join('/') + '|' + loads
  const fitRef = useRef(fitView)
  fitRef.current = fitView
  const vpRef = useRef(setViewport)
  vpRef.current = setViewport
  useEffect(() => {
    setEdgeSel([])
    // an empty diagram is not framed: React Flow would do it later, at the first block dropped
    const empty = !diagramAt(useEditor.getState().project, useEditor.getState().path)?.blocks.length
    if (empty) {
      vpRef.current({ x: 0, y: 0, zoom: 1 })
      return
    }
    const t = setTimeout(() => {
      // the whole diagram if it fits at a readable zoom; otherwise its top left corner (scroll bars for the rest)
      const c = contentRef.current
      const { w, h } = paneRef.current
      if (!c || !w || !h) return fitRef.current({ padding: 0.2, maxZoom: 1, duration: 200 })
      const fit = Math.min(w / ((c.x1 - c.x0) * 1.4), h / ((c.y1 - c.y0) * 1.4))
      if (fit >= MIN_FIT_ZOOM) fitRef.current({ padding: 0.2, maxZoom: 1, duration: 200 })
      else vpRef.current({ x: -(c.x0 - 40) * MIN_FIT_ZOOM, y: -(c.y0 - 40) * MIN_FIT_ZOOM, zoom: MIN_FIT_ZOOM })
    }, 50)
    return () => clearTimeout(t)
  }, [key])

  // while dragging, positions stay local (no type inference on every step); written to the model on drop
  const dragged = useRef(new Map<string, { x: number; y: number }>())
  const onNodesChange = useCallback((cs: NodeChangeset<BlockNodeType>) => {
    setNodes((ns) => cs.applyTo(ns))
    const st = useEditor.getState()
    let sel: Set<string> | null = null
    for (const c of cs.toArray()) {
      if (c.type === 'position' && c.position) {
        if (c.dragging) dragged.current.set(c.id, { x: snap(c.position.x), y: snap(c.position.y) })
        else st.moveBlocks(new Map([[c.id, { x: snap(c.position.x), y: snap(c.position.y) }]]))
      }
      if (c.type === 'select') {
        sel ??= new Set(st.selected)
        if (c.selected) sel.add(c.id)
        else sel.delete(c.id)
      }
    }
    if (sel) st.select([...sel])
  }, [])

  const dragStart = useCallback(() => useEditor.getState().beginMove(), [])
  const dragStop = useCallback(() => {
    useEditor.getState().moveBlocks(new Map(dragged.current))
    dragged.current.clear()
  }, [])

  const onEdgesChange = useCallback(
    (cs: EdgeChangeset<Edge>) => {
      const s = new Set(useEditor.getState().wires)
      for (const c of cs.toArray()) {
        if (c.type === 'select') {
          if (c.selected) s.add(c.id)
          else s.delete(c.id)
        }
      }
      setEdgeSel([...s])
    },
    [setEdgeSel],
  )

  const onConnect = useCallback((c: Connection) => {
    if (!c.sourceHandle || !c.targetHandle) return
    useEditor.getState().connect({ b: c.source, p: Number(c.sourceHandle.slice(1)) }, { b: c.target, p: Number(c.targetHandle.slice(1)) })
  }, [])

  const isValidConnection = useCallback((c: Connection | Edge) => c.source !== c.target, [])

  // lines, as in Simulink: a left drag on a line moves its segment (or its corner); a right or Ctrl drag from a line to
  // an input branches the line; a drag from an input to a line too
  const lineAt = (x: number, y: number) => {
    const id = document.elementFromPoint(x, y)?.closest('.react-flow__edge')?.getAttribute('data-id')
    return linesRef.current?.d.links.find((l) => l.id === id) ?? null
  }
  /** The input under the point, or the nearest input of the block under it (within 30 px). */
  const inputAt = (x: number, y: number) => {
    const el = document.elementFromPoint(x, y)
    let h = el?.closest('.react-flow__handle.target') ?? null
    if (!h) {
      let bd = 30
      for (const c of el?.closest('.react-flow__node')?.querySelectorAll('.react-flow__handle.target') ?? []) {
        const r = c.getBoundingClientRect()
        const d = Math.hypot(r.x + r.width / 2 - x, r.y + r.height / 2 - y)
        if (d < bd) ((bd = d), (h = c))
      }
    }
    const b = h?.getAttribute('data-nodeid')
    const p = h?.getAttribute('data-handleid')
    return b && p ? { b, p: Number(p.slice(1)) } : null
  }
  const wrap = useRef<HTMLDivElement>(null)
  useWheelZoom(wrap, MIN_ZOOM, MAX_ZOOM)
  const [branch, setBranch] = useState<{ x0: number; y0: number; x: number; y: number } | null>(null)
  const onPointerDownCapture = useCallback(
    (e: React.PointerEvent) => {
      const branching = e.button === 2 || (e.button === 0 && (e.ctrlKey || e.metaKey))
      if ((e.button !== 0 && !branching) || e.shiftKey || !(e.target as Element).closest('.react-flow__edge')) return
      const l = lineAt(e.clientX, e.clientY)
      const box = wrap.current?.getBoundingClientRect()
      const ls = linesRef.current
      if (!l || !box || !ls) return
      e.stopPropagation() // not a selection rectangle (a click still selects the line)
      const x0 = e.clientX
      const y0 = e.clientY
      const p0 = screenToFlowPosition({ x: x0, y: y0 })
      const near = nearestOn(ls.paths.get(l.id)!, p0)
      let on = false
      let moved: Link[] | null = null
      const move = (ev: PointerEvent) => {
        if (!on && Math.hypot(ev.clientX - x0, ev.clientY - y0) < 5) return
        on = true
        if (branching) return setBranch({ x0: x0 - box.x, y0: y0 - box.y, x: ev.clientX - box.x, y: ev.clientY - box.y })
        const p = screenToFlowPosition({ x: ev.clientX, y: ev.clientY })
        moved = dragLine(ls, l.id, near, snap(p.x - p0.x), snap(p.y - p0.y))
        setLiveLinks(moved)
      }
      const up = (ev: PointerEvent) => {
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        setBranch(null)
        setLiveLinks(null)
        const st = useEditor.getState()
        if (moved) {
          st.beginMove()
          st.setLinks(moved)
        }
        const dst = on && branching ? inputAt(ev.clientX, ev.clientY) : null
        if (dst && dst.b !== l.src.b) st.connect(l.src, dst, near.at)
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
    },
    [screenToFlowPosition],
  )
  const onConnectEnd = useCallback(
    (e: MouseEvent | TouchEvent, st: FinalConnectionState) => {
      if (st.isValid || st.fromHandle?.type !== 'target' || !st.fromHandle.id) return
      const pt = 'changedTouches' in e ? e.changedTouches[0] : e
      const l = lineAt(pt.clientX, pt.clientY)
      const ls = linesRef.current
      if (!l || !ls || l.src.b === st.fromNode?.id) return
      const at = nearestOn(ls.paths.get(l.id)!, screenToFlowPosition({ x: pt.clientX, y: pt.clientY })).at
      useEditor.getState().connect(l.src, { b: st.fromNode!.id, p: Number(st.fromHandle.id.slice(1)) }, at)
    },
    [screenToFlowPosition],
  )

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault()
      const kind = e.dataTransfer.getData('application/x-mcu-block')
      if (!kind || !LIB[kind]) return
      const p = screenToFlowPosition({ x: e.clientX, y: e.clientY })
      const { w, h } = blockSize({ id: '', kind, name: '', x: 0, y: 0, params: {}, diagram: { blocks: [], links: [] } })
      useEditor.getState().addBlock(kind, snap(p.x - w / 2), snap(p.y - h / 2))
    },
    [screenToFlowPosition],
  )

  // Delete key: blocks and wires (handled here because the store owns the model)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest('input, textarea, select')) return
      if (e.key !== 'Delete' && e.key !== 'Backspace') return
      const st = useEditor.getState()
      if (edgeSel.length) {
        st.removeLinks(edgeSel)
        setEdgeSel([])
      }
      if (st.selected.length) st.removeSelected()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [edgeSel])

  if (!diagram) return <div className="canvas-empty">Diagram not found</div>

  return (
    <div
      className="canvas"
      ref={wrap}
      onDragOver={(e) => e.preventDefault()}
      onDrop={onDrop}
      onPointerDownCapture={onPointerDownCapture}
      onContextMenu={(e) => (e.target as Element).closest('.react-flow__edge') && e.preventDefault()}
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onConnect={onConnect}
        onConnectEnd={onConnectEnd}
        isValidConnection={isValidConnection}
        onNodeDragStart={dragStart}
        onNodeDragStop={dragStop}
        onSelectionDragStart={dragStart}
        onSelectionDragStop={dragStop}
        onNodeDoubleClick={(_, n) => useEditor.getState().enter(n.id)}
        onPaneClick={() => setEdgeSel([])}
        connectionLineType={ConnectionLineType.SmoothStep}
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
        onlyRenderVisibleElements
      >
        <Background variant={BackgroundVariant.Dots} gap={GRID * 2} size={1.2} color="#cbd5e1" />
        <Controls showInteractive={false} />
        <Scrollbars content={content} />
      </ReactFlow>
      {branch ? (
        <svg className="branch-drag">
          <path d={`M ${branch.x0} ${branch.y0} H ${branch.x} V ${branch.y}`} />
          <circle cx={branch.x0} cy={branch.y0} r={3} />
        </svg>
      ) : null}
    </div>
  )
}
