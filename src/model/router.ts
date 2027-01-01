// Orthogonal line routing around the blocks: shortest path on the 10 px grid with a cost for each bend (A*), from an
// output (or a point of another line) to an input. The blocks, with their name below and type above, are obstacles.
// Used when a line is drawn and by Auto route; the route is then saved in the model, as in Simulink.
// The blocks are kept in a spatial index, the search is limited to a window around the two ends (widened only when
// needed) and the work buffers are reused between searches.

/** Grid of the diagram (px): blocks and their ports sit on it. */
export const GRID = 10

interface Box {
  x: number
  y: number
  w: number
  h: number
}

export type Pt = { x: number; y: number }

const G = GRID
const BEND = 4 // cost of a bend, in grid steps
const CROSS = 2 // cost of crossing another line
const LANE = 1e-4 // cost per vertical step and per grid step away from the preferred column (counted up to 10 steps)
const WINDOWS = [8, 24, 60, 200] // grid steps searched around the two ends, widened when no path is found
const MAX_CELLS = 400000

// ---- obstacles: the blocks of a diagram in a spatial index (buckets of CELL px)

const CELL = 200

export class Obstacles {
  private readonly buckets = new Map<number, number[]>()
  private stamp = new Uint32Array(0)
  private gen = 0

  readonly boxes: Box[]

  constructor(boxes: Box[]) {
    this.boxes = boxes
    boxes.forEach((b, i) => {
      for (let cy = Math.floor((b.y - 30) / CELL); cy <= Math.floor((b.y + b.h + 30) / CELL); cy++)
        for (let cx = Math.floor((b.x - 10) / CELL); cx <= Math.floor((b.x + b.w + 10) / CELL); cx++) {
          const k = key(cx, cy)
          const list = this.buckets.get(k)
          if (list) list.push(i)
          else this.buckets.set(k, [i])
        }
    })
    this.stamp = new Uint32Array(boxes.length)
  }

  /** Indexes of the blocks that may touch the rectangle (pixels), in a stable order. */
  near(x0: number, y0: number, x1: number, y1: number): number[] {
    const out: number[] = []
    if (++this.gen === 0xffffffff) ((this.stamp.fill(0)), (this.gen = 1))
    for (let cy = Math.floor(y0 / CELL); cy <= Math.floor(y1 / CELL); cy++)
      for (let cx = Math.floor(x0 / CELL); cx <= Math.floor(x1 / CELL); cx++) {
        const list = this.buckets.get(key(cx, cy))
        if (!list) continue
        for (const i of list)
          if (this.stamp[i] !== this.gen) {
            this.stamp[i] = this.gen
            out.push(i)
          }
      }
    return out.sort((a, b) => a - b)
  }
}

const key = (cx: number, cy: number) => (cx + 32768) * 65536 + (cy + 32768)

/** Grid cells of the lines, by output: a line may cross the lines of other outputs, not run along them. */
export class Taken {
  readonly h = new Map<number, string>() // cells of horizontal runs -> output ('' when several)
  readonly v = new Map<number, string>() // cells of vertical runs
  owner = '' // output of the line being routed

  /** Adds a line (pixels) of output out, with one more cell at each end of its runs: lines do not continue each other. */
  add(out: string, pts: Pt[]) {
    const put = (m: Map<number, string>, k: number) => m.set(k, m.has(k) && m.get(k) !== out ? '' : out)
    for (let i = 0; i + 1 < pts.length; i++) {
      const a = { x: Math.round(pts[i].x / G), y: Math.round(pts[i].y / G) }
      const b = { x: Math.round(pts[i + 1].x / G), y: Math.round(pts[i + 1].y / G) }
      if (a.y === b.y) for (let x = Math.min(a.x, b.x) - 1; x <= Math.max(a.x, b.x) + 1; x++) put(this.h, key(x, a.y))
      else if (a.x === b.x) for (let y = Math.min(a.y, b.y) - 1; y <= Math.max(a.y, b.y) + 1; y++) put(this.v, key(a.x, y))
    }
  }

  /** Whether cell k holds a run (horizontal or vertical) of another output. */
  other(vertical: boolean, k: number): boolean {
    const o = (vertical ? this.v : this.h).get(k)
    return o !== undefined && o !== this.owner
  }
}

/** Route from the output (sx, sy) to the input (tx, ty): the points of an orthogonal line around the blocks
 *  (first = start, last = end), or null. dirs: the line starts on another line at (sx, sy) (a branch) and leaves it in
 *  one of these directions (0 right, 1 down, 2 left, 3 up). lane: column of the last vertical run, in grid steps left of
 *  the input. taken: the other lines, crossed but not followed. */
export function route(obs: Obstacles, sx: number, sy: number, tx: number, ty: number, lane = 0, dirs: number[] | null = null, taken?: Taken): Pt[] | null {
  // apart from the other lines when it can be done nearby; otherwise along them if needed
  if (taken)
    for (const m of WINDOWS.slice(0, 3)) {
      const r = routeIn(obs, sx, sy, tx, ty, m, lane, dirs, taken)
      if (r && r !== 'edge') return r
      if (r === null) break
    }
  for (const m of WINDOWS) {
    const r = routeIn(obs, sx, sy, tx, ty, m, lane, dirs)
    if (r !== 'edge') return r // a route, or none even with more room
  }
  return null
}

/** Points where a branch to the input (tx, ty) can leave the line pts, with their distance to the input: its grid
 *  points, not on the first step out of the output nor on the line's entry into its own input; those not left of the
 *  input by two steps (to turn and enter it moving right; one when level with it) count as far. */
export function branchPoints(pts: Pt[], tx: number, ty: number): { at: Pt; d: number }[] {
  const x0 = pts[0].x + G
  const x1 = Math.round((tx - 2 * G) / G) * G
  const end = pts[pts.length - 1]
  const out: { at: Pt; d: number }[] = []
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1]
    const b = pts[i]
    const n = Math.round(Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y)) / G)
    for (let k = i === 1 ? 0 : 1; k <= n; k++) {
      const x = n ? a.x + ((b.x - a.x) * k) / n : a.x
      const y = n ? a.y + ((b.y - a.y) * k) / n : a.y
      if (x < x0 || (y === end.y && x > end.x - 2 * G)) continue
      out.push({ at: { x, y }, d: Math.abs(x - tx) + Math.abs(y - ty) + (x > (y === ty ? x1 + G : x1) ? 1e6 : 0) })
    }
  }
  return out
}

// ---- search

// work buffers, grown as needed and reused: a cell or state is valid only when its stamp is the current one
let cap = 0
let blockedAt = new Uint32Array(0) // per cell: stamp when blocked
let seenAt = new Uint32Array(0) // per cell: seenStamp when reached by a flood
let costAt = new Uint32Array(0) // per state: stamp when cost/prev are set
let cost = new Float64Array(0)
let prev = new Int32Array(0)
let queue = new Int32Array(0)
let stamp = 0
let seenStamp = 0
let hf = new Float64Array(1024)
let hs = new Int32Array(1024)
let hn = 0

function grow(cells: number) {
  if (cells <= cap) return
  cap = Math.max(cells, cap * 2)
  blockedAt = new Uint32Array(cap)
  seenAt = new Uint32Array(cap)
  queue = new Int32Array(cap)
  costAt = new Uint32Array(cap * 4)
  cost = new Float64Array(cap * 4)
  prev = new Int32Array(cap * 4)
  stamp = 0
  seenStamp = 0
}

function push(f: number, st: number) {
  if (hn === hf.length) {
    const nf = new Float64Array(hn * 2)
    nf.set(hf)
    hf = nf
    const ns = new Int32Array(hn * 2)
    ns.set(hs)
    hs = ns
  }
  let i = hn++
  while (i > 0) {
    const p = (i - 1) >> 1
    if (hf[p] <= f) break
    hf[i] = hf[p]
    hs[i] = hs[p]
    i = p
  }
  hf[i] = f
  hs[i] = st
}

function pop(): number {
  const top = hs[0]
  const lf = hf[--hn]
  const ls = hs[hn]
  let i = 0
  for (;;) {
    const l = 2 * i + 1
    if (l >= hn) break
    const m = l + 1 < hn && hf[l + 1] < hf[l] ? l + 1 : l
    if (hf[m] >= lf) break
    hf[i] = hf[m]
    hs[i] = hs[m]
    i = m
  }
  hf[i] = lf
  hs[i] = ls
  return top
}

/** Whether the flood from cell a (over free cells) reaches cell b or the border of the window. */
function reaches(a: number, b: number, W: number, H: number, free: (c: number) => boolean): boolean {
  if (++seenStamp === 0xffffffff) {
    seenAt.fill(0)
    seenStamp = 1
  }
  const cur = seenStamp
  let qh = 0
  let qt = 0
  queue[qt++] = a
  seenAt[a] = cur
  while (qh < qt) {
    const c = queue[qh++]
    const cx = c % W
    const cy = (c - cx) / W
    if (c === b || cx === 0 || cy === 0 || cx === W - 1 || cy === H - 1) return true
    for (const n of [c + 1, c - 1, c + W, c - W])
      if (seenAt[n] !== cur && free(n)) {
        seenAt[n] = cur
        queue[qt++] = n
      }
  }
  return false
}

/** Search limited to the rectangle around the two ends, widened by m grid steps; 'edge' when it failed
 *  after reaching the border of that rectangle (a wider one may succeed). */
function routeIn(obs: Obstacles, sx: number, sy: number, tx: number, ty: number, m: number, lane: number, dirs: number[] | null, taken?: Taken): Pt[] | null | 'edge' {
  // start one step right of the output (a branch: at its point), end one step left of the input
  const s = { x: Math.round((sx + (dirs ? 0 : G)) / G), y: Math.round(sy / G) }
  const t = { x: Math.round((tx - G) / G), y: Math.round(ty / G) }
  const x0 = Math.min(s.x, t.x) - m
  const x1 = Math.max(s.x, t.x) + m
  const y0 = Math.min(s.y, t.y) - m
  const y1 = Math.max(s.y, t.y) + m
  const W = x1 - x0 + 1
  const H = y1 - y0 + 1
  if (W * H > MAX_CELLS) return null
  grow(W * H)
  if (++stamp === 0xffffffff) {
    blockedAt.fill(0)
    costAt.fill(0)
    stamp = 1
  }
  const cur = stamp
  // obstacles in grid units: a cell is blocked when it is inside a block (with its labels), half a step around
  const bs = obs.boxes
  for (const i of obs.near(x0 * G, y0 * G, x1 * G, y1 * G)) {
    const b = bs[i]
    const rx0 = (b.x - 5) / G
    const rx1 = (b.x + b.w + 5) / G
    const ry0 = (b.y - 28) / G
    const ry1 = (b.y + b.h + 28) / G
    for (let gy = Math.max(y0, Math.ceil(ry0)); gy <= Math.min(y1, Math.floor(ry1)); gy++)
      for (let gx = Math.max(x0, Math.ceil(rx0)); gx <= Math.min(x1, Math.floor(rx1)); gx++)
        if (gx > rx0 && gx < rx1 && gy > ry0 && gy < ry1) blockedAt[(gy - y0) * W + (gx - x0)] = cur
  }
  const si = (s.y - y0) * W + (s.x - x0)
  const ti = (t.y - y0) * W + (t.x - x0)
  blockedAt[si] = 0
  blockedAt[ti] = 0
  const free = (c: number) => blockedAt[c] !== cur

  // a route enters the input moving right; with the start or the target enclosed (its flood reaches neither the other
  // end nor the border), there is no route, whatever the window
  if (!free(ti - 1) || !reaches(ti, si, W, H, free) || !reaches(si, ti, W, H, free)) return null

  // A* over (cell, direction): 0 right, 1 down, 2 left, 3 up
  const DX = [1, 0, -1, 0]
  const DY = [0, 1, 0, -1]
  // estimate of the cost left: distance plus the bends that cannot be avoided to arrive moving right
  // (never more than the real cost, so the route found is still the cheapest); ties go to the state nearer the end
  const h = (x: number, y: number, dir: number) => {
    let bends: number
    if (y !== t.y) bends = dir === 1 || dir === 3 ? 1 : 2
    else if (dir === 0) bends = x <= t.x ? 0 : 2
    else bends = dir === 2 ? 2 : 1
    const d = Math.abs(x - t.x) + Math.abs(y - t.y)
    return d + bends * BEND + d * 1e-4
  }
  const laneX = t.x - 1 - lane - x0 // preferred column of the vertical run, in window cells (t is entered moving right)
  hn = 0
  // leaving the output toward the right; a branch in its directions
  for (const dir of dirs ?? [0]) {
    const start = si * 4 + dir
    costAt[start] = cur
    cost[start] = 0
    prev[start] = -1
    push(h(s.x, s.y, dir), start)
  }
  let end = -1
  let edge = false
  while (hn) {
    const st = pop()
    const cell = st >> 2
    const dir = st & 3
    if (cell === ti && dir === 0) {
      end = st
      break
    }
    const lx = cell % W
    const ly = (cell - lx) / W
    const c0 = cost[st]
    for (let nd = 0; nd < 4; nd++) {
      if (nd === ((dir + 2) & 3)) continue // no U-turn
      if (dirs && cell === si && prev[st] < 0 && nd !== dir) continue // a branch first leaves its line across it
      const nx = lx + DX[nd]
      const ny = ly + DY[nd]
      if (nx < 0 || nx >= W || ny < 0 || ny >= H) {
        edge = true
        continue
      }
      const ni = ny * W + nx
      if (!free(ni)) continue
      let cross = 0
      if (taken && ni !== ti) {
        const k = key(nx + x0, ny + y0)
        if (taken.other(!!(nd & 1), k)) continue
        if (taken.other(!(nd & 1), k)) cross = CROSS
      }
      const nst = ni * 4 + nd
      // a vertical step away from the preferred column costs a little: it only decides between routes of equal length
      // and bends (the estimate h stays below the real cost)
      const c = c0 + 1 + cross + (nd === dir ? 0 : BEND) + (nd & 1 ? LANE * Math.min(10, Math.abs(nx - laneX)) : 0)
      if (costAt[nst] !== cur || c < cost[nst]) {
        costAt[nst] = cur
        cost[nst] = c
        prev[nst] = st
        push(c + h(nx + x0, ny + y0, nd), nst)
      }
    }
  }
  if (end < 0) return edge ? 'edge' : null
  const cells: Pt[] = []
  for (let st = end; st >= 0; st = prev[st]) {
    const cell = st >> 2
    const lx = cell % W
    cells.push({ x: (lx + x0) * G, y: ((cell - lx) / W + y0) * G })
  }
  cells.reverse()
  // a port off the grid: the first and last straight runs take its exact height
  for (let i = 0; i < cells.length && cells[i].y === s.y * G; i++) cells[i].y = sy
  for (let i = cells.length - 1; i >= 0 && cells[i].y === t.y * G; i--) cells[i].y = ty
  const pts = [{ x: sx, y: sy }, ...cells, { x: tx, y: ty }]
  // keep only the corners
  const out = [pts[0]]
  for (let i = 1; i < pts.length - 1; i++) {
    const a = out[out.length - 1]
    const b = pts[i]
    const c = pts[i + 1]
    if ((a.x === b.x && b.x === c.x) || (a.y === b.y && b.y === c.y)) continue
    out.push(b)
  }
  out.push(pts[pts.length - 1])
  return out
}
