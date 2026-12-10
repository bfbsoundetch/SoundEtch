/*!
 * Adapted from AudioJS Denoise's de-reverb (MIT):
 * https://github.com/audiojs/denoise/tree/main/packages/denoise-dereverb
 * Copyright (c) Dmitry Iv. See public/THIRD_PARTY_NOTICES.txt.
 */

// Late reverberation off a voice. AudioJS's dereverb fits the room over the whole take; an effect hears the take as
// it plays, so each whole-take fit and statistic here is a running one that forgets with a time constant of MEMORY:
// 1. Weighted prediction error, WPE (Nakatani et al., IEEE TASLP 18(7), 2010), in the recursive least-squares form
//    dereverb 0.2 ran (Yoshioka & Nakatani, IEEE TASLP 20(10), 2012; Caroselli et al., Interspeech 2017): in each STFT
//    bin the frames D … D+K−1 before frame t predict its late reverberation, which is subtracted. A frame goes through
//    the filter fitted on the frames before it.
// 2. What the prediction leaves is modelled in power (Lebart et al. 2001; Habets 2010): the power of the frames before,
//    weighed by the shape of the prediction's taps, scaled per octave band by the 10th percentile of a cell's power over
//    that weighed past, over 0.105 (where only a diffuse tail sounds, the ratio is exponential with mean 1).
// 3. A log-spectral-amplitude gain (Ephraim & Malah 1985), its a priori ratio decision-directed, floored at −14 dB,
//    takes that power off what the prediction left. No bin leaves louder than it came.
// Until the running statistics show a room, the input passes: upstream's dry, diffuse-tail, and pause checks run on
// them, a check must fail by a margin to stop processing it started, and processing fades in or out over RAMP as their
// verdict changes. Upstream's music check needs the whole take and is left out. Each channel is processed on its own,
// as upstream does.

const MAX_CHANNELS = 32

const ORDER = 0.11 // s of past that predict a frame
const Q = 0.1 // the scale's percentile
const C = -1 / Math.log(0.9) // a diffuse tail's mean over that percentile
const QDRY = 0.02 // the fastest-fall percentile
const DRY = -37.5 // dB; under it, a dry recording
const SPREAD = -9 // dB of the fastest fall under the scale's percentile past which there is no diffuse tail
const PAUSES = 0.5 // low-energy-frame share under which the recording has no pauses
const CAP = 2 // dB a band's scale may stand over the 0.5–4 kHz bands'
const GATE = 0.01 // cells whose past is under 1 % of the band's mean power carry no tail
const EDGES = [0, 250, 500, 1000, 2000, 4000] // octave bands, Hz
const MID_START = 2 // 0.5–4 kHz: bands MID_START … MID_END − 1
const MID_END = 5
const HISTOGRAM_LOW = -150 // the ratio's histogram, dB: −150 to +50 in 0.1 dB
const HISTOGRAM_STEP = 0.1
const HISTOGRAM_BINS = 2000
const LEVEL_LOW = -250 // the frames' level histogram, dB: −250 to +150 in 0.25 dB
const LEVEL_STEP = 0.25
const LEVEL_BINS = 1600
const GAIN_FLOOR = 0.2 // −14 dB
const DECISION_DIRECTED = 0.85 // a priori memory per REFERENCE_HOP, rescaled to the hop
const REFERENCE_HOP = 128 / 16000
const XI_FLOOR = 1e-3
const DELTA = 10 // the RLS inverse correlation starts at I / DELTA

const MEMORY = 10 // s: the time constant of the running fit and statistics
const WARMUP = 1 // s of frames whose cells entered the statistics before they may start processing
const HYSTERESIS_DB = 1 // dB past DRY or SPREAD, once processing, before those checks stop it
const HYSTERESIS_SHARE = 0.05 // the same under PAUSES
const RAMP = 0.5 // s to fade processing in or out

const ProcessorBase = globalThis.AudioWorkletProcessor ?? class {}

export class DereverbProcessor extends ProcessorBase {
  static get parameterDescriptors() {
    return [{ name: 'strength', defaultValue: 1, minValue: 0, maxValue: 4, automationRate: 'a-rate' }]
  }

  constructor(options = {}) {
    super(options)

    const processorOptions = options.processorOptions ?? {}
    const sampleRate = processorOptions.sampleRate ?? globalThis.sampleRate ?? 48000
    // The power of two nearest 40 ms, hop a quarter: the 110 ms of prediction stays within 9 to 14 frames.
    const frameSize = 2 ** Math.round(Math.log2(0.04 * sampleRate))
    const hop = frameSize >> 2
    const hopSeconds = hop / sampleRate
    const bins = (frameSize >> 1) + 1

    this.frameSize = frameSize
    this.hop = hop
    this.bins = bins
    // D: the first frame before t that shares no sample with it, so the prediction never reads the frame it predicts.
    this.delayFrames = Math.max(1, Math.round(frameSize / hop))
    this.taps = Math.max(1, Math.round(ORDER / hopSeconds))
    this.ringFrames = this.delayFrames + this.taps
    this.forgetting = Math.exp(-hopSeconds / MEMORY)
    this.decisionDirected = DECISION_DIRECTED ** (hopSeconds / REFERENCE_HOP)
    this.warmupFrames = WARMUP / hopSeconds
    this.rampStep = hopSeconds / RAMP
    /** Output lags input by this many samples: a frame is complete only once its last sample has arrived. */
    this.latencySamples = frameSize - 1

    // Periodic Hann for analysis and synthesis; at a quarter-frame hop their product overlaps to 1.5.
    this.window = Float64Array.from(
      { length: frameSize },
      (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / frameSize),
    )
    this.fft = createFft(frameSize >> 1)
    this.twiddleCos = Float64Array.from({ length: bins }, (_, k) => Math.cos((2 * Math.PI * k) / frameSize))
    this.twiddleSin = Float64Array.from({ length: bins }, (_, k) => Math.sin((2 * Math.PI * k) / frameSize))
    this.synthesisScale = 1 / ((frameSize >> 1) * 1.5)

    this.band = Int32Array.from({ length: bins }, (_, bin) =>
      EDGES.findLastIndex((edge) => edge <= (bin * sampleRate) / frameSize),
    )
    // Each bin's scale is interpolated over log frequency between the bands' centres (the lowest from 125 Hz up).
    const centres = EDGES.map((edge, band) =>
      Math.log2(Math.sqrt(Math.max(edge, 125) * (EDGES[band + 1] ?? sampleRate / 2))),
    )
    this.scaleBand = new Int32Array(bins)
    this.scaleFraction = new Float64Array(bins)
    for (let bin = 0; bin < bins; ++bin) {
      const position = Math.log2(Math.max((bin * sampleRate) / frameSize, 1))
      const band = centres.findLastIndex((centre) => centre <= position)
      this.scaleBand[bin] = Math.max(0, Math.min(band, EDGES.length - 2))
      this.scaleFraction[bin] =
        band < 0 ? 0 : band >= EDGES.length - 1 ? 1 : (position - centres[band]) / (centres[band + 1] - centres[band])
    }

    this.real = new Float64Array(frameSize >> 1)
    this.imaginary = new Float64Array(frameSize >> 1)
    this.outputReal = new Float64Array(bins)
    this.outputImaginary = new Float64Array(bins)
    this.pastReal = new Float64Array(this.taps)
    this.pastImaginary = new Float64Array(this.taps)
    this.gainReal = new Float64Array(this.taps)
    this.gainImaginary = new Float64Array(this.taps)
    this.pastSlots = new Int32Array(this.taps)
    this.framePower = new Float64Array(EDGES.length)
    this.frameCells = new Float64Array(EDGES.length)
    this.bandScale = new Float64Array(EDGES.length)
    this.bandFall = new Float64Array(EDGES.length)

    this.channels = []
  }

  process(inputs, outputs, parameters) {
    const input = inputs[0] ?? []
    const output = outputs[0] ?? []
    const frameCount = output[0]?.length ?? input[0]?.length ?? 0
    const channelCount = Math.min(MAX_CHANNELS, output.length)
    const mask = this.frameSize - 1

    for (let channel = 0; channel < channelCount; ++channel) {
      const state = (this.channels[channel] ??= this.createChannel())
      const source = input[channel]
      const destination = output[channel]
      for (let frame = 0; frame < frameCount; ++frame) {
        const sample = source?.[frame] ?? 0
        const position = state.position
        state.input[position] = sample
        if (sample != 0) {
          state.zeroRun = 0
        } else if (++state.zeroRun >= this.hop) {
          state.lastCutSample = state.samples
        }
        ++state.samples
        state.position = (position + 1) & mask
        if (--state.untilFrame == 0) {
          state.untilFrame = this.hop
          this.processFrame(state, parameterValue(parameters.strength, frame))
        }
        destination[frame] = state.overlap[state.position]
        state.overlap[state.position] = 0
      }
    }

    return true
  }

  createChannel() {
    const { frameSize, bins, taps, ringFrames } = this
    const inverseCorrelationReal = new Float64Array(bins * taps * taps)
    for (let bin = 0; bin < bins; ++bin) {
      for (let tap = 0; tap < taps; ++tap) inverseCorrelationReal[(bin * taps + tap) * taps + tap] = 1 / DELTA
    }
    return {
      input: new Float32Array(frameSize),
      overlap: new Float32Array(frameSize),
      position: 0,
      untilFrame: this.hop,
      samples: 0,
      // The silence before the stream counts as a cut to digital silence.
      zeroRun: frameSize,
      lastCutSample: -1,
      frame: 0,
      spectrumReal: new Float64Array(ringFrames * bins),
      spectrumImaginary: new Float64Array(ringFrames * bins),
      predictionReal: new Float64Array(bins * taps),
      predictionImaginary: new Float64Array(bins * taps),
      inverseCorrelationReal,
      inverseCorrelationImaginary: new Float64Array(bins * taps * taps),
      loudest: 0,
      // Â²(t−1)/λᵣ(t−1), the decision-directed memory.
      eta: new Float64Array(bins),
      scale: new Float64Array(bins),
      // Histograms of the ratio per band and of the frames' 0.5–4 kHz level. Counts are added with a weight that
      // grows by 1/forgetting each frame, which decays the older ones without touching them.
      histogram: new Float64Array(EDGES.length * HISTOGRAM_BINS),
      histogramTotal: new Float64Array(EDGES.length),
      levelCounts: new Float64Array(LEVEL_BINS),
      levelPowers: new Float64Array(LEVEL_BINS),
      histogramWeight: 1,
      bandPower: new Float64Array(EDGES.length),
      bandCells: new Float64Array(EDGES.length),
      loudestMid: 0,
      observedFrames: 0,
      room: false,
      engagement: 0,
    }
  }

  processFrame(state, strength) {
    const { frameSize, bins, taps, ringFrames, window, band } = this
    const half = frameSize >> 1
    const mask = frameSize - 1
    const real = this.real
    const imaginary = this.imaginary
    const twiddleCos = this.twiddleCos
    const twiddleSin = this.twiddleSin

    // Analysis: the frame of the last frameSize samples, as a half-size complex FFT of its even and odd samples.
    const input = state.input
    const oldest = state.position
    for (let n = 0; n < half; ++n) {
      const even = 2 * n
      real[n] = input[(oldest + even) & mask] * window[even]
      imaginary[n] = input[(oldest + even + 1) & mask] * window[even + 1]
    }
    transform(this.fft, real, imaginary, false)

    const spectrumReal = state.spectrumReal
    const spectrumImaginary = state.spectrumImaginary
    const current = (state.frame % ringFrames) * bins
    for (let bin = 0; bin < bins; ++bin) {
      const a = bin % half
      const b = (half - bin) % half
      const evenReal = (real[a] + real[b]) / 2
      const evenImaginary = (imaginary[a] - imaginary[b]) / 2
      const oddReal = (imaginary[a] + imaginary[b]) / 2
      const oddImaginary = (real[b] - real[a]) / 2
      spectrumReal[current + bin] = evenReal + twiddleCos[bin] * oddReal + twiddleSin[bin] * oddImaginary
      spectrumImaginary[current + bin] = evenImaginary + twiddleCos[bin] * oddImaginary - twiddleSin[bin] * oddReal
    }
    const pastSlots = this.pastSlots
    for (let tap = 0; tap < taps; ++tap) {
      const frame = state.frame - this.delayFrames - tap
      pastSlots[tap] = (((frame % ringFrames) + ringFrames) % ringFrames) * bins
    }

    for (let bin = 0; bin < bins; ++bin) {
      const power = spectrumReal[current + bin] ** 2 + spectrumImaginary[current + bin] ** 2
      if (power > state.loudest) state.loudest = power
    }
    // λ's floor, 100 dB under the loudest bin so far: a spectral null would otherwise weigh without bound.
    const floor = state.loudest * 1e-10 + 1e-30
    const frameStart = state.samples - frameSize
    const atCut = state.lastCutSample >= frameStart

    const pastReal = this.pastReal
    const pastImaginary = this.pastImaginary
    const gainReal = this.gainReal
    const gainImaginary = this.gainImaginary
    const predictionReal = state.predictionReal
    const predictionImaginary = state.predictionImaginary
    const correlationReal = state.inverseCorrelationReal
    const correlationImaginary = state.inverseCorrelationImaginary
    const outputReal = this.outputReal
    const outputImaginary = this.outputImaginary
    const scale = state.scale
    const eta = state.eta
    const histogram = state.histogram
    const histogramTotal = state.histogramTotal
    const histogramWeight = state.histogramWeight
    const framePower = this.framePower.fill(0)
    const frameCells = this.frameCells.fill(0)
    const forgetting = this.forgetting
    const decisionDirected = this.decisionDirected
    const beta = C * Math.max(0, strength)
    const engagement = state.engagement
    let contributed = false

    for (let bin = 0; bin < bins; ++bin) {
      const yReal = spectrumReal[current + bin]
      const yImaginary = spectrumImaginary[current + bin]
      const power = yReal * yReal + yImaginary * yImaginary
      const filter = bin * taps

      // d = y − gᴴȳ through the filter as it stands; Σₖ wₖ|ȳₖ|², wₖ = |gₖ|² / Σⱼ|gⱼ|², the late power's past.
      let errorReal = yReal
      let errorImaginary = yImaginary
      let pastEnergy = 0
      let weighedPast = 0
      let filterEnergy = 0
      for (let tap = 0; tap < taps; ++tap) {
        const xReal = (pastReal[tap] = spectrumReal[pastSlots[tap] + bin])
        const xImaginary = (pastImaginary[tap] = spectrumImaginary[pastSlots[tap] + bin])
        const gReal = predictionReal[filter + tap]
        const gImaginary = predictionImaginary[filter + tap]
        errorReal -= gReal * xReal + gImaginary * xImaginary
        errorImaginary -= gReal * xImaginary - gImaginary * xReal
        const xPower = xReal * xReal + xImaginary * xImaginary
        const gPower = gReal * gReal + gImaginary * gImaginary
        pastEnergy += xPower
        weighedPast += gPower * xPower
        filterEnergy += gPower
      }
      const past = filterEnergy > 0 ? weighedPast / filterEnergy : 0

      const bandIndex = band[bin]
      framePower[bandIndex] += power
      ++frameCells[bandIndex]
      const meanPower = state.bandCells[bandIndex] > 0 ? state.bandPower[bandIndex] / state.bandCells[bandIndex] : 0
      if (!atCut && power > floor && past > GATE * meanPower) {
        const k = Math.floor((10 * Math.log10(power / past) - HISTOGRAM_LOW) / HISTOGRAM_STEP)
        histogram[bandIndex * HISTOGRAM_BINS + Math.min(HISTOGRAM_BINS - 1, Math.max(0, k))] += histogramWeight
        histogramTotal[bandIndex] += histogramWeight
        contributed = true
      }

      // The late power λᵣ = β s Σₖ wₖ|ȳₖ|² off what the prediction left.
      const late = beta * scale[bin] * past
      const errorPower = errorReal * errorReal + errorImaginary * errorImaginary
      let gain = 1
      if (late > 0) {
        const posterior = errorPower / late
        const prior = Math.max(
          decisionDirected * eta[bin] + (1 - decisionDirected) * Math.max(posterior - 1, 0),
          XI_FLOOR,
        )
        const ratio = prior / (1 + prior)
        gain = Math.min(1, Math.max(GAIN_FLOOR, ratio * Math.exp(0.5 * exponentialIntegral(posterior * ratio))))
        eta[bin] = gain * gain * posterior
      }
      const errorMagnitude = Math.sqrt(errorPower)
      const processed = errorMagnitude > 0 ? Math.min(gain * errorMagnitude, Math.sqrt(power)) / errorMagnitude : 0
      outputReal[bin] = engagement * processed * errorReal + (1 - engagement) * yReal
      outputImaginary[bin] = engagement * processed * errorImaginary + (1 - engagement) * yImaginary

      // Frame t into the filter, weighed by 1/λ, λ = |y(t)|²: g ← g + k d*, P ← (P − k uᴴ)/α, u = Pȳ,
      // k = u / (αλ + ȳᴴu). A bin cut to digital silence holds no room: neither learn nor forget.
      if (power <= floor || pastEnergy <= floor * taps) continue
      const matrix = filter * taps
      let denominator = forgetting * power
      for (let row = 0; row < taps; ++row) {
        let sumReal = 0
        let sumImaginary = 0
        const offset = matrix + row * taps
        for (let column = 0; column < taps; ++column) {
          const pReal = correlationReal[offset + column]
          const pImaginary = correlationImaginary[offset + column]
          sumReal += pReal * pastReal[column] - pImaginary * pastImaginary[column]
          sumImaginary += pReal * pastImaginary[column] + pImaginary * pastReal[column]
        }
        gainReal[row] = sumReal
        gainImaginary[row] = sumImaginary
        denominator += pastReal[row] * sumReal + pastImaginary[row] * sumImaginary
      }
      const inverse = 1 / denominator
      const inverseForgetting = 1 / forgetting
      for (let row = 0; row < taps; ++row) {
        const uReal = gainReal[row]
        const uImaginary = gainImaginary[row]
        predictionReal[filter + row] += (uReal * errorReal + uImaginary * errorImaginary) * inverse
        predictionImaginary[filter + row] += (uImaginary * errorReal - uReal * errorImaginary) * inverse
        const offset = matrix + row * taps
        for (let column = row; column < taps; ++column) {
          const vReal = gainReal[column]
          const vImaginary = gainImaginary[column]
          const updatedReal =
            (correlationReal[offset + column] - (uReal * vReal + uImaginary * vImaginary) * inverse) * inverseForgetting
          const updatedImaginary =
            (correlationImaginary[offset + column] - (uImaginary * vReal - uReal * vImaginary) * inverse) *
            inverseForgetting
          correlationReal[offset + column] = updatedReal
          correlationImaginary[offset + column] = updatedImaginary
          correlationReal[matrix + column * taps + row] = updatedReal
          correlationImaginary[matrix + column * taps + row] = -updatedImaginary
        }
      }
    }

    this.updateStatistics(state, contributed)
    ++state.frame

    // Synthesis: the inverse of the analysis, windowed again and overlap-added.
    const outputRealValues = this.outputReal
    const outputImaginaryValues = this.outputImaginary
    for (let k = 0; k < half; ++k) {
      const aReal = outputRealValues[k]
      const aImaginary = outputImaginaryValues[k]
      const bReal = outputRealValues[half - k]
      const bImaginary = outputImaginaryValues[half - k]
      const evenReal = (aReal + bReal) / 2
      const evenImaginary = (aImaginary - bImaginary) / 2
      const differenceReal = (aReal - bReal) / 2
      const differenceImaginary = (aImaginary + bImaginary) / 2
      const oddReal = differenceReal * twiddleCos[k] - differenceImaginary * twiddleSin[k]
      const oddImaginary = differenceReal * twiddleSin[k] + differenceImaginary * twiddleCos[k]
      real[k] = evenReal - oddImaginary
      imaginary[k] = evenImaginary + oddReal
    }
    transform(this.fft, real, imaginary, true)
    const overlap = state.overlap
    const synthesisScale = this.synthesisScale
    for (let n = 0; n < half; ++n) {
      const even = 2 * n
      overlap[(oldest + even) & mask] += real[n] * window[even] * synthesisScale
      overlap[(oldest + even + 1) & mask] += imaginary[n] * window[even + 1] * synthesisScale
    }
  }

  updateStatistics(state, contributed) {
    const forgetting = this.forgetting
    const framePower = this.framePower
    const frameCells = this.frameCells
    const bandScale = this.bandScale
    const bandFall = this.bandFall

    let midPower = 0
    for (let bandIndex = 0; bandIndex < EDGES.length; ++bandIndex) {
      state.bandPower[bandIndex] = forgetting * state.bandPower[bandIndex] + framePower[bandIndex]
      state.bandCells[bandIndex] = forgetting * state.bandCells[bandIndex] + frameCells[bandIndex]
      if (bandIndex >= MID_START && bandIndex < MID_END) midPower += framePower[bandIndex]
    }

    // Scheirer & Slaney's low-energy-frame share: of the frames within 60 dB of the loudest, those under half their
    // mean power.
    if (midPower > state.loudestMid) state.loudestMid = midPower
    const levelCounts = state.levelCounts
    const levelPowers = state.levelPowers
    const level = levelBin(midPower)
    levelCounts[level] += state.histogramWeight
    levelPowers[level] += state.histogramWeight * midPower
    const sounding = levelBin(state.loudestMid * 1e-6)
    let soundingFrames = 0
    let soundingPower = 0
    for (let bin = sounding; bin < LEVEL_BINS; ++bin) {
      soundingFrames += levelCounts[bin]
      soundingPower += levelPowers[bin]
    }
    let quietFrames = 0
    for (let bin = sounding, end = levelBin((0.5 * soundingPower) / soundingFrames); bin < end; ++bin) {
      quietFrames += levelCounts[bin]
    }
    const quietShare = soundingFrames > 0 ? quietFrames / soundingFrames : 1
    state.observedFrames = forgetting * state.observedFrames + (contributed ? 1 : 0)

    state.histogramWeight /= forgetting
    if (state.histogramWeight > 1e100) {
      const renormalize = 1 / state.histogramWeight
      for (let index = 0; index < state.histogram.length; ++index) state.histogram[index] *= renormalize
      for (let bandIndex = 0; bandIndex < EDGES.length; ++bandIndex) state.histogramTotal[bandIndex] *= renormalize
      for (let bin = 0; bin < LEVEL_BINS; ++bin) {
        levelCounts[bin] *= renormalize
        levelPowers[bin] *= renormalize
      }
      state.histogramWeight = 1
    }
    // Weights since the last renormalization grow by 1/forgetting a frame: the current frame's weight is
    // histogramWeight × forgetting, and the counts' effective number is their total over it.
    for (let bandIndex = 0; bandIndex < EDGES.length; ++bandIndex) {
      bandScale[bandIndex] = 0
      bandFall[bandIndex] = 0
      const total = state.histogramTotal[bandIndex]
      if (total <= 20 * state.histogramWeight * forgetting) continue
      const offset = bandIndex * HISTOGRAM_BINS
      let cumulative = 0
      for (let k = 0; k < HISTOGRAM_BINS; ++k) {
        cumulative += state.histogram[offset + k]
        const value = 10 ** ((HISTOGRAM_LOW + (k + 0.5) * HISTOGRAM_STEP) / 10)
        if (bandFall[bandIndex] == 0 && cumulative >= QDRY * total) bandFall[bandIndex] = value
        if (cumulative >= Q * total) {
          bandScale[bandIndex] = value
          break
        }
      }
    }

    let logMid = 0
    let logFall = 0
    for (let bandIndex = MID_START; bandIndex < MID_END; ++bandIndex) {
      logMid += Math.log(Math.max(bandScale[bandIndex], 1e-30))
      logFall += Math.log(Math.max(bandFall[bandIndex], 1e-30))
    }
    const mid = Math.exp(logMid / (MID_END - MID_START))
    const fall = Math.exp(logFall / (MID_END - MID_START))
    // While processing, a check must fail by a margin to stop it, so a recording near a threshold does not flap.
    const margin = state.room ? 1 : 0
    state.room =
      state.observedFrames >= this.warmupFrames &&
      10 * Math.log10(fall) >= DRY - margin * HYSTERESIS_DB &&
      10 * Math.log10(fall / mid) >= SPREAD - margin * HYSTERESIS_DB &&
      quietShare >= PAUSES - margin * HYSTERESIS_SHARE
    state.engagement = state.room
      ? Math.min(1, state.engagement + this.rampStep)
      : Math.max(0, state.engagement - this.rampStep)

    const cap = mid * 10 ** (CAP / 10)
    for (let bandIndex = 0; bandIndex < EDGES.length; ++bandIndex) {
      bandScale[bandIndex] = Math.min(bandScale[bandIndex], cap)
    }
    const scale = state.scale
    for (let bin = 0; bin < this.bins; ++bin) {
      const bandIndex = this.scaleBand[bin]
      const low = bandScale[bandIndex]
      scale[bin] = low + (bandScale[bandIndex + 1] - low) * this.scaleFraction[bin]
    }
  }
}

function levelBin(power) {
  const bin = Math.floor((10 * Math.log10(power) - LEVEL_LOW) / LEVEL_STEP)
  return Math.min(LEVEL_BINS - 1, Math.max(0, bin))
}

function parameterValue(values, frame) {
  return values.length == 1 ? values[0] : values[frame]
}

// E1(v) for v > 0: Abramowitz & Stegun 5.1.53 (v < 1) and 5.1.56 (v ≥ 1).
function exponentialIntegral(v) {
  if (v <= 0) return 30
  if (v < 1) {
    return (
      ((((0.00107857 * v - 0.00976004) * v + 0.05519968) * v - 0.24991055) * v + 0.99999193) * v -
      0.57721566 -
      Math.log(v)
    )
  }
  return (
    ((Math.exp(-v) / v) * (0.2677737343 + v * (8.6347608925 + v * (18.059016973 + v * (8.5733287401 + v))))) /
    (3.9584969228 + v * (21.0996530827 + v * (25.6329561486 + v * (9.5733223454 + v))))
  )
}

// In-place radix-2 complex FFT tables for `size`, a power of two.
function createFft(size) {
  const bits = Math.log2(size)
  const reversed = new Uint32Array(size)
  for (let index = 0; index < size; ++index) {
    let value = 0
    for (let bit = 0; bit < bits; ++bit) value |= ((index >> bit) & 1) << (bits - 1 - bit)
    reversed[index] = value
  }
  return {
    reversed,
    cos: Float64Array.from({ length: size >> 1 }, (_, k) => Math.cos((2 * Math.PI * k) / size)),
    sin: Float64Array.from({ length: size >> 1 }, (_, k) => Math.sin((2 * Math.PI * k) / size)),
  }
}

// Unnormalized: the inverse returns size times the signal.
function transform({ reversed, cos, sin }, real, imaginary, inverse) {
  const size = real.length
  for (let index = 0; index < size; ++index) {
    const other = reversed[index]
    if (other > index) {
      const swapReal = real[index]
      real[index] = real[other]
      real[other] = swapReal
      const swapImaginary = imaginary[index]
      imaginary[index] = imaginary[other]
      imaginary[other] = swapImaginary
    }
  }
  const sign = inverse ? 1 : -1
  for (let length = 2; length <= size; length <<= 1) {
    const halfLength = length >> 1
    const step = size / length
    for (let start = 0; start < size; start += length) {
      for (let k = 0; k < halfLength; ++k) {
        const wReal = cos[k * step]
        const wImaginary = sign * sin[k * step]
        const a = start + k
        const b = a + halfLength
        const xReal = real[b] * wReal - imaginary[b] * wImaginary
        const xImaginary = real[b] * wImaginary + imaginary[b] * wReal
        real[b] = real[a] - xReal
        imaginary[b] = imaginary[a] - xImaginary
        real[a] += xReal
        imaginary[a] += xImaginary
      }
    }
  }
}

if (typeof globalThis.registerProcessor == 'function') {
  globalThis.registerProcessor('soundetch-dereverb', DereverbProcessor)
}
