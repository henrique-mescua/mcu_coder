import { type ReactNode, useEffect, useState } from 'react'
import { useDraft } from './use_draft'
import { conversionInfo, type DataType, elemOf, INT_INFO, isData, isIdent, parseSig, parseType, type Sig, sigLabel, typeLabel, typeRange } from '../model/dtype'
import { type Inference, inferAt } from '../model/infer'
import { CATEGORY_COLOR, constVector, isInherit, isPort, isSubOrTask, LIB, PHYSICAL_PARAMS, type ParamDef } from '../model/library'
import { type Block, CRITICAL, diagramAt, type Link, type Signal, storesAt } from '../model/project'
import { choiceCond, DEFAULT_CHOICE, variantNames } from '../model/variant'
import { useEditor } from '../store'
import { Combo, scalarGroups, typeGroups } from './combo'

export function Inspector() {
  const project = useEditor((s) => s.project)
  const path = useEditor((s) => s.path)
  const selected = useEditor((s) => s.selected)
  const d = diagramAt(project, path)
  const wires = useEditor((s) => s.wires)
  const block = selected.length === 1 ? d?.blocks.find((b) => b.id === selected[0]) : undefined
  const links = d?.links.filter((l) => wires.includes(l.id)) ?? []
  const oneLine = links.length > 0 && links.every((l) => l.src.b === links[0].src.b && l.src.p === links[0].src.p)

  if (block && d) return <BlockPanel key={block.id} b={block} inf={inferAt(project, path)!} />
  if (!selected.length && oneLine && d)
    return <SignalPanel key={`${links[0].src.b}:${links[0].src.p}`} l={links[0]} b={d.blocks.find((b) => b.id === links[0].src.b)!} inf={inferAt(project, path)!} />
  if (selected.length > 1)
    return (
      <aside className="inspector">
        <h2>{selected.length} blocks selected</h2>
        <p className="muted">Ctrl+C / Ctrl+V to copy, Delete to remove.</p>
      </aside>
    )
  return <ProjectPanel />
}

function ProjectPanel() {
  return (
    <aside className="inspector">
      <h2>Project</h2>
      <CriticalField k="enter" label="Enter critical" />
      <CriticalField k="exit" label="Exit critical" />
      <p className="fhelp">
        Macros around the copies of the Protected data stores. Define them when compiling with the functions of your MCU or RTOS that disable and enable the interrupts (or enter and exit a critical section); without a definition they are empty.
      </p>
      <h3>How to</h3>
      <ul className="muted tips">
        <li>The root holds tasks: each one becomes <code>&lt;name&gt;_init()</code> and <code>&lt;name&gt;_step()</code>. The In and Out blocks of the root, connected to them (with lines or through Goto/From), are the fields of their inputs and outputs and give their types.</li>
        <li>Double-click a task or a subsystem to open it; In and Out blocks are its ports.</li>
        <li>Double-click a Chart to edit its states and transitions.</li>
        <li>Drag from an output (right) to an input (left) to connect. Right-drag (or Ctrl+drag) from a line to an input, or drag from an input to a line, to branch the line.</li>
        <li>Lines stay as drawn: drag a segment or a corner to move it. Auto route draws again the lines of the selected blocks and lines.</li>
        <li>Click a line to name it or to measure it (exported variable, MEASUREMENT in the .a2l file).</li>
        <li>Drag on the empty diagram to select; middle or right button, or the scroll bars, to pan; wheel to zoom.</li>
        <li>Ctrl+Z / Ctrl+Y undo and redo, Ctrl+C / Ctrl+V copy, Delete removes, Ctrl+S saves.</li>
      </ul>
    </aside>
  )
}

/** Name of a critical section macro (Project). */
function CriticalField({ k, label }: { k: 'enter' | 'exit'; label: string }) {
  const value = useEditor((s) => s.project.critical?.[k] ?? CRITICAL[k])
  const setCritical = useEditor((s) => s.setCritical)
  const [v, setV] = useDraft(value)
  const [err, setErr] = useState<string | null>(null)
  const commit = () => setErr(v.trim() === value ? null : setCritical(k, v.trim()))
  return (
    <div className="field">
      <label>{label}</label>
      <input className={err ? 'bad' : ''} value={v} onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} />
      {err ? <div className="ferr">{err}</div> : null}
    </div>
  )
}

function BlockPanel({ b, inf }: { b: Block; inf: Inference }) {
  const def = LIB[b.kind]
  const enter = useEditor((s) => s.enter)
  const own = !('type' in b.params) ? null : isInherit(b.params.type) ? inf.paramType(b, 'type') : parseType(String(b.params.type))
  const ownType = own && typeof own !== 'string' ? own : null
  const inputs = def.inputs(b)
  const marks = useEditor((s) => s.marks)
  const err = inf.errors.get(b.id) ?? marks.get(b.id)
  const inType = inf.inputOf(b, 0)
  return (
    <aside className="inspector">
      <div className="ihead" style={{ ['--c' as string]: CATEGORY_COLOR[def.category] }}>
        <span className="ikind">{def.label}</span>
        <span className="icat">{def.category}</span>
      </div>
      <p className="muted">{def.help}</p>
      {err ? <div className="errbox">{err}</div> : null}
      {inf.warnings.get(b.id) ? <div className="warnbox">⚠ {inf.warnings.get(b.id)}</div> : null}
      <NameField b={b} />
      {b.kind === 'Subsystem' ? <VariantField b={b} /> : null}
      {def.params
        .filter((p) => !p.showIf || p.showIf(b))
        .map((p) =>
          p.port ? (
            <SourceField key={p.key} b={b} p={p}>
              <ParamField b={b} p={p} inf={inf} storeType={PHYSICAL_PARAMS[b.kind]?.includes(p.key) ? ownType : undefined} />
            </SourceField>
          ) : (
            <ParamField key={p.key} b={b} p={p} inf={inf} storeType={PHYSICAL_PARAMS[b.kind]?.includes(p.key) ? ownType : undefined} />
          ),
        )}
      {b.kind === 'LUT1D' || b.kind === 'LUT2D' ? <LutAxes b={b} /> : null}
      {inputs.length ? (
        <div className="field">
          <label>Inputs</label>
          <table className="iotable">
            <tbody>
              {inputs.map((port, i) => {
                const got = inf.inputOf(b, i)
                const want = inf.expected(b, i)
                const issue = inf.inputIssue(b, i)
                return (
                  <tr key={i} className={issue ? 'bad' : ''} title={issue ?? undefined}>
                    <td>{port.label ?? i + 1}</td>
                    <td>{got ? sigLabel(got) : 'unconnected'}</td>
                    <td>{issue ? (want ? '≠ ' + sigLabel(want) : '✗') : want ? (got ? '✓' : '') : 'any type'}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
          {b.kind === 'Convert' && inType && ownType && elemOf(inType) ? (
            <div className="conv">
              <div className="convhead">
                {typeLabel(elemOf(inType)!)} → {typeLabel(ownType)}
              </div>
              {conversionInfo(elemOf(inType)!, ownType, String(b.params.rounding), String(b.params.overflow)).map((c, i) => (
                <div key={i} className={c.level === 'warn' ? 'fwarn' : 'finfo'}>
                  {c.level === 'warn' ? '⚠ ' : '✓ '}
                  {c.text}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {b.kind === 'Goto' || b.kind === 'From' ? <TagLinks b={b} /> : null}
      {isSubOrTask(b) ? (
        <button className="btn wide" onClick={() => enter(b.id)}>
          Open {b.kind === 'Task' ? 'task' : 'subsystem'}
        </button>
      ) : null}
      {b.kind === 'Chart' ? (
        <button className="btn wide" onClick={() => enter(b.id)}>
          Open chart
        </button>
      ) : null}
    </aside>
  )
}

/** Variant control of a choice (a subsystem inside a Variant Subsystem). */
function VariantField({ b }: { b: Block }) {
  const inVariant = useEditor((s) => diagramAt(s.project, s.path)?.blocks.some((x) => x.kind === 'Variant') ?? false)
  const variants = useEditor((s) => s.project.variants)
  const setParam = useEditor((s) => s.setParam)
  const cur = String(b.params.variant ?? '')
  const [v, setV] = useDraft(cur)
  if (!inVariant) return null
  const e = choiceCond({ params: { variant: v } })
  const unknown = e && typeof e !== 'string' ? [...variantNames(e)].filter((n) => !variants.some((x) => x.name === n)) : []
  const error = typeof e === 'string' ? e : unknown.length ? `not in the Variants tab: ${unknown.join(', ')}` : null
  const commit = () => v.trim() !== cur && setParam(b.id, 'variant', v.trim())
  return (
    <div className="field">
      <label>Variant control</label>
      <input className={error ? 'bad' : ''} value={v} placeholder="e.g. BUILD_TRANS == 1" onChange={(x) => setV(x.target.value)} onBlur={commit} onKeyDown={(x) => x.key === 'Enter' && commit()} />
      {error ? <div className="ferr">{error}</div> : null}
      <div className="fhelp">
        Condition on the variant controls (== != &lt; &lt;= &gt; &gt;= &amp;&amp; || ! and parentheses), or {DEFAULT_CHOICE}: the choice when no other condition holds.
        {variants.length ? ` Controls: ${variants.map((x) => `${x.name} = ${x.value}`).join(', ')}.` : ' No variant control yet: add them in the Variants tab.'}
      </div>
    </div>
  )
}

/** Properties of a line (all the links leaving one output), as the Simulink signal properties. */
function SignalPanel({ l, b, inf }: { l: Link; b: Block; inf: Inference }) {
  const setSignal = useEditor((s) => s.setSignal)
  const sg: Signal = b.signals?.[l.src.p] ?? { name: '', measure: false, unit: '', desc: '' }
  const saved = JSON.stringify(sg)
  const [v, setV] = useState(sg)
  useEffect(() => setV(JSON.parse(saved)), [saved])
  const save = (next: Signal) => {
    setV(next)
    if (JSON.stringify(next) !== saved) setSignal(b.id, l.src.p, next)
  }
  const t = inf.out.get(`${b.id}:${l.src.p}`)
  const port = LIB[b.kind].outputs(b)[l.src.p]?.label
  const err = inf.signalErrors.get(`${b.id}:${l.src.p}`)
  const text = (key: 'name' | 'unit' | 'desc', label: string, help?: string) => (
    <div className="field">
      <label>{label}</label>
      <input
        className={key === 'name' && err ? 'bad' : ''}
        value={v[key]}
        placeholder={help}
        onChange={(e) => setV({ ...v, [key]: e.target.value })}
        onBlur={() => save(v)}
        onKeyDown={(e) => e.key === 'Enter' && save(v)}
      />
    </div>
  )
  return (
    <aside className="inspector">
      <div className="ihead" style={{ ['--c' as string]: '#0f766e' }}>
        <span className="ikind">Signal</span>
        <span className="icat">line</span>
      </div>
      <p className="muted">
        Line from {b.name}
        {port ? ` (${port})` : ''}, {t ? sigLabel(t) : 'type not known'}. The name is shown on the line; a measured signal is a global variable
        updated by &lt;name&gt;_step() and listed as MEASUREMENT in the .a2l file.
      </p>
      {err ? <div className="errbox">{err}</div> : null}
      {text('name', 'Signal name', v.measure ? 'C variable name, also used in the .a2l file' : undefined)}
      <div className="field">
        <label className="check">
          <input type="checkbox" checked={v.measure} onChange={(e) => save({ ...v, measure: e.target.checked })} /> Measure (A2L)
        </label>
      </div>
      {v.measure ? (
        <>
          {text('unit', 'Unit')}
          {text('desc', 'Description')}
        </>
      ) : null}
    </aside>
  )
}

/** LUT: the axes named by its curve or map (read only); click to open the calibration. */
function LutAxes({ b }: { b: Block }) {
  const cals = useEditor((s) => s.project.calibrations)
  const setView = useEditor((s) => s.setView)
  const selectCal = useEditor((s) => s.selectCal)
  const t = cals.find((c) => c.name === String(b.params.table))
  if (!t) return null
  const axes = b.kind === 'LUT1D' ? [['X axis', t.axis]] : [['X axis', t.xAxis], ['Y axis', t.yAxis]]
  const open = (name?: string) => {
    const c = cals.find((x) => x.name === name)
    if (!c) return
    selectCal(c.id)
    setView('cal')
  }
  return (
    <>
      {axes.map(([label, name]) => {
        const a = cals.find((c) => c.name === name)
        return (
          <div className="field" key={label}>
            <label>{label} (from {t.name})</label>
            {a ? (
              <button className="chip" onClick={() => open(a.name)} title="Open calibration">
                {a.name} · {a.type} · {a.values?.length ?? 0} points
              </button>
            ) : (
              <div className="ferr">{t.name} has no {label}</div>
            )}
          </div>
        )
      })}
    </>
  )
}

/** Goto: its From blocks; From: its Goto. Click to select. */
function TagLinks({ b }: { b: Block }) {
  const d = useEditor((s) => diagramAt(s.project, s.path))!
  const select = useEditor((s) => s.select)
  const tag = String(b.params.tag)
  const other = d.blocks.filter((o) => o.kind === (b.kind === 'Goto' ? 'From' : 'Goto') && String(o.params.tag) === tag)
  return (
    <div className="field">
      <label>{b.kind === 'Goto' ? `Read by (${other.length} From)` : 'Goto'}</label>
      {other.length ? (
        <div className="taglinks">
          {other.map((o) => (
            <button key={o.id} className="chip" onClick={() => select([o.id])}>
              {o.name}
            </button>
          ))}
        </div>
      ) : (
        <div className="fhelp">{b.kind === 'Goto' ? 'no From block reads this tag yet' : 'none'}</div>
      )}
    </div>
  )
}

function NameField({ b }: { b: Block }) {
  const rename = useEditor((s) => s.rename)
  const [v, setV] = useDraft(b.name)
  const [err, setErr] = useState<string | null>(null)
  const commit = () => {
    if (v === b.name) return setErr(null)
    setErr(rename(b.id, v))
  }
  return (
    <div className="field">
      <label>Name</label>
      <input value={v} onChange={(e) => setV(e.target.value)} onBlur={commit} onKeyDown={(e) => e.key === 'Enter' && commit()} />
      {err ? <div className="ferr">{err}</div> : null}
    </div>
  )
}

/** A parameter that can also come from an input port: Source selector, then the field or a note. */
function SourceField({ b, p, children }: { b: Block; p: ParamDef; children: ReactNode }) {
  const setParam = useEditor((s) => s.setParam)
  const port = isPort(b, p.key)
  const typeKey = p.port!
  const typeText = typeKey === 'type' ? 'the block type' : `${LIB[b.kind].params.find((x) => x.key === typeKey)?.label.replace(/ \(.*\)$/, '')}`
  return (
    <div className="srcgroup">
      <div className="srcrow">
        <span className="srclabel">{p.label.replace(/ \(physical\)$/, '')}</span>
        <select value={port ? 'port' : 'param'} onChange={(e) => setParam(b.id, `${p.key}_src`, e.target.value === 'port' ? 'port' : 'param')}>
          <option value="param">parameter</option>
          <option value="port">input port</option>
        </select>
      </div>
      {port ? (
        <div className="fhelp srcnote">
          from input <b>{p.key}</b>, in {typeText}
        </div>
      ) : (
        children
      )}
    </div>
  )
}

/** storeType: the type the physical value is stored in (null = not known yet, undefined = no quantization shown). */
function ParamField({ b, p, inf, storeType }: { b: Block; p: ParamDef; inf: Inference; storeType?: DataType | null }) {
  const setParam = useEditor((s) => s.setParam)
  const project = useEditor((s) => s.project)
  const path = useEditor((s) => s.path)
  const fnInput = (b.kind === 'In' || b.kind === 'Out') && path.length === 0 // a root port gives the type of a function argument: no inherit, no -1
  const cals = project.calibrations
  const d = useEditor((s) => diagramAt(s.project, s.path))!
  const cur = b.params[p.key] ?? p.default
  const [v, setV] = useDraft(String(cur))

  // From: the tags of the Goto blocks of this diagram; LUT: the calibrations of the right kind
  let options = p.optionsFor?.(b) ?? p.options ?? []
  if (b.kind === 'From' && p.key === 'tag') options = d.blocks.filter((o) => o.kind === 'Goto').map((o) => String(o.params.tag))
  if ((b.kind === 'DataStoreRead' || b.kind === 'DataStoreWrite') && p.key === 'store') options = storesAt(project, path).map((o) => String(o.params.store).trim())
  if (p.kind === 'cal') options = cals.filter((c) => c.kind === p.calKind).map((c) => c.name)
  if (p.kind === 'select' || p.kind === 'cal') {
    const all = [...new Set(options)].sort()
    const missing = String(cur) !== '' && !all.includes(String(cur))
    return (
      <div className="field">
        <label>{p.label}</label>
        <select className={missing || String(cur) === '' ? 'bad' : ''} value={String(cur)} onChange={(e) => setParam(b.id, p.key, e.target.value)}>
          {String(cur) === '' ? <option value="">— choose —</option> : null}
          {missing ? <option value={String(cur)}>{String(cur)} (missing)</option> : null}
          {all.map((o) => (
            <option key={o}>{o}</option>
          ))}
        </select>
        {all.length === 0 ? (
          <div className="fhelp">{p.kind === 'cal' ? `no ${p.calKind} yet: create one in Calibrations` : b.kind === 'From' ? 'no Goto in this diagram yet' : 'no Data Store Memory in this diagram or above yet'}</div>
        ) : p.help ? (
          <div className="fhelp">{p.help}</div>
        ) : null}
      </div>
    )
  }

  let err: string | null = null
  let info: string | null = null
  if (p.kind === 'type' && isInherit(v)) {
    if (!p.inherit || fnInput) err = fnInput ? 'not allowed on a root port' : 'not allowed for this parameter'
    else {
      const t = p.shape ? inf.portShape(b) : inf.paramType(b, p.key)
      info = t ? `inherited: ${sigLabel(t)}` : 'inherited: unknown until the input is connected'
    }
  } else if (p.kind === 'type' && p.shape && !isData(parseSig(v) as Sig)) {
    // port blocks: a bus, or an element type sized by Port dimensions
    const sg = parseSig(v)
    if (typeof sg === 'string') err = sg
    else if (sg.k === 'vec') err = `set the size in Port dimensions (Type ${typeLabel(sg.el)}, Port dimensions ${sg.n})`
    else info = sigLabel(sg)
  } else if (p.kind === 'type') {
    const t = parseType(v)
    if (typeof t === 'string') err = t
    else if (p.noBool && t.k === 'bool') err = b.kind.startsWith('LUT') ? 'axis types cannot be bool' : 'bool not allowed'
    else {
      const r = typeRange(t)
      info = r ? `${typeLabel(t)}: ${fmt(r.min)} … ${fmt(r.max)}, resolution ${fmt(r.res)}` : `${typeLabel(t)}: single precision float`
    }
  } else if (p.kind === 'int' && p.key === 'dims') {
    const n = Number(v)
    if (!Number.isInteger(n) || n === 0 || n < -1 || n > 65535) err = fnInput ? 'integer from 1 to 65535' : '-1, or integer from 1 to 65535'
    else if (n === -1 && fnInput) err = 'a root port requires a fixed size'
    else if (n === -1) {
      const got = b.kind === 'In' ? inf.portShape(b) : inf.inputOf(b, 0)
      info = 'inherited' + (got ? `: ${got.k === 'vec' ? `${got.n} elements` : 'scalar'}` : '')
    } else info = n === 1 ? 'scalar' : `vector of ${n} elements`
  } else if (p.kind === 'int') {
    const n = Number(v)
    if (!Number.isInteger(n) || (p.min !== undefined && n < p.min) || (p.max !== undefined && n > p.max))
      err = `integer from ${p.min} to ${p.max}`
  } else if (p.kind === 'signs') {
    if (!/^[+-]{1,16}$/.test(v)) err = 'only + and −, one per input'
  } else if (p.kind === 'value' && b.kind === 'Constant' && constVector(v)) {
    // vector [1 2.5 3]: every element a number in the output type
    const xs = constVector(v)!
    const bad = xs.find((x) => !Number.isFinite(Number(x)))
    if (!xs.length) err = 'vector: at least one number, e.g. [1 2 3]'
    else if (bad !== undefined) err = `vector: "${bad}" is not a number`
    else {
      const q = xs.map((x) => quantize(Number(x), storeType ?? null))
      const e = q.findIndex((x) => x.err)
      if (e >= 0) err = `element ${e + 1}: ${q[e].err}`
      else info = `vector of ${xs.length} element${xs.length > 1 ? 's' : ''}${ownLabel(storeType)}` + (q.some((x) => x.info?.includes('error')) ? ' (some elements are rounded to the type)' : '')
    }
  } else if (p.kind === 'value') {
    const s = v.trim()
    if (s === '') err = 'number or calibration'
    else if (!isIdent(s) && !Number.isFinite(Number(s))) err = 'number or calibration'
    else if (!Number.isFinite(Number(s))) {
      const c = cals.find((x) => x.name === s && (x.kind === 'scalar' || (x.kind === 'array' && b.kind === 'Constant')))
      info = c?.kind === 'array' ? `array calibration ${s}: vector of ${(c.values ?? []).length} elements` : c ? `calibration ${s}` : null
    }
    else if (storeType !== undefined && s !== '' && Number.isFinite(Number(s))) {
      const q = quantize(Number(s), storeType)
      if (q.err) err = q.err
      else info = q.info ?? null
    }
  }

  const commit = () => {
    if (err || v === String(cur)) return
    setParam(b.id, p.key, p.kind === 'int' ? Number(v) : v.trim())
  }

  return (
    <div className="field">
      <label>{p.label}</label>
      {p.kind === 'type' || p.kind === 'value' ? (
        <Combo
          className={err ? 'bad' : ''}
          value={v}
          placeholder={p.help}
          onChange={setV}
          onCommit={commit}
          onPick={(x) => {
            setV(x)
            if (x !== String(cur)) setParam(b.id, p.key, x)
          }}
          groups={p.kind === 'type' ? typeGroups(project, !p.noBool, !!p.inherit && !fnInput) : scalarGroups(project, b.kind === 'Constant')}
        />
      ) : (
        <input
          className={err ? 'bad' : ''}
          value={v}
          placeholder={p.help}
          onChange={(e) => setV(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => e.key === 'Enter' && commit()}
        />
      )}
      {err ? <div className="ferr">{err}</div> : info ? <div className="finfo">{info}</div> : p.help ? <div className="fhelp">{p.help}</div> : null}
    </div>
  )
}

const ownLabel = (t: DataType | null | undefined) => (t ? ', ' + typeLabel(t) + ' each' : '')

/** Stored integer of a physical value in a type (nearest), with the error it makes. */
function quantize(v: number, t: DataType | null): { info?: string; err?: string } {
  if (!t) return { info: 'stored in the type of the signal (not known yet)' }
  if (t.k === 'f32') return { info: 'stored as f32' }
  if (t.k === 'bool') return v === 0 || v === 1 ? { info: 'bool' } : { err: 'bool: 0 or 1' }
  const i = INT_INFO[t.base]
  const q = Math.round((v - t.bias) / t.slope)
  const r = typeRange(t)!
  if (q < i.min || q > i.max) return { err: `outside ${typeLabel(t)}: ${fmt(r.min)} … ${fmt(r.max)}` }
  const back = t.slope * q + t.bias
  const e = back - v
  return { info: `Q = ${q} in ${typeLabel(t)} → ${fmt(back)}` + (Math.abs(e) > 1e-12 * Math.max(1, Math.abs(v)) ? ` (error ${fmt(e)})` : ', exact') }
}

function fmt(v: number): string {
  return String(Number(v.toPrecision(10)))
}
