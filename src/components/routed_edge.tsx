// Line drawn as saved in the model (see model/lines.ts); a branch starts at a branch point (a dot).

import { BaseEdge, type Edge, type EdgeProps, useViewportStore } from '@xyflow/react'

export type RoutedEdgeType = Edge<{ text?: string; color: string; d: string; lx: number; ly: number; dot?: { x: number; y: number } }, 'routed'>

export function RoutedEdge({ data, style }: EdgeProps<RoutedEdgeType>) {
  const readable = useViewportStore((s) => s.transform[2] >= 0.5) // smaller text cannot be read: not drawn
  if (!data) return null
  return (
    <>
      <BaseEdge
        path={data.d}
        style={style}
        labelX={data.lx}
        labelY={data.ly}
        label={readable ? data.text : undefined}
        labelStyle={{ fontSize: 10, fill: data.color, fontWeight: 600 }}
        labelBgStyle={{ fill: '#f8fafc' }}
        labelBgPadding={[3, 1]}
      />
      {data.dot ? <circle cx={data.dot.x} cy={data.dot.y} r={3} fill={String(style?.stroke ?? data.color)} /> : null}
    </>
  )
}
