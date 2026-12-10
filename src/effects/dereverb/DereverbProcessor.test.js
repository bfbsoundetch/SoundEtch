import {} from '../../tests/StubAudio.js'
import FFT from 'fft.js'
import { DereverbProcessor } from './DereverbProcessor.js'

const sampleRate = 48000
const period = Math.round(0.9 * sampleRate)
const burstLength = Math.round(0.25 * sampleRate)

function random(seed) {
  let state = seed
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return (state / 2 ** 32) * 2 - 1
  }
}

// A voice stand-in: 250 ms bursts of noise every 900 ms, the pauses holding a noise floor 70 dB under them.
function dryTake(seconds) {
  const next = random(1)
  const take = new Float32Array(seconds * sampleRate)
  for (let index = 0; index < take.length; ++index) take[index] = 1e-4 * next()
  for (let start = 0; start < take.length; start += period) {
    for (let index = 0; index < burstLength && start + index < take.length; ++index) {
      take[start + index] += 0.3 * next() * Math.min(1, index / 480, (burstLength - index) / 480)
    }
  }
  return take
}

// The take in a room: the direct sound, then a diffuse tail from 2 ms that decays 60 dB in 0.6 s.
function inRoom(take) {
  const next = random(2)
  const response = new Float32Array(Math.round(0.6 * sampleRate))
  response[0] = 1
  for (let index = 96; index < response.length; ++index) {
    response[index] = 0.05 * next() * Math.exp((-6.9 * index) / (0.6 * sampleRate))
  }
  let size = 1
  while (size < take.length + response.length) size <<= 1
  const fft = new FFT(size)
  const spectrum = (signal) => {
    const padded = new Array(size).fill(0)
    signal.forEach((value, index) => (padded[index] = value))
    const result = fft.createComplexArray()
    fft.realTransform(result, padded)
    fft.completeSpectrum(result)
    return result
  }
  const a = spectrum(take)
  const b = spectrum(response)
  const product = fft.createComplexArray()
  for (let index = 0; index < size; ++index) {
    product[2 * index] = a[2 * index] * b[2 * index] - a[2 * index + 1] * b[2 * index + 1]
    product[2 * index + 1] = a[2 * index] * b[2 * index + 1] + a[2 * index + 1] * b[2 * index]
  }
  const convolved = fft.createComplexArray()
  fft.inverseTransform(convolved, product)
  return Float32Array.from({ length: take.length }, (_, index) => convolved[2 * index])
}

// Runs `channels` through a fresh processor in blocks of `blockSize`, returning the output aligned with the input.
function process(channels, { strength = 1, blockSize = 128 } = {}) {
  const processor = new DereverbProcessor({ processorOptions: { sampleRate } })
  const latency = processor.latencySamples
  const length = channels[0].length + latency
  const inputs = channels.map((channel) => {
    const padded = new Float32Array(length)
    padded.set(channel)
    return padded
  })
  const outputs = channels.map(() => new Float32Array(length))
  const parameters = { strength: Float32Array.of(strength) }
  for (let start = 0; start < length; start += blockSize) {
    const end = Math.min(length, start + blockSize)
    processor.process(
      [inputs.map((input) => input.subarray(start, end))],
      [outputs.map((output) => output.subarray(start, end))],
      parameters,
    )
  }
  return outputs.map((output) => output.subarray(latency))
}

// Energy over each period's span [from, to) seconds, from the fourth second on, when the statistics have settled.
function energy(signal, from, to) {
  let sum = 0
  for (let start = 4 * period; start < signal.length; start += period) {
    for (let index = start + Math.round(from * sampleRate); index < start + Math.round(to * sampleRate); ++index) {
      sum += (signal[index] ?? 0) ** 2
    }
  }
  return sum
}

const decibels = (output, input) => 10 * Math.log10(output / input)

const largestDifference = (a, b) =>
  a.reduce((largest, value, index) => Math.max(largest, Math.abs(value - b[index])), 0)

describe('DereverbProcessor', () => {
  const dry = dryTake(9)
  const wet = inRoom(dry)

  test('takes the late reverberation in the pauses while keeping the voice', () => {
    const [output] = process([wet])

    // The tail from 50 ms after each burst to the next one.
    expect(decibels(energy(output, 0.3, 0.9), energy(wet, 0.3, 0.9))).toBeLessThan(-6)
    expect(decibels(energy(output, 0.01, 0.24), energy(wet, 0.01, 0.24))).toBeGreaterThan(-3)
  })

  test('takes more of the tail at a higher strength', () => {
    const [moderate] = process([wet], { strength: 1 })
    const [strong] = process([wet], { strength: 2 })

    expect(decibels(energy(strong, 0.3, 0.9), energy(moderate, 0.3, 0.9))).toBeLessThan(-1)
  })

  test('passes a dry recording through unchanged, after its latency', () => {
    const [output] = process([dry])

    expect(largestDifference(output, dry)).toBeLessThan(1e-6)
  })

  test('processes each channel on its own', () => {
    const [left, right] = process([wet, dry])
    const [mono] = process([wet])

    expect(left).toEqual(mono)
    expect(largestDifference(right, dry)).toBeLessThan(1e-6)
  })

  test('does not depend on the render block size', () => {
    const [small] = process([wet], { blockSize: 128 })
    const [uneven] = process([wet], { blockSize: 1000 })

    expect(uneven).toEqual(small)
  })
})
