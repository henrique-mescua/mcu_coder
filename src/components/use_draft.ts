import { useEffect, useState } from 'react'

/** Local copy of a value being edited; follows the value when it changes outside (undo, another block). */
export function useDraft<T>(value: T): [T, (v: T) => void] {
  const [v, setV] = useState(value)
  useEffect(() => setV(value), [value])
  return [v, setV]
}
