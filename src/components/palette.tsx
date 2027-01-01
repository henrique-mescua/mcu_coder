import { useState } from 'react'
import { CATEGORIES, CATEGORY_COLOR, isSubOrTask, LIBRARY, ROOT_HOLDS } from '../model/library'
import { useEditor } from '../store'

const CHART_ITEMS = [
  ['state', '▢', 'State', 'A state: entry, during and exit actions. Drop it inside another state to make it a child.'],
  ['box', '▭', 'Box', 'Groups states and junctions; it is not a state.'],
  ['junction', '●', 'Junction', 'Joins transitions: decisions (if / else) and paths.'],
  ['history', 'Ⓗ', 'History junction', 'Inside a state: the state enters again its last active state.'],
]

export function Palette() {
  const atRoot = useEditor((s) => s.path.length === 0)
  const chart = useEditor((s) => s.chart !== null)
  const [q, setQ] = useState('')
  const query = q.trim().toLowerCase()
  if (chart)
    return (
      <aside className="palette">
        <div className="pscroll">
          <section>
            <h3 style={{ color: CATEGORY_COLOR.Stateflow }}>Chart</h3>
            <div className="pgrid">
              {CHART_ITEMS.map(([what, glyph, label, help]) => (
                <div
                  key={what}
                  className="pitem"
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData('application/x-mcu-chart', what)
                    e.dataTransfer.effectAllowed = 'move'
                  }}
                  title={help}
                  style={{ ['--c' as string]: CATEGORY_COLOR.Stateflow }}
                >
                  <span className="pglyph">{glyph}</span>
                  <span className="plabel2">{label}</span>
                </div>
              ))}
            </div>
          </section>
        </div>
        <div className="phint">Drag them onto the chart.</div>
      </aside>
    )

  return (
    <aside className="palette">
      <input className="search" placeholder="Search blocks…" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className="pscroll">
        {CATEGORIES.map((cat) => {
          const defs = LIBRARY.filter((d) => d.category === cat && (!query || d.label.toLowerCase().includes(query) || d.kind.toLowerCase().includes(query)))
          if (!defs.length) return null
          return (
            <section key={cat}>
              <h3 style={{ color: CATEGORY_COLOR[cat] }}>{cat}</h3>
              <div className="pgrid">
                {defs.map((d) => {
                  const off = atRoot ? d.notAtRoot : d.onlyAtRoot
                  const sample = { id: '', kind: d.kind, name: '', x: 0, y: 0, params: Object.fromEntries(d.params.map((p) => [p.key, p.default])) }
                  return (
                    <div
                      key={d.kind}
                      className={'pitem' + (off ? ' off' : '')}
                      draggable={!off}
                      onDragStart={(e) => {
                        e.dataTransfer.setData('application/x-mcu-block', d.kind)
                        e.dataTransfer.effectAllowed = 'move'
                      }}
                      title={off ? (atRoot ? `Open a Task to use this block. ${ROOT_HOLDS}` : 'Only at the root: inside, use a Subsystem.') : d.help}
                      style={{ ['--c' as string]: CATEGORY_COLOR[cat] }}
                    >
                      <span className="pglyph">{isSubOrTask(d) ? '▣' : d.kind === 'Note' ? '✎' : d.glyph(sample)}</span>
                      <span className="plabel2">{d.label}</span>
                    </div>
                  )
                })}
              </div>
            </section>
          )
        })}
      </div>
      <div className="phint">Drag a block onto the diagram.</div>
    </aside>
  )
}
