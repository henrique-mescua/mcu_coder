// Geometry of the lines, saved in the model as in Simulink: each link keeps the corners of its line (points) and, when
// it is a branch, the point of another line of the same output where it starts (from). Lines are routed only when they
// are drawn and by Auto route; moving a block moves only the segments at its ports, and dragging a segment, a corner or
// a branch point moves them.

import { blockSize, LIB, portTop } from './library'
import type { Block, Diagram, Link } from './project'
import { branchPoints, GRID, Obstacles, type Pt, route, Taken } from './router'

export type { Pt }

const G = GRID
const snap = (v: number) => Math.round(v / G) * G
const pt = (a: [number, number]): Pt => ({ x: a[0], y: a[1] })
const arr = (p: Pt): [number, number] => [p.x, p.y]
const same = (a: Pt, b: Pt) => a.x === b.x && a.y === b.y

function outPort(b: Block, p: number): Pt {
  const { w, h } = blockSize(b)
  return { x: b.x + w, y: b.y + portTop(b.kind, p, LIB[b.kind].outputs(b).length, h) }
}
function inPort(b: Block, p: number): Pt {
  const { h } = blockSize(b)
  return { x: b.x, y: b.y + portTop(b.kind, p, LIB[b.kind].inputs(b).length, h) }
}

/** Without repeated points and without corners that do not turn. */
function clean(path: Pt[]): Pt[] {
  const out: Pt[] = []
  for (const p of path) if (!out.length || !same(out[out.length - 1], p)) out.push(p)
  for (let i = out.length - 2; i >= 1; i--) {
    const a = out[i - 1]
    const b = out[i]
    const c = out[i + 1]
    if ((a.x === b.x && b.x === c.x) || (a.y === b.y && b.y === c.y)) out.splice(i, 1)
  }
  return out.length > 1 ? out : [out[0], out[0]]
}

/** Index of the segment of path that holds p (-1: none). */
function segmentAt(path: Pt[], p: Pt): number {
  for (let i = 0; i + 1 < path.length; i++) {
    const a = path[i]
    const b = path[i + 1]
    if (a.y === b.y && p.y === a.y && p.x >= Math.min(a.x, b.x) && p.x <= Math.max(a.x, b.x)) return i
    if (a.x === b.x && p.x === a.x && p.y >= Math.min(a.y, b.y) && p.y <= Math.max(a.y, b.y)) return i
  }
  return -1
}

/** Point of segment a-b nearest p, on the grid. */
function onSegment(p: Pt, a: Pt, b: Pt): Pt {
  const cl = (v: number, u: number, w: number) => Math.min(Math.max(u, w), Math.max(Math.min(u, w), v))
  return a.y === b.y ? { x: cl(snap(p.x), a.x, b.x), y: a.y } : { x: a.x, y: cl(snap(p.y), a.y, b.y) }
}

/** The lines of a diagram: their paths (start, corners, input) and which line each branch starts on. */
export class Lines {
  readonly byId: Map<string, Block>
  readonly paths = new Map<string, Pt[]>()
  readonly parent = new Map<string, Link>()
  readonly kids = new Map<string, Link[]>()
  readonly d: Diagram

  constructor(d: Diagram, pos?: Map<string, Pt>) {
    this.d = d
    this.byId = new Map(d.blocks.map((b) => [b.id, pos?.has(b.id) ? { ...b, ...pos.get(b.id)! } : b]))
    const outs = new Map<string, Link[]>()
    for (const l of d.links) {
      const s = this.byId.get(l.src.b)
      const t = this.byId.get(l.dst.b)
      if (!s || !t) continue
      this.paths.set(l.id, orthogonal([l.from ? pt(l.from) : outPort(s, l.src.p), ...(l.points ?? []).map(pt), inPort(t, l.dst.p)]))
      const k = `${l.src.b}:${l.src.p}`
      outs.set(k, [...(outs.get(k) ?? []), l])
    }
    // a branch starts on another line of its output (not on another branch from the same point)
    for (const group of outs.values())
      for (const l of group) {
        if (!l.from) continue
        const f = pt(l.from)
        const p = group.find((o) => o !== l && !(o.from && same(pt(o.from), f)) && segmentAt(this.paths.get(o.id)!, f) >= 0)
        if (!p) continue
        this.parent.set(l.id, p)
        // a branch drawn back along its line (older routes) starts where it leaves it
        const own = this.paths.get(l.id)!
        const up = this.paths.get(p.id)!
        while (own.length > 2 && up.some((q, k) => k + 1 < up.length && segmentAt([q, up[k + 1]], own[0]) === 0 && segmentAt([q, up[k + 1]], own[1]) === 0)) own.shift()
      }
    for (const l of d.links) {
      // no loops of branches
      let p = this.parent.get(l.id)
      for (let n = 0; p && n < d.links.length; n++) {
        if (p === l) {
          this.parent.delete(l.id)
          break
        }
        p = this.parent.get(p.id)
      }
      const up = this.parent.get(l.id)
      if (up) this.kids.set(up.id, [...(this.kids.get(up.id) ?? []), l])
    }
  }

  start(l: Link): Pt {
    return l.from ? pt(l.from) : outPort(this.byId.get(l.src.b)!, l.src.p)
  }
  end(l: Link): Pt {
    return inPort(this.byId.get(l.dst.b)!, l.dst.p)
  }

  /** Gives link l the path (start, corners, input; corners may be redundant) and keeps its branches on it:
   *  a branch on segment k of the old path moves with segment map(k) of the new one. */
  reshape(l: Link, path: Pt[], map: (k: number) => number = (k) => k, ends?: Map<string, Pt>) {
    const old = this.paths.get(l.id)!
    const now = clean(path)
    if (l.from) l.from = arr(now[0])
    l.points = now.slice(1, -1).map(arr)
    this.paths.set(l.id, now)
    for (const kid of this.kids.get(l.id) ?? []) {
      const kp = this.paths.get(kid.id)!
      const k = map(segmentAt(old, kp[0]))
      let f = path[k] && path[k + 1] ? onSegment(kp[0], path[k], path[k + 1]) : kp[0]
      if (segmentAt(now, f) < 0) f = nearestOn(now, f).at // its part of the line folded away
      this.reshape(kid, moveEnds(kp, f, ends?.get(kid.id) ?? kp[kp.length - 1], true), undefined, ends)
    }
  }
}

/** Path with a corner added where two points do not line up (an end moved without its line, e.g. a block resized). */
function orthogonal(path: Pt[]): Pt[] {
  const out = [path[0]]
  for (let i = 1; i < path.length; i++) {
    const a = out[out.length - 1]
    const b = path[i]
    if (a.x !== b.x && a.y !== b.y) out.push(i === path.length - 1 ? { x: a.x, y: b.y } : { x: b.x, y: a.y })
    out.push(b)
  }
  return clean(out)
}

/** Path with its ends moved: the segments at the ends follow them, as in Simulink (the same move at both ends moves the
 *  whole line). branch: a start on another line (a direct line from it turns once). */
function moveEnds(path: Pt[], s: Pt, e: Pt, branch: boolean): Pt[] {
  const p = path.map((q) => ({ ...q }))
  const n = p.length
  const ds = { x: s.x - p[0].x, y: s.y - p[0].y }
  const de = { x: e.x - p[n - 1].x, y: e.y - p[n - 1].y }
  if (ds.x === de.x && ds.y === de.y) return p.map((q) => ({ x: q.x + ds.x, y: q.y + ds.y }))
  if (n === 2) return direct(s, e, branch)
  if (p[0].y === p[1].y) p[1].y = s.y
  else p[1].x = s.x
  if (p[n - 2].y === p[n - 1].y) p[n - 2].y = e.y
  else p[n - 2].x = e.x
  p[0] = s
  p[n - 1] = e
  return p
}

/** Line from s straight into the input e: one turn from a branch point, two from an output. */
function direct(s: Pt, e: Pt, branch: boolean): Pt[] {
  if (s.y === e.y) return [s, e]
  if (branch) return [s, { x: s.x, y: e.y }, e]
  const mx = snap((s.x + e.x) / 2)
  return [s, { x: mx, y: s.y }, { x: mx, y: e.y }, e]
}

/** Path with segment k moved by d across its direction. An end that cannot move (a port) gets a short step, as in
 *  Simulink; a branch point slides along the line it is on (lo, hi: how far it can go). Returns the path and where
 *  each old segment went. */
function moveSegment(path: Pt[], k: number, d: number, slide?: { lo: number; hi: number }): { path: Pt[]; map: (i: number) => number } {
  const p = path.map((q) => ({ ...q }))
  const n = p.length
  const horiz = p[k].y === p[k + 1].y
  const mv = (q: Pt) => (horiz ? { x: q.x, y: q.y + d } : { x: q.x + d, y: q.y })
  let first = false
  let last = false
  if (k > 0) p[k] = mv(p[k])
  else if (slide) {
    const v = (horiz ? p[0].y : p[0].x) + d
    const c = Math.min(slide.hi, Math.max(slide.lo, v))
    d = c - (horiz ? p[0].y : p[0].x)
    p[0] = mv(p[0])
  } else first = true
  if (k + 1 < n - 1) p[k + 1] = mv(p[k + 1])
  else last = true
  const out = [...p]
  if (last) {
    const e = p[n - 1]
    const x = horiz ? e.x - G : e.x
    const y = horiz ? e.y : e.y - G
    out.splice(n - 1, 0, mv({ x, y }), { x, y })
  }
  if (first) {
    const s = p[0]
    const x = horiz ? s.x + G : s.x
    const y = horiz ? s.y : s.y + G
    out.splice(1, 0, { x, y }, mv({ x, y }))
  }
  return { path: out, map: (i) => (first && i >= 0 ? i + 2 : i) }
}

/** Range (lo, hi) along the line it starts on where the start of branch l can slide, or undefined. */
function slideRange(lines: Lines, l: Link): { lo: number; hi: number } | undefined {
  const p = lines.parent.get(l.id)
  if (!p) return undefined
  const up = lines.paths.get(p.id)!
  const own = lines.paths.get(l.id)!
  const k = segmentAt(up, own[0])
  const a = up[k]
  const b = up[k + 1]
  // only along the line: the first segment of the branch crosses it
  if ((a.y === b.y) === (own[0].y === own[1]?.y)) return undefined
  return a.y === b.y ? { lo: Math.min(a.x, b.x), hi: Math.max(a.x, b.x) } : { lo: Math.min(a.y, b.y), hi: Math.max(a.y, b.y) }
}

/** Links after dragging line id by (dx, dy) from the point grabbed on its segment k: a corner (grabbed within 6 px)
 *  moves with both its segments, a segment moves across its direction. */
export function dragLine(ls: Lines, id: string, grab: { k: number; at: Pt }, dx: number, dy: number): Link[] {
  const links = ls.d.links.map((l) => ({ ...l }))
  const lines = new Lines({ blocks: ls.d.blocks, links })
  const l = links.find((o) => o.id === id)!
  const path = lines.paths.get(id)!
  const { k, at } = grab
  const corner = [k, k + 1].find((i) => i > 0 && i < path.length - 1 && Math.hypot(path[i].x - at.x, path[i].y - at.y) <= 6)
  let map = (i: number) => i
  for (const seg of corner === undefined ? [k] : [corner - 1, corner]) {
    const p = lines.paths.get(id)!
    const i = map(seg)
    if (i < 0 || i + 1 >= p.length) break
    const r = moveSegment(p, i, p[i].y === p[i + 1].y ? dy : dx, i === 0 ? slideRange(lines, l) : undefined)
    lines.reshape(l, r.path, r.map)
    const m = map
    map = (x) => r.map(m(x))
  }
  return links
}

/** Blocks move to new positions: the segments at their ports follow (the links of d change, not its blocks). */
export function followMoves(d: Diagram, pos: Map<string, Pt>) {
  const before = new Lines(d)
  const after = new Lines(d, pos)
  const ends = new Map<string, Pt>()
  for (const l of d.links) if (after.paths.has(l.id)) ends.set(l.id, after.end(l))
  // only the lines of outputs with a link at a moved block
  const moved = new Set<string>()
  for (const l of d.links) if (pos.has(l.src.b) || pos.has(l.dst.b)) moved.add(`${l.src.b}:${l.src.p}`)
  for (const l of d.links) {
    if (!moved.has(`${l.src.b}:${l.src.p}`) || before.parent.has(l.id) || !before.paths.has(l.id)) continue
    const s = l.from ? before.start(l) : after.start(l)
    before.reshape(l, moveEnds(before.paths.get(l.id)!, s, ends.get(l.id)!, !!l.from), undefined, ends)
  }
}

/** Removes links; the branches that started on a removed line keep their drawing: the farthest one takes the part of
 *  the removed line before it (the others start on that part). */
export function dropLinks(d: Diagram, ids: Set<string>) {
  let lines: Lines | null = null
  for (const id of ids) {
    const gone = d.links.find((l) => l.id === id)
    if (!gone) continue
    lines ??= new Lines(d)
    const path = lines.paths.get(id)
    d.links = d.links.filter((l) => l !== gone)
    const kids = (lines.kids.get(id) ?? []).filter((k) => d.links.includes(k)) // not those removed before
    if (!path || !kids.length) continue
    const at = (l: Link) => along(path, lines!.paths.get(l.id)![0])
    const last = kids.reduce((a, b) => (at(b) > at(a) ? b : a))
    const own = lines.paths.get(last.id)!
    const full = clean([...path.slice(0, segmentAt(path, own[0]) + 1), ...own])
    if (gone.from) last.from = gone.from
    else delete last.from
    last.points = full.slice(1, -1).map(arr)
    // a branch on a part the farthest one turns back over (rare) moves to the nearest point of its line
    for (const kid of kids) {
      const kp = lines.paths.get(kid.id)!
      if (kid === last || segmentAt(full, kp[0]) >= 0) continue
      const moved = orthogonal([nearestOn(full, kp[0]).at, ...kp.slice(1)])
      kid.from = arr(moved[0])
      kid.points = moved.slice(1, -1).map(arr)
    }
    lines = null
  }
}

/** Distance along path to the point p on it. */
function along(path: Pt[], p: Pt): number {
  let s = 0
  for (let i = 0; i + 1 < path.length; i++) {
    const a = path[i]
    const b = path[i + 1]
    if (segmentAt([a, b], p) === 0) return s + Math.abs(p.x - a.x) + Math.abs(p.y - a.y)
    s += Math.abs(b.x - a.x) + Math.abs(b.y - a.y)
  }
  return s
}

/** Obstacles of a diagram for routing. */
export function obstaclesOf(d: Diagram): Obstacles {
  return new Obstacles(d.blocks.map((b) => ({ x: b.x, y: b.y, ...blockSize(b) })))
}

const outOf = (l: Link) => `${l.src.b}:${l.src.p}`

/** The cells of the lines of a diagram. */
export function takenOf(lines: Lines): Taken {
  const t = new Taken()
  for (const l of lines.d.links) {
    const p = lines.paths.get(l.id)
    if (p) t.add(outOf(l), p)
  }
  return t
}

/** Route of link l from its output, or from the branch point at on the line on of the same output (null: no blocks).
 *  The cost counts grid steps and bends (4 steps each); a line that could not be routed costs much more. */
function routeFrom(l: Link, obs: Obstacles, lines: Lines, taken: Taken, from?: { at: Pt; on: Pt[] }): { path: Pt[]; cost: number } | null {
  const s = lines.byId.get(l.src.b)
  const t = lines.byId.get(l.dst.b)
  if (!s || !t) return null
  const e = inPort(t, l.dst.p)
  const start = from?.at ?? outPort(s, l.src.p)
  const n = LIB[t.kind].inputs(t).length
  // column of the last vertical run: ordered by port, so that the lines into one block do not cross
  const lane = Math.min(5, e.y < start.y ? n - 1 - l.dst.p : l.dst.p)
  let dirs: number[] | null = null
  if (from) {
    // a branch leaves its line across it, in a T; at a corner of the line, straight on or opposite to where it turns
    const on = from.on
    const d = new Set<number>()
    const dir = (a: Pt, b: Pt) => (b.x > a.x ? 0 : b.y > a.y ? 1 : b.x < a.x ? 2 : 3)
    for (let k = 0; k + 1 < on.length; k++) {
      const a = on[k]
      const b = on[k + 1]
      if (segmentAt([a, b], from.at) !== 0) continue
      if (same(from.at, b)) d.add(dir(a, b))
      else if (same(from.at, a)) {
        if (k > 0) d.add((dir(a, b) + 2) & 3)
      } else for (const x of a.x === b.x ? [0, 2] : [1, 3]) d.add(x)
    }
    dirs = d.size ? [...d] : [0, 1, 2, 3]
  }
  taken.owner = outOf(l)
  const r = route(obs, start.x, start.y, e.x, e.y, lane, dirs, taken)
  const path = r ? clean(r.map((q, i) => (i === 0 ? start : i === r.length - 1 ? e : q))) : direct(start, e, !!from)
  let cost = r ? 0 : 1e6
  for (let i = 0; i + 1 < path.length; i++) cost += (Math.abs(path[i + 1].x - path[i].x) + Math.abs(path[i + 1].y - path[i].y)) / G + (i ? 4 : 0)
  return { path, cost }
}

/** A route that starts along another line of its output starts where it leaves that line: a T, with its dot. */
function leaveShared(path: Pt[], others: Pt[][]): { path: Pt[]; at: Pt } | null {
  const on = (p: Pt) => others.some((o) => segmentAt(o, p) >= 0)
  let last: { p: Pt; k: number } | null = null
  walk: for (let k = 0; k + 1 < path.length; k++) {
    const a = path[k]
    const b = path[k + 1]
    const n = (Math.abs(b.x - a.x) + Math.abs(b.y - a.y)) / G
    for (let i = k ? 1 : 0; i <= n; i++) {
      const p = { x: a.x + Math.sign(b.x - a.x) * i * G, y: a.y + Math.sign(b.y - a.y) * i * G }
      if (!on(p)) break walk
      last = { p, k }
    }
  }
  if (!last || same(last.p, path[0]) || same(last.p, path[path.length - 1])) return null
  return { at: last.p, path: [last.p, ...path.slice(last.k + 1).filter((q, i) => i > 0 || !same(q, last!.p))] }
}

/** Routes link l and saves the route: from the point from on another line of its output; without from, from the point
 *  of a line of its output that gives the shortest route with the fewest bends (from the output when it has no other
 *  line). */
export function placeLink(l: Link, obs: Obstacles, lines: Lines, taken: Taken, from?: Pt) {
  const t = lines.byId.get(l.dst.b)
  if (!t) return
  const e = inPort(t, l.dst.p)
  const others = lines.d.links.filter((o) => o !== l && o.src.b === l.src.b && o.src.p === l.src.p && lines.paths.has(o.id))
  let best: { path: Pt[]; cost: number; at?: Pt } | null = null
  if (from) {
    const on = others.map((o) => lines.paths.get(o.id)!).find((p) => segmentAt(p, from) >= 0)
    best = on ? { ...routeFrom(l, obs, lines, taken, { at: from, on })!, at: from } : null
  } else {
    const cands = others.flatMap((o) => branchPoints(lines.paths.get(o.id)!, e.x, e.y).map((c) => ({ ...c, on: lines.paths.get(o.id)! })))
    cands.sort((a, b) => a.d - b.d)
    for (const c of cands.slice(0, 8)) {
      const r = routeFrom(l, obs, lines, taken, { at: c.at, on: c.on })
      if (r && (!best || r.cost < best.cost)) best = { ...r, at: c.at }
    }
  }
  best ??= routeFrom(l, obs, lines, taken)
  if (!best) return
  const left = leaveShared(best.path, others.map((o) => lines.paths.get(o.id)!))
  if (left) best = { ...best, ...left }
  if (best.at) l.from = arr(best.at)
  else delete l.from
  l.points = best.path.slice(1, -1).map(arr)
  lines.paths.set(l.id, best.path)
  taken.add(outOf(l), best.path)
}

/** Auto route of the lines leaving the given outputs (block:port), or of the outputs with a link without a saved route
 *  (older files): the link to the input farthest right first, the others branch off where a line passes nearest. */
export function autoRoute(d: Diagram, outs: Set<string> | 'unrouted') {
  const todo = outs === 'unrouted' ? new Set(d.links.filter((l) => !l.points).map(outOf)) : outs
  if (!todo.size) return
  const obs = obstaclesOf(d)
  const lines = new Lines(d)
  const groups = new Map<string, Link[]>()
  for (const l of d.links) if (todo.has(outOf(l))) groups.set(outOf(l), [...(groups.get(outOf(l)) ?? []), l])
  for (const g of groups.values()) for (const l of g) lines.paths.delete(l.id)
  const taken = takenOf(lines)
  for (const group of groups.values()) {
    const x = (l: Link) => lines.byId.get(l.dst.b)?.x ?? 0
    const y = (l: Link) => (lines.byId.get(l.dst.b)?.y ?? 0) + l.dst.p
    group.sort((a, b) => x(b) - x(a) || y(a) - y(b))
    for (const l of group) placeLink(l, obs, lines, taken)
  }
}

/** Nearest point to p on path, on the grid: segment index, point and distance. */
export function nearestOn(path: Pt[], p: Pt): { k: number; at: Pt; dist: number } {
  let best = { k: 0, at: path[0], dist: Infinity }
  for (let k = 0; k + 1 < path.length; k++) {
    const at = onSegment(p, path[k], path[k + 1])
    const dist = Math.hypot(at.x - p.x, at.y - p.y)
    if (dist < best.dist) best = { k, at, dist }
  }
  return best
}

/** SVG path through the points with small rounded corners. */
export function pathOf(pts: Pt[], r = 4): string {
  let d = `M ${pts[0].x} ${pts[0].y}`
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1]
    const b = pts[i]
    const c = pts[i + 1]
    const r1 = Math.min(r, Math.hypot(b.x - a.x, b.y - a.y) / 2, Math.hypot(c.x - b.x, c.y - b.y) / 2)
    const ux = Math.sign(b.x - a.x)
    const uy = Math.sign(b.y - a.y)
    const vx = Math.sign(c.x - b.x)
    const vy = Math.sign(c.y - b.y)
    d += ` L ${b.x - ux * r1} ${b.y - uy * r1} Q ${b.x} ${b.y} ${b.x + vx * r1} ${b.y + vy * r1}`
  }
  const z = pts[pts.length - 1]
  return d + ` L ${z.x} ${z.y}`
}

/** Label position: middle of the first segment when it runs right for 60 px or more (away from the branch points),
 *  otherwise of the longest horizontal segment. */
export function labelAt(pts: Pt[]): Pt {
  if (pts[1].y === pts[0].y && pts[1].x - pts[0].x >= 60) return { x: (pts[0].x + pts[1].x) / 2, y: pts[0].y }
  let best = { x: (pts[0].x + pts[pts.length - 1].x) / 2, y: (pts[0].y + pts[pts.length - 1].y) / 2 }
  let len = -1
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]
    const b = pts[i]
    if (a.y === b.y && Math.abs(b.x - a.x) > len) {
      len = Math.abs(b.x - a.x)
      best = { x: (a.x + b.x) / 2, y: a.y }
    }
  }
  return best
}
