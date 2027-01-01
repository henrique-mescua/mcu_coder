// Calibrations view: list (left), values grid with curve chart / map heat colors (center), properties (right).

import { useState } from 'react'
import { useDraft } from './use_draft'
import { CAL_KINDS, type CalCheck, type Calibration, checkCal } from '../model/calib'
import { parseType, typeLabel, typeRange } from '../model/dtype'

import { isPort, LIB } from '../model/library'
import { type Diagram, eachBlock } from '../model/project'
import { useEditor } from '../store'
import { Combo, type ComboGroup, typeGroups } from './combo'

const KIND_LABEL = { scalar: 'Scalar', array: 'Array', axis: 'Axis', curve: 'Curve', map: 'Map' }
const KIND_PLURAL = { scalar: 'Scalars', array: 'Arrays', axis: 'Axes', curve: 'Curves', map: 'Maps' }

export function CalList() {
  const cals = useEditor((s) => s.project.calibrations)
  const sel = useEditor((s) => s.calSel)
  const selectCal = useEditor((s) => s.selectCal)
  const addCal = useEditor((s) => s.addCal)
  const [q, setQ] = useState('')
  const shown = cals.filter((c) => c.name.toLowerCase().includes(q.toLowerCase()) || c.desc.toLowerCase().includes(q.toLowerCase()))
  return (
    <aside className="palette">
      <input className="search" placeholder="Search calibrations..." value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="calnew">
        {CAL_KINDS.map((k) => (
          <button key={k} className="btn light" onClick={() => addCal(k)}>
            + {KIND_LABEL[k]}
          </button>
        ))}
      </div>
      <div className="plist">
        {CAL_KINDS.map((k) => {
          const list = shown.filter((c) => c.kind === k).sort((a, b) => a.name.localeCompare(b.name))
          if (!list.length) return null
          return (
            <div key={k}>
              <div className="pcat" style={{ color: '#475569' }}>
                {KIND_PLURAL[k]}
              </div>
              {list.map((c) => {
                const bad = checkCal(c, cals).errors.length > 0
                return (
                  <button key={c.id} className={'calitem' + (c.id === sel ? ' sel' : '') + (bad ? ' bad' : '')} onClick={() => selectCal(c.id)}>
                    <span className="calname">{c.name}</span>
                    <span className="caltype">{c.type}</span>
                  </button>
                )
              })}
            </div>
          )
        })}
        {cals.length === 0 ? <p className="muted pad">No calibrations yet. Create one with the buttons above.</p> : null}
      </div>
    </aside>
  )
}

export function CalEditor() {
  const cals = useEditor((s) => s.project.calibrations)
  const sel = useEditor((s) => s.calSel)
  const updateCal = useEditor((s) => s.updateCal)
  const c = cals.find((x) => x.id === sel)
  if (!c) return <div className="calempty muted">Select a calibration on the left, or create one.</div>
  const check = checkCal(c, cals)
  const set = (patch: Partial<Calibration>) => updateCal(c.id, patch)
  const axisVals = (name?: string) => cals.find((o) => o.name === name && o.kind === 'axis')?.values

  return (
    <div className="caled">
      <h2>
        {c.name} <span className="muted small">{KIND_LABEL[c.kind]} · {c.type}{c.unit ? ' · ' + c.unit : ''}</span>
      </h2>
      {check.errors.length ? <div className="errbox">{check.errors.join('\n')}</div> : null}
      <p className="muted small">Physical values. Paste cells copied from Excel with Ctrl+V on a cell. Marked cells are not exact in the type (hover to see the stored value).</p>

      {c.kind === 'scalar' ? (
        <table className="grid">
          <tbody>
            <tr>
              <Cell cal={c} check={check} r={0} i={0} v={c.value ?? 0} onSet={(v) => set({ value: v })} />
            </tr>
          </tbody>
        </table>
      ) : null}

      {c.kind === 'array' || c.kind === 'axis' || c.kind === 'curve' ? (
        <div className="gridwrap">
          <table className="grid">
            <tbody>
              {c.kind === 'curve' ? (
                <tr>
                  <th className="corner">{c.axis || 'axis ?'}</th>
                  {(c.values ?? []).map((_, i) => (
                    <th key={i}>{axisVals(c.axis)?.[i] ?? ''}</th>
                  ))}
                </tr>
              ) : (
                <tr>
                  <th className="corner">{c.kind === 'array' ? 'element' : 'point'}</th>
                  {(c.values ?? []).map((_, i) => (
                    <th key={i}>{i + 1}</th>
                  ))}
                </tr>
              )}
              <tr>
                <th className="corner">{c.unit || c.name}</th>
                {(c.values ?? []).map((v, i) => (
                  <Cell
                    key={i}
                    cal={c}
                    check={check}
                    r={0}
                    i={i}
                    v={v}
                    onSet={(x) => set({ values: (c.values ?? []).map((o, j) => (j === i ? x : o)) })}
                    onPaste={(rows) => {
                      const flat = rows.flat()
                      const vals = [...(c.values ?? [])]
                      flat.forEach((x, j) => {
                        if (c.kind !== 'curve' || i + j < vals.length) vals[i + j] = x
                      })
                      set({ values: vals })
                    }}
                  />
                ))}
              </tr>
            </tbody>
          </table>
        </div>
      ) : null}

      {c.kind === 'axis' || c.kind === 'array' ? (
        <div className="row">
          <button className="btn light" onClick={() => set({ values: [...(c.values ?? []), (c.values ?? [0]).slice(-1)[0] + (c.kind === 'axis' ? 1 : 0)] })}>
            + {c.kind === 'axis' ? 'point' : 'element'}
          </button>
          <button className="btn light" disabled={(c.values ?? []).length <= (c.kind === 'axis' ? 2 : 1)} onClick={() => set({ values: (c.values ?? []).slice(0, -1) })}>
            − {c.kind === 'axis' ? 'point' : 'element'}
          </button>
          <span className="muted small">
            {c.kind === 'axis' ? `${(c.values ?? []).length} points. Curves and maps on this axis follow its size.` : `${(c.values ?? []).length} elements. A Constant block with this name outputs the vector.`}
          </span>
        </div>
      ) : null}

      {c.kind === 'curve' ? <CurveChart c={c} x={axisVals(c.axis)} /> : null}

      {c.kind === 'map' ? <MapGrid c={c} check={check} x={axisVals(c.xAxis)} y={axisVals(c.yAxis)} set={set} /> : null}
    </div>
  )
}

/** One value: physical number, committed on Enter / leaving the cell. */
function Cell(props: {
  cal: Calibration
  check: CalCheck
  r: number
  i: number
  v: number
  onSet: (v: number) => void
  onPaste?: (rows: number[][]) => void
  bg?: string
  dark?: boolean
}) {
  const { check, r, i, v, onSet, onPaste, bg, dark } = props
  const [t, setT] = useDraft(String(v))
  const cc = check.cells.get(`${r},${i}`)
  const typed = t.trim() !== '' && !Number.isFinite(Number(t))
  const commit = () => {
    const n = Number(t)
    if (t.trim() === '' || !Number.isFinite(n)) return setT(String(v))
    if (n !== v) onSet(n)
  }
  return (
    <td className={'cell ' + (typed || cc?.level === 'error' ? 'err' : cc?.level === 'inexact' ? 'inexact' : '')} style={bg ? { background: bg } : undefined} title={cc?.text}>
      <input
        value={t}
        style={dark && !cc ? { color: '#fff' } : undefined}
        onChange={(e) => setT(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        onPaste={(e) => {
          if (!onPaste) return
          const text = e.clipboardData.getData('text')
          if (!/[\t\n]/.test(text.trim())) return // one value: normal paste
          e.preventDefault()
          const rows = text
            .replace(/\r/g, '')
            .split('\n')
            .filter((l) => l.trim() !== '')
            .map((l) => l.split('\t').map((x) => Number(x.trim().replace(',', '.'))))
          if (rows.flat().some((x) => !Number.isFinite(x))) return useEditor.getState().say('Paste: only numbers')
          onPaste(rows)
        }}
      />
    </td>
  )
}

// sequential ramp (one hue, light -> dark) for the heat colors of maps
const RAMP = ['#cce3fd', '#b6d5f8', '#9dc8f7', '#84b9f3', '#6aabf1', '#519ced', '#338ced', '#257de0', '#2370cd', '#1b64be', '#1757ac', '#0f4a96', '#0e3d7e']

function MapGrid({ c, check, x, y, set }: { c: Calibration; check: CalCheck; x?: number[]; y?: number[]; set: (p: Partial<Calibration>) => void }) {
  const table = c.table ?? []
  const flat = table.flat().filter(Number.isFinite)
  const lo = flat.length ? Math.min(...flat) : 0
  const hi = flat.length ? Math.max(...flat) : 0
  const step = (v: number) => (hi > lo ? Math.round(((v - lo) / (hi - lo)) * (RAMP.length - 1)) : 0)
  return (
    <div className="gridwrap">
      <table className="grid">
        <tbody>
          <tr>
            <th className="corner">
              {c.yAxis || 'Y ?'} ↓ / {c.xAxis || 'X ?'} →
            </th>
            {(table[0] ?? []).map((_, i) => (
              <th key={i}>{x?.[i] ?? ''}</th>
            ))}
          </tr>
          {table.map((row, r) => (
            <tr key={r}>
              <th>{y?.[r] ?? ''}</th>
              {row.map((v, i) => (
                <Cell
                  key={i}
                  cal={c}
                  check={check}
                  r={r}
                  i={i}
                  v={v}
                  bg={RAMP[step(v)]}
                  dark={step(v) >= 7}
                  onSet={(n) => set({ table: table.map((rw, rr) => (rr === r ? rw.map((o, ii) => (ii === i ? n : o)) : rw)) })}
                  onPaste={(rows) =>
                    set({
                      table: table.map((rw, rr) =>
                        rw.map((o, ii) => {
                          const pv = rows[rr - r]?.[ii - i]
                          return rr >= r && ii >= i && pv !== undefined ? pv : o
                        }),
                      ),
                    })
                  }
                />
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="legend">
        <span>{lo}</span>
        <span className="ramp" style={{ background: `linear-gradient(90deg, ${RAMP.join(',')})` }} />
        <span>{hi}</span>
        {c.unit ? <span className="muted">{c.unit}</span> : null}
      </div>
    </div>
  )
}

function CurveChart({ c, x }: { c: Calibration; x?: number[] }) {
  const ys = c.values ?? []
  if (!x || x.length !== ys.length || ys.length < 2) return null
  const W = 560
  const H = 220
  const L = 56
  const B = 28
  const x0 = Math.min(...x)
  const x1 = Math.max(...x)
  const y0 = Math.min(...ys)
  const y1 = Math.max(...ys)
  const px = (v: number) => L + ((v - x0) / (x1 - x0 || 1)) * (W - L - 12)
  const py = (v: number) => H - B - ((v - y0) / (y1 - y0 || 1)) * (H - B - 12)
  const pts = x.map((v, i) => `${px(v)},${py(ys[i])}`).join(' ')
  return (
    <svg className="curve" width={W} height={H}>
      <line x1={L} y1={H - B} x2={W - 12} y2={H - B} stroke="#cbd5e1" />
      <line x1={L} y1={12} x2={L} y2={H - B} stroke="#cbd5e1" />
      <text x={L - 6} y={py(y1) + 4} textAnchor="end">{y1}</text>
      <text x={L - 6} y={py(y0) + 4} textAnchor="end">{y0}</text>
      <text x={px(x0)} y={H - 8} textAnchor="start">{x0}</text>
      <text x={px(x1)} y={H - 8} textAnchor="end">{x1}</text>
      <polyline points={pts} fill="none" stroke="#2370cd" strokeWidth={2} strokeLinejoin="round" />
      {x.map((v, i) => (
        <g key={i}>
          <circle cx={px(v)} cy={py(ys[i])} r={10} fill="transparent">
            <title>{`${c.axis} = ${v} → ${ys[i]}${c.unit ? ' ' + c.unit : ''}`}</title>
          </circle>
          <circle cx={px(v)} cy={py(ys[i])} r={4} fill="#2370cd" stroke="#fff" strokeWidth={2} pointerEvents="none" />
        </g>
      ))}
    </svg>
  )
}

/** Right panel: name, type, unit, description, axes, where it is used. */
export function CalProps() {
  const project = useEditor((s) => s.project)
  const cals = useEditor((s) => s.project.calibrations)
  const root = useEditor((s) => s.project.root)
  const sel = useEditor((s) => s.calSel)
  const updateCal = useEditor((s) => s.updateCal)
  const removeCal = useEditor((s) => s.removeCal)
  const c = cals.find((x) => x.id === sel)
  if (!c) return <aside className="inspector"><h2>Calibrations</h2><p className="muted">Each calibration has a name, an explicit type and physical values. Curves and maps name their axes; LUT blocks name only the curve or map. An array is a vector without an axis, read by a Constant block.</p></aside>

  const t = parseType(c.type)
  const r = typeof t === 'string' ? null : typeRange(t)
  const axes = cals.filter((o) => o.kind === 'axis').map((o) => o.name).sort()
  const users = usedBy(root, c.name, cals)

  return (
    <aside className="inspector" key={c.id}>
      <div className="ihead" style={{ ['--c' as string]: '#475569' }}>
        <span className="ikind">{KIND_LABEL[c.kind]}</span>
      </div>
      <TextProp label="Name" value={c.name} onSet={(v) => updateCal(c.id, { name: v })} />
      <TextProp
        label="Type"
        value={c.type}
        groups={typeGroups(project, c.kind !== 'axis')}
        onSet={(v) => {
          const nt = parseType(v)
          if (typeof nt === 'string') return nt
          if (c.kind === 'axis' && nt.k === 'bool') return 'an axis cannot be bool'
          return updateCal(c.id, { type: v })
        }}
        info={typeof t === 'string' ? undefined : r ? `${typeLabel(t)}: ${r.min} … ${r.max}, resolution ${Number(r.res.toPrecision(10))}` : typeLabel(t)}
        error={typeof t === 'string' ? t : undefined}
      />
      <TextProp label="Unit" value={c.unit} onSet={(v) => updateCal(c.id, { unit: v })} />
      <TextProp label="Description" value={c.desc} onSet={(v) => updateCal(c.id, { desc: v })} />
      {c.kind === 'curve' ? <AxisSelect label="Axis" value={c.axis ?? ''} axes={axes} onSet={(v) => updateCal(c.id, { axis: v })} /> : null}
      {c.kind === 'map' ? (
        <>
          <AxisSelect label="X axis (columns)" value={c.xAxis ?? ''} axes={axes} onSet={(v) => updateCal(c.id, { xAxis: v })} />
          <AxisSelect label="Y axis (rows)" value={c.yAxis ?? ''} axes={axes} onSet={(v) => updateCal(c.id, { yAxis: v })} />
        </>
      ) : null}
      <div className="field">
        <label>Used by</label>
        {users.length ? users.map((u) => <div key={u} className="fhelp">{u}</div>) : <div className="fhelp">not used</div>}
      </div>
      <button
        className="btn wide danger"
        onClick={() => {
          if (!users.length || confirm(`${c.name} is used by ${users.length} item(s). Delete it?`)) removeCal(c.id)
        }}
      >
        Delete calibration
      </button>
    </aside>
  )
}

function TextProp({ label, value, onSet, groups, info, error }: { label: string; value: string; onSet: (v: string) => string | null | void; groups?: ComboGroup[]; info?: string; error?: string }) {
  const [v, setV] = useDraft(value)
  const [err, setErr] = useState<string | null>(null)
  const commit = () => {
    if (v === value) return setErr(null)
    setErr(onSet(v.trim()) ?? null)
  }
  const e = err ?? error
  return (
    <div className="field">
      <label>{label}</label>
      {groups ? (
        <Combo
          className={e ? 'bad' : ''}
          value={v}
          onChange={setV}
          onCommit={commit}
          onPick={(x) => {
            setV(x)
            if (x !== value) setErr(onSet(x) ?? null)
          }}
          groups={groups}
        />
      ) : (
        <input className={e ? 'bad' : ''} value={v} onChange={(x) => setV(x.target.value)} onBlur={commit} onKeyDown={(x) => x.key === 'Enter' && commit()} />
      )}
      {e ? <div className="ferr">{e}</div> : info ? <div className="finfo">{info}</div> : null}
    </div>
  )
}

function AxisSelect({ label, value, axes, onSet }: { label: string; value: string; axes: string[]; onSet: (v: string) => void }) {
  return (
    <div className="field">
      <label>{label}</label>
      <select className={value ? '' : 'bad'} value={value} onChange={(e) => onSet(e.target.value)}>
        {value === '' ? <option value="">— choose —</option> : null}
        {value && !axes.includes(value) ? <option value={value}>{value} (missing)</option> : null}
        {axes.map((a) => (
          <option key={a}>{a}</option>
        ))}
      </select>
      {axes.length ? <div className="fhelp">its size sets the size of the table</div> : <div className="fhelp">create an axis first</div>}
    </div>
  )
}

/** Where a calibration is used: blocks (with their subsystem path) and curves/maps (for axes). */
function usedBy(root: Diagram, name: string, cals: Calibration[]): string[] {
  const out: string[] = []
  eachBlock(root, (b, _d, path) => {
    for (const p of LIB[b.kind].params)
      if ((p.kind === 'cal' || p.kind === 'value') && !isPort(b, p.key) && String(b.params[p.key]).trim() === name) out.push(`${path}${b.name} (${p.label})`)
  })
  for (const o of cals) if (o.axis === name || o.xAxis === name || o.yAxis === name) out.push(`${KIND_LABEL[o.kind]} ${o.name}`)
  return out
}

