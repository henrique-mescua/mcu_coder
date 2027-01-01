// For loops in the generated C. The compiler computes vectors element by element and For Each Subsystems
// iteration by iteration; here runs of statements that repeat with only their array indexes changing in steps
// (k, k + d, k + 2d, …) become a for loop. Each repetition is checked to be the same statement with the index
// expression of the loop, so the loop does exactly what the statements written one by one would do.

/** Array index: c + Σ coef·loop variable; fe: index of a For Each iteration. */
interface Sub {
  c: number
  v: [number, number][] // [loop id, coefficient]
  fe: boolean
}
interface Ref {
  base: string
  subs: Sub[]
}
type Tok = string | Ref
export type Line = Tok[]
export type Item =
  | { k: 's'; lines: Line[] }
  | { k: 'if'; head: Line[]; body: Item[]; els: Item[] }
  | { k: 'for'; id: number; n: number; body: Item[]; decls: string[] }
  | { k: 'pp'; conds: (string | null)[]; notes: string[]; bodies: Item[][]; decls: string[][]; err?: string } // #if / #elif / #else (cond null) / #endif; err: #error when no condition holds

const FE = '\x01'

/** Iteration markers of For Each Subsystems (sub@2@x) become array indexes: sub__x[2], first index first. */
export const markers = (s: string): string =>
  s.replace(/[A-Za-z_][\w@]*@\d+@[\w@]*/g, (id) => {
    const ks: string[] = []
    const base = id.replace(/@(\d+)@/g, (_m, k: string) => {
      ks.push(k)
      return '__'
    })
    return base + ks.map((k) => `[${FE}${k}]`).join('')
  })

/** A line of C (markers already replaced): text and references to array elements. */
export function tokenize(s: string): Line {
  const out: Line = []
  const re = /((?:in->|out->)?[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)?((?:\[\x01?\d+\])+)/g
  let last = 0
  for (let m = re.exec(s); m; m = re.exec(s)) {
    if (m.index > last) out.push(s.slice(last, m.index))
    const subs = [...m[2].matchAll(/\[(\x01?)(\d+)\]/g)].map((x) => ({ c: Number(x[2]), v: [] as [number, number][], fe: x[1] === FE }))
    out.push({ base: m[1] ?? '', subs })
    last = m.index + m[0].length
  }
  if (last < s.length) out.push(s.slice(last))
  return out
}

const refsOfLines = (ls: Line[]): Ref[] => ls.flatMap((l) => l.filter((t): t is Ref => typeof t !== 'string'))

/** Indexes of an item, always in the same order. */
function subsOf(it: Item, out: Sub[] = []): Sub[] {
  if (it.k === 's') refsOfLines(it.lines).forEach((r) => out.push(...r.subs))
  else if (it.k === 'if') {
    refsOfLines(it.head).forEach((r) => out.push(...r.subs))
    it.body.forEach((x) => subsOf(x, out))
    it.els.forEach((x) => subsOf(x, out))
  } else if (it.k === 'for') it.body.forEach((x) => subsOf(x, out))
  return out
}

/** Shape of an item: everything but the constants of its indexes (loops inside it are numbered by depth). */
function shape(it: Item, loc: Map<number, number>): string {
  const sub = (x: Sub) => (x.fe ? 'F' : '') + x.v.map(([id, k]) => (loc.has(id) ? 'L' + loc.get(id) : 'G' + id) + '*' + k).join(',')
  const line = (l: Line) => l.map((t) => (typeof t === 'string' ? '\x02' + t : '\x03' + t.base + t.subs.map((x) => '[' + sub(x) + ']').join(''))).join('')
  if (it.k === 's') return 's' + it.lines.map(line).join('\n')
  if (it.k === 'pp') return 'p' + nextLoop++ // never repeated: not rolled
  if (it.k === 'if') return 'i' + it.head.map(line).join('\n') + '{' + it.body.map((x) => shape(x, loc)).join('\x04') + '|' + it.els.map((x) => shape(x, loc)).join('\x04') + '}'
  const l2 = new Map(loc).set(it.id, loc.size)
  return 'f' + it.n + '{' + it.body.map((x) => shape(x, l2)).join('\x04') + '}'
}

let nextLoop = 1

/** Runs of repeating items (2 or more) become for loops: elements of vectors, iterations of For Each Subsystems. */
export function roll(items: Item[]): Item[] {
  for (const it of items) {
    if (it.k === 'if') {
      it.body = roll(it.body)
      it.els = roll(it.els)
    } else if (it.k === 'pp') it.bodies = it.bodies.map(roll)
  }
  const n = items.length
  if (n < 2) return items
  const ids = new Map<string, number>()
  const key = items.map((it) => {
    const s = shape(it, new Map())
    let k = ids.get(s)
    if (k === undefined) ids.set(s, (k = ids.size))
    return k
  })
  const subs = items.map((it) => subsOf(it))
  const at = new Map<number, number[]>()
  const place: number[] = [] // place of item i in the list of the items with its shape
  key.forEach((k, i) => {
    const l = at.get(k) ?? at.set(k, []).get(k)!
    place.push(l.length)
    l.push(i)
  })

  const out: Item[] = []
  let s = 0
  while (s < n) {
    let best: { p: number; r: number; d: number[][] } | null = null
    const pos = at.get(key[s])!
    let tried = 0
    for (let q = place[s] + 1; q < pos.length && tried < 64; q++, tried++) {
      const p = pos[q] - s
      if (s + 2 * p > n) break
      if (best && p % best.p === 0 && best.r * best.p >= 2 * p) continue // a multiple of a period found, inside its run
      let same = true
      for (let j = 0; j < p && same; j++) same = key[s + j] === key[s + p + j]
      if (!same) continue
      // step of each index of each item of the period
      const d = Array.from({ length: p }, (_, j) => subs[s + p + j].map((x, i) => x.c - subs[s + j][i].c))
      if (d.every((dj) => dj.every((x) => x === 0))) continue
      let r = 2
      for (; s + (r + 1) * p <= n; r++) {
        let ok = true
        for (let j = 0; j < p && ok; j++) {
          const o = s + r * p + j
          ok = key[o] === key[s + j] && subs[o].every((x, i) => x.c === subs[s + j][i].c + d[j][i] * r)
        }
        if (!ok) break
      }
      if (!best || r * p > best.r * best.p) best = { p, r, d }
      if (s + (r + 1) * p > n) break // runs to the end of the list: no longer run possible
    }
    if (!best) {
      out.push(items[s])
      s++
      continue
    }
    const id = nextLoop++
    const body = items.slice(s, s + best.p)
    body.forEach((_it, j) => subs[s + j].forEach((x, i) => best!.d[j][i] !== 0 && x.v.push([id, best!.d[j][i]])))
    out.push({ k: 'for', id, n: best.r, body: roll(body), decls: [] })
    s += best.r * best.p
  }
  return out
}

interface Occ {
  r: Ref
  loops: Item[] // for loops around it, outermost first
  scopes: [Item, number][] // for loops and #if branches around it, outermost first
}

/** Local arrays used only inside one for loop, always at the element of the loop index (as the blocks of a For
 *  Each iteration): declared inside the loop without that index; used only in one #if branch: declared there. The
 *  others are returned, declared at the start. */
export function localize(sections: Item[][], locals: Map<string, { type: string; dims: number[] }>): Map<string, { type: string; dims: number[] }> {
  const occ = new Map<string, Occ[]>()
  const walk = (items: Item[], loops: Item[], scopes: [Item, number][]) => {
    for (const it of items) {
      const refs = (ls: Line[]) => refsOfLines(ls).forEach((r) => locals.has(r.base) && (occ.get(r.base) ?? occ.set(r.base, []).get(r.base)!).push({ r, loops, scopes }))
      if (it.k === 's') refs(it.lines)
      else if (it.k === 'if') {
        refs(it.head)
        walk(it.body, loops, scopes)
        walk(it.els, loops, scopes)
      } else if (it.k === 'pp') it.bodies.forEach((b, i) => walk(b, loops, [...scopes, [it, i]]))
      else walk(it.body, [...loops, it], [...scopes, [it, 0]])
    }
  }
  sections.forEach((sec) => walk(sec, [], []))
  const rest = new Map(locals)
  for (const [base, os] of occ) {
    // in one #if branch, outside the loops: declared at the start of the branch
    let sc = os[0].scopes
    for (const o of os) {
      let i = 0
      while (i < sc.length && i < o.scopes.length && sc[i][0] === o.scopes[i][0] && sc[i][1] === o.scopes[i][1]) i++
      sc = sc.slice(0, i)
    }
    const ppAt = sc.map((x) => x[0].k).lastIndexOf('pp')
    const inBranch = () => {
      if (ppAt < 0) return
      const [P, b] = sc[ppAt] as [Extract<Item, { k: 'pp' }>, number]
      const L = locals.get(base)!
      P.decls[b].push(`${L.type} ${base}${L.dims.map((x) => `[${x}]`).join('')};`)
      rest.delete(base)
    }
    if (ppAt >= 0 && ppAt === sc.length - 1) {
      inBranch()
      continue
    }
    let common = os[0].loops
    for (const o of os) {
      let i = 0
      while (i < common.length && i < o.loops.length && common[i] === o.loops[i]) i++
      common = common.slice(0, i)
    }
    if (!common.length) continue
    const F = common[common.length - 1] as Extract<Item, { k: 'for' }>
    const vars = new Set(common.map((l) => (l as Extract<Item, { k: 'for' }>).id))
    const nsub = os[0].r.subs.length
    if (os.some((o) => o.r.subs.length !== nsub)) {
      inBranch()
      continue
    }
    const only = (x: Sub) => (x.c === 0 && x.v.length === 1 && x.v[0][1] === 1 && vars.has(x.v[0][0]) ? x.v[0][0] : null)
    const drop = new Set<number>()
    for (let p = 0; p < nsub; p++) {
      const v = only(os[0].r.subs[p])
      if (v !== null && os.every((o) => only(o.r.subs[p]) === v)) drop.add(p)
    }
    if (![...drop].some((p) => only(os[0].r.subs[p]) === F.id)) {
      inBranch()
      continue
    }
    const L = locals.get(base)!
    for (const o of os) o.r.subs = o.r.subs.filter((_, p) => !drop.has(p))
    const dims = L.dims.filter((_, p) => !drop.has(p))
    F.decls.push(`${L.type} ${base}${dims.map((x) => `[${x}]`).join('')};`)
    rest.delete(base)
  }
  return rest
}

/** C text of items; loop variables are named by depth (i, j, k, …), avoiding the names already in the code. */
export function render(items: Item[], ind: string): string[] {
  const used = new Set<string>()
  const scan = (its: Item[]) =>
    its.forEach((it) => {
      const ls = it.k === 's' ? it.lines : it.k === 'if' ? it.head : []
      for (const l of ls) for (const t of l) for (const w of (typeof t === 'string' ? t : t.base).match(/[A-Za-z_]\w*/g) ?? []) used.add(w)
      if (it.k === 'pp') it.bodies.forEach(scan)
      else if (it.k !== 's') {
        scan(it.body)
        if (it.k === 'if') scan(it.els)
        else it.decls.forEach((d) => d.match(/[A-Za-z_]\w*/g)?.forEach((w) => used.add(w)))
      }
    })
  scan(items)
  const names: string[] = []
  const nameAt = (depth: number) => {
    while (names.length <= depth) {
      let v = 'ijkmnpqrst'[names.length] ?? 'i' + names.length
      while (used.has(v) || names.includes(v)) v += '_'
      names.push(v)
    }
    return names[depth]
  }
  const varName = new Map<number, string>()
  const subText = (x: Sub) => {
    const pos = x.v.filter(([, k]) => k > 0).map(([id, k]) => (k === 1 ? varName.get(id)! : `${k} * ${varName.get(id)}`))
    const neg = x.v.filter(([, k]) => k < 0).map(([id, k]) => (k === -1 ? varName.get(id)! : `${-k} * ${varName.get(id)}`))
    let s = pos.join(' + ')
    if (x.c || !pos.length) s += (s ? ' + ' : '') + x.c
    for (const t of neg) s += ' - ' + t
    return s
  }
  const text = (l: Line) => l.map((t) => (typeof t === 'string' ? t : t.base + t.subs.map((x) => `[${subText(x)}]`).join(''))).join('')
  const go = (its: Item[], pad: string, depth: number): string[] =>
    its.flatMap((it) => {
      if (it.k === 's') return it.lines.map((l) => pad + text(l))
      if (it.k === 'pp') {
        // preprocessor lines start at the first column
        const lines = it.bodies.flatMap((b, i) => [
          (it.conds[i] === null ? '#else' : `${i ? '#elif' : '#if'} ${it.conds[i]}`) + (it.notes[i] ? ` /* ${it.notes[i]} */` : ''),
          ...it.decls[i].map((d) => pad + d),
          ...go(b, pad, depth),
        ])
        if (it.err) lines.push('#else', `#error "${it.err.replace(/["\\]/g, '')}"`)
        return [...lines, '#endif']
      }
      if (it.k === 'if') {
        const lines = [...it.head.map((l) => pad + text(l)), ...go(it.body, pad + '    ', depth), pad + '}']
        let els = it.els
        let chain = false
        // else { if (…) { … } }: else if (…) { … }
        for (let e = els[0]; els.length === 1 && e.k === 'if' && e.head.length === 2 && text(e.head[1]).startsWith('if ('); e = els[0]) {
          lines.push(pad + text(e.head[0]), pad + 'else ' + text(e.head[1]), ...go(e.body, pad + '    ', depth), pad + '}')
          els = e.els
          chain = true
        }
        // an if … else if chain ends with else (MISRA C)
        if (els.length) lines.push(pad + 'else {', ...go(els, pad + '    ', depth), pad + '}')
        else if (chain) lines.push(pad + 'else {', pad + '    /* no other case */', pad + '}')
        return lines
      }
      const v = nameAt(depth)
      varName.set(it.id, v)
      return [`${pad}for (uint32_t ${v} = 0u; ${v} < ${it.n}u; ${v}++) {`, ...it.decls.map((d) => pad + '    ' + d), ...go(it.body, pad + '    ', depth + 1), pad + '}']
    })
  return go(items, ind, 0)
}

/** Every reference to an array element in an item (in loops and if blocks inside it too). */
function refsIn(it: Item, out: Ref[] = []): Ref[] {
  if (it.k === 's') out.push(...refsOfLines(it.lines))
  else if (it.k === 'pp') it.bodies.forEach((b) => b.forEach((x) => refsIn(x, out)))
  else {
    if (it.k === 'if') out.push(...refsOfLines(it.head))
    it.body.forEach((x) => refsIn(x, out))
    if (it.k === 'if') it.els.forEach((x) => refsIn(x, out))
  }
  return out
}

/** Two loops of the same size can run as one when each array used in both (except the ones only read: inputs,
 *  calibrations, const arrays) is used at one same index, that changes with the loop variable, everywhere in
 *  them: iteration k of the second loop then touches only what iteration k of the first one touched. */
function canFuse(a: Extract<Item, { k: 'for' }>, b: Extract<Item, { k: 'for' }>, readOnly: (base: string) => boolean): boolean {
  const idx = (r: Ref, loop: number) => r.subs.map((x) => x.c + ':' + x.v.map(([v, k]) => (v === loop ? 'L' : v) + '*' + k).sort().join(',')).join('|')
  const seen = new Map<string, { at: Set<string>; inA: boolean; inB: boolean; moves: boolean }>()
  const add = (r: Ref, loop: number, inA: boolean) => {
    if (r.base === '' || readOnly(r.base)) return
    const e = seen.get(r.base) ?? seen.set(r.base, { at: new Set(), inA: false, inB: false, moves: true }).get(r.base)!
    e.at.add(idx(r, loop))
    if (inA) e.inA = true
    else e.inB = true
    if (!r.subs.some((x) => x.v.some(([v, k]) => v === loop && k !== 0))) e.moves = false
  }
  refsIn(a).forEach((r) => add(r, a.id, true))
  refsIn(b).forEach((r) => add(r, b.id, false))
  return [...seen.values()].every((e) => !(e.inA && e.inB) || (e.at.size === 1 && e.moves))
}

/** Adjacent for loops of the same size become one loop (see canFuse), also inside loops and if blocks. */
export function fuse(items: Item[], readOnly: (base: string) => boolean): Item[] {
  for (const it of items) {
    if (it.k === 'if') {
      it.body = fuse(it.body, readOnly)
      it.els = fuse(it.els, readOnly)
    } else if (it.k === 'for') it.body = fuse(it.body, readOnly)
    else if (it.k === 'pp') it.bodies = it.bodies.map((b) => fuse(b, readOnly))
  }
  const out: Item[] = []
  for (const it of items) {
    const last = out[out.length - 1]
    if (it.k === 'for' && last?.k === 'for' && last.n === it.n && canFuse(last, it, readOnly)) {
      for (const r of refsIn(it)) for (const x of r.subs) for (const t of x.v) if (t[0] === it.id) t[0] = last.id
      last.body = fuse([...last.body, ...it.body], readOnly)
    } else out.push(it)
  }
  return out
}
