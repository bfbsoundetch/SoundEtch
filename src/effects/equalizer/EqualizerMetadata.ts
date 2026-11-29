import { EffectMetadata } from '../Effect'
import { ParameterMetadata } from '../ParameterMetadata'
import { DEFAULT_SPEC, getBandLabel, type EqParameter } from './soundetch-eq/spec'

export function getEqualizerParameterId(band: number, parameter: EqParameter) {
  return `band${band + 1}.${parameter.toLowerCase()}`
}

const createBandParameters = (band: number): ParameterMetadata[] => {
  const defaults = DEFAULT_SPEC[band]
  const label = getBandLabel(band)
  const frequency: ParameterMetadata = {
    id: getEqualizerParameterId(band, 'frequency'),
    displayName: `${label} Frequency`,
    defaultValue: defaults.frequency,
    minValue: 10,
    maxValue: 24000,
    increment: 0.1,
    normalize: (value) => Math.log10(value / 10) / Math.log10(2400),
    denormalize: (value) => 10 * 2400 ** value,
    displayValue: (value) => (value >= 1000 ? `${(value / 1000).toFixed(2)} kHz` : `${value.toFixed(0)} Hz`),
    scaleValues: [10, 100, 1000, 10000, 24000],
  }
  if (band >= 4) {
    return [frequency]
  }
  return [
    frequency,
    {
      id: getEqualizerParameterId(band, 'gain'),
      displayName: `${label} Gain`,
      defaultValue: defaults.gain,
      minValue: -15,
      maxValue: 15,
      increment: 0.1,
      normalize: (value) => (value + 15) / 30,
      denormalize: (value) => value * 30 - 15,
      displayValue: (value) => `${value.toFixed(1)} dB`,
      scaleValues: [-15, -12, -6, 0, 6, 12, 15],
    },
    {
      id: getEqualizerParameterId(band, 'Q'),
      displayName: `${label} Q`,
      defaultValue: defaults.Q,
      minValue: 0.1,
      maxValue: 18,
      increment: 0.1,
      normalize: (value) => Math.log(value / 0.1) / Math.log(180),
      denormalize: (value) => 0.1 * 180 ** value,
      displayValue: (value) => value.toFixed(2),
      scaleValues: [0.1, 0.3, 1, 3, 10, 18],
    },
  ]
}

export const EqualizerEffectMetadata: EffectMetadata = {
  id: 'soundetch.equalizer',
  name: 'Equalizer',
  description: 'Shape the spectrum with four peak/shelf bands, a high-pass, and a low-pass filter',
  categories: ['Equalization'],
  parameters: DEFAULT_SPEC.flatMap((_, band) => createBandParameters(band)),
  createDefaultState: () => structuredClone(DEFAULT_SPEC),
}
