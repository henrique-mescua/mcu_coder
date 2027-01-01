import { Handle, type Node, type NodeProps, Position } from '@xyflow/react'
import { memo } from 'react'
import { CATEGORY_COLOR, isSubOrTask, isVariant, LIB, portTop as portTopOf } from '../model/library'
import type { Block } from '../model/project'

export interface BlockNodeData extends Record<string, unknown> {
  block: Block
  w: number
  h: number
  error?: string // what is wrong, shown in red
  warning?: string // possible overflow, shown in orange
  typeText?: string // type shown above the block
}

export type BlockNodeType = Node<BlockNodeData, 'block'>


function BlockNodeView({ data, selected }: NodeProps<BlockNodeType>) {
  const { block: b, w, h } = data
  const def = LIB[b.kind]
  const color = CATEGORY_COLOR[def.category]
  const ins = def.inputs(b)
  const outs = def.outputs(b)
  const portTop = (i: number, n: number, hh: number) => portTopOf(b.kind, i, n, hh)

  if (b.kind === 'Note') {
    return (
      <div className={'note' + (selected ? ' sel' : '')} style={{ width: w, minHeight: h }}>
        {String(b.params.text ?? '')}
      </div>
    )
  }

  const isPort = b.kind === 'In' || b.kind === 'Out'
  const isSub = isSubOrTask(b)
  const summary = def.summary?.(b)

  return (
    <div className="blockwrap">
      <div
        className={['block', isPort ? 'port' : '', isSub ? 'sub' : '', selected ? 'sel' : '', data.error ? 'err' : data.warning ? 'warn' : ''].join(' ')}
        style={{ width: w, height: h, ['--c' as string]: color }}
        title={data.error ?? data.warning ?? def.help}
      >
        {isSub ? (
          <>
            <div className="subhead">{b.name}</div>
            {isVariant(b) ? <div className="subvar">Variant Subsystem</div> : b.params.variant ? <div className="subvar">{String(b.params.variant)}</div> : null}
            <div className="subports">
              <div>
                {ins.map((p, i) => (
                  <div key={i} className="plabel in" style={{ top: portTop(i, ins.length, h) }}>
                    {p.label}
                  </div>
                ))}
              </div>
              <div>
                {outs.map((p, i) => (
                  <div key={i} className="plabel out" style={{ top: portTop(i, outs.length, h) }}>
                    {p.label}
                  </div>
                ))}
              </div>
            </div>
          </>
        ) : (
          <>
            <div className="glyph">{def.glyph(b)}</div>
            {summary ? <div className="summary">{summary}</div> : null}
            {ins.length > 1 || ins.some((p) => p.label)
              ? ins.map((p, i) =>
                  p.label ? (
                    <div key={i} className="plabel in" style={{ top: portTop(i, ins.length, h) }}>
                      {p.label}
                    </div>
                  ) : null,
                )
              : null}
          </>
        )}
        {ins.map((_, i) => (
          <Handle key={'i' + i} id={'i' + i} type="target" position={Position.Left} style={{ top: portTop(i, ins.length, h) }} />
        ))}
        {outs.map((_, i) => (
          <Handle key={'o' + i} id={'o' + i} type="source" position={Position.Right} style={{ top: portTop(i, outs.length, h) }} />
        ))}
      </div>
      {!isSub ? <div className="bname">{b.name}</div> : null}
      {data.typeText ? <div className="btype">{data.typeText}</div> : null}
    </div>
  )
}

export const BlockNode = memo(BlockNodeView)
