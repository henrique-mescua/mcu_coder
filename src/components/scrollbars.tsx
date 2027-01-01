// Scroll bars of the diagram: they show where the view is within the blocks, and move it (drag the thumb,
// or click the track to move by one page).

import { useReactFlow, useViewportStore } from '@xyflow/react'
import { useRef } from 'react'

export interface Bounds {
  x0: number
  y0: number
  x1: number
  y1: number
}

const PAD = 200 // room around the blocks, in diagram units
const BAR = 12 // bar thickness, px
const MIN_THUMB = 24

type Range = { r0: number; size: number }

export function Scrollbars({ content }: { content: Bounds | null }) {
  const { transform, width, height } = useViewportStore((s) => s)
  const { setViewport } = useReactFlow()
  const [tx, ty, zoom] = transform
  // visible part of the diagram
  const view = { x0: -tx / zoom, y0: -ty / zoom, w: width / zoom, h: height / zoom }
  // scrollable range: the blocks with some room around them, and the view itself
  const range = (a0: number, a1: number, v0: number, vs: number): Range => {
    const r0 = Math.min(a0 - PAD, v0)
    return { r0, size: Math.max(a1 + PAD, v0 + vs) - r0 }
  }
  const hr = content ? range(content.x0, content.x1, view.x0, view.w) : null
  const vr = content ? range(content.y0, content.y1, view.y0, view.h) : null
  const drag = useRef<{ axis: 'x' | 'y'; start: number; v0: number; range: Range; track: number } | null>(null)

  if (!content || !hr || !vr || !width || !height) return null
  const showH = hr.size > view.w + 1
  const showV = vr.size > view.h + 1
  const trackW = width - (showV ? BAR : 0)
  const trackH = height - (showH ? BAR : 0)

  const thumb = (r: Range, v0: number, vs: number, track: number) => {
    const len = Math.max(MIN_THUMB, (vs / r.size) * track)
    const pos = ((v0 - r.r0) / Math.max(1e-9, r.size - vs)) * (track - len)
    return { pos: Math.max(0, Math.min(track - len, pos)), len }
  }
  const moveTo = (axis: 'x' | 'y', v0: number) =>
    setViewport(axis === 'x' ? { x: -v0 * zoom, y: ty, zoom } : { x: tx, y: -v0 * zoom, zoom })

  const onThumbDown = (axis: 'x' | 'y') => (e: React.PointerEvent) => {
    if (e.button !== 0) return
    e.stopPropagation()
    e.preventDefault()
    ;(e.target as HTMLElement).setPointerCapture(e.pointerId)
    const r = axis === 'x' ? hr : vr
    drag.current = { axis, start: axis === 'x' ? e.clientX : e.clientY, v0: axis === 'x' ? view.x0 : view.y0, range: r, track: axis === 'x' ? trackW : trackH }
  }
  const onThumbMove = (e: React.PointerEvent) => {
    const d = drag.current
    if (!d) return
    // only while the left button holds the thumb: a drag whose release was missed must not move the view on hover
    if (!(e.buttons & 1) || !(e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) {
      drag.current = null
      return
    }
    const vs = d.axis === 'x' ? view.w : view.h
    const len = Math.max(MIN_THUMB, (vs / d.range.size) * d.track)
    const px = (d.axis === 'x' ? e.clientX : e.clientY) - d.start
    const per = (d.range.size - vs) / Math.max(1, d.track - len) // diagram units per px of thumb travel
    const v0 = Math.max(d.range.r0, Math.min(d.range.r0 + d.range.size - vs, d.v0 + px * per))
    moveTo(d.axis, v0)
  }
  const onThumbUp = () => (drag.current = null)
  const onTrackDown = (axis: 'x' | 'y') => (e: React.PointerEvent) => {
    if (e.target !== e.currentTarget) return
    e.stopPropagation()
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
    const r = axis === 'x' ? hr : vr
    const vs = axis === 'x' ? view.w : view.h
    const v0 = axis === 'x' ? view.x0 : view.y0
    const t = thumb(r, v0, vs, axis === 'x' ? trackW : trackH)
    const at = axis === 'x' ? e.clientX - rect.left : e.clientY - rect.top
    const page = vs * 0.9
    const next = at < t.pos ? v0 - page : v0 + page
    moveTo(axis, Math.max(r.r0, Math.min(r.r0 + r.size - vs, next)))
  }

  const h = thumb(hr, view.x0, view.w, trackW)
  const v = thumb(vr, view.y0, view.h, trackH)
  return (
    <>
      {showH && (
        <div className="sbar sbar-h" style={{ width: trackW, height: BAR }} onPointerDown={onTrackDown('x')}>
          <div
            className="sthumb"
            style={{ left: h.pos, width: h.len }}
            onPointerDown={onThumbDown('x')}
            onPointerMove={onThumbMove}
            onPointerUp={onThumbUp}
            onPointerCancel={onThumbUp}
            onLostPointerCapture={onThumbUp}
          />
        </div>
      )}
      {showV && (
        <div className="sbar sbar-v" style={{ height: trackH, width: BAR }} onPointerDown={onTrackDown('y')}>
          <div
            className="sthumb"
            style={{ top: v.pos, height: v.len }}
            onPointerDown={onThumbDown('y')}
            onPointerMove={onThumbMove}
            onPointerUp={onThumbUp}
            onPointerCancel={onThumbUp}
            onLostPointerCapture={onThumbUp}
          />
        </div>
      )}
    </>
  )
}
