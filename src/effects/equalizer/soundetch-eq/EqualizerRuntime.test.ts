import { RawDataAudioContext } from '@descript/web-audio-js'
import { describe, expect, test } from 'vitest'
import { EqualizerRuntime } from './EqualizerRuntime'
import { readSpec } from './spec'
import type { EqSpec } from './spec'

const SAMPLE_RATE = 48000
const BLOCK_SIZE = 128

function isolatedBand(index: number, patch: Partial<EqSpec[number]>): EqSpec {
  return readSpec(undefined).map((band, bandIndex) => ({
    ...band,
    bypass: true,
    ...(bandIndex === index ? { ...patch, bypass: false } : {}),
  }))
}

function createHarness(spec: EqSpec, frequency = 1000) {
  const audioContext = new RawDataAudioContext({ sampleRate: SAMPLE_RATE, blockSize: BLOCK_SIZE, numberOfChannels: 1 })
  const context = audioContext as unknown as BaseAudioContext
  const runtime = new EqualizerRuntime(context, spec)
  const oscillator = context.createOscillator()
  oscillator.frequency.value = frequency
  oscillator.connect(runtime.input)
  runtime.output.connect(context.destination)
  oscillator.start()
  void audioContext.resume()
  const output = new Float32Array(BLOCK_SIZE)
  return {
    runtime,
    renderDb(blocks = 150, settleBlocks = 75) {
      let energy = 0
      let frames = 0
      for (let block = 0; block < blocks; block++) {
        audioContext.process([output])
        if (block < settleBlocks) continue
        for (const sample of output) energy += sample * sample
        frames += output.length
      }
      // Measurement windows are whole 0.2s multiples for all test tones.
      return 20 * Math.log10(Math.sqrt((2 * energy) / frames))
    },
    dispose() {
      runtime.dispose()
      oscillator.stop()
      oscillator.disconnect()
    },
  }
}

function butterworthDb(type: 'highpass' | 'lowpass', slope: 12 | 24, frequency: number, cutoff: number): number {
  const ratio = Math.tan((Math.PI * frequency) / SAMPLE_RATE) / Math.tan((Math.PI * cutoff) / SAMPLE_RATE)
  const stopbandRatio = type === 'lowpass' ? ratio : 1 / ratio
  return -10 * Math.log10(1 + Math.pow(stopbandRatio, slope === 24 ? 8 : 4))
}

describe('EqualizerRuntime rendered filters', () => {
  test.each([
    ['highpass', 4, 12],
    ['highpass', 4, 24],
    ['lowpass', 5, 12],
    ['lowpass', 5, 24],
  ] as const)('%s slot %i at %idB uses Butterworth cutoff and attenuation', (type, index, slope) => {
    for (const frequency of [250, 500, 1000, 2000, 4000]) {
      const harness = createHarness(isolatedBand(index, { frequency: 1000, slope }), frequency)
      try {
        const expected = butterworthDb(type, slope, frequency, 1000)
        expect(harness.renderDb()).toBeCloseTo(expected, 2)
        const magnitudes = new Float32Array(1)
        const phases = new Float32Array(1)
        harness.runtime.getFrequencyResponse(
          harness.runtime.getState()[index],
          new Float32Array([frequency]),
          magnitudes,
          phases,
        )
        expect(20 * Math.log10(magnitudes[0])).toBeCloseTo(expected, 4)
        const ratio = Math.tan((Math.PI * frequency) / SAMPLE_RATE) / Math.tan((Math.PI * 1000) / SAMPLE_RATE)
        const sectionQs = slope === 24 ? [0.541196100146197, 1.306562964876377] : [Math.SQRT1_2]
        const phase = sectionQs.reduce(
          (sum, Q) => sum + (type === 'highpass' ? Math.PI : 0) - Math.atan2(ratio / Q, 1 - ratio * ratio),
          0,
        )
        expect(Math.atan2(Math.sin(phases[0] - phase), Math.cos(phases[0] - phase))).toBeCloseTo(0, 5)
      } finally {
        harness.dispose()
      }
    }
  })

  test('numeric gain and bypass edits change the audible response', () => {
    const harness = createHarness(isolatedBand(1, { type: 'peaking', frequency: 1000, gain: 6, Q: 2 }))
    try {
      expect(harness.renderDb()).toBeCloseTo(6, 3)
      harness.runtime.setBand(1, { bypass: true })
      expect(harness.renderDb()).toBeCloseTo(0, 3)
      const magnitudes = new Float32Array(3)
      const phases = new Float32Array(3)
      harness.runtime.getFrequencyResponse(
        harness.runtime.getState()[1],
        new Float32Array([100, 1000, 10000]),
        magnitudes,
        phases,
      )
      expect(Array.from(magnitudes)).toEqual([1, 1, 1])
      expect(Array.from(phases)).toEqual([0, 0, 0])
      harness.runtime.setBand(1, { bypass: false, gain: -9 })
      expect(harness.renderDb()).toBeCloseTo(-9, 3)
    } finally {
      harness.dispose()
    }
  })

  test.each(['lowshelf', 'highshelf'] as const)('exports an edited %s with its chosen shape', (type) => {
    const harness = createHarness(isolatedBand(1, { type: 'peaking', frequency: 1000, gain: 0 }))
    try {
      // Exports apply the edited state before rendering; live edits use native Web Audio.
      harness.runtime.setBand(1, { type, frequency: 4000, gain: 6 })
      expect(harness.renderDb()).toBeCloseTo(type === 'lowshelf' ? 6 : 0, 1)
    } finally {
      harness.dispose()
    }
  })

  test('Q edits change peak width without changing its center gain', () => {
    const harness = createHarness(isolatedBand(1, { type: 'peaking', frequency: 1000, gain: 12, Q: 0.3 }), 2000)
    try {
      const wide = harness.renderDb()
      harness.runtime.setBand(1, { Q: 10 })
      const narrow = harness.renderDb()
      expect(wide).toBeGreaterThan(9)
      expect(narrow).toBeLessThan(0.1)
      const magnitudes = new Float32Array(1)
      harness.runtime.getFrequencyResponse(
        harness.runtime.getState()[1],
        new Float32Array([1000]),
        magnitudes,
        new Float32Array(1),
      )
      expect(20 * Math.log10(magnitudes[0])).toBeCloseTo(12, 4)
    } finally {
      harness.dispose()
    }
  })

  test('plots the requested edit without sampling or retuning the audio-thread parameters', () => {
    const harness = createHarness(isolatedBand(1, { type: 'peaking', frequency: 1000, gain: 0 }))
    try {
      const edited = { ...harness.runtime.getState()[1], frequency: 2000, gain: 9 }
      const magnitudes = new Float32Array(1)
      harness.runtime.getFrequencyResponse(edited, new Float32Array([2000]), magnitudes, new Float32Array(1))
      expect(20 * Math.log10(magnitudes[0])).toBeCloseTo(9, 4)
      expect(harness.renderDb()).toBeCloseTo(0, 3)
    } finally {
      harness.dispose()
    }
  })
})

describe('EqualizerRuntime automation and lifetime', () => {
  test('type/bypass/state changes retain AudioParams and future scheduled gain after an immediate edit', () => {
    const harness = createHarness(isolatedBand(1, { type: 'peaking', frequency: 1000, gain: 0, Q: 1 }))
    try {
      const { runtime } = harness
      const parameters = runtime.parameters.map((band) => ({ ...band }))
      const gain = runtime.parameters[1].gain!
      gain.setValueAtTime(9, 0.25)
      runtime.setBand(1, { gain: 3, type: 'highshelf', bypass: true })
      expect(runtime.getState()[1].gain).toBe(3)
      const saved = runtime.getState()
      saved[1] = { ...saved[1], type: 'peaking', bypass: false, frequency: 7500, gain: -12, Q: 8 }
      runtime.setState(saved)
      for (let band = 0; band < parameters.length; band++) {
        for (const parameter of ['frequency', 'gain', 'Q'] as const) {
          expect(runtime.parameters[band][parameter]).toBe(parameters[band][parameter])
        }
      }
      expect(runtime.parameters[1].frequency!.value).toBe(1000)
      expect(runtime.parameters[1].Q!.value).toBe(1)
      expect(harness.renderDb(75, 0)).toBeCloseTo(3, 2)
      expect(harness.renderDb()).toBeCloseTo(9, 3)
      const snapshot = runtime.getState()
      expect(snapshot[1].gain).toBeCloseTo(9, 4)
      snapshot[1].type = 'lowshelf'
      expect(runtime.getState()[1].type).toBe('peaking')
    } finally {
      harness.dispose()
    }
  })

  test('pass slope and bypass edits preserve scheduled cutoff and expose frequency only', () => {
    const harness = createHarness(isolatedBand(4, { frequency: 400, slope: 12 }))
    try {
      const frequency = harness.runtime.parameters[4].frequency!
      expect(Object.keys(harness.runtime.parameters[4])).toEqual(['frequency'])
      expect(Object.keys(harness.runtime.parameters[5])).toEqual(['frequency'])
      frequency.setValueAtTime(1600, 0.25)
      harness.runtime.setBand(4, { slope: 24, bypass: true })
      const state = harness.runtime.getState()
      state[4] = { ...state[4], frequency: 7000, slope: 12, bypass: false }
      harness.runtime.setState(state)
      harness.runtime.setBand(4, { slope: 24 })
      expect(harness.runtime.parameters[4].frequency).toBe(frequency)
      expect(harness.renderDb(75, 0)).toBeCloseTo(butterworthDb('highpass', 24, 1000, 400), 1)
      expect(harness.renderDb()).toBeCloseTo(butterworthDb('highpass', 24, 1000, 1600), 2)
    } finally {
      harness.dispose()
    }
  })

  test('subscriptions unsubscribe and repeated disposal silences the actual graph', () => {
    const harness = createHarness(isolatedBand(1, { gain: 6, frequency: 1000 }))
    let changes = 0
    const unsubscribe = harness.runtime.subscribe(() => {
      changes++
    })
    try {
      harness.runtime.setBand(1, { gain: 3 })
      harness.runtime.setState(harness.runtime.getState())
      expect(changes).toBe(2)
      unsubscribe()
      harness.runtime.setBand(1, { gain: 0 })
      expect(changes).toBe(2)
      expect(harness.renderDb()).toBeCloseTo(0, 3)
      harness.runtime.dispose()
      harness.runtime.dispose()
      expect(harness.renderDb()).toBe(-Infinity)
    } finally {
      harness.dispose()
    }
  })
})
