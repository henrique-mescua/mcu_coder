// Exact rationals (BigInt), so that every rescaling of fixed point values is computed without approximation:
// slopes and biases are decimal numbers typed by the user (0.1, -40, 0.25), and their ratios are exact fractions.

export interface Rat {
  n: bigint // numerator
  d: bigint // denominator, always > 0
}

const gcd = (a: bigint, b: bigint): bigint => {
  a = a < 0n ? -a : a
  b = b < 0n ? -b : b
  while (b) [a, b] = [b, a % b]
  return a
}

export function rat(n: bigint, d: bigint = 1n): Rat {
  if (d === 0n) throw new Error('division by zero')
  if (d < 0n) [n, d] = [-n, -d]
  const g = gcd(n, d) || 1n
  return { n: n / g, d: d / g }
}

/** Exact value of a number as written (shortest decimal of the double: 0.1 is 1/10). */
export function fromNumber(x: number): Rat {
  if (!Number.isFinite(x)) throw new Error('not a finite number')
  const s = String(x)
  const m = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(s)
  if (!m) throw new Error('cannot read number ' + s)
  const digits = BigInt(m[2] + (m[3] ?? ''))
  let exp = -(m[3]?.length ?? 0) + Number(m[4] ?? 0)
  let n = m[1] ? -digits : digits
  let d = 1n
  if (exp >= 0) n *= 10n ** BigInt(exp)
  else d = 10n ** BigInt(-exp)
  exp = 0
  return rat(n, d)
}

export const add = (a: Rat, b: Rat) => rat(a.n * b.d + b.n * a.d, a.d * b.d)
export const sub = (a: Rat, b: Rat) => rat(a.n * b.d - b.n * a.d, a.d * b.d)
export const mul = (a: Rat, b: Rat) => rat(a.n * b.n, a.d * b.d)
export const div = (a: Rat, b: Rat) => rat(a.n * b.d, a.d * b.n)
export const toNumber = (a: Rat) => Number(a.n) / Number(a.d)

/** Least common multiple of the denominators: multiplying all by it gives integers. */
export function lcmDen(list: Rat[]): bigint {
  let l = 1n
  for (const r of list) l = (l / gcd(l, r.d)) * r.d
  return l
}

/** a * k as an integer (k must be a multiple of the denominator). */
export const scaleInt = (a: Rat, k: bigint) => (a.n * k) / a.d
