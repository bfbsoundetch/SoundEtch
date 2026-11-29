import { describe, expect, test } from 'vitest'
import { readSpec } from './spec'

function legacyState() {
  return [
    { type: 'lowshelf12', frequency: 90, gain: 3, Q: 0.7, bypass: false },
    { type: 'peaking12', frequency: 420, gain: -4, Q: 2.5, bypass: false },
    { type: 'peaking12', frequency: 2100, gain: 2, Q: 1.4, bypass: true },
    { type: 'highshelf12', frequency: 7200, gain: -3, Q: 0.7, bypass: false },
    { type: 'noop', frequency: 350, gain: 0, Q: 1, bypass: false },
    { type: 'noop', frequency: 350, gain: 0, Q: 1, bypass: false },
    { type: 'noop', frequency: 350, gain: 0, Q: 1, bypass: false },
    { type: 'noop', frequency: 350, gain: 0, Q: 1, bypass: false },
  ]
}

describe('readSpec persisted-state boundary', () => {
  test('malformed state cannot escape as an incomplete spec or retain caller aliases', () => {
    for (const state of [undefined, null, false, 42, 'equalizer', {}, [], [null], [null, [], {}, 0, 'x', true]]) {
      const first = readSpec(state)
      const second = readSpec(state)
      expect(first).toHaveLength(6)
      expect(first).not.toBe(second)
      for (let index = 0; index < first.length; index++) {
        expect(first[index]).not.toBe(second[index])
        expect(Number.isFinite(first[index].frequency)).toBe(true)
        expect(Number.isFinite(first[index].gain)).toBe(true)
        expect(Number.isFinite(first[index].Q)).toBe(true)
      }
    }
    const input = readSpec(undefined)
    const result = readSpec(input)
    result[1].frequency = 1234
    expect(input[1].frequency).not.toBe(1234)
  })

  test('finite numeric bounds and slot topology are enforced without coercion', () => {
    const state: unknown[] = readSpec(undefined)
    state[0] = { type: 'highpass', frequency: -400, gain: 80, Q: 0, bypass: 'yes', slope: 24 }
    state[1] = { type: 'peaking', frequency: 90000, gain: -80, Q: 100, bypass: true, slope: 24 }
    state[2] = { type: 'highshelf', frequency: NaN, gain: Infinity, Q: '3' }
    state[4] = { type: 'peaking', frequency: 900, gain: 12, Q: 9, bypass: false, slope: 24 }
    state[5] = { type: 'highpass', frequency: 8000, gain: -12, Q: 0.1, bypass: false, slope: 24 }
    const result = readSpec(state)
    expect(result[0]).toMatchObject({ frequency: 10, gain: 15, Q: 0.1, slope: 12 })
    expect(['peaking', 'lowshelf', 'highshelf']).toContain(result[0].type)
    expect(typeof result[0].bypass).toBe('boolean')
    expect(result[1]).toMatchObject({ frequency: 24000, gain: -15, Q: 18, bypass: true, slope: 12 })
    expect(Number.isFinite(result[2].frequency)).toBe(true)
    expect(Number.isFinite(result[2].gain)).toBe(true)
    expect(typeof result[2].Q).toBe('number')
    expect(result[4]).toMatchObject({ type: 'highpass', frequency: 900, gain: 0, Q: Math.SQRT1_2, slope: 24 })
    expect(result[5]).toMatchObject({ type: 'lowpass', frequency: 8000, gain: 0, Q: Math.SQRT1_2, slope: 24 })
  })
})

describe('WEQ8 migration without silent audible-filter loss', () => {
  test('retains the common four-band response parameters and bypasses noop passes', () => {
    const legacy = legacyState()
    const original = structuredClone(legacy)
    const result = readSpec(legacy)
    for (let index = 0; index < 4; index++) {
      expect(result[index]).toMatchObject({ ...legacy[index], type: legacy[index].type.slice(0, -2), slope: 12 })
    }
    expect(result[4]).toMatchObject({ type: 'highpass', bypass: true })
    expect(result[5]).toMatchObject({ type: 'lowpass', bypass: true })
    expect(legacy).toEqual(original)
    result[0].gain = 10
    expect(legacy[0].gain).toBe(3)
  })

  test('represents a second-order legacy Butterworth pass without changing its slot', () => {
    const legacy = legacyState()
    legacy[4] = { type: 'highpass12', frequency: 120, gain: 0, Q: 20 * Math.log10(Math.SQRT1_2), bypass: false }
    legacy[5] = { type: 'lowpass24', frequency: 14000, gain: 0, Q: 0.7, bypass: true }
    const result = readSpec(legacy)
    expect(result[4]).toMatchObject({ type: 'highpass', frequency: 120, slope: 12, bypass: false })
    expect(result[5]).toMatchObject({ type: 'lowpass', frequency: 14000, slope: 24, bypass: true })
  })

  test.each([
    [0, 'notch12'],
    [1, 'peaking24'],
    [2, 'lowshelf24'],
    [3, 'bandpass12'],
    [4, 'lowpass12'],
    [5, 'highpass12'],
    [6, 'peaking12'],
    [7, 'highshelf12'],
  ] as const)('rejects active unrepresentable legacy slot %i (%s) without mutating state', (index, type) => {
    const legacy = legacyState()
    legacy[index] = { type, frequency: 1000, gain: 6, Q: 1, bypass: false }
    const original = structuredClone(legacy)
    expect(() => readSpec(legacy)).toThrow(/Unsupported old EQ configuration/)
    expect(legacy).toEqual(original)
  })

  test.each(['highpass12', 'highpass24'])('rejects incompatible enabled legacy pass resonance (%s)', (type) => {
    const legacy = legacyState()
    legacy[4] = { type, frequency: 120, gain: 0, Q: 0.7, bypass: false }
    expect(() => readSpec(legacy)).toThrow(/unsupported legacy pass resonance/)
  })

  test('ignores inaudible unsupported legacy filters instead of rejecting safe state', () => {
    const legacy = legacyState()
    legacy[0].type = 'noop'
    legacy[4] = { type: 'bandpass24', frequency: 1000, gain: 6, Q: 1, bypass: true }
    legacy[6] = { type: 'peaking24', frequency: 1000, gain: 6, Q: 1, bypass: true }
    legacy[7] = { type: 'notch12', frequency: 1000, gain: 6, Q: 1, bypass: true }
    const result = readSpec(legacy)
    expect(result[0].bypass).toBe(true)
    expect(result[4]).toMatchObject({ type: 'highpass', bypass: true })
    expect(result).toHaveLength(6)
  })

  test('does not mistake a truncated legacy layout for a valid six-filter state', () => {
    const truncated = legacyState().slice(0, 6)
    expect(() => readSpec(truncated)).toThrow(/expected eight filter slots/)
  })
})
