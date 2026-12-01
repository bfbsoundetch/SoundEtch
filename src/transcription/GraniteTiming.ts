import type { TranscribedRange } from '../project/Transcription'
import {
  GRANITE_SAMPLE_RATE,
  SILERO_VAD_FRAME_SAMPLES,
  type SelectedSourceSampleRange,
  type GraniteSpeechSegment,
  type GraniteTokenSpan,
} from './GraniteCtc'

export const GRANITE_TIMING_FRAME_SECONDS = 0.08

export interface CtcBoundaryQuantiles {
  readonly low: number
  readonly median: number
  readonly high: number
}

export interface CtcTokenBoundary {
  readonly start: CtcBoundaryQuantiles
  readonly end: CtcBoundaryQuantiles
}

export interface RawGraniteWord {
  readonly text: string
  readonly startFrame: number
  readonly endFrame: number
  readonly firstToken: number
  readonly lastToken: number
}

export interface TimedGraniteWord {
  readonly text: string
  readonly start: number
  readonly end: number
}

/**
 * Letters, digits, and apostrophes in a word: the length proxy for its expected duration. A digit
 * stands for at least one spoken letter, and each Japanese or Chinese character counts as one letter.
 */
function wordLetters(text: string): number {
  return text.match(/[\p{L}\p{M}\p{N}'’]/gu)?.length ?? 0
}

function logAdd(first: number, second: number): number {
  if (first === -Infinity) {
    return second
  }
  if (second === -Infinity) {
    return first
  }
  const high = Math.max(first, second)
  return high + Math.log1p(Math.exp(Math.min(first, second) - high))
}

function quantiles(probabilities: Float64Array): CtcBoundaryQuantiles | null {
  let total = 0
  for (const probability of probabilities) {
    total += probability
  }
  if (!(total > 0) || !Number.isFinite(total)) {
    return null
  }

  const values = new Array<number>(3)
  const thresholds = [0.05, 0.5, 0.95]
  let cumulative = 0
  let thresholdIndex = 0
  for (let frame = 0; frame < probabilities.length && thresholdIndex < thresholds.length; ++frame) {
    cumulative += probabilities[frame]
    while (thresholdIndex < thresholds.length && cumulative >= thresholds[thresholdIndex] * total) {
      values[thresholdIndex] = frame
      ++thresholdIndex
    }
  }
  if (thresholdIndex !== thresholds.length) {
    return null
  }
  return { low: values[0], median: values[1], high: values[2] }
}

/**
 * Computes transcript-conditioned CTC entry and exclusive-exit boundaries.
 * Column zero is blank; column i + 1 belongs to transcript token occurrence i.
 */
export function ctcTokenPosteriors(
  scores: Float32Array,
  frameCount: number,
  tokenIds: readonly number[],
): CtcTokenBoundary[] | null {
  const tokenCount = tokenIds.length
  if (tokenCount === 0) {
    return []
  }
  const columns = tokenCount + 1
  if (scores.length !== frameCount * columns) {
    throw new Error('Invalid compact CTC score shape.')
  }

  let minimumFrames = tokenCount
  for (let index = 1; index < tokenCount; ++index) {
    if (tokenIds[index] === tokenIds[index - 1]) {
      ++minimumFrames
    }
  }
  if (frameCount < minimumFrames) {
    return null
  }

  const stateCount = tokenCount * 2 + 1
  const canSkip = new Uint8Array(stateCount)
  const columnAt = new Int32Array(stateCount)
  for (let index = 0; index < tokenCount; ++index) {
    const state = index * 2 + 1
    columnAt[state] = index + 1
    canSkip[state] = index > 0 && tokenIds[index] !== tokenIds[index - 1] ? 1 : 0
  }

  // Common per-frame score offsets cancel in P(path | audio, transcript).
  const offsets = new Float64Array(frameCount)
  for (let frame = 0; frame < frameCount; ++frame) {
    let peak = -Infinity
    for (let column = 0; column < columns; ++column) {
      const score = scores[frame * columns + column]
      if (!Number.isFinite(score)) {
        throw new Error('Non-finite CTC emission score.')
      }
      peak = Math.max(peak, score)
    }
    offsets[frame] = peak
  }
  const emission = (frame: number, state: number): number => scores[frame * columns + columnAt[state]] - offsets[frame]

  const alpha = new Float64Array(frameCount * stateCount).fill(-Infinity)
  const beta = new Float64Array(frameCount * stateCount).fill(-Infinity)
  alpha[0] = emission(0, 0)
  alpha[1] = emission(0, 1)
  for (let frame = 1; frame < frameCount; ++frame) {
    const row = frame * stateCount
    const previous = row - stateCount
    for (let state = 0; state < stateCount; ++state) {
      let sum = alpha[previous + state]
      if (state > 0) {
        sum = logAdd(sum, alpha[previous + state - 1])
      }
      if (canSkip[state] !== 0) {
        sum = logAdd(sum, alpha[previous + state - 2])
      }
      alpha[row + state] = sum + emission(frame, state)
    }
  }

  const last = (frameCount - 1) * stateCount
  const normalizer = logAdd(alpha[last + stateCount - 1], alpha[last + stateCount - 2])
  if (!Number.isFinite(normalizer)) {
    return null
  }
  beta[last + stateCount - 1] = 0
  beta[last + stateCount - 2] = 0
  for (let frame = frameCount - 2; frame >= 0; --frame) {
    const row = frame * stateCount
    const next = row + stateCount
    for (let state = 0; state < stateCount; ++state) {
      let sum = emission(frame + 1, state) + beta[next + state]
      if (state + 1 < stateCount) {
        sum = logAdd(sum, emission(frame + 1, state + 1) + beta[next + state + 1])
      }
      if (state + 2 < stateCount && canSkip[state + 2] !== 0) {
        sum = logAdd(sum, emission(frame + 1, state + 2) + beta[next + state + 2])
      }
      beta[row + state] = sum
    }
  }

  const entry = new Float64Array(frameCount)
  const exit = new Float64Array(frameCount)
  const boundaries = new Array<CtcTokenBoundary>()
  for (let index = 0; index < tokenCount; ++index) {
    const state = index * 2 + 1
    for (let frame = 0; frame < frameCount; ++frame) {
      const row = frame * stateCount
      let incoming = frame > 0 ? alpha[row - stateCount + state - 1] : index > 0 ? -Infinity : 0
      if (frame > 0 && canSkip[state] !== 0) {
        incoming = logAdd(incoming, alpha[row - stateCount + state - 2])
      }
      entry[frame] = Math.exp(incoming + emission(frame, state) + beta[row + state] - normalizer)

      let outgoing: number
      if (frame === frameCount - 1) {
        outgoing = index === tokenCount - 1 ? 0 : -Infinity
      } else {
        outgoing = emission(frame + 1, state + 1) + beta[row + stateCount + state + 1]
        if (state + 2 < stateCount && canSkip[state + 2] !== 0) {
          outgoing = logAdd(outgoing, emission(frame + 1, state + 2) + beta[row + stateCount + state + 2])
        }
      }
      exit[frame] = Math.exp(alpha[row + state] + outgoing - normalizer)
    }

    const start = quantiles(entry)
    const end = quantiles(exit)
    if (!start || !end) {
      return null
    }
    boundaries.push({
      start,
      end: { low: end.low + 1, median: end.median + 1, high: end.high + 1 },
    })
  }
  return boundaries
}

/**
 * Share of the text-token distribution that a long word's prefix pieces need to
 * show the word has begun. On TIMIT, 10% moved more late starts onto their
 * words than 40% did without making more starts early.
 */
const PREFIX_ONSET_SHARE = 0.1
/**
 * Prefix evidence must lead the word's spike by this many 80 ms frames to move
 * its start; one frame ahead is within the spike's own timing error.
 */
const MIN_PREFIX_ONSET_LEAD_FRAMES = 2
/** The previous word still occupies the frame after its spike. */
const MIN_PREFIX_ONSET_FRAMES_AFTER_PREVIOUS_SPIKE = 2
/**
 * Shorter words sit close to their spike, and their prefix pieces ("▁o", "▁a")
 * are too common to mark them.
 */
const MIN_PREFIX_ONSET_LETTERS = 6

/**
 * Granite emits a word once it has heard enough to identify it, so a long
 * single-token word can spike several frames after it begins: "legislation"
 * spikes on "-lation". The text-token distribution shows the word
 * earlier, as its word-initial prefix pieces ("▁legisl"; "▁ag" for
 * "agriculture") take over from the previous word's. For each word of at
 * least six letters, returns the first frame, from the second frame after the
 * previous word's spike, where its prefix pieces hold at least 10% of the
 * text-token distribution and more than the previous word's pieces, if that
 * frame leads its spike by at least two frames. Pieces that spell a prefix of
 * both words ("▁i" for "i issued") count for neither.
 *
 * `vocabularyLogProbs` holds log P(token | text token) for `vocabularySize`
 * token ids per 80 ms frame, for the segment's real frames only. Blank and
 * task-token columns are not probabilities.
 */
export function graniteWordOnsetFrames(
  words: readonly RawGraniteWord[],
  tokenSpans: readonly GraniteTokenSpan[],
  vocabularyLogProbs: Float32Array,
  vocabularySize: number,
  prefixTokenIds: (text: string) => readonly number[],
): Array<number | undefined> {
  const prefixIds = words.map((word) => prefixTokenIds(word.text))
  const showsWord = (frame: number, ownIds: readonly number[], otherIds: readonly number[]): boolean => {
    const row = frame * vocabularySize
    let own = 0
    for (const id of ownIds) {
      own += Math.exp(vocabularyLogProbs[row + id])
    }
    let other = 0
    for (const id of otherIds) {
      other += Math.exp(vocabularyLogProbs[row + id])
    }
    return own >= PREFIX_ONSET_SHARE && own > other
  }
  return words.map((word, index) => {
    if (wordLetters(word.text) < MIN_PREFIX_ONSET_LETTERS) {
      return undefined
    }
    const previousIds = index > 0 ? prefixIds[index - 1] : []
    const ownIds = prefixIds[index].filter((id) => !previousIds.includes(id))
    const otherIds = previousIds.filter((id) => !prefixIds[index].includes(id))
    const firstFrame =
      index > 0 ? tokenSpans[words[index - 1].firstToken].startFrame + MIN_PREFIX_ONSET_FRAMES_AFTER_PREVIOUS_SPIKE : 0
    for (
      let frame = firstFrame;
      frame <= tokenSpans[word.firstToken].startFrame - MIN_PREFIX_ONSET_LEAD_FRAMES;
      ++frame
    ) {
      if (showsWord(frame, ownIds, otherIds)) {
        return frame
      }
    }
    return undefined
  })
}

/**
 * Granite's spike, and so its posterior start, leads a short word and lags a
 * long one: Granite predicts a short word from the audio after it but needs
 * much of a long word to identify it. On TIMIT the CTC start fell about 55 ms
 * before two-letter words and 50 ms after words of ten or more letters, so
 * starts move by 65 ms minus 11 ms per letter.
 */
const CTC_START_SHIFT_SECONDS = 0.065
const CTC_START_SHIFT_SECONDS_PER_LETTER = 0.011
/** The length correction stays within one 80 ms frame either way. */
const MAX_CTC_START_SHIFT_SECONDS = 0.08

function ctcStartShiftSeconds(text: string): number {
  const shift = CTC_START_SHIFT_SECONDS - CTC_START_SHIFT_SECONDS_PER_LETTER * Math.max(1, wordLetters(text))
  return Math.max(-MAX_CTC_START_SHIFT_SECONDS, Math.min(MAX_CTC_START_SHIFT_SECONDS, shift))
}

/**
 * The multilingual model emits each token one 80 ms frame later than the English-only model these
 * constants were measured with: on the same Fireside Chat audio, 66% of its word spikes sit exactly
 * one frame later, and its median posterior start and end are one frame later. Without this
 * correction, LibriSpeech word starts and ends landed about 70 ms late against forced alignment.
 */
const EMISSION_DELAY_FRAMES = 1

/** Segment seconds at the start of 80 ms output frame `frame`, corrected for the emission delay. */
function frameSeconds(frame: number): number {
  return (frame - EMISSION_DELAY_FRAMES) * GRANITE_TIMING_FRAME_SECONDS
}

/**
 * Word extents in segment seconds from CTC posterior medians, or the frame
 * path without posteriors, with starts corrected for word length. A word with
 * prefix evidence from `graniteWordOnsetFrames` starts at the middle of that
 * frame when earlier.
 */
export function timeGraniteWords(
  words: readonly RawGraniteWord[],
  posteriors: readonly CtcTokenBoundary[] | null,
  onsetFrames: readonly (number | undefined)[],
  durationSeconds: number,
): TimedGraniteWord[] {
  return words.map((word, index) => {
    const posteriorStart = posteriors?.[word.firstToken]?.start.median
    const posteriorEnd = posteriors?.[word.lastToken]?.end.median
    const onsetFrame = onsetFrames[index]
    const spikeStart = frameSeconds(posteriorStart ?? word.startFrame) + ctcStartShiftSeconds(word.text)
    const onsetStart = onsetFrame === undefined ? Infinity : frameSeconds(onsetFrame + 0.5)
    const start = Math.max(0, Math.min(durationSeconds, spikeStart, onsetStart))
    const end = Math.max(start + 0.02, Math.min(durationSeconds, frameSeconds(posteriorEnd ?? word.endFrame)))
    return { text: word.text, start, end }
  })
}

/** Fraction of the loudest nearby frame's amplitude that counts as speech for word extents. */
const ACTIVITY_RATIO = 0.1
/** Seconds on each side of a word's spike searched for its loudest nearby frame. */
const ACTIVITY_PEAK_WINDOW_SECONDS = 0.5
/** A start moves to resumed speech only within this distance of its CTC spike. */
const ONSET_SEARCH_SECONDS = 0.4
/** Shorter quiet stretches after a spike are the word's own weak onset, not a pause. */
const ONSET_MIN_SHIFT_SECONDS = 0.12
/** Kept before resumed speech for a quiet initial consonant such as /f/. */
const WEAK_ONSET_SECONDS = 0.064
/** Quiet frames an end bridges once the word has its expected length (stop closures). */
const SHORT_DIP_FRAMES = 3
/** Quiet frames an end bridges while the word is shorter than expected (the /st/ of "states"). */
const LONG_DIP_FRAMES = 6
const EXPECTED_SECONDS_PER_LETTER = 0.045
const MAX_SECONDS_PER_LETTER = 0.12
const MIN_LONGEST_WORD_SECONDS = 0.4
/**
 * Word ends also follow sound at least 12 dB above the local noise floor:
 * word-final /s/, /z/, stop releases, and nasals often sit 20–40 dB below the
 * vowel peak, under the 10% activity threshold.
 */
const END_TAIL_NOISE_FLOOR_RATIO = 10 ** (12 / 20)
/** The end tail threshold stays within 45 dB of the nearby peak, so digital silence has a floor too. */
const END_TAIL_MIN_PEAK_RATIO = 10 ** (-45 / 20)
/** The noise floor is this quantile of frame energies within the window around the segment. */
const NOISE_FLOOR_QUANTILE = 0.1
const NOISE_FLOOR_WINDOW_SECONDS = 10
const MIN_WORD_SECONDS = 0.02
/**
 * A segment's first word follows silence, so when its start lands inside speech, it moves back to
 * where that speech run begins, at most this far. The multilingual model's spike for a word after
 * silence lags its onset: on LibriSpeech this cut first-word starts more than 100 ms off from 18% to 5%.
 */
const LEADING_ONSET_BACKTRACK_SECONDS = 0.2

/**
 * A spike that sits in a pause starts its word where speech resumes, keeping
 * room for a quiet initial consonant. At a segment start, where Silero is not
 * lagging behind earlier speech, VAD-supported quiet onset frames are kept too.
 */
function speechOnsetStart(
  anchor: TimedGraniteWord,
  searchEndSeconds: number,
  active: (frame: number) => boolean,
  speechMask: Uint8Array,
  frameSeconds: number,
  keepVadOnset: boolean,
): number {
  const anchorFrame = Math.floor(anchor.start / frameSeconds)
  const searchEndFrame = Math.ceil(searchEndSeconds / frameSeconds)
  for (let frame = anchorFrame; frame < searchEndFrame; ++frame) {
    if (!active(frame) || !active(frame + 1)) {
      continue
    }
    if (frame * frameSeconds - anchor.start <= ONSET_MIN_SHIFT_SECONDS) {
      return anchor.start
    }
    let onset = frame
    if (keepVadOnset) {
      let unsupportedFrames = 0
      for (let earlier = frame - 1; earlier >= anchorFrame; --earlier) {
        if ((speechMask[earlier] & 1) !== 0) {
          onset = earlier
          unsupportedFrames = 0
        } else if (++unsupportedFrames >= 2) {
          break
        }
      }
    }
    return Math.max(anchor.start, onset * frameSeconds - WEAK_ONSET_SECONDS)
  }
  return anchor.start
}

/**
 * Word extents for one Granite segment. Granite emits one sharp CTC spike per
 * word, usually near its onset, so a word starts at its spike (or where speech
 * resumes after a spike that sits in a pause) and ends where its sound stops:
 * speech activity, or sound at least 12 dB above the local noise floor (quiet
 * word-final consonants). Ends bridge quiet stretches up to 96 ms (stop
 * closures), or up to 192 ms while the word is shorter than its letters
 * suggest (quiet fricatives), and never pass the next word's start, a
 * letter-based length cap, or the segment.
 *
 * A first word whose start lands inside speech starts where that speech run
 * begins, when the run begins within 200 ms before it.
 */
export function refineGraniteWords(
  words: readonly TimedGraniteWord[],
  speechMask: Uint8Array,
  frameEnergies: Float32Array,
  frameSeconds: number,
  segmentStartSeconds: number,
  segmentEndSeconds: number,
): TimedGraniteWord[] {
  // Frames straddling the segment start belong partly to the previous segment.
  const segmentFirstFrame = Math.ceil(segmentStartSeconds / frameSeconds)
  const segmentLastFrame = Math.min(
    speechMask.length,
    frameEnergies.length,
    Math.ceil(segmentEndSeconds / frameSeconds),
  )
  const floorMargin = Math.round(NOISE_FLOOR_WINDOW_SECONDS / frameSeconds)
  const nearbyEnergies = frameEnergies
    .slice(Math.max(0, segmentFirstFrame - floorMargin), Math.min(frameEnergies.length, segmentLastFrame + floorMargin))
    .sort()
  const noiseFloor =
    nearbyEnergies.length > 0 ? nearbyEnergies[Math.floor(nearbyEnergies.length * NOISE_FLOOR_QUANTILE)] : 0
  /** Speech activity near `seconds`; `endTail` also accepts quiet sound well above the noise floor. */
  const activityAround = (seconds: number, endTail = false): ((frame: number) => boolean) => {
    const from = Math.max(segmentFirstFrame, Math.floor((seconds - ACTIVITY_PEAK_WINDOW_SECONDS) / frameSeconds))
    const to = Math.min(segmentLastFrame, Math.ceil((seconds + ACTIVITY_PEAK_WINDOW_SECONDS) / frameSeconds))
    let peak = 0
    for (let frame = from; frame < to; ++frame) {
      peak = Math.max(peak, frameEnergies[frame])
    }
    const activityThreshold = Math.max(1e-5, peak * ACTIVITY_RATIO)
    const threshold = endTail
      ? Math.min(
          activityThreshold,
          Math.max(1e-5, noiseFloor * END_TAIL_NOISE_FLOOR_RATIO, peak * END_TAIL_MIN_PEAK_RATIO),
        )
      : activityThreshold
    return (frame) =>
      frame >= segmentFirstFrame &&
      frame < segmentLastFrame &&
      speechMask[frame] !== 0 &&
      frameEnergies[frame] >= threshold
  }

  const starts = new Array<number>(words.length)
  words.forEach((anchor, index) => {
    const nextAnchorStart = words[index + 1]?.start ?? segmentEndSeconds
    const searchEnd = Math.min(nextAnchorStart, Math.max(anchor.end, anchor.start + ONSET_SEARCH_SECONDS))
    let start = speechOnsetStart(anchor, searchEnd, activityAround(anchor.start), speechMask, frameSeconds, index === 0)
    if (index === 0) {
      const active = activityAround(anchor.start)
      const startFrame = Math.floor(start / frameSeconds)
      const limit = Math.max(segmentFirstFrame, Math.floor((start - LEADING_ONSET_BACKTRACK_SECONDS) / frameSeconds))
      let frame = startFrame
      while (frame > limit && active(frame) && active(frame - 1)) {
        --frame
      }
      if (frame < startFrame && !active(frame - 1)) {
        start = frame * frameSeconds
      }
    }
    starts[index] =
      index > 0 ? Math.max(start, starts[index - 1] + MIN_WORD_SECONDS) : Math.max(start, segmentStartSeconds)
  })

  return words.map((anchor, index) => {
    const start = starts[index]
    const nextStart = index + 1 < words.length ? starts[index + 1] : segmentEndSeconds
    const active = activityAround(anchor.start, true)
    const letters = Math.max(1, wordLetters(anchor.text))
    const expectedSeconds = EXPECTED_SECONDS_PER_LETTER * letters
    const latestEnd = Math.min(
      nextStart,
      segmentEndSeconds,
      start + Math.max(MIN_LONGEST_WORD_SECONDS, MAX_SECONDS_PER_LETTER * letters),
    )
    let end = Math.min(nextStart, Math.max(start + MIN_WORD_SECONDS, anchor.end))
    let quietFrames = 0
    const nextFrame = Math.ceil(nextStart / frameSeconds)
    for (let frame = Math.floor(Math.max(start, end - frameSeconds) / frameSeconds); frame < nextFrame; ++frame) {
      if (active(frame)) {
        quietFrames = 0
        end = Math.max(end, Math.min((frame + 1) * frameSeconds, latestEnd))
      } else if (++quietFrames > (end - start < expectedSeconds ? LONG_DIP_FRAMES : SHORT_DIP_FRAMES)) {
        break
      }
    }
    return { text: anchor.text, start, end: Math.min(end, segmentEndSeconds) }
  })
}

export function computeFrameEnergies(audio: Float32Array, frameSamples: number): Float32Array {
  if (!Number.isInteger(frameSamples) || frameSamples <= 0) {
    throw new Error('Energy frame size must be a positive integer.')
  }
  const energies = new Float32Array(Math.ceil(audio.length / frameSamples))
  for (let frame = 0; frame < energies.length; ++frame) {
    const start = frame * frameSamples
    const end = Math.min(audio.length, start + frameSamples)
    let sum = 0
    for (let sample = start; sample < end; ++sample) {
      sum += audio[sample] * audio[sample]
    }
    energies[frame] = Math.sqrt(sum / (end - start))
  }
  return energies
}

/** Frame energy that counts as sound: a tenth of the loudest frame's amplitude, and at least 0.003. */
function soundEnergyThreshold(energies: Float32Array): number {
  let peakFrameEnergy = 0
  for (const energy of energies) {
    peakFrameEnergy = Math.max(peakFrameEnergy, energy)
  }
  return Math.max(0.003, peakFrameEnergy * 0.1)
}

export function buildSpeechSupportMask(
  probabilities: Float32Array,
  segments: readonly { startSample: number; endSample: number }[],
  energies: Float32Array,
  negativeThreshold: number,
): Uint8Array {
  if (probabilities.length !== energies.length) {
    throw new Error('Silero probabilities and energy frames must have equal lengths.')
  }
  const energyThreshold = soundEnergyThreshold(energies)
  const mask = new Uint8Array(energies.length)
  for (const segment of segments) {
    const firstFrame = Math.max(0, Math.floor(segment.startSample / SILERO_VAD_FRAME_SAMPLES))
    const lastFrame = Math.min(mask.length, Math.ceil(segment.endSample / SILERO_VAD_FRAME_SAMPLES))
    for (let frame = firstFrame; frame < lastFrame; ++frame) {
      const vadSupported = probabilities[frame] >= negativeThreshold * 0.25
      const energySupported = energies[frame] >= energyThreshold
      mask[frame] = (vadSupported ? 1 : 0) | (energySupported ? 2 : 0)
    }
  }
  return mask
}

/**
 * Marks frames where Silero is below its speech-end threshold and the energy
 * is below the speech mask's sound threshold, over the whole interval. Energy
 * alone would call quiet speech silence; Silero alone would call loud
 * non-speech silence.
 */
export function buildSilenceMask(
  probabilities: Float32Array,
  energies: Float32Array,
  negativeThreshold: number,
): Uint8Array {
  if (probabilities.length !== energies.length) {
    throw new Error('Silero probabilities and energy frames must have equal lengths.')
  }
  const energyThreshold = soundEnergyThreshold(energies)
  return Uint8Array.from(probabilities, (probability, frame) =>
    probability < negativeThreshold && energies[frame] < energyThreshold ? 1 : 0,
  )
}

/**
 * Unpadded onset, in clip source samples, of the VAD speech region that owns a
 * range. Ranges in padding belong to the nearest speech region, not the
 * previous paragraph merely because their timing precedes Silero's detected
 * onset.
 */
export function speechRegionStartSample(
  startSample: number,
  endSample: number,
  projectSampleRate: number,
  selectedRange: SelectedSourceSampleRange,
  speechRegions: readonly GraniteSpeechSegment[],
): number | undefined {
  if (speechRegions.length === 0) {
    return undefined
  }
  const sampleRatio = projectSampleRate / GRANITE_SAMPLE_RATE
  const midpoint16kSample = ((startSample + endSample) / 2 - selectedRange.startSample) / sampleRatio
  let low = 0
  let high = speechRegions.length - 1
  while (low < high) {
    const middle = (low + high) >> 1
    if (midpoint16kSample >= (speechRegions[middle].endSample + speechRegions[middle + 1].startSample) / 2) {
      low = middle + 1
    } else {
      high = middle
    }
  }
  return selectedRange.startSample + Math.round(speechRegions[low].startSample * sampleRatio)
}

export function timedWordsToTranscribedRanges(
  words: readonly TimedGraniteWord[],
  segmentStart16kSample: number,
  projectSampleRate: number,
  selectedRange: SelectedSourceSampleRange,
  speechRegions: readonly GraniteSpeechSegment[],
): TranscribedRange[] {
  const segmentOffsetSeconds = segmentStart16kSample / GRANITE_SAMPLE_RATE
  const ranges = words.flatMap((word) => {
    const startSeconds = segmentOffsetSeconds + word.start
    const endSeconds = segmentOffsetSeconds + word.end
    const startSample = Math.max(
      selectedRange.startSample,
      Math.min(selectedRange.endSample, selectedRange.startSample + Math.round(startSeconds * projectSampleRate)),
    )
    const endSample = Math.max(
      selectedRange.startSample,
      Math.min(selectedRange.endSample, selectedRange.startSample + Math.round(endSeconds * projectSampleRate)),
    )
    if (word.text.length === 0 || startSample >= endSample) {
      return []
    }
    const speechStartSample = speechRegionStartSample(
      startSample,
      endSample,
      projectSampleRate,
      selectedRange,
      speechRegions,
    )
    return [{ text: word.text, startSample, endSample, speechStartSample, punctuated: true as const }]
  })
  ranges.sort((left, right) => left.startSample - right.startSample || left.endSample - right.endSample)
  return ranges
}
