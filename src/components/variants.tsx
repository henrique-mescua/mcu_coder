// Variants view: the variant controls (macros of the C code) that choose the choices of the Variant Subsystems.

import { useState } from 'react'
import { useDraft } from './use_draft'
import { type Diagram, eachBlock } from '../model/project'
import { choiceCond, variantNames } from '../model/variant'
import { useEditor } from '../store'

export function VariantsView() {
  const variants = useEditor((s) => s.project.variants)
  const root = useEditor((s) => s.project.root)
  const add = useEditor((s) => s.addVariant)
  const update = useEditor((s) => s.updateVariant)
  const remove = useEditor((s) => s.removeVariant)
  const users = usersOf(root)
  return (
    <div className="caled">
      <h2>Variant controls</h2>
      <p className="muted small">
        Integer macros of the C code, defined when it is compiled (e.g. <code>-DBUILD_TRANS=1</code>). The Variant control of each choice of a Variant
        Subsystem uses them (e.g. <code>BUILD_TRANS == 1 &amp;&amp; BUILD_MULTIAIR</code>). The values here choose the choices in the simulation;
        the generated code has every choice, in <code>#if</code> / <code>#elif</code> / <code>#else</code>.
      </p>
      <table className="grid vtable">
        <thead>
          <tr>
            <th className="corner">Name</th>
            <th className="corner">Value</th>
            <th className="corner">Description</th>
            <th className="corner">Used by</th>
            <th className="corner" />
          </tr>
        </thead>
        <tbody>
          {variants.map((v, i) => (
            <tr key={i}>
              <td className="cell">
                <Field value={v.name} onSet={(x) => update(i, { name: x })} />
              </td>
              <td className="cell">
                <Field value={String(v.value)} onSet={(x) => (/^-?\d+$/.test(x) ? update(i, { value: Number(x) }) : 'an integer')} />
              </td>
              <td className="cell">
                <Field value={v.desc} wide onSet={(x) => update(i, { desc: x })} />
              </td>
              <td className="vusers">{(users.get(v.name) ?? []).join(', ') || <span className="muted">not used</span>}</td>
              <td>
                <button className="btn light" title="Delete the variant control" onClick={() => remove(i)}>
                  ✕
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <button className="btn light" style={{ marginTop: 8 }} onClick={add}>
        + Variant control
      </button>
    </div>
  )
}

/** The choices that use each variant control. */
function usersOf(root: Diagram): Map<string, string[]> {
  const out = new Map<string, string[]>()
  eachBlock(root, (b, d, path) => {
    if (b.kind !== 'Subsystem' || !d.blocks.some((x) => x.kind === 'Variant')) return
    const e = choiceCond(b)
    if (e && typeof e !== 'string') for (const n of variantNames(e)) (out.get(n) ?? out.set(n, []).get(n)!).push(path + b.name)
  })
  return out
}

function Field({ value, onSet, wide }: { value: string; onSet: (v: string) => string | null; wide?: boolean }) {
  const [v, setV] = useDraft(value)
  const [err, setErr] = useState<string | null>(null)
  const commit = () => (v.trim() === value ? setErr(null) : setErr(onSet(v.trim())))
  return (
    <input
      className={err ? 'bad' : ''}
      title={err ?? undefined}
      style={{ width: wide ? 320 : 160, textAlign: 'left' }}
      value={v}
      onChange={(e) => setV(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => e.key === 'Enter' && commit()}
    />
  )
}
