// Simulation panel (right side): inputs in physical values, Init / Step / Run, outputs.
// The simulator runs the operations of the generated C code with the same integer rules (see model/sim.ts).

import { useEffect, useMemo, useState } from 'react'
import { compile, type Fn, type T } from '../model/compile'
import { quantizeValue, typeLabel } from '../model/dtype'
import { physical, Sim, type Val } from '../model/sim'
import { simState } from '../simstate'
import { useEditor } from '../store'

const fmtPhys = (v: number) => String(Number(v.toPrecision(8)))
export const fmtVal = (v: Val, t: T) => (t.k === 'f32' ? fmtPhys(Number(v)) : t.base === 'bool' ? (v ? 'true' : 'false') : `${fmtPhys(physical(v, t))}`)
export const fmtQ = (v: Val, t: T) => (t.k === 'f32' || (t.k === 'int' && t.base === 'bool') ? '' : String(v))

export function SimPanel() {
  const project = useEditor((s) => s.project)
  const fileName = useEditor((s) => s.fileName)
  const path = useEditor((s) => s.path)
  const bump = useEditor((s) => s.bumpSim)
  useEditor((s) => s.simTick)
  // block positions do not change the program: moving a block keeps the simulation running (the geometry of chart
  // states does: it makes their hierarchy)
  const model = useMemo(() => JSON.stringify(project, function (this: object, k, v) { return (k === 'x' || k === 'y') && 'kind' in this ? undefined : v }), [project])
  const r = useMemo(() => compile(JSON.parse(model), fileName), [model, fileName])
  const setMarks = useEditor((s) => s.setMarks)
  useEffect(() => setMarks(r.marks), [r, setMarks])
  const prog = r.program
  const fns = prog?.fns ?? []
  const [fnName, setFnName] = useState<string>('')
  const want = fns.find((f) => f.name === fnName) ?? fns.find((f) => project.root.blocks.find((b) => b.id === path[0])?.name === f.name) ?? fns[0]

  // a new simulator when the model (or the chosen function) changes; inputs keep their values when they still exist
  const key = prog && want ? model + '|' + want.name : ''
  if (simState.key !== key) {
    const old = simState.sim
    simState.prog = prog
    simState.sim = prog && want ? new Sim(prog, want) : null
    simState.key = key
    if (old && simState.sim)
      for (const v of simState.sim.fn.inputs) {
        const ov = old.fn.inputs.find((o) => o.name === v.name && typeLabel(o.t.dt) === typeLabel(v.t.dt))
        if (ov) simState.sim.env.set('in->' + v.name, old.env.get('in->' + v.name)!)
      }
  }
  useEffect(() => bump(), [key, bump])
  const sim = simState.sim

  const [n, setN] = useState('10')
  if (!prog)
    return (
      <aside className="inspector">
        <h2>Simulation</h2>
        <div className="errbox">
          Fix these first:{'\n\n'}
          {r.errors.slice(0, 40).join('\n')}
          {r.errors.length > 40 ? `\n… ${r.errors.length - 40} more` : ''}
        </div>
      </aside>
    )
  if (!sim) return null
  const fn = sim.fn
  const run = (k: number) => {
    try {
      for (let i = 0; i < k; i++) sim.step()
    } catch (e) {
      useEditor.getState().say('Simulation error: ' + (e as Error).message)
    }
    bump()
  }
  const outs = sim.steps ? sim.outputs() : null
  const meas = sim.steps ? sim.measures() : null
  return (
    <aside className="inspector">
      <div className="ihead" style={{ ['--c' as string]: '#16a34a' }}>
        <span className="ikind">Simulation</span>
        <span className="icat">same integer rules as the C code</span>
      </div>
      <div className="field">
        <label>Function</label>
        <select value={fn.name} onChange={(e) => setFnName(e.target.value)}>
          {fns.map((f) => (
            <option key={f.name}>{f.name}</option>
          ))}
        </select>
      </div>
      <div className="field">
        <label>Inputs (physical)</label>
        {fn.inputs.length ? fn.inputs.map((v) => <SimInput key={fn.name + v.name} fn={fn} name={v.name} t={v.t} sim={sim} />) : <div className="fhelp">no inputs</div>}
      </div>
      <div className="row">
        <button className="btn light" onClick={() => (sim.init(), bump())} title={`${fn.name}_init()`}>
          Init
        </button>
        <button className="btn primary" onClick={() => run(1)} title={`${fn.name}_step()`}>
          Step
        </button>
        <button className="btn light" onClick={() => run(Math.max(1, Math.min(1000000, Math.floor(Number(n)) || 1)))}>
          Run
        </button>
        <input className="nsteps" value={n} onChange={(e) => setN(e.target.value)} title="Steps to run" />
      </div>
      <div className="fhelp">{sim.steps} step{sim.steps === 1 ? '' : 's'} since Init. The values appear on the wires.</div>
      <div className="field">
        <label>Outputs</label>
        <table className="iotable">
          <tbody>
            {fn.outputs.map((o, i) => (
              <tr key={o.name}>
                <td>{o.name}</td>
                <td>{outs ? fmtVal(outs[i], o.t) : '—'}</td>
                <td className="muted">{outs ? fmtQ(outs[i], o.t) : ''}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="fhelp">physical value, and the stored integer</div>
      </div>
      {fn.measures.length ? (
        <div className="field">
          <label>Measure</label>
          <table className="iotable">
            <tbody>
              {fn.measures.map((m, i) => (
                <tr key={m.name}>
                  <td>{m.name}</td>
                  <td>{meas ? fmtVal(meas[i], m.t) : '—'}</td>
                  <td className="muted">{meas ? fmtQ(meas[i], m.t) : ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      {fn.states.some((s) => !/_seg[xy]?$/.test(s.name)) ? (
        <div className="field">
          <label>States (for the next step)</label>
          <table className="iotable">
            <tbody>
              {fn.states
                .filter((s) => !/_seg[xy]?$/.test(s.name))
                .map((s) => (
                  <tr key={s.name}>
                    <td>{s.name.slice(fn.name.length + 1)}</td>
                    <td>{fmtVal(sim.get({ v: s.name }), s.t)}</td>
                    <td className="muted">{fmtQ(sim.get({ v: s.name }), s.t)}</td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </aside>
  )
}

function SimInput({ fn, name, t, sim }: { fn: Fn; name: string; t: T; sim: Sim }) {
  const bump = useEditor((s) => s.bumpSim)
  const cur = sim.get({ v: 'in->' + name })
  const [text, setText] = useState(fmtVal(cur, t))
  const isBool = t.k === 'int' && t.base === 'bool'
  useEffect(() => setText(fmtVal(cur, t)), [fn, name]) // only when the simulator changes, not at each step
  const word = text.trim().toLowerCase()
  const v = isBool && (word === 'true' || word === 'false') ? Number(word === 'true') : Number(text)
  let info = ''
  let bad = false
  if (text.trim() === '' || !Number.isFinite(v)) {
    bad = true
    info = isBool ? 'true / false (or 1 / 0)' : 'number'
  } else if (t.k === 'f32') info = 'f32 ' + fmtPhys(Math.fround(v))
  else {
    const q = quantizeValue(v, t.dt)
    if (!q.inRange) {
      bad = true
      info = 'outside ' + typeLabel(t.dt)
    } else info = `Q = ${q.q} → ${fmtPhys(q.back)}`
  }
  const commit = () => {
    if (bad) return
    sim.env.set('in->' + name, t.k === 'f32' ? Math.fround(v) : BigInt(quantizeValue(v, t.dt).q))
    bump()
  }
  return (
    <div className="siminput">
      <span className="simname">{name}</span>
      <input className={bad ? 'bad' : ''} value={text} onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} />
      <span className={bad ? 'ferr' : 'fhelp'}>{info}</span>
    </div>
  )
}
