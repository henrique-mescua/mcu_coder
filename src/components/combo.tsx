// Text field with a list that always shows every option (a <datalist> hides the options that do not match
// the text already typed). Typing is still allowed; choosing an option sets it at once.

import { useState } from 'react'
import { parseType, typeLabel, typeRange, typeToText } from '../model/dtype'
import type { Calibration } from '../model/calib'
import { LIB } from '../model/library'
import { eachBlock, type Project } from '../model/project'

export interface ComboGroup {
  title: string
  items: { value: string; note?: string }[]
}

export function Combo(props: {
  value: string
  onChange: (v: string) => void
  onCommit: () => void
  onPick: (v: string) => void
  groups: ComboGroup[]
  className?: string
  placeholder?: string
}) {
  const { value, onChange, onCommit, onPick, groups, className, placeholder } = props
  const [open, setOpen] = useState(false)
  const shown = groups.filter((g) => g.items.length)
  return (
    <div className="combo">
      <input
        className={className}
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => {
          setOpen(false)
          onCommit()
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            setOpen(false)
            onCommit()
          } else if (e.key === 'ArrowDown') setOpen(true)
          else if (e.key === 'Escape') setOpen(false)
        }}
      />
      <button
        type="button"
        className="combobtn"
        tabIndex={-1}
        onMouseDown={(e) => {
          e.preventDefault() // keep the focus in the input
          setOpen((o) => !o)
        }}
      >
        ▾
      </button>
      {open && shown.length ? (
        <div className="combolist">
          {shown.map((g) => (
            <div key={g.title}>
              <div className="combohead">{g.title}</div>
              {g.items.map((it) => (
                <div
                  key={it.value}
                  className={'comboitem' + (it.value === value ? ' cur' : '')}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    setOpen(false)
                    onPick(it.value)
                  }}
                >
                  <span>{it.value}</span>
                  {it.note ? <span className="comboNote">{it.note}</span> : null}
                </div>
              ))}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}

const fmt = (v: number) => String(Number(v.toPrecision(10)))

const note = (text: string) => {
  const t = parseType(text)
  if (typeof t === 'string') return undefined
  const r = typeRange(t)
  return r ? `${fmt(r.min)} … ${fmt(r.max)}` : t.k === 'f32' ? 'single precision' : typeLabel(t)
}

/** Type options: inherit (if allowed), integers, the fixed point types in use plus a template, bool (if allowed)
 *  and f32. */
export function typeGroups(p: Project, allowBool = true, inherit = false): ComboGroup[] {
  const used = new Set<string>()
  const add = (text: string) => {
    const t = parseType(text)
    if (typeof t !== 'string' && t.k === 'fix' && (t.slope !== 1 || t.bias !== 0)) used.add(typeToText(t))
  }
  eachBlock(p.root, (b) => {
    for (const pd of LIB[b.kind].params) if (pd.kind === 'type') add(String(b.params[pd.key] ?? ''))
  })
  p.calibrations.forEach((c: Calibration) => add(c.type))
  const list = (vals: string[]) => vals.map((v) => ({ value: v, note: note(v) }))
  return [
    { title: 'Inherit', items: inherit ? [{ value: 'inherit', note: 'from the input' }] : [] },
    { title: 'Integer', items: list(['u8', 's8', 'u16', 's16', 'u32', 's32']) },
    { title: 'Fixed point (in use)', items: list([...used].sort()) },
    { title: 'Fixed point (template)', items: used.has('fix(u16, 0.1, -40)') ? [] : list(['fix(u16, 0.1, -40)']) },
    { title: 'Boolean', items: allowBool ? list(['bool']) : [] },
    { title: 'Floating point', items: list(['f32']) },
  ]
}

/** Scalar calibrations, for the fields that take a number or a calibration name (and arrays, for the Constant). */
export function scalarGroups(p: Project, arrays = false): ComboGroup[] {
  const sorted = p.calibrations.slice().sort((a, b) => a.name.localeCompare(b.name))
  return [
    {
      title: 'Scalar calibrations',
      items: sorted.filter((c) => c.kind === 'scalar').map((c) => ({ value: c.name, note: `${c.value} ${c.unit}`.trim() + ' · ' + c.type })),
    },
    {
      title: 'Array calibrations',
      items: arrays ? sorted.filter((c) => c.kind === 'array').map((c) => ({ value: c.name, note: `${(c.values ?? []).length} elements · ${c.type}` })) : [],
    },
  ]
}
