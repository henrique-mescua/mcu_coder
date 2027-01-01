// npm test: for each example, the C code (gcc, no warning, no 64-bit type) against the simulator on random inputs,
// engine_control on a drive cycle and supervisor on a scenario through the states of its charts, with the coverage
// of their C code (gcov); type_errors gives an error in each function; no two C helpers with the same body; MISRA C
// with the MISRA addon of cppcheck, when installed. Also the Protected data stores, the errors of the data stores
// shared by tasks and the order of their accesses. Random block diagrams (C and simulator) and random charts (C,
// simulator and an independent reference interpreter), with MISRA C when their C code is short.
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { generateC } from '../src/model/cgen'
import { compile, elName, type Program } from '../src/model/compile'
import type { Block, Project } from '../src/model/project'
import { Sim } from '../src/model/sim'
import { blockModel } from './block_fuzz'
import { chartModel, reference } from './chart_fuzz'

const EXAMPLES = ['engine_control/engine_control', 'stateflow_stress/supervisor', 'stateflow_stress/large_chart', 'type_combinations/type_combinations']
const MISRA = ['engine_control/engine_control', 'stateflow_stress/supervisor'] // the large ones take too long
const MISRA_LINES = 500 // MISRA C on the random models whose C code is at most this long
const STEPS = 200
const BLOCKS = 20 // random block diagrams
const CHARTS = 20 // random charts
const GCC = ['-std=c99', '-O2', '-ffp-contract=off', '-Wall', '-Wextra', '-Wconversion', '-Wtype-limits', '-Wsign-compare', '-pedantic', '-Werror']

const root = process.cwd() // npm test runs in the project folder
const work = join(tmpdir(), 'mcu_coder_tests')
let failed = 0
const fail = (what: string, why: string) => {
  failed++
  console.log(`FAIL ${what}: ${why}`)
}
const has = (cmd: string) => {
  try {
    execFileSync(cmd, ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

const model = (name: string): Project => JSON.parse(readFileSync(join(root, 'examples', name + '.mcu.json'), 'utf8'))
function load(p: Project): Program | string[] {
  const r = compile(p, 'testmodel.mcu.json')
  return r.program ?? r.errors
}

/** The stored value of an input of a function at a step; undefined for a random one. */
type Drive = (fn: string, input: string, k: number) => number | undefined

/** The outputs of the simulator and the main.c that prints those of the C code, for the same (random) inputs. */
function scenario(prog: Program, steps = STEPS, drive?: Drive) {
  let seed = 1
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648), seed / 2147483648)
  const f32 = new Float32Array(1)
  const u32 = new Uint32Array(f32.buffer)
  const bits = (x: number) => ((f32[0] = x), u32[0])
  const sims = prog.fns.map((fn) => new Sim(prog, fn))
  let input = ''
  let expect = ''
  for (let k = 0; k < steps; k++)
    prog.fns.forEach((fn, i) => {
      const s = sims[i]
      const vals = fn.inputs.map((v) => {
        if (v.t.k === 'f32') {
          const x = Math.fround((rnd() - 0.5) * 200)
          s.env.set('in->' + v.name, x)
          return String(bits(x))
        }
        const lo = Number(v.t.min)
        const hi = Number(v.t.max)
        const d = drive?.(fn.name, v.name, k)
        if (d !== undefined) {
          const q = Math.min(hi, Math.max(lo, Math.round(d)))
          s.env.set('in->' + v.name, BigInt(q))
          return String(q)
        }
        // mostly small values (bools, enables), sometimes the whole range
        const q = rnd() < 0.5 ? Math.min(hi, Math.max(lo, Math.floor(rnd() * 4) - (lo < 0 ? 1 : 0))) : lo + Math.floor(rnd() * (hi - lo + 1))
        s.env.set('in->' + v.name, BigInt(q))
        return String(q)
      })
      input += vals.join(' ') + '\n'
      s.step()
      // data stores of the root: one variable in C, shared by the functions
      for (const x of prog.stores)
        for (let e = 0; e < x.n; e++) {
          const v = elName(x.name, x.n, e)
          if (s.env.has(v)) for (const o of sims) if (o !== s && o.env.has(v)) o.env.set(v, s.env.get(v)!)
        }
      expect += s.outputs().map((x, j) => (fn.outputs[j].t.k === 'f32' ? String(bits(x as number)) : String(x))).join(' ') + '\n'
    })
  let m = '#include <stdio.h>\n#include <string.h>\n#include <stdint.h>\n#include "testmodel.h"\n'
  m += 'static long rd(void){long v; if(scanf("%ld",&v)!=1) return 0; return v;}\n'
  m += 'static float rf(void){unsigned long v; uint32_t u; float f; if(scanf("%lu",&v)!=1) return 0; u=(uint32_t)v; memcpy(&f,&u,4); return f;}\n'
  m += 'static unsigned long bf(float f){uint32_t u; memcpy(&u,&f,4); return u;}\nint main(void){\n'
  for (const fn of prog.fns) m += `  ${fn.name}_init();\n`
  m += `  for (int k = 0; k < ${steps}; k++) {\n`
  for (const fn of prog.fns) {
    const hasIn = fn.inputs.length > 0
    const hasOut = fn.outputs.length > 0
    m += `    { ${hasIn ? `${fn.name}_in_t in; memset(&in,0,sizeof in); ` : ''}${hasOut ? `${fn.name}_out_t o;` : ''}\n`
    for (const v of fn.inputs) m += v.t.k === 'f32' ? `      in.${v.name} = rf();\n` : `      in.${v.name} = (__typeof__(in.${v.name}))rd();\n`
    m += `      ${fn.name}_step(${[hasIn ? '&in' : '', hasOut ? '&o' : ''].filter((x) => x).join(', ')});\n`
    m += fn.outputs.map((o, j) => `      printf("${j ? ' ' : ''}${o.t.k === 'f32' ? '%lu' : '%ld'}", ${o.t.k === 'f32' ? `bf(o.${o.name})` : `(long)o.${o.name}`});\n`).join('')
    m += '      printf("\\n"); }\n'
  }
  m += '  }\n  return 0;\n}\n'
  return { input, expect, main: m }
}

/** Helpers (static mcu_… functions) with the same body under different names. */
function sameHelpers(c: string): string[][] {
  const by = new Map<string, Set<string>>()
  for (const m of c.matchAll(/^static [\w ]+?\b(mcu_\w+)\(([^)]*)\)\n\{\n([\s\S]*?)\n\}/gm)) {
    const key = (m[2] + '|' + m[3]).replace(new RegExp(`\\b${m[1]}\\b`, 'g'), 'F')
    ;(by.get(key) ?? by.set(key, new Set()).get(key)!).add(m[1])
  }
  return [...by.values()].filter((x) => x.size > 1).map((x) => [...x])
}

const gcc = has('gcc')
const cppcheck = has('cppcheck')
if (!gcc) fail('setup', 'gcc not found: the C code is not compiled')
rmSync(work, { recursive: true, force: true })

/** Checks a model; returns its inputs and the outputs of the simulator when it compiles. */
/** misra: 'rules' checks the rules of the MISRA addon only (a random diagram has conditions on constants). */
function check(name: string, p: Project, misra: boolean | 'rules', quiet = false, steps = STEPS, drive?: Drive) {
  const t0 = Date.now()
  const prog = load(p)
  if (Array.isArray(prog)) {
    fail(name, `does not compile:\n  ${prog.slice(0, 5).join('\n  ')}`)
    return
  }
  const dir = join(work, name.replace(/\W+/g, '_'))
  mkdirSync(dir, { recursive: true })
  let files
  try {
    files = generateC(prog)
  } catch (e) {
    fail(name, `no C code: ${(e as Error).message.split('\n').slice(0, 5).join('\n  ')}`)
    return
  }
  for (const f of files) writeFileSync(join(dir, f.name), f.text)
  const c = files.map((f) => f.text).join('\n')
  if (/\b(u?int64_t|long long|double)\b/.test(c)) fail(name, 'a 64-bit type in the C code')
  if (!/\bf32\b/.test(JSON.stringify(p)) && /\bfloat\b/.test(c)) fail(name, 'float in the C code of a model without f32')
  for (const d of sameHelpers(c)) fail(name, `C helpers with the same body: ${d.join(', ')}`)
  const s = scenario(prog, steps, drive)
  writeFileSync(join(dir, 'main.c'), s.main)
  if (gcc) {
    try {
      execFileSync('gcc', [...GCC, '-c', 'testmodel.c', 'testmodel_cal.c'], { cwd: dir, stdio: 'pipe' })
      execFileSync('gcc', ['-std=gnu99', '-O1', '-ffp-contract=off', '-fsanitize=undefined', '-fno-sanitize-recover=all', 'main.c', 'testmodel.c', 'testmodel_cal.c', '-o', 'run', '-lm'], { cwd: dir, stdio: 'pipe' })
      const got = execFileSync(join(dir, 'run'), { input: s.input, maxBuffer: 1 << 28 }).toString()
      if (got !== s.expect) {
        const a = got.split('\n')
        const b = s.expect.split('\n')
        const k = a.findIndex((l, i) => l !== b[i])
        fail(name, `C and simulator differ at output line ${k + 1}: C "${a[k]}", simulator "${b[k]}"`)
      }
    } catch (e) {
      fail(name, `gcc or run: ${String((e as { stderr?: Buffer }).stderr ?? e).split('\n').slice(0, 5).join('\n  ')}`)
    }
  }
  // a random chart with a long C code takes cppcheck too long
  if (cppcheck && misra && (misra !== 'rules' || c.split('\n').length <= MISRA_LINES)) {
    const r = spawnSync('cppcheck', ['--addon=misra', '--std=c99', '--platform=unix32', '--enable=style', '--max-configs=1', '-q', 'testmodel.c', 'testmodel_cal.c'], { cwd: dir, encoding: 'utf8' })
    // an invariant condition (rule 14.3): found by the checks of cppcheck itself
    const rules = [...r.stderr.matchAll(/misra-c2012-([\d.]+)|\[(knownConditionTrueFalse|oppositeInnerCondition)\]/g)].map((m) => m[1] ?? '14.3').filter((x) => misra !== 'rules' || x !== '14.3')
    if (rules.length) fail(name, `MISRA C: ${rules.length} violations (rules ${[...new Set(rules)].join(', ')}), see ${dir}`)
  }
  if (!quiet) console.log(`ok   ${name} (${prog.fns.length} functions, ${steps} steps, ${((Date.now() - t0) / 1000).toFixed(1)} s)`)
  return s
}

for (const name of EXAMPLES) check(name, model(name), MISRA.includes(name))

// engine_control: the conversions, fuel and spark are interrupts (level 1): their stores are Protected (auto)
const ecProg = load(model('engine_control/engine_control'))
const copies = Array.isArray(ecProg) ? 0 : ecProg.fns.reduce((n, f) => n + f.copies.length, 0)
if (!copies) fail('engine_control', 'no Protected data store with Protected auto and two Preemption levels')
else console.log(`ok   engine_control: ${copies} copies of Protected data stores (auto)`)

/** engine_control on a drive cycle (one step = 5 ms), so that the closed loops, idle and the faults run. */
function engineDrive(_fn: string, input: string, k: number): number | undefined {
  const adc = (v: number) => (v * 4096) / 5
  const ramp = (a: number, b: number, k0: number, k1: number) => (k <= k0 ? a : k >= k1 ? b : a + ((b - a) * (k - k0)) / (k1 - k0))
  const at = (pts: [number, number][]) => pts.reduce((v, [k1, b], i) => (i && k > pts[i - 1][0] ? ramp(pts[i - 1][1], b, pts[i - 1][0], k1) : v), pts[0][1])
  const pulse = (k0: number, v: number, n = 10) => (k >= k0 && k < k0 + n ? v : 0)
  // closed loop lambda from about 6200 steps on: after-start factor 1 (RunTime 60 s), gasoline, steady throttle and Map
  const rpm = at([[0, 0], [60, 0], [80, 250], [160, 250], [200, 1100], [900, 1100], [1000, 3200], [1100, 3200], [1150, 6800], [1250, 6800], [1300, 2500], [7700, 2500], [7900, 1300], [8000, 650], [8300, 1500], [8600, 900], [8650, 0], [8750, 0], [8800, 900]])
  const pedal = at([[0, 10], [900, 10], [901, 95], [1100, 95], [1101, 5], [1250, 5], [1300, 30], [7400, 30], [7420, 40], [7500, 40], [7520, 30], [7700, 30], [7750, 4.5], [8300, 4.5], [8301, 0.5], [8600, 0.5], [8601, 10]]) // %; below 4 % (0.2 V) a range error
  const map = at([[0, 100], [160, 100], [200, 45], [900, 45], [950, 95], [1100, 95], [1150, 20], [1250, 20], [1300, 60], [7400, 60], [7420, 70], [7500, 70], [7520, 60], [7700, 60], [7750, 35]]) + pulse(5500, 10, 20) // kPa
  const ect = at([[0, 20], [3000, 90]]) // degC
  const act = at([[0, 30], [4000, 20], [8000, 35]]) // degC
  const bat = at([[0, 12.5], [160, 12.5], [200, 13.8], [2000, 13.8], [2050, 9], [2150, 9], [2200, 13.8]]) // V
  const lag = at([[2600, 0], [2610, 20], [2900, 20], [2910, 0], [3000, 0], [3010, -20], [3300, -20], [3310, 0]]) // % of the throttle behind the target
  // short sensor errors (below the 20 steps that set a fault): out of range high and low, then the two sensors apart
  const volts = (pct: number, k0: number) => pulse(k0, 4.9 - (pct * 5) / 100) + pulse(k0 + 20, 0.1 - (pct * 5) / 100) + pulse(k0 + 80, 0.4) + (pct * 5) / 100
  const pvs = (i: number) => volts(pedal * (i === 1 ? 1 : 0.98), 2300 + (i - 1) * 40)
  const tps = (i: number) => volts(pedal + lag, 2400 + (i - 1) * 40) + (i === 2 ? pulse(8400, 0.5, 100) : 0) // the last one a fault
  const lam = Math.sin(k / 40) * 0.3 + pulse(6600, 0.8, 200) + pulse(6800, -0.8, 200) // mA: lean, then rich
  switch (input) {
    case 'Rpm':
      return rpm
    case 'EctAdc':
      return adc((140 - ect) / 36)
    case 'ActAdc':
      return adc((140 - act) / 36)
    case 'MapAdc':
      return adc(map / 21)
    case 'BatSenseAdc':
    case 'task_5ms_BatVolt':
      return adc(bat / 5)
    case 'Pvs1Adc':
      return adc(pvs(1))
    case 'Pvs2Adc':
      return adc(pvs(2))
    case 'Tps1Adc':
      return adc(tps(1))
    case 'Tps2Adc':
      return adc(tps(2))
    case 'Eth':
      return ramp(20, 100, 7600, 8000) // %
    case 'LamIp':
      return lam * 256
    case 'LamRpvs':
      return (k < 300 ? 1000 : 300 + pulse(5800, -100) + pulse(5900, 100)) * 64 // Ohm: the sensor heats up
    case 'KnockRetard':
      return pulse(5000, 255, 30) || pulse(8100, 255, 30) || (k % 400 < 30 ? 30 : 0) // 0.1 deg
  }
}
/** The coverage of the C code of a model on a scenario (gcov), reported only. */
function coverage(label: string, on: string, p: Project, s: { main: string; input: string }) {
  const prog = load(p)
  if (!gcc || !has('gcov') || Array.isArray(prog)) return
  const dir = join(work, `${label}_coverage`)
  mkdirSync(dir, { recursive: true })
  for (const f of generateC(prog)) writeFileSync(join(dir, f.name), f.text)
  writeFileSync(join(dir, 'main.c'), s.main)
  try {
    execFileSync('gcc', ['-std=gnu99', '-O0', '--coverage', 'main.c', 'testmodel.c', 'testmodel_cal.c', '-o', 'run', '-lm'], { cwd: dir, stdio: 'pipe' })
    execFileSync(join(dir, 'run'), { cwd: dir, input: s.input, maxBuffer: 1 << 28 })
    const g = execFileSync('gcov', ['-b', '-n', '-o', '.', 'run-testmodel.gcda'], { cwd: dir }).toString()
    const part = g.split("File '").find((x) => x.startsWith('testmodel.c')) ?? ''
    const pct = (re: RegExp) => re.exec(part)?.[1] ?? '?'
    const lines = pct(/Lines executed:([\d.]+%)/)
    const branches = pct(/Taken at least once:([\d.]+%)/)
    console.log(`ok   ${label}: coverage of the C code on the ${on}: lines ${lines}, branches taken ${branches}`)
    // in GitHub Actions, also in the summary of the run
    const summary = process.env.GITHUB_STEP_SUMMARY
    if (summary) appendFileSync(summary, `### Coverage of the C code of ${label} on the ${on} (gcov)\n\n| Lines | Branches taken |\n|---|---|\n| ${lines} | ${branches} |\n`)
  } catch (e) {
    fail(`${label} coverage`, String((e as { stderr?: Buffer }).stderr ?? e).split('\n').slice(0, 3).join('\n  '))
  }
}

const drive = check('engine_control/engine_control on a drive cycle', model('engine_control/engine_control'), false, false, 9000, engineDrive)
if (drive) coverage('engine_control', 'drive cycle', model('engine_control/engine_control'), drive)

/** supervisor on a scenario that goes through the states of its charts (ctl runs on the events crank and stall),
 * then random inputs. */
function supervisorDrive(_fn: string, input: string, k: number): number | undefined {
  // phases: from step k0 on, rpm, tps (%), temp (degC), key, a crank every n steps (0: none) and the stalls (steps
  // of the phase)
  const phases: [number, number, number, number, number, number, number[]][] = [
    [0, 0, 5, 20, 0, 0, [1]], // the first event a stall
    [2, 0, 5, 20, 0, 2, []], // Off: k counts the events, up to 255
    [520, 3500, 5, 125, 0, 2, [1]], // too hot: Fault; on the stall, k above 200 and above RPM_HI: F2
    [527, 1000, 5, 125, 0, 2, [1, 4, 8]], // Off after 5 events, Fault again (k above 200: F1, k = 0); F1 and F2
    [560, 6500, 5, 125, 0, 2, [1, 3, 5, 7, 9, 11, 13]], // 4 cranks above 6000 rpm, F2 back to F1 on the stalls: Fault again
    [600, 200, 5, 20, 1, 2, []], // Off, crank below 400 rpm: still Off
    [620, 800, 30, 20, 1, 3, [4]], // Run: Load, L1 then L2
    [649, 800, 5, 20, 1, 0, [0]], // a stall below 10 %: Idle
    [650, 800, 5, 20, 1, 3, [31]], // Idle
    [700, 2700, 5, 20, 1, 3, [1, 7, 11, 20, 38, 50, 61, 88, 101]], // Ret above RPM_HI, back by after(3, tick) or below 2500 rpm
    [900, 50, 5, 20, 1, 3, []], // crank below 100 rpm: Off
    [920, 800, 30, 20, 1, 3, []], // Run: Load, then Idle after 20 cranks
    [1000, 200, 5, 20, 0, 3, []], // key off: no way out of the junction
    [1020, 200, 5, 115, 0, 3, []], // key off, hot: Fault, Off after 5 events
    [1060, 800, 30, 20, 1, 3, [20, 40, 60]], // Run, L2 back to L1 on the stalls
    [1110, 50, 30, 20, 1, 3, []], // L2, crank below 100 rpm: Off
    [1120, 800, 30, 20, 1, 3, [10]], // Run, Load with its history (L2)
    [1130, 50, 30, 20, 1, 0, [1]], // stall below 100 rpm: Off
    [1135, 800, 30, 20, 1, 3, []], // Run, Load
    [1145, 200, 30, 115, 0, 0, [1]], // key off, hot, on a stall: Fault
  ]
  if (k >= 1160) return undefined
  const [k0, rpm, tps, temp, key, n, stalls] = phases.reduce((a, p) => (k >= p[0] ? p : a))
  const j = k - k0
  const crank = n > 0 && j % n === 0
  const stall = stalls.includes(j)
  // from 700 to 900: above RPM_HI, below 2500 rpm, in between
  const r = k >= 700 && k < 900 ? [3500, 3500, 2000, 2700, 2700, 2700, 2700, 2700][Math.floor(j / 5) % 8] : rpm
  switch (input) {
    case 'rpm':
      return r
    case 'tps':
      return tps * 10
    case 'temp':
      return temp * 4
    case 'key':
      return key
    case 'c0':
      return crank ? 1 : 0
    case 'c1':
      return stall ? 0 : 1
  }
}
const sup = check('stateflow_stress/supervisor on a scenario', model('stateflow_stress/supervisor'), false, false, 4000, supervisorDrive)
if (sup) coverage('supervisor', 'scenario', model('stateflow_stress/supervisor'), sup)

// data stores shared by tasks: each model gives its error
let id = 0
const blk = (kind: string, name: string, params: Block['params'], diagram?: Block['diagram']): Block => ({ id: `t${++id}`, kind, name, x: 0, y: 0, params, ...(diagram ? { diagram } : {}) })
const line = (a: Block, b: Block) => ({ id: `l${++id}`, src: { b: a.id, p: 0 }, dst: { b: b.id, p: 0 } })
const store = (name: string, params: Block['params'] = {}) => blk('DataStoreMemory', name, { store: name, type: 'u16', dims: 1, init: '0', ...params })
/** A task that writes the store (from a Constant) or reads it (to its Out, connected to the root Out `out`). */
function task(name: string, level: number, st: string, write: boolean, inner: Block[] = [], dims = 1) {
  const a = write ? blk('Constant', 'c', { value: '1', type: 'u16' }) : blk('DataStoreRead', 'r', { store: st, priority: '' })
  const b = write ? blk('DataStoreWrite', 'w', { store: st, priority: '' }) : blk('Out', 'o', { port: 1, type: 'inherit', dims: -1 })
  const t = blk('Task', name, { preemption: level }, { blocks: [...inner, a, b], links: [line(a, b)] })
  const out = write ? null : blk('Out', `${name}_out`, { port: Number(name.replace(/\D/g, '')) || 1, type: 'u16', dims })
  return { blocks: out ? [t, out] : [t], links: out ? [line(t, out)] : [] }
}
const project = (parts: { blocks: Block[]; links: ReturnType<typeof line>[] }[], stores: Block[]): Project => ({
  format: 'mcu-coder',
  version: 1,
  root: { blocks: [...stores, ...parts.flatMap((x) => x.blocks)], links: parts.flatMap((x) => x.links) },
  calibrations: [],
  variants: [],
})
const expectError = (what: string, p: Project, text: string) => {
  const r = load(p)
  if (!Array.isArray(r) || !r.some((e) => e.includes(text))) fail(what, `expected an error with "${text}", got: ${Array.isArray(r) ? r.join('; ') || 'none' : 'no error'}`)
  else console.log(`ok   ${what}`)
}
expectError('store written by two tasks', project([task('w1', 0, 'A', true), task('w2', 0, 'A', true), task('r3', 0, 'A', false)], [store('A')]), 'written by the tasks w1, w2')
expectError('vector shared by two levels, Protected off', project([task('r1', 0, 'A', false, [], 2), task('r2', 1, 'A', false, [], 2)], [store('A', { dims: 2, protect: 'off' })]), 'set Protected to auto or on')
check('vector shared by two levels, Protected auto', project([task('r1', 0, 'A', false, [], 2), task('r2', 1, 'A', false, [], 2)], [store('A', { dims: 2, init: '3' })]), true)
expectError('Protected store inside a task', project([task('r1', 0, 'B', false, [store('B', { protect: 'on' })])], []), 'Protected is for a data store of the root')

// an Enabled Subsystem whose output is its own enable: an algebraic loop
{
  const k = blk('Constant', 'k', { value: '1', type: 'u8' })
  const o = blk('Out', 'o', { port: 1, type: 'inherit', dims: 1, disabled: 'held', init: '0' })
  const sub = blk('Subsystem', 'en_sub', {}, { blocks: [blk('EnablePort', 'enable', { states: 'held', show_output: 'off' }), k, o], links: [line(k, o)] })
  const to = blk('Out', 'y', { port: 1, type: 'inherit', dims: -1 })
  const t = blk('Task', 't1', {}, { blocks: [sub, to], links: [line(sub, sub), line(sub, to)] })
  const out = blk('Out', 'y', { port: 1, type: 'u8', dims: 1 })
  expectError('enable from the output of its own subsystem', project([{ blocks: [t, out], links: [line(t, out)] }], []), 'the enable input of en_sub comes from its own output')
}

// two subsystems of a task that write and read a store without a line between them: ordered by their Priority
function ordered(p1: string, p2: string, loose = false) {
  const c = blk('Constant', 'c', { value: '1', type: 'u16' })
  const w = blk('DataStoreWrite', 'w', { store: 'A' })
  const r = blk('DataStoreRead', 'r', { store: 'A' })
  const o = blk('Out', 'o', { port: 1, type: 'inherit', dims: -1 })
  const s1 = blk('Subsystem', 'set_a', { priority: p1 }, { blocks: [c, w], links: [line(c, w)] })
  const s2 = blk('Subsystem', 'get_a', { priority: p2 }, { blocks: [r, o], links: [line(r, o)] })
  const to = blk('Out', 'a', { port: 1, type: 'inherit', dims: -1 })
  const inner = loose ? [c, w, s2, to] : [s1, s2, to]
  const t = blk('Task', 't1', {}, { blocks: inner, links: [...(loose ? [line(c, w)] : []), line(s2, to)] })
  const out = blk('Out', 'a', { port: 1, type: 'u16', dims: 1 })
  return project([{ blocks: [t, out], links: [line(t, out)] }], [store('A')])
}
expectError('subsystems without an order', ordered('', ''), 'set_a and get_a have no order (set_a writes it, get_a reads it)')
// the error is marked on the two subsystems in the diagram
const unordered = ordered('', '')
const subIds = unordered.root.blocks.find((b) => b.kind === 'Task')!.diagram!.blocks.filter((b) => b.kind === 'Subsystem').map((b) => b.id)
const marks = compile(unordered, 'testmodel.mcu.json').marks
if (!subIds.every((x) => marks.has(x))) fail('subsystems without an order', 'the two subsystems are not marked in the diagram')
else console.log('ok   subsystems without an order: marked in the diagram')
expectError('subsystems with the same Priority', ordered('1', '1'), 'give the two subsystems different Priorities')
expectError('Data Store Write next to a subsystem', ordered('', '1', true), 'put w in a subsystem')
check('subsystems ordered by Priority', ordered('2', '1'), false)

// random block diagrams (those the compiler rejects, e.g. an intermediate result too wide, are skipped)
const t0 = Date.now()
const blockFails = failed
let blockSeed = 0
for (let n = 0; n < BLOCKS; ) {
  const p = blockModel(++blockSeed)
  if (Array.isArray(load(p))) continue
  n++
  check(`random blocks ${blockSeed}`, p, 'rules', true)
}
if (failed === blockFails) console.log(`ok   ${BLOCKS} random block diagrams: C and simulator (${blockSeed - BLOCKS} rejected by the compiler, ${((Date.now() - t0) / 1000).toFixed(1)} s)`)

// random charts (a chart that sends a local event again while processing it is not supported: without local events)
const t1 = Date.now()
const fuzzFails = failed
for (let seed = 1; seed <= CHARTS; seed++) {
  let m = chartModel(seed, false)
  const r = load(m.project)
  if (Array.isArray(r) && r.some((e) => e.includes('recursion'))) m = chartModel(seed, true)
  const name = `random chart ${seed}`
  const s = check(name, m.project, 'rules', true)
  const bad = s && reference(m.spec, s.input, s.expect)
  if (bad) fail(name, bad)
}
if (failed === fuzzFails) console.log(`ok   ${CHARTS} random charts: C, simulator and reference (${((Date.now() - t1) / 1000).toFixed(1)} s)`)

// the models that must not compile: an error in each function
const te = model('type_combinations/type_errors')
const errs = load(te)
if (!Array.isArray(errs)) fail('type_errors', 'compiles without errors')
else {
  const fns = te.root.blocks.filter((b) => b.kind === 'Task').map((b) => b.name)
  const without = fns.filter((f) => !errs.some((e) => e.startsWith(f + ':')))
  if (without.length) fail('type_errors', `no error in ${without.join(', ')}`)
  else console.log(`ok   type_combinations/type_errors (${fns.length} functions, each with an error)`)
}
if (!cppcheck) console.log('note: cppcheck not found, MISRA C not checked')

console.log(failed ? `\n${failed} FAILED` : '\nall passed')
process.exit(failed ? 1 : 0)
