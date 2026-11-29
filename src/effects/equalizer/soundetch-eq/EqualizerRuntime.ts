import { readSpec } from './spec'
import type { EqFilterSpec, EqParameter, EqSpec } from './spec'

interface BandSources {
  frequency: ConstantSourceNode
  gain?: ConstantSourceNode
  Q?: ConstantSourceNode
}

const BUTTERWORTH_24_Q = [0.541196100146197, 1.306562964876377] as const
// web-audio-js clamps pass-filter Q to at least this many dB. Using the same
// baseline in browsers lets the correction below cancel its poles exactly.
const PASS_BASE_Q_DB = 0.0001
const PASS_BASE_Q = Math.pow(10, PASS_BASE_Q_DB / 20)

export class EqualizerRuntime {
  readonly input: GainNode
  readonly output: GainNode
  readonly parameters: Array<Partial<Record<EqParameter, AudioParam>>>

  private spec: EqSpec
  private readonly sources: BandSources[]
  private readonly filters: BiquadFilterNode[][]
  private readonly probes: BiquadFilterNode[]
  private readonly subscribers = new Set<() => void>()
  private responseMagnitudes = new Float32Array(0)
  private responsePhases = new Float32Array(0)
  private disposed = false

  constructor(
    readonly audioContext: BaseAudioContext,
    spec: EqSpec,
  ) {
    this.spec = readSpec(spec)
    this.input = audioContext.createGain()
    this.output = audioContext.createGain()
    this.sources = this.spec.map((band, index) => {
      const frequency = audioContext.createConstantSource()
      frequency.offset.value = Math.min(band.frequency, audioContext.sampleRate / 2)
      frequency.start()
      const sources: BandSources = { frequency }
      if (index < 4) {
        sources.gain = audioContext.createConstantSource()
        sources.Q = audioContext.createConstantSource()
        sources.gain.offset.value = band.gain
        sources.Q.offset.value = band.Q
        sources.gain.start()
        sources.Q.start()
      }
      return sources
    })
    this.parameters = this.sources.map((sources) => {
      const parameters: Partial<Record<EqParameter, AudioParam>> = { frequency: sources.frequency.offset }
      if (sources.gain) parameters.gain = sources.gain.offset
      if (sources.Q) parameters.Q = sources.Q.offset
      return parameters
    })
    this.filters = this.spec.map((band, index) => {
      const filters = Array.from({ length: index < 4 ? 1 : 4 }, () => audioContext.createBiquadFilter())
      for (const filter of filters) {
        filter.frequency.value = 0
        this.sources[index].frequency.connect(filter.frequency)
        if (index < 4) {
          filter.gain.value = 0
          filter.Q.value = 0
          this.sources[index].gain?.connect(filter.gain)
          this.sources[index].Q?.connect(filter.Q)
        }
      }
      this.configureFilters(filters, band, index)
      return filters
    })
    this.probes = Array.from({ length: 4 }, () => audioContext.createBiquadFilter())
    this.route()
  }

  /** Replace structure only: parameter timelines belong to the automation host. */
  setState(spec: EqSpec): void {
    if (this.disposed) return
    const next = readSpec(spec)
    let reroute = false
    for (let index = 0; index < next.length; index++) {
      const before = this.spec[index]
      const after = next[index]
      if (before.type !== after.type || before.slope !== after.slope) {
        this.configureFilters(this.filters[index], after, index)
      }
      reroute ||= before.bypass !== after.bypass || before.slope !== after.slope
    }
    this.spec = next
    if (reroute) this.route()
    this.notify()
  }

  /** Apply a UI edit at the current time, without cancelling future automation. */
  setBand(index: number, patch: Partial<EqFilterSpec>): void {
    if (this.disposed) return
    if (!Number.isInteger(index) || index < 0 || index >= this.spec.length)
      throw new RangeError('Invalid equalizer band index')
    const next = this.spec.map((band, bandIndex) => (bandIndex === index ? { ...band, ...patch } : band))
    const normalized = readSpec(next)
    const before = this.spec[index]
    const after = normalized[index]
    after.frequency = Math.min(after.frequency, this.audioContext.sampleRate / 2)
    for (const parameter of ['frequency', 'gain', 'Q'] as const) {
      const audioParam = this.parameters[index][parameter]
      if (audioParam && patch[parameter] !== undefined) {
        // Offline AudioParam.value otherwise remains stale until rendering.
        // Neither operation cancels any future events on this parameter.
        audioParam.value = after[parameter]
        audioParam.setValueAtTime(after[parameter], this.audioContext.currentTime)
      }
    }
    this.spec = normalized
    if (before.type !== after.type || before.slope !== after.slope)
      this.configureFilters(this.filters[index], after, index)
    if (before.bypass !== after.bypass || before.slope !== after.slope) this.route()
    this.notify()
  }

  getState(): EqSpec {
    return this.spec.map((band, index) => ({
      ...band,
      frequency: this.parameters[index].frequency?.value ?? band.frequency,
      gain: this.parameters[index].gain?.value ?? band.gain,
      Q: this.parameters[index].Q?.value ?? band.Q,
    }))
  }

  subscribe(callback: () => void): () => void {
    if (!this.disposed) this.subscribers.add(callback)
    return () => this.subscribers.delete(callback)
  }

  getFrequencyResponse(
    index: number,
    frequencies: Float32Array<ArrayBuffer>,
    magnitudes: Float32Array<ArrayBuffer>,
    phases: Float32Array<ArrayBuffer>,
  ): void {
    const band = this.spec[index]
    if (!band) throw new RangeError('Invalid equalizer band index')
    if (magnitudes.length !== frequencies.length || phases.length !== frequencies.length) {
      throw new RangeError('Equalizer response arrays must have equal lengths')
    }
    if (band.bypass) {
      magnitudes.fill(1)
      phases.fill(0)
      return
    }
    const frequency = Math.min(
      this.audioContext.sampleRate / 2,
      Math.max(0, this.parameters[index].frequency?.value ?? band.frequency),
    )
    if (index < 4) {
      const probe = this.probes[0]
      probe.type = band.type
      probe.frequency.value = frequency
      probe.gain.value = this.parameters[index].gain?.value ?? band.gain
      probe.Q.value = this.parameters[index].Q?.value ?? band.Q
      probe.getFrequencyResponse(frequencies, magnitudes, phases)
      return
    }
    this.configureFilters(this.probes, band, index)
    const count = band.slope === 24 ? 4 : 2
    if (this.responseMagnitudes.length !== frequencies.length) {
      this.responseMagnitudes = new Float32Array(frequencies.length)
      this.responsePhases = new Float32Array(frequencies.length)
    }
    for (let section = 0; section < count; section++) {
      const probe = this.probes[section]
      probe.frequency.value = frequency
      if (section === 0) {
        probe.getFrequencyResponse(frequencies, magnitudes, phases)
      } else {
        probe.getFrequencyResponse(frequencies, this.responseMagnitudes, this.responsePhases)
        for (let bin = 0; bin < frequencies.length; bin++) {
          magnitudes[bin] *= this.responseMagnitudes[bin]
          phases[bin] += this.responsePhases[bin]
        }
      }
    }
    for (let bin = 0; bin < phases.length; bin++) {
      // Return the principal phase, like a single native Biquad's response.
      phases[bin] = Math.atan2(Math.sin(phases[bin]), Math.cos(phases[bin]))
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.subscribers.clear()
    this.input.disconnect()
    this.output.disconnect()
    for (const filters of this.filters) for (const filter of filters) filter.disconnect()
    for (const probe of this.probes) probe.disconnect()
    for (const sources of this.sources) {
      for (const source of [sources.frequency, sources.gain, sources.Q]) {
        if (!source) continue
        source.disconnect()
        source.stop()
      }
    }
  }

  private configureFilters(filters: BiquadFilterNode[], band: EqFilterSpec, index: number): void {
    if (index < 4) {
      filters[0].type = band.type
      return
    }
    for (let section = 0; section < 2; section++) {
      const targetQ = band.slope === 24 ? BUTTERWORTH_24_Q[section] : Math.SQRT1_2
      const pass = filters[section * 2]
      const correction = filters[section * 2 + 1]
      pass.type = band.type
      pass.Q.value = PASS_BASE_Q_DB
      pass.gain.value = 0
      // The pass has baseline Q, while this peak's numerator has those same
      // poles and its denominator has targetQ. Their product is precisely a
      // Butterworth pass, including on web-audio-js's nonnegative-dB pass Q.
      correction.type = 'peaking'
      correction.Q.value = Math.sqrt(PASS_BASE_Q * targetQ)
      correction.gain.value = 20 * Math.log10(targetQ / PASS_BASE_Q)
    }
  }

  private route(): void {
    this.input.disconnect()
    for (const filters of this.filters) for (const filter of filters) filter.disconnect()
    let previous: AudioNode = this.input
    for (let index = 0; index < this.spec.length; index++) {
      const band = this.spec[index]
      if (band.bypass) continue
      const count = index < 4 ? 1 : band.slope === 24 ? 4 : 2
      for (let section = 0; section < count; section++) {
        const filter = this.filters[index][section]
        previous.connect(filter)
        previous = filter
      }
    }
    previous.connect(this.output)
  }

  private notify(): void {
    for (const callback of this.subscribers) callback()
  }
}
