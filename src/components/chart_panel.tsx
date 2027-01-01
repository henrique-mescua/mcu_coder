// Right panel of the open chart: its data (ports and local data), or the selected state, box, junction or transition.

import { useDraft } from './use_draft'
import { type Chart, type ChartData, type ChartScope, chartTree, type EventScope, type EventTrigger, stateName, triggerOfEvent } from '../model/chart'
import { inferAt } from '../model/infer'
import { CATEGORY_COLOR } from '../model/library'
import { diagramAt, newId } from '../model/project'
import { useEditor } from '../store'
import { Combo, typeGroups } from './combo'

export function ChartPanel() {
  const project = useEditor((s) => s.project)
  const path = useEditor((s) => s.path)
  const chartId = useEditor((s) => s.chart)
  const sel = useEditor((s) => s.chartSel)
  const b = diagramAt(project, path)?.blocks.find((x) => x.id === chartId)
  const c = b?.chart
  if (!b || !c) return null
  const err = inferAt(project, path)?.errors.get(b.id)
  const state = sel.length === 1 ? c.states.find((s) => s.id === sel[0]) : undefined
  const trans = sel.length === 1 ? c.trans.find((t) => t.id === sel[0]) : undefined
  const junc = sel.length === 1 ? c.junctions?.find((j) => j.id === sel[0]) : undefined
  const kind = state ? (state.box ? 'Box' : 'State') : trans ? (trans.src ? 'Transition' : 'Default transition') : junc ? (junc.history ? 'History junction' : 'Junction') : `Chart ${b.name}`
  return (
    <aside className="inspector">
      <div className="ihead" style={{ ['--c' as string]: CATEGORY_COLOR.Stateflow }}>
        <span className="ikind">{kind}</span>
        <span className="icat">Stateflow</span>
      </div>
      {err ? <div className="errbox">{err}</div> : null}
      {state ? (
        <StatePanel key={state.id} id={state.id} />
      ) : trans ? (
        <TransPanel key={trans.id} id={trans.id} />
      ) : junc ? (
        <JunctionPanel key={junc.id} id={junc.id} />
      ) : sel.length > 1 ? (
        <p className="muted">{sel.length} objects selected. Delete removes them.</p>
      ) : (
        <DataPanel />
      )}
    </aside>
  )
}

/** Text area saved when it loses the focus (one step of undo). */
function LabelField({ value, save, rows, help }: { value: string; save: (v: string) => void; rows: number; help: string }) {
  const [v, setV] = useDraft(value)
  return (
    <div className="field">
      <label>Label</label>
      <textarea id="chart-label" className="code" rows={rows} value={v} spellCheck={false} onChange={(e) => setV(e.target.value)} onBlur={() => v !== value && save(v)} />
      <div className="muted small">{help}</div>
    </div>
  )
}

/** Name of a state, box or junction of chart c. */
function endName(c: Chart, id: string): string {
  const s = c.states.find((x) => x.id === id)
  if (s) return stateName(s)
  const k = (c.junctions ?? []).findIndex((j) => j.id === id)
  return k >= 0 ? `junction ${k + 1}` : '?'
}

/** The default transition of the level of id (state or junction) goes to id. */
function DefaultField({ c, id, what }: { c: Chart; id: string; what: string }) {
  const edit = useEditor((s) => s.editChart)
  const tree = chartTree(c)
  const level = tree.parent.get(id) ?? ''
  if (level ? c.states.find((x) => x.id === level)?.and : c.and) return null
  const def = c.trans.find((t) => !t.src && (tree.parent.get(t.dst) ?? '') === level)
  return (
    <div className="field">
      <label className="check">
        <input
          type="checkbox"
          checked={def?.dst === id}
          disabled={def?.dst === id}
          onChange={() =>
            edit((cc) => {
              const t = cc.trans.find((x) => x.id === def?.id)
              if (t) Object.assign(t, { dst: id, b: undefined })
              else cc.trans.push({ id: newId('t'), src: '', dst: id, label: '', order: 1 })
            })
          }
        />{' '}
        Default {what} {level ? `inside ${endName(c, level)}` : 'of the chart'}
      </label>
    </div>
  )
}

/** Exclusive (one active, by the default transition) or parallel (all active, in order) states inside a state or the
 *  chart. A level that becomes parallel loses its default transition; one that becomes exclusive gets one. */
function Decomposition({ c, id }: { c: Chart; id: string }) {
  const edit = useEditor((s) => s.editChart)
  const and = id ? !!c.states.find((x) => x.id === id)?.and : !!c.and
  return (
    <div className="field">
      <label>States inside</label>
      <select
        value={and ? 'and' : 'or'}
        onChange={(e) =>
          edit((cc) => {
            const on = e.target.value === 'and'
            const s = cc.states.find((x) => x.id === id)
            if (s) s.and = on || undefined
            else cc.and = on || undefined
            const tree = chartTree(cc)
            const level = (t: { dst: string }) => (tree.parent.get(t.dst) ?? '') === id
            if (on) cc.trans = cc.trans.filter((t) => t.src || !level(t))
            else {
              const first = (tree.children.get(id) ?? [])[0]
              if (first && !cc.trans.some((t) => !t.src && level(t))) cc.trans.push({ id: newId('t'), src: '', dst: first.id, label: '', order: 1 })
            }
          })
        }
      >
        <option value="or">exclusive (OR): one active</option>
        <option value="and">parallel (AND): all active, in order</option>
      </select>
    </div>
  )
}

function StatePanel({ id }: { id: string }) {
  const c = useEditor((s) => diagramAt(s.project, s.path)?.blocks.find((x) => x.id === s.chart)?.chart)!
  const edit = useEditor((s) => s.editChart)
  const s = c.states.find((x) => x.id === id)!
  const save = (v: string) => edit((cc) => (cc.states.find((x) => x.id === id)!.label = v))
  if (s.box)
    return (
      <>
        <LabelField value={s.label} rows={1} save={save} help="Name of the box." />
        <p className="muted">A box groups states and junctions without being a state: the states inside it belong to the state around the box. Moving the box moves them.</p>
      </>
    )
  return (
    <>
      <LabelField value={s.label} rows={8} save={save} help="Name on the first line, then the actions in C: en: (entry), du: (during), ex: (exit), on e: (event e), e.g. en: x = 0; du: x++;" />
      <DefaultField c={c} id={id} what="state" />
      <Decomposition c={c} id={id} />
      <p className="muted">
        Drag from the border of the state to another state or junction (or back to it) to draw a transition; to a state or junction inside it, an inner transition. A state
        drawn inside another is its child.
      </p>
    </>
  )
}

function JunctionPanel({ id }: { id: string }) {
  const c = useEditor((s) => diagramAt(s.project, s.path)?.blocks.find((x) => x.id === s.chart)?.chart)!
  const j = c.junctions!.find((x) => x.id === id)!
  if (j.history)
    return (
      <p className="muted">
        History junction: when the state around it is entered without a transition to one of its states, the state that was active inside it the last time is entered
        again (the first time: by the default transition).
      </p>
    )
  return (
    <>
      <p className="muted">
        Junction: a path that reaches it goes on with the transitions out of it, checked in their execution order. When none is true, the evaluation goes back and tries
        the next transition before the junction. A junction without transitions out ends the path: no state is left nor entered.
      </p>
      <DefaultField c={c} id={id} what="junction" />
    </>
  )
}

function TransPanel({ id }: { id: string }) {
  const c = useEditor((s) => diagramAt(s.project, s.path)?.blocks.find((x) => x.id === s.chart)?.chart)!
  const edit = useEditor((s) => s.editChart)
  const t = c.trans.find((x) => x.id === id)!
  const name = (sid: string) => endName(c, sid)
  const siblings = c.trans.filter((x) => x.src && x.src === t.src).sort((a, b) => a.order - b.order)
  return (
    <>
      <p className="muted">{t.src ? `${name(t.src)} → ${name(t.dst)}` : `Default: to ${name(t.dst)}`}</p>
      <LabelField
        value={t.label}
        rows={3}
        save={(v) => edit((cc) => (cc.trans.find((x) => x.id === id)!.label = v))}
        help={t.src ? 'events[condition]{condition action}/transition action, e.g. [x > 10 && after(5, tick)]{n = 0}/y = 1 or e1 | e2[x > 0]' : '{action}/action, e.g. /x = 0'}
      />
      {t.src && siblings.length > 1 ? (
        <div className="field">
          <label>Execution order</label>
          <select
            value={siblings.findIndex((x) => x.id === id) + 1}
            onChange={(e) =>
              edit((cc) => {
                const list = cc.trans.filter((x) => x.src === t.src).sort((a, b) => a.order - b.order)
                const me = list.find((x) => x.id === id)!
                const rest = list.filter((x) => x !== me)
                rest.splice(Number(e.target.value) - 1, 0, me)
                rest.forEach((x, i) => (x.order = i + 1))
              })
            }
          >
            {siblings.map((_, i) => (
              <option key={i} value={i + 1}>
                {i + 1}
              </option>
            ))}
          </select>
          <div className="muted small">The transitions leaving a state or junction are checked in this order; the first one whose condition is true is taken.</div>
        </div>
      ) : null}
    </>
  )
}

const SCOPES: ChartScope[] = ['input', 'output', 'local', 'event']
const TRIGGERS: Record<EventScope, EventTrigger[]> = { input: ['function-call', 'rising', 'falling', 'either'], output: ['function-call', 'either'], local: [] }

function DataPanel() {
  const project = useEditor((s) => s.project)
  const c = useEditor((s) => diagramAt(s.project, s.path)?.blocks.find((x) => x.id === s.chart)?.chart)!
  const edit = useEditor((s) => s.editChart)
  const groups = typeGroups(project, true, false)
  const add = (scope: ChartScope) =>
    edit((cc) => {
      const names = new Set(cc.data.map((d) => d.name))
      const stem = scope === 'input' ? 'u' : scope === 'output' ? 'y' : scope === 'event' ? 'e' : 'x'
      let k = 1
      while (names.has(stem + k)) k++
      cc.data.push({ name: stem + k, scope, type: scope === 'input' ? 'inherit' : 'u8', init: '0' })
    })
  return (
    <>
      <p className="muted">
        Inputs and outputs are the ports of the chart, in this order (the trigger port of the input events after the inputs, the output events after the
        outputs). Outputs and local data keep their value between steps (initial value at the start). Scalar calibrations can be read by name. send(e); or e;
        sends an output or local event; an input or local event starts the transitions e[…] and the actions on e:.
      </p>
      <div className="field">
        <label>Data</label>
        {c.data.map((d, i) => (
          <DataRow key={i + d.scope} d={d} i={i} groups={groups} />
        ))}
        <div className="row cadd">
          {SCOPES.map((s) => (
            <button key={s} className="btn" onClick={() => add(s)}>
              + {s}
            </button>
          ))}
        </div>
      </div>
      <Decomposition c={c} id="" />
      <h3>How to</h3>
      <ul className="muted tips">
        <li>Drag a State, Box or Junction from the left onto the chart; draw a state inside another to make it its child.</li>
        <li>Drag from the border of a state (or the ring of a junction) to another state or junction to draw a transition; click it to write its label.</li>
        <li>Each level of exclusive states has a default transition (dot and arrow): the state it enters first.</li>
        <li>The actions are C: int is 32 bits; with fixed point data, a statement is one sum, product or quotient. after(n, tick), before, at and temporalCount(tick) count the steps of a state (after(n, e): the events e).</li>
        <li>Add an event, connect its port to the function() input of a Function-Call Subsystem and write send(e); in an action: the subsystem runs there.</li>
        <li>With input events, the chart runs only when one occurs, once per event: edges of the elements of its trigger port (a Mux joins them), or function calls.</li>
      </ul>
    </>
  )
}

function DataRow({ d, i, groups }: { d: ChartData; i: number; groups: ReturnType<typeof typeGroups> }) {
  const edit = useEditor((s) => s.editChart)
  const [name, setName] = useDraft(d.name)
  const [type, setType] = useDraft(d.type)
  const [init, setInit] = useDraft(d.init)
  const set = (patch: Partial<ChartData>, renamed?: [string, string][]) => edit((c) => Object.assign(c.data[i], patch), renamed)
  return (
    <div className="cdata">
      <input value={name} title="Name" onChange={(e) => setName(e.target.value)} onBlur={() => name !== d.name && set({ name: name.trim() }, [[d.name, name.trim()]])} />
      <select value={d.scope} title="Scope" onChange={(e) => set({ scope: e.target.value as ChartScope, ...(e.target.value !== 'input' && d.type === 'inherit' ? { type: 'u8' } : {}) })}>
        {SCOPES.map((s) => (
          <option key={s}>{s}</option>
        ))}
      </select>
      <button className="btn x" title="Remove" onClick={() => edit((c) => c.data.splice(i, 1))}>
        ×
      </button>
      {d.scope === 'event' ? (
        <div className="wide ev">
          <select value={d.event ?? 'output'} title="Event" onChange={(e) => set({ event: e.target.value as EventScope, trigger: e.target.value === 'local' ? undefined : TRIGGERS[e.target.value as EventScope][0] })}>
            {(['input', 'output', 'local'] as const).map((s) => (
              <option key={s}>{s}</option>
            ))}
          </select>
          {d.event === 'local' ? null : (
            <select value={triggerOfEvent(d)} title="Trigger" onChange={(e) => set({ trigger: e.target.value as EventTrigger })}>
              {TRIGGERS[d.event ?? 'output'].map((t) => (
                <option key={t} value={t}>
                  {t === 'function-call' ? 'function call' : t === 'either' ? 'either edge' : `${t} edge`}
                </option>
              ))}
            </select>
          )}
        </div>
      ) : (
        <div className="wide">
          <Combo
            value={type}
            onChange={setType}
            onCommit={() => type !== d.type && set({ type })}
            onPick={(v) => set({ type: v })}
            groups={d.scope === 'input' ? [{ title: 'Inherit', items: [{ value: 'inherit', note: 'the type of the line' }] }, ...groups] : groups}
          />
          {d.scope === 'input' ? null : <input value={init} title="Initial value" onChange={(e) => setInit(e.target.value)} onBlur={() => init !== d.init && set({ init })} />}
        </div>
      )}
    </div>
  )
}
