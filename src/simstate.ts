// The running simulation, outside the store (it holds BigInt values and class instances, not model data).

import type { Program } from './model/compile'
import type { Sim } from './model/sim'

export const simState: { prog: Program | null; sim: Sim | null; key: string } = { prog: null, sim: null, key: '' }
