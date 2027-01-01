// Random charts for npm test: chartModel() builds a model with a random chart (states, junctions, history, parallel
// states, temporal logic, input, local and output events) and its structure; reference() runs that structure with an
// independent interpreter of the Stateflow semantics and compares its outputs with those of the simulator.
import type { Block, Project } from '../src/model/project'

type Ex = (string | number | null | Ex)[] // expression tree: ['v', name], ['k', n], [op, a, b], ['after', state, unit, n]...
type Code = [string, Ex] // text and tree
type Stmts = [string, Ex[]]

const TYPES: Record<string, string> = { a: 'u8', b: 's8', d: 'u16', c: 'bool', y1: 'u8', y2: 's16', y3: 'u16', l1: 'u8', l2: 's16', u: 'u8', yb: 'u16', lb: 'u8' }
const RANGE: Record<string, [number, number]> = { u8: [0, 255], s8: [-128, 127], u16: [0, 65535], s16: [-32768, 32767], bool: [0, 1] }

export class Rng {
  s: number
  constructor(seed: number) {
    this.s = seed >>> 0
  }
  random() {
    // mulberry32
    this.s = (this.s + 0x6d2b79f5) >>> 0
    let t = this.s
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  int(lo: number, hi: number) {
    return lo + Math.floor(this.random() * (hi - lo + 1))
  }
  pick<T>(l: readonly T[]): T {
    return l[Math.floor(this.random() * l.length)]
  }
  sample<T>(l: readonly T[], k: number): T[] {
    const c = [...l]
    for (let i = c.length - 1; i > 0; i--) {
      const j = Math.floor(this.random() * (i + 1))
      ;[c[i], c[j]] = [c[j], c[i]]
    }
    return c.slice(0, k)
  }
}

interface Node {
  id: string
  name: string
  box: boolean
  kids: Node[]
  and?: boolean
  x: number
  y: number
  w: number
  h: number
}
interface Junction {
  id: string
  x: number
  y: number
  history?: boolean
}
interface SState {
  name: string
  parent: string
  kids: string[]
  and: boolean
  en: Ex[]
  du: Ex[]
  ex: Ex[]
  on: [string, Ex[]][]
}
interface STrans {
  id: string
  src: string
  dst: string
  events: string[]
  cond: Ex | null
  ca: Ex[] | null
  ta: Ex[] | null
  order: number
}
interface ChartSpec {
  states: Record<string, SState>
  root: { kids: string[]; and: boolean }
  junctions: Record<string, { parent: string; history: boolean }>
  trans: STrans[]
}
export interface ModelSpec {
  mode: 'none' | 'edge' | 'fcall'
  inev: string[]
  trig: Record<string, string>
  iters: number[]
  locev: string[]
  outs: string[]
  A: ChartSpec
  B: ChartSpec | null
  init: Record<string, number>
}

/** Generator of one chart. */
class Gen {
  R: Rng
  nosend: boolean
  reads: string[]
  writes: string[]
  inev: string[]
  locev: string[]
  outev: string[]
  name: string
  n = 0
  S = new Map<string, SState & { label?: string }>()

  constructor(R: Rng, nosend: boolean, reads: string[], writes: string[], inev: string[], locev: string[], outev: string[], name: string) {
    this.R = R
    this.nosend = nosend
    this.reads = reads
    this.writes = writes
    this.inev = inev
    this.locev = locev
    this.outev = outev
    this.name = name
  }
  // ---- expressions
  v(): Code {
    const v = this.R.pick(this.reads)
    return [v, ['v', v]]
  }
  k(lo = 0, hi = 100): Code {
    const k = this.R.int(lo, hi)
    return [String(k), ['k', k]]
  }
  term(): Code {
    const R = this.R
    const r = R.random()
    if (r < 0.4) return this.v()
    if (r < 0.55) return this.k()
    if (r < 0.8) {
      const [t, x] = this.v()
      const k = R.int(1, 9)
      return [`${t} * ${k}`, ['*', x, ['k', k]]]
    }
    if (r < 0.9) {
      const [t, x] = this.v()
      const u = this.reads.includes('a') ? R.pick(['a', 'd']) : 'u'
      return [`${t} / (${u} + 1)`, ['/', x, ['+', ['v', u], ['k', 1]]]]
    }
    const [t, x] = this.v()
    const k = R.int(2, 9)
    return [`${t} % ${k}`, ['%', x, ['k', k]]]
  }
  expr(): Code {
    const R = this.R
    const r = R.random()
    if (r < 0.15) {
      const u = R.pick(this.reads.filter((v) => TYPES[v][0] === 'u'))
      const k = R.int(1, 4)
      const o = R.pick(['>>', '<<'])
      return [`(${u} ${o} ${k})`, [o, ['v', u], ['k', k]]]
    }
    if (r < 0.25) {
      const [a, x] = this.v()
      const [b, y] = this.k(0, 255)
      const o = R.pick(['&', '|', '^'])
      return [`(${a} ${o} ${b})`, [o, x, y]]
    }
    let [t, x] = this.term()
    for (let i = R.int(0, 2); i > 0; i--) {
      const o = R.pick(['+', '-'])
      const [u, y] = this.term()
      ;[t, x] = [`${t} ${o} ${u}`, [o, x, y]]
    }
    return [t, x]
  }
  rel(temporal: boolean, origin: string | null): Code {
    const R = this.R
    const r = R.random()
    const evs = [...this.inev, ...this.locev]
    if (temporal && r < 0.2) {
      const f = R.pick(['after', 'before', 'at', 'tc'])
      const unit = evs.length && R.random() < 0.4 ? R.pick(['tick', ...evs]) : 'tick'
      const n = R.int(1, 5)
      if (f === 'tc') return [`temporalCount(${unit}) > ${n}`, ['>', ['tc', origin, unit], ['k', n]]]
      return [`${f}(${n}, ${unit})`, [f, origin, unit, n]]
    }
    if (r < 0.3) return this.reads.includes('c') ? ['c', ['v', 'c']] : ['lb > 3', ['>', ['v', 'lb'], ['k', 3]]]
    const [t, x] = this.expr()
    const o = R.pick(['>', '<', '>=', '<=', '==', '!='])
    const [u, y] = R.random() < 0.7 ? this.k(0, 300) : this.expr()
    return [`${t} ${o} ${u}`, [o, x, y]]
  }
  cond(temporal: boolean, origin: string | null): Code {
    const [t, x] = this.rel(temporal, origin)
    const r = this.R.random()
    if (r < 0.25) {
      const [u, y] = this.rel(temporal, origin)
      const o = this.R.pick(['&&', '||'])
      return [`${t} ${o} ${u}`, [o, x, y]]
    }
    if (r < 0.35) return [`!(${t})`, ['!', x]]
    return [t, x]
  }
  // ---- statements
  stmt(sends: Code[]): Code {
    const R = this.R
    let r = R.random()
    if (sends.length && r < 0.45) return R.pick(sends)
    if (this.outev.length && r < 0.35) {
      const e = R.pick(this.outev)
      return [R.random() < 0.5 ? `${e};` : `send(${e});`, ['out', e]]
    }
    const w = R.pick(this.writes)
    r = R.random()
    if (r < 0.15) return [`${w}++;`, ['=', w, ['+', ['v', w], ['k', 1]]]]
    if (r < 0.22) return [`${w}--;`, ['=', w, ['-', ['v', w], ['k', 1]]]]
    if (r < 0.4) {
      const o = R.pick(['+', '-'])
      const [t, x] = this.term()
      return [`${w} ${o}= ${t};`, ['=', w, [o, ['v', w], x]]]
    }
    const [t, x] = this.expr()
    return [`${w} = ${t};`, ['=', w, x]]
  }
  stmts(sends: Code[], n?: number): Stmts {
    const l = Array.from({ length: n ?? this.R.int(1, 3) }, () => this.stmt(sends))
    return [l.map((s) => s[0]).join(' '), l.map((s) => s[1])]
  }
  /** Local events that can be sent while processing these events (no recursion): those after all of them. */
  sendsFor(events: string[]): Code[] {
    if (this.nosend || !this.locev.length || !events.length) return []
    const lo = Math.max(...events.map((e) => this.locev.indexOf(e))) + 1
    const out: Code[] = []
    for (const e of this.locev.slice(lo)) {
      out.push([`send(${e});`, ['send', e, null]])
      const st = this.S.size ? this.R.pick([...this.S.keys()]) : null
      if (st && this.R.random() < 0.3) out.push([`send(${e}, ${this.S.get(st)!.name});`, ['send', e, st]])
    }
    return out
  }
  enexSends(): Code[] {
    if (this.nosend || !this.locev.length || this.R.random() < 0.7) return []
    const e = this.R.pick(this.locev)
    return [[`send(${e});`, ['send', e, null]]]
  }

  // ---- states: a tree, laid out as nested rectangles in rows
  tree(depth: number, n: number): Node[] {
    const R = this.R
    const nodes: Node[] = []
    for (let i = 0; i < n; i++) {
      this.n++
      const node: Node = { id: `${this.name}s${this.n}`, name: `S${this.n}`, box: false, kids: [], x: 0, y: 0, w: 0, h: 0 }
      if (depth < 3 && R.random() < 0.45) {
        node.kids = this.tree(depth + 1, R.int(1, 3))
        node.and = node.kids.length >= 2 && R.random() < 0.3
      }
      nodes.push(node)
    }
    // a box around some of them (their state is the parent)
    if (nodes.length >= 2 && R.random() < 0.2) {
      const i = Math.floor(R.random() * (nodes.length - 1))
      const k = R.int(1, 2)
      this.n++
      const box: Node = { id: `${this.name}b${this.n}`, name: `B${this.n}`, box: true, kids: nodes.slice(i, i + k), x: 0, y: 0, w: 0, h: 0 }
      nodes.splice(i, k, box)
    }
    return nodes
  }
  layout(nodes: Node[], x: number, y: number, junc: Map<string, Junction[]>): [number, number] {
    let cx = x
    let h = 0
    for (const nd of nodes) {
      let w = 100
      let hh = 60
      if (nd.kids.length) {
        const nj = junc.get(nd.id) ?? []
        ;[w, hh] = this.layout(nd.kids, cx + 20, y + 45, junc)
        w += 40
        hh += 65 + (nj.length ? 35 : 0)
        nj.forEach((j, i) => Object.assign(j, { x: cx + 20 + 30 * i, y: y + hh - 18 }))
      }
      Object.assign(nd, { x: cx, y, w, h: hh })
      cx += w + 20
      h = Math.max(h, hh)
    }
    return [cx - x - 20, h]
  }

  build(topN: number, rootAnd: boolean, flow = false, strict = false) {
    const R = this.R
    const nodes = flow ? [] : this.tree(1, topN)
    const S = this.S
    const rootKids: string[] = []
    const walk = (nds: Node[], parent: string) => {
      for (const nd of nds) {
        if (nd.box) {
          walk(nd.kids, parent)
          continue
        }
        S.set(nd.id, { name: nd.name, parent, kids: [], and: !!nd.and, en: [], du: [], ex: [], on: [] })
        ;(parent ? S.get(parent)!.kids : rootKids).push(nd.id)
        walk(nd.kids, nd.id)
      }
    }
    walk(nodes, '')
    const isRootAnd = rootAnd && rootKids.length >= 2
    const kids = (l: string) => (l === '' ? rootKids : S.get(l)!.kids)
    const isand = (l: string) => (l === '' ? isRootAnd : S.get(l)!.and)
    // junctions of each level (the chart and the states with children)
    const J = new Map<string, { parent: string; history: boolean; used: boolean }>()
    const junc = new Map<string, Junction[]>()
    const levels = ['', ...[...S.keys()].filter((i) => S.get(i)!.kids.length)]
    for (const l of levels) {
      const lst: Junction[] = []
      const n = l === '' && flow ? 4 : R.pick([0, 0, 1, 2, 3])
      for (let i = 0; i < n; i++) {
        this.n++
        const j = { id: `${this.name}j${this.n}`, x: 0, y: 0 }
        lst.push(j)
        J.set(j.id, { parent: l, history: false, used: false })
      }
      if (l && !isand(l) && R.random() < 0.3) {
        this.n++
        const j = { id: `${this.name}h${this.n}`, x: 0, y: 0, history: true }
        lst.push(j)
        J.set(j.id, { parent: l, history: true, used: true })
      }
      junc.set(l, lst)
    }
    const h = this.layout(nodes, 20, 20, junc)[1]
    junc.get('')!.forEach((j, i) => Object.assign(j, { x: 30 + 30 * i, y: 20 + h + 40 }))
    const chain = (x: string): string[] => [x, ...(x ? chain(S.get(x)!.parent) : [])]
    const desc = (x: string): string[] => kids(x).flatMap((c) => [c, ...desc(c)])
    const valid = (src: string, dst: string, inner: boolean) => {
      const cs = chain(src)
      const cd = chain(dst)
      if (inner && (dst === src || cd.slice(1).includes(src))) return !isand(src)
      if (dst === src || cd.includes(src)) return !isand(S.get(src)!.parent)
      if (cs.includes(dst)) return !isand(dst)
      return !isand(cs.slice(1).find((x) => cd.slice(1).includes(x))!)
    }
    interface T {
      id: string
      src: string
      dst: string
      events: string[]
      cond: Code | null
      ca: Stmts | null
      ta: Stmts | null
      order: number
    }
    const T: T[] = []
    const tr = (src: string, dst: string, o: { events?: string[]; cond?: Code | null; ca?: Stmts | null; ta?: Stmts | null } = {}) =>
      T.push({ id: `${this.name}t${T.length + 1}`, src, dst, events: o.events ?? [], cond: o.cond ?? null, ca: o.ca ?? null, ta: o.ta ?? null, order: 0 })
    const maybe = (p: number, f: () => Stmts) => (R.random() < p ? f() : null)
    const freeJ = (l: string) => [...J.keys()].filter((j) => J.get(j)!.parent === l && !J.get(j)!.used)
    // default transitions
    for (const l of levels) {
      if (isand(l) || !kids(l).length) continue
      let tgt = R.pick(kids(l))
      const fj = freeJ(l)
      if (fj.length && R.random() < 0.4) {
        // a default path through a junction can enter a state deeper inside (not one of parallel states)
        const deep = desc(tgt).filter((x) => !isand(S.get(x)!.parent))
        if (deep.length && R.random() < 0.4) tgt = R.pick(deep)
        const j = fj[0]
        J.get(j)!.used = true
        tr('', j, { ta: maybe(0.5, () => this.stmts([])) })
        const alt = R.pick(kids(l))
        tr(j, tgt, { cond: this.cond(false, null), ca: maybe(0.3, () => this.stmts([])) })
        tr(j, alt, { ta: maybe(0.3, () => this.stmts([])) })
      } else tr('', tgt, { ta: maybe(0.3, () => this.stmts([])) })
    }
    if (flow) {
      const js = [...J.keys()]
      tr('', js[0], { ta: this.stmts([]) })
      tr(js[0], js[1], { cond: this.cond(false, null), ca: this.stmts([]) })
      tr(js[0], js[2], { ca: this.stmts([]) })
      tr(js[1], js[3], { cond: this.cond(false, null), ta: this.stmts([]) })
      tr(js[1], js[2], { ta: this.stmts([]) })
    }
    // transitions of each state
    const allS = [...S.keys()]
    const evs = [...this.inev, ...this.locev]
    for (const src of allS)
      for (let m = R.pick([0, 1, 1, 2, 2, 3]); m > 0; m--) {
        const events = strict ? [R.pick(evs)] : evs.length && R.random() < 0.6 ? R.sample(evs, R.int(1, Math.min(2, evs.length))) : []
        const c = R.random() < 0.7 ? this.cond(true, src) : null
        const sends = this.sendsFor(events)
        const ca = maybe(0.3, () => this.stmts(sends))
        const ta = maybe(0.35, () => this.stmts(sends))
        const fj = [S.get(src)!.parent, src].filter((x) => junc.has(x)).flatMap(freeJ)
        if (fj.length && R.random() < 0.3) {
          const j = R.pick(fj)
          J.get(j)!.used = true
          const inner = J.get(j)!.parent === src
          tr(src, j, { events, cond: c, ca })
          const outs = allS.filter((d) => valid(src, d, inner))
          const n = R.pick([0, 1, 2, 2])
          const allc = R.random() < 0.5
          for (let k = 0; k < (outs.length ? n : 0); k++) {
            const d = R.pick(outs)
            tr(j, d, { cond: allc || k < n - 1 ? this.cond(true, src) : null, ca: maybe(0.2, () => this.stmts(this.sendsFor(events))), ta: maybe(0.3, () => this.stmts(this.sendsFor(events))) })
          }
          if (n === 0) T[T.length - 1].ta = ta
        } else {
          const ds = desc(src)
          const pool = ds.length && R.random() < 0.25 ? ds : allS
          const cands = pool.filter((d) => valid(src, d, ds.includes(d)))
          if (!cands.length) continue
          tr(src, R.pick(cands), { events, cond: c, ca, ta })
        }
      }
    // strict: the local events a state can send in its entry and exit actions without a recursion (after the events of
    // all the transitions that can enter or leave it)
    const G = new Map(allS.map((x) => [x, -1]))
    if (strict) {
      const sub = (y: string) => new Set([...desc(y), ...(y ? [y] : [])])
      const evi = (e: string) => this.locev.indexOf(e)
      for (const t of T) {
        if (!t.src || J.has(t.src) || !t.events.length) continue
        const ends = new Set<string>()
        const todo = [t.dst]
        const seen = new Set<string>()
        while (todo.length) {
          const x = todo.pop()!
          if (seen.has(x)) continue
          seen.add(x)
          if (J.has(x)) todo.push(...T.filter((u) => u.src === x).map((u) => u.dst))
          else ends.add(x)
        }
        const P = chain(t.src).slice(1).find((y) => [...ends].every((e) => sub(y).has(e))) ?? ''
        for (const x of P ? desc(P) : allS) G.set(x, Math.max(G.get(x)!, ...t.events.map(evi)))
      }
    }
    const enex = (x: string): Code[] => {
      if (!strict) return this.enexSends()
      const ok = this.locev.filter((e) => this.locev.indexOf(e) > G.get(x)!)
      return ok.length && R.random() < 0.8 ? ok.map((e): Code => [`send(${e});`, ['send', e, null]]) : []
    }
    // state labels
    for (const [sid, st] of S) {
      const parts: string[] = []
      const part = (p: boolean, key: 'en' | 'du' | 'ex', sends: () => Code[]) => {
        if (!p) return
        const [t, x] = this.stmts(sends())
        parts.push(`${key}: ${t}`)
        st[key] = x
      }
      part(R.random() < 0.7, 'en', () => enex(sid))
      part(R.random() < 0.6, 'du', () => [])
      part(R.random() < (strict ? 0.5 : 0.35), 'ex', () => enex(sid))
      for (const e of evs)
        if (R.random() < 0.3) {
          const [t, a] = this.stmts(this.sendsFor([e]))
          parts.push(`on ${e}: ${t}`)
          st.on.push([e, a])
        }
      st.label = [st.name, ...parts].join('\n')
    }
    // the chart of the block
    const states: Record<string, unknown>[] = []
    const emit = (nds: Node[]) => {
      for (const nd of nds) {
        states.push({ id: nd.id, label: nd.box ? nd.name : S.get(nd.id)!.label, x: nd.x, y: nd.y, w: nd.w, h: nd.h, ...(nd.box ? { box: true } : nd.and ? { and: true } : {}) })
        emit(nd.kids)
      }
    }
    emit(nodes)
    const order = new Map<string, number>()
    for (const t of T) order.set(t.src, (t.order = (order.get(t.src) ?? 0) + 1))
    const trans = T.map((t) => ({
      id: t.id,
      src: t.src,
      dst: t.dst,
      label: t.events.join(' | ') + (t.cond ? `[${t.cond[0]}]` : '') + (t.ca ? `{${t.ca[0]}}` : '') + (t.ta ? `/${t.ta[0]}` : ''),
      order: t.order,
    }))
    const chart: Record<string, unknown> = { states, junctions: [...junc.values()].flat().map((j) => ({ ...j })), trans, ...(isRootAnd ? { and: true } : {}) }
    const spec: ChartSpec = {
      states: Object.fromEntries([...S].map(([k, v]) => [k, { name: v.name, parent: v.parent, kids: v.kids, and: v.and, en: v.en, du: v.du, ex: v.ex, on: v.on }])),
      root: { kids: rootKids, and: isRootAnd },
      junctions: Object.fromEntries([...J].map(([k, v]) => [k, { parent: v.parent, history: v.history }])),
      trans: T.map((t) => ({ id: t.id, src: t.src, dst: t.dst, events: t.events, cond: t.cond?.[1] ?? null, ca: t.ca?.[1] ?? null, ta: t.ta?.[1] ?? null, order: t.order })),
    }
    return { chart, spec }
  }
}

/** A model with a random chart A (and sometimes a chart B called by an event of A); nosend: no local event sent. */
export function chartModel(seed: number, nosend: boolean): { project: Project; spec: ModelSpec } {
  const R = new Rng(seed)
  const blk = (id: string, kind: string, name: string, params: Block['params'] = {}, more: Partial<Block> = {}): Block => ({ id, kind, name, x: 0, y: 0, params, ...more })
  const lnk = (id: string, sb: string, sp: number, db: string, dp: number) => ({ id, src: { b: sb, p: sp }, dst: { b: db, p: dp } })
  const mode = R.pick(['none', 'none', 'edge', 'fcall'] as const)
  const inev = Array.from({ length: mode !== 'none' ? R.int(1, 2) : 0 }, (_, i) => `E${i}`)
  const locev = Array.from({ length: R.pick([0, 0, 1, 2]) }, (_, i) => `L${i}`)
  const outev = ['fc', 'ed', 'kb'].filter(() => R.random() < 0.4)
  const trig = Object.fromEntries(inev.map((e) => [e, mode === 'edge' ? R.pick(['rising', 'falling', 'either']) : 'function-call']))
  const g = new Gen(R, nosend, ['a', 'b', 'd', 'c', 'y1', 'y2', 'y3', 'l1', 'l2'], ['y1', 'y2', 'y3', 'l1', 'l2'], inev, locev, outev, 'A')
  const flow = R.random() < 0.06
  const strict = locev.length > 0 && R.random() < 0.5
  const A = g.build(R.int(2, 4), R.random() < 0.2, flow, strict)
  const D = (name: string, scope: string, init = '0') => ({ name, scope, type: TYPES[name], init })
  const dataA: Record<string, string>[] = [D('a', 'input'), D('b', 'input'), D('d', 'input'), D('c', 'input'), D('y1', 'output', String(R.int(0, 9))), D('y2', 'output', String(R.int(-9, 9))), D('y3', 'output'), D('l1', 'local', String(R.int(0, 9))), D('l2', 'local')]
  dataA.push(...inev.map((e) => ({ name: e, scope: 'event', type: '', init: '0', event: 'input', trigger: trig[e] })))
  dataA.push(...locev.map((e) => ({ name: e, scope: 'event', type: '', init: '0', event: 'local' })))
  dataA.push(...outev.map((e) => ({ name: e, scope: 'event', type: '', init: '0', event: 'output', ...(e === 'ed' ? { trigger: 'either' } : {}) })))
  const blocks: Block[] = [
    blk('ia', 'In', 'a', { port: 1, type: 'u8', dims: 1 }),
    blk('ib', 'In', 'b', { port: 2, type: 's8', dims: 1 }),
    blk('id', 'In', 'd', { port: 3, type: 'u16', dims: 1 }),
    blk('ic', 'In', 'c', { port: 4, type: 'bool', dims: 1 }),
    blk('A', 'Chart', 'A', { saturate: 'on', rounding: 'nearest' }, { chart: { ...A.chart, data: dataA } as unknown as Block['chart'] }),
  ]
  const links = [lnk('la', 'ia', 0, 'A', 0), lnk('lb', 'ib', 0, 'A', 1), lnk('ld', 'id', 0, 'A', 2), lnk('lc', 'ic', 0, 'A', 3)]
  const outs: string[] = []
  let iters: number[] = []
  if (mode !== 'none') {
    const src = mode === 'edge' ? 't' : 'g'
    if (mode === 'edge') inev.forEach((_, k) => blocks.push(blk(`t${k}`, 'In', `t${k}`, { port: 5 + k, type: 's8', dims: 1 })))
    else {
      iters = inev.map(() => R.int(1, 3))
      inev.forEach((_, k) => blocks.push(blk(`g${k}`, 'FcnCallGen', `g${k}`, { iterations: iters[k] })))
    }
    if (inev.length === 2) {
      blocks.push(blk('mx', 'Mux', 'mx', { inputs: 2 }))
      links.push(lnk('m0', `${src}0`, 0, 'mx', 0), lnk('m1', `${src}1`, 0, 'mx', 1), lnk('m2', 'mx', 0, 'A', 4))
    } else links.push(lnk('m2', `${src}0`, 0, 'A', 4))
  }
  const out = (name: string, src: string, p: number) => {
    outs.push(name)
    blocks.push(blk('o' + name, 'Out', name, { port: outs.length, type: 'inherit', dims: 1 }))
    links.push(lnk('lo' + name, src, p, 'o' + name, 0))
  }
  ;['y1', 'y2', 'y3'].forEach((o, i) => out(o, 'A', i))
  let specB: ChartSpec | null = null
  outev.forEach((e, k) => {
    const p = 3 + k
    if (e === 'fc') {
      // a function-call subsystem that counts its calls
      const diagram = {
        blocks: [
          blk('s3t', 'TriggerPort', 'Trigger', { trigger: 'function-call' }),
          blk('s3k', 'Constant', 'one', { value: '1', type: 'u16' }),
          blk('s3a', 'Add', 'n', { signs: '++', type: 'u16', rounding: 'floor', overflow: 'saturate' }),
          blk('s3d', 'Delay', 'nd', { type: 'u16', init: '0' }),
          blk('s3o', 'Out', 'cnt', { port: 1, type: 'inherit', dims: -1, disabled: 'held', init: '0' }),
        ],
        links: [lnk('a', 's3d', 0, 's3a', 0), lnk('b', 's3k', 0, 's3a', 1), lnk('c', 's3a', 0, 's3d', 0), lnk('d', 's3a', 0, 's3o', 0)],
      }
      blocks.push(blk('S', 'Subsystem', 'S', {}, { diagram }))
      links.push(lnk('lfc', 'A', p, 'S', 0))
      out('cnt', 'S', 0)
    }
    if (e === 'ed') out('ed', 'A', p)
    if (e === 'kb') {
      const gb = new Gen(R, nosend, ['u', 'yb', 'lb'], ['yb', 'lb'], ['k'], [], [], 'B')
      const B = gb.build(R.int(1, 3), false)
      specB = B.spec
      const data = [{ name: 'u', scope: 'input', type: 'inherit', init: '0' }, D('yb', 'output'), D('lb', 'local'), { name: 'k', scope: 'event', type: '', init: '0', event: 'input', trigger: 'function-call' }]
      blocks.push(blk('B', 'Chart', 'B', { saturate: 'on', rounding: 'nearest' }, { chart: { ...B.chart, data } as unknown as Block['chart'] }))
      links.push(lnk('lkb', 'A', p, 'B', 1), lnk('lbu', 'A', 0, 'B', 0))
      out('yb', 'B', 0)
    }
  })
  // the In and Out blocks of the task, connected to those of the root
  const rootIns = blocks.filter((b) => b.kind === 'In').map((b) => blk('r' + b.id, 'In', b.name, { ...b.params }))
  const outType: Record<string, string> = { ...TYPES, cnt: 'u16', ed: 'bool' }
  const rootOuts = blocks.filter((b) => b.kind === 'Out').map((b) => blk('r' + b.id, 'Out', b.name, { ...b.params, type: outType[b.name] }))
  const project: Project = {
    format: 'mcu-coder',
    version: 1,
    root: {
      blocks: [blk('f', 'Task', 'f', { preemption: 0 }, { diagram: { blocks, links } }), ...rootIns, ...rootOuts],
      links: [...rootIns.map((b, i) => lnk('ri' + i, b.id, 0, 'f', i)), ...rootOuts.map((b, i) => lnk('ro' + i, 'f', i, b.id, 0))],
    },
    calibrations: [],
    variants: [],
  }
  const init = Object.fromEntries(dataA.filter((d) => d.scope === 'output' || d.scope === 'local').map((d) => [d.name, Number(d.init)]))
  return { project, spec: { mode, inev, trig, iters, locev, outs, A: A.spec, B: specB, init } }
}

// ---------------------------------------------------------------- reference interpreter

const sat = (v: number, t: string) => {
  if (t === 'bool') return v ? 1 : 0
  const [lo, hi] = RANGE[t]
  return Math.min(hi, Math.max(lo, v))
}
const cdiv = (a: number, b: number) => Math.trunc(a / b)

class Abort extends Error {}

// zero crossing of an edge-triggered input event
const [ZER, POS, NEG, UNK] = [0, 1, 2, 3]
const [NUL, N2P, N2Z, Z2P, P2N, P2Z, Z2N] = [0, 1, 2, 4, 8, 16, 32]
const UP = N2P | N2Z | Z2P
const DN = P2N | P2Z | Z2N
const ZM = [
  [NUL, Z2P, Z2N, NUL],
  [P2Z, NUL, P2N, NUL],
  [N2Z, N2P, NUL, NUL],
  [NUL, NUL, NUL, NUL],
]
function zeroCross() {
  let st = UNK
  let ev = NUL
  return (d: string, v: number) => {
    const cur = v > 0 ? POS : v < 0 ? NEG : ZER
    let e = ZM[st][cur]
    const mask = d === 'rising' ? UP : d === 'falling' ? DN : UP | DN
    if (e & mask) {
      if ((ev & N2Z && e & Z2P) || (ev & P2Z && e & Z2N)) e = NUL
    } else e = NUL
    st = cur
    ev = e
    return e !== NUL
  }
}

type Alive = string | null | (() => boolean)

class Chart {
  sp: ChartSpec
  env: Record<string, number>
  locev: string[]
  outhook: (e: string) => void
  act = new Map<string, string | null>() // OR level -> active child
  was = new Map<string, string>() // history
  tc = new Map<string, number>() // 'state|unit' -> count
  entered = false
  cur: string | null = null
  sending: string[] = []
  hist: Set<string>
  flush = () => {}

  constructor(sp: ChartSpec, env: Record<string, number>, locev: string[], outhook: (e: string) => void) {
    this.sp = sp
    this.env = env
    this.locev = locev
    this.outhook = outhook
    this.hist = new Set(Object.values(sp.junctions).filter((j) => j.history).map((j) => j.parent))
    // temporal counters of the states that use them
    const walk = (e: unknown) => {
      if (!Array.isArray(e)) return
      if (['tc', 'after', 'before', 'at'].includes(e[0])) this.tc.set(`${e[1]}|${e[2]}`, 0)
      e.slice(1).forEach(walk)
    }
    for (const t of sp.trans) walk(t.cond)
  }
  // ---- tree
  parent(x: string) {
    return x in this.sp.states ? this.sp.states[x].parent : this.sp.junctions[x].parent
  }
  kids(l: string) {
    return l === '' ? this.sp.root.kids : this.sp.states[l].kids
  }
  isand(l: string) {
    return l === '' ? this.sp.root.and : this.sp.states[l].and
  }
  chain(x: string): string[] {
    return [x, ...(x ? this.chain(this.parent(x)) : [])]
  }
  active(x: string): boolean {
    if (x === '') return true
    const p = this.parent(x)
    if (!this.active(p)) return false
    if (this.isand(p)) return p !== '' || this.entered
    return this.act.get(p) === x
  }
  // ---- expressions and statements
  ev(e: Ex): number {
    const k = e[0] as string
    if (k === 'v') return this.env[e[1] as string]
    if (k === 'k') return e[1] as number
    if (k === '!') return this.ev(e[1] as Ex) ? 0 : 1
    if (k === 'tc') return this.tc.get(`${e[1]}|${e[2]}`) ?? 0
    if (k === 'after' || k === 'before' || k === 'at') {
      const n = this.tc.get(`${e[1]}|${e[2]}`) ?? 0
      const m = e[3] as number
      return +(k === 'after' ? n >= m : k === 'before' ? n < m : n === m)
    }
    const a = this.ev(e[1] as Ex)
    const b = this.ev(e[2] as Ex)
    switch (k) {
      case '+': return a + b
      case '-': return a - b
      case '*': return a * b
      case '/': return cdiv(a, b)
      case '%': return a - cdiv(a, b) * b
      case '<<': return a << b
      case '>>': return a >> b
      case '&': return a & b
      case '|': return a | b
      case '^': return a ^ b
      case '&&': return +(!!a && !!b)
      case '||': return +(!!a || !!b)
      case '>': return +(a > b)
      case '<': return +(a < b)
      case '>=': return +(a >= b)
      case '<=': return +(a <= b)
      case '==': return +(a === b)
      default: return +(a !== b)
    }
  }
  /** Runs statements; after a local event, the rest only while alive is active. True: a local event was sent. */
  run(stmts: Ex[] | null, alive: Alive): boolean {
    let sent = false
    for (const st of stmts ?? []) {
      if (st[0] === '=') this.env[st[1] as string] = sat(this.ev(st[2] as Ex), TYPES[st[1] as string])
      else if (st[0] === 'out') this.outhook(st[1] as string)
      else {
        this.broadcast(st[1] as string, st[2] as string | null)
        sent = true
        if (alive !== null && !(typeof alive === 'function' ? alive() : this.active(alive))) return true
      }
    }
    return sent
  }
  broadcast(e: string, to: string | null) {
    if (this.sending.includes(e)) throw new Error(`recursion of ${e}`)
    const saved = this.cur
    this.sending.push(e)
    this.cur = e
    try {
      if (to) {
        if (this.active(to)) this.exec(to)
      } else if (this.kids('').length) this.children('')
      else this.defaultFlow('')
    } finally {
      this.sending.pop()
      this.cur = saved
    }
  }
  // ---- transitions
  evok(t: STrans) {
    return !t.events.length || (this.cur !== null && t.events.includes(this.cur))
  }
  outs(x: string) {
    return this.sp.trans.filter((t) => t.src === x && this.evok(t)).sort((a, b) => a.order - b.order)
  }
  isInner(t: STrans) {
    return t.dst !== t.src && this.chain(t.dst).slice(1).includes(t.src)
  }
  tryList(lst: STrans[], path: STrans[], origin: string | null, done: (p: STrans[], end: string) => void): boolean {
    for (const t of lst) {
      if (t.cond !== null && !this.ev(t.cond)) continue
      const r = this.run(t.ca, origin)
      if (r && origin !== null && !this.active(origin)) throw new Abort()
      const p = [...path, t]
      const d = t.dst
      if (d in this.sp.junctions) {
        const o = this.outs(d)
        if (o.length) {
          if (this.tryList(o, p, origin, done)) return true
          continue
        }
        done(p, '')
        return true
      }
      done(p, d)
      return true
    }
    return false
  }
  tas(path: STrans[], check: () => boolean) {
    for (const t of path) if (this.run(t.ta, check) && !check()) throw new Abort()
  }
  enterPath(from: string, to: string) {
    const dc = this.chain(to)
    const p = dc.slice(0, dc.indexOf(from)).reverse()
    this.enter(p[0], p.slice(1))
  }
  leave(S: string, D: string, path: STrans[], inner: boolean) {
    if (!D) {
      this.tas(path, () => this.active(S))
      return
    }
    const sc = this.chain(S)
    const dc = this.chain(D)
    const idle = (P: string) => () => this.active(P) && !this.act.get(P)
    if (inner && (D === S || dc.includes(S))) {
      if (this.kids(S).length) this.exitActiveChild(S)
      this.tas(path, idle(S))
      if (D === S) this.deepDefault(S)
      else this.enterPath(S, D)
    } else if (D === S || dc.includes(S)) {
      const P = this.parent(S)
      this.exit(S)
      this.tas(path, idle(P))
      this.enterPath(P, D)
    } else if (sc.includes(D)) {
      this.exit(sc[sc.indexOf(D) - 1])
      this.tas(path, idle(D))
      this.deepDefault(D)
    } else {
      const top = sc.slice(1).find((x) => dc.slice(1).includes(x))!
      this.exit(sc[sc.indexOf(top) - 1])
      this.tas(path, idle(top))
      this.enterPath(top, D)
    }
  }
  // ---- states
  enter(x: string, rest: string[]) {
    const l = this.parent(x)
    if (!this.isand(l)) this.act.set(l, x)
    if (this.hist.has(l)) this.was.set(l, x)
    for (const k of this.tc.keys()) if (k.startsWith(x + '|')) this.tc.set(k, 0)
    if (this.run(this.sp.states[x].en, x) && !this.active(x)) return
    if (!rest.length) this.deepDefault(x)
    else if (this.isand(x)) for (const k of this.kids(x)) this.enter(k, k === rest[0] ? rest.slice(1) : [])
    else this.enter(rest[0], rest.slice(1))
  }
  deepDefault(l: string) {
    if (!this.kids(l).length) return
    if (this.isand(l)) {
      for (const k of this.kids(l)) this.enter(k, [])
      return
    }
    const w = this.was.get(l)
    if (this.hist.has(l) && w) {
      this.enter(w, [])
      return
    }
    this.defaultFlow(l)
  }
  defaultFlow(l: string) {
    const t = this.sp.trans.filter((t) => t.src === '' && this.parent(t.dst) === l)
    this.tryList(t, [], null, (path, end) => {
      this.tas(path, () => true)
      if (end) this.enterPath(l, end)
    })
  }
  exitActiveChild(x: string) {
    const c = this.act.get(x)
    if (c) this.exit(c)
  }
  exit(x: string) {
    if (this.kids(x).length) {
      if (this.isand(x)) for (const k of [...this.kids(x)].reverse()) this.exit(k)
      else this.exitActiveChild(x)
    }
    if (this.run(this.sp.states[x].ex, x) && !this.active(x)) throw new Abort()
    if (!this.isand(this.parent(x))) this.act.set(this.parent(x), null)
  }
  count(x: string) {
    for (const k of this.tc.keys()) {
      const [st, unit] = k.split('|')
      if (st !== x) continue
      if ((unit === 'tick' && (this.cur === null || !this.locev.includes(this.cur))) || unit === this.cur) this.tc.set(k, this.tc.get(k)! + 1)
    }
  }
  exec(x: string) {
    try {
      this.count(x)
      const all = this.outs(x)
      const o = all.filter((t) => !this.isInner(t) && !(t.dst in this.sp.junctions && this.sp.junctions[t.dst].parent === x))
      const i = all.filter((t) => !o.includes(t))
      if (this.tryList(o, [], x, (p, e) => this.leave(x, e, p, false))) return
      if (!this.active(x)) return
      if (this.run(this.sp.states[x].du, x) && !this.active(x)) return
      for (const [e, a] of this.sp.states[x].on) if (e === this.cur && this.run(a, x) && !this.active(x)) return
      if (this.tryList(i, [], x, (p, e) => this.leave(x, e, p, true))) return
      if (!this.active(x)) return
      this.children(x)
    } catch (e) {
      if (!(e instanceof Abort)) throw e
    }
  }
  children(x: string) {
    const ks = this.kids(x)
    if (!ks.length) return
    if (!this.isand(x)) {
      const c = this.act.get(x)
      if (c) this.exec(c)
      return
    }
    for (let i = 0; i < ks.length; i++) {
      if (i && !this.active(x)) return
      this.exec(ks[i])
    }
  }
  execute(e: string | null) {
    this.cur = e
    if (!this.kids('').length) this.defaultFlow('')
    else if (!this.entered) {
      this.entered = true
      if (this.isand('')) for (const k of this.kids('')) this.enter(k, [])
      else this.defaultFlow('')
    } else this.children('')
    this.cur = null
    this.flush()
  }
}

/** Runs the model of spec on the inputs (one line per step) and compares with the outputs of the simulator;
 *  returns the first difference, or null. */
export function reference(spec: ModelSpec, input: string, expect: string): string | null {
  const env: Record<string, number> = { ...spec.init }
  let cnt = 0
  let edq = 0
  let ed = 0
  const B = spec.B ? new Chart(spec.B, { yb: 0, lb: 0, u: 0 }, [], () => {}) : null
  const A = new Chart(spec.A, env, spec.locev, (e) => {
    if (e === 'fc') cnt = Math.min(cnt + 1, 65535)
    else if (e === 'ed') edq = Math.min(edq + 1, 255)
    else if (e === 'kb' && B) {
      B.env.u = env.y1
      B.execute('k')
    }
  })
  A.flush = () => {
    if (edq > 0) {
      ed ^= 1
      edq--
    }
  }
  const zcs = spec.inev.map(() => zeroCross())
  const rows = input.trim().split('\n').map((l) => l.split(' ').map(Number))
  const exp = expect.trim().split('\n')
  for (let k = 0; k < rows.length; k++) {
    const r = rows[k]
    ;['a', 'b', 'd', 'c'].forEach((n, i) => (env[n] = r[i]))
    if (spec.mode === 'none') A.execute(null)
    else if (spec.mode === 'edge') {
      const hits = spec.inev.map((e, i) => zcs[i](spec.trig[e], r[4 + i]))
      spec.inev.forEach((e, i) => hits[i] && A.execute(e))
    } else spec.inev.forEach((e, i) => { for (let n = 0; n < spec.iters[i]; n++) A.execute(e) })
    const got = [env.y1, env.y2, env.y3, ...spec.outs.slice(3).map((o) => (o === 'cnt' ? cnt : o === 'ed' ? ed : B!.env.yb))].join(' ')
    if (got !== exp[k]) return `reference and simulator differ at step ${k + 1}: reference "${got}", simulator "${exp[k]}"`
  }
  return null
}
