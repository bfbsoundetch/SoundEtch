export type EqParameter = 'frequency' | 'gain' | 'Q'
export type EqFilterType = 'peaking' | 'lowshelf' | 'highshelf' | 'highpass' | 'lowpass'

export interface EqFilterSpec {
  type: EqFilterType
  frequency: number
  gain: number
  Q: number
  bypass: boolean
  slope: 12 | 24
}

export type EqSpec = EqFilterSpec[]

function createDefaultSpec(): EqSpec {
  return [
    { type: 'lowshelf', frequency: 80, gain: 0, Q: 0.7, bypass: false, slope: 12 },
    { type: 'peaking', frequency: 300, gain: 0, Q: 0.7, bypass: false, slope: 12 },
    { type: 'peaking', frequency: 1500, gain: 0, Q: 0.7, bypass: false, slope: 12 },
    { type: 'highshelf', frequency: 6000, gain: 0, Q: 0.7, bypass: false, slope: 12 },
    { type: 'highpass', frequency: 30, gain: 0, Q: Math.SQRT1_2, bypass: true, slope: 12 },
    { type: 'lowpass', frequency: 18000, gain: 0, Q: Math.SQRT1_2, bypass: true, slope: 12 },
  ]
}

export const DEFAULT_SPEC: EqSpec = createDefaultSpec()

interface StoredBand {
  type?: unknown
  frequency?: unknown
  gain?: unknown
  Q?: unknown
  bypass?: unknown
  slope?: unknown
}

function readStoredBand(value: unknown): StoredBand | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as StoredBand
}

function bounded(value: unknown, fallback: number, minimum: number, maximum: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(maximum, Math.max(minimum, value)) : fallback
}

function readBand(raw: unknown, fallback: EqFilterSpec, index: number): EqFilterSpec {
  const value = readStoredBand(raw)
  if (!value) return { ...fallback }
  const regular = index < 4
  const type =
    regular && (value.type === 'peaking' || value.type === 'lowshelf' || value.type === 'highshelf')
      ? value.type
      : fallback.type
  return {
    type,
    frequency: bounded(value.frequency, fallback.frequency, 10, 24000),
    gain: regular ? bounded(value.gain, fallback.gain, -15, 15) : 0,
    Q: regular ? bounded(value.Q, fallback.Q, 0.1, 18) : Math.SQRT1_2,
    bypass: typeof value.bypass === 'boolean' ? value.bypass : fallback.bypass,
    slope: !regular && value.slope === 24 ? 24 : 12,
  }
}

function legacyError(index: number, type: unknown): Error {
  return new Error(
    `Unsupported old EQ configuration in slot ${index + 1} (${String(type)}): active filter cannot be represented by the six-filter equalizer; saved state was not changed`,
  )
}

function readLegacy(state: unknown[], defaults: EqSpec): EqSpec {
  if (state.length !== 8) throw new Error('Cannot migrate legacy equalizer: expected eight filter slots')
  const result = defaults.map((fallback, index) => {
    const value = readStoredBand(state[index])
    if (!value) return { ...fallback }
    if (value.type === 'noop') return { ...fallback, bypass: true }
    const type = typeof value.type === 'string' ? value.type : ''
    const regular = index < 4 && (type === 'peaking12' || type === 'lowshelf12' || type === 'highshelf12')
    const pass = index === 4 ? /^highpass(12|24)$/.test(type) : index === 5 && /^lowpass(12|24)$/.test(type)
    if (!regular && !pass) {
      if (value.bypass === true) return { ...fallback, bypass: true }
      throw legacyError(index, value.type)
    }
    if (pass && value.bypass !== true) {
      // WEQ8 used Q in dB and duplicated identical sections for 24 dB/oct.
      // Only its second-order Butterworth setting matches a fixed pass here.
      const butterworthDb = 20 * Math.log10(Math.SQRT1_2)
      if (
        !type.endsWith('12') ||
        typeof value.Q !== 'number' ||
        !Number.isFinite(value.Q) ||
        Math.abs(value.Q - butterworthDb) > 1e-6
      ) {
        throw legacyError(index, `${type}, Q=${String(value.Q)}; unsupported legacy pass resonance`)
      }
    }
    return readBand({ ...value, type: type.slice(0, -2), slope: type.endsWith('24') ? 24 : 12 }, fallback, index)
  })
  for (let index = 6; index < state.length; index++) {
    const value = readStoredBand(state[index])
    if (value && value.type !== 'noop' && value.bypass !== true) throw legacyError(index, value.type)
  }
  return result
}

/** Read persisted state without retaining aliases to caller-owned objects. */
export function readSpec(state: unknown): EqSpec {
  const defaults = createDefaultSpec()
  if (!Array.isArray(state)) return defaults
  const legacy =
    state.length === 8 ||
    state.some((raw) => {
      const value = readStoredBand(raw)
      return value && typeof value.type === 'string' && (value.type === 'noop' || /(?:12|24)$/.test(value.type))
    })
  if (legacy) return readLegacy(state, defaults)
  if (state.length !== 6) return defaults
  return defaults.map((fallback, index) => readBand(state[index], fallback, index))
}

export function getBandLabel(index: number): string {
  if (index === 4) return 'High-pass'
  if (index === 5) return 'Low-pass'
  return `Band ${index + 1}`
}
