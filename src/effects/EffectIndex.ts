import {
  FadeEffectMetadata,
  BoostEffectMetadata,
  NoiseReductionEffectMetadata,
  CompressionEffectMetadata,
  DeesserEffectMetadata,
  DereverbEffectMetadata,
  LimiterEffectMetadata,
  GateEffectMetadata,
} from './BuiltinEffectMetadata'
import { EqualizerEffectMetadata } from './equalizer/EqualizerMetadata'
import type { EffectMetadata, EffectModule } from './Effect'

export class EffectIndex {
  private static instance: EffectIndex | null = null
  private readonly availableEffects: readonly EffectMetadata[] = [
    FadeEffectMetadata,
    BoostEffectMetadata,
    NoiseReductionEffectMetadata,
    CompressionEffectMetadata,
    DeesserEffectMetadata,
    DereverbEffectMetadata,
    LimiterEffectMetadata,
    GateEffectMetadata,
    EqualizerEffectMetadata,
  ]

  static getInstance() {
    return this.instance ?? (this.instance = new EffectIndex())
  }

  private constructor() {}

  getAvailableEffects() {
    return this.availableEffects
  }

  getEffectMetadataById(id: string) {
    return this.availableEffects.find((effect) => effect.id == id) ?? null
  }

  // Effect implementations stay lazy because the runtime-selected catalog entry is the plugin boundary.
  async getEffectById(id: string): Promise<EffectModule | null> {
    switch (id) {
      case FadeEffectMetadata.id:
        return new (await import('./gain/GainEffects')).FadeEffect()
      case BoostEffectMetadata.id:
        return new (await import('./gain/GainEffects')).BoostEffect()
      case NoiseReductionEffectMetadata.id:
        return new (await import('./noisereduction/NoiseReductionEffect')).NoiseReductionEffect()
      case CompressionEffectMetadata.id:
        return new (await import('./compression/CompressionEffect')).CompressionEffect()
      case DeesserEffectMetadata.id:
        return new (await import('./deesser/DeesserEffect')).DeesserEffect()
      case DereverbEffectMetadata.id:
        return new (await import('./dereverb/DereverbEffect')).DereverbEffect()
      case LimiterEffectMetadata.id:
        return new (await import('./limiter/LimiterEffect')).LimiterEffect()
      case GateEffectMetadata.id:
        return new (await import('./gate/GateEffect')).GateEffect()
      case EqualizerEffectMetadata.id:
        return new (await import('./equalizer/EqualizerEffect')).EqualizerEffect()
      default:
        return null
    }
  }
}
