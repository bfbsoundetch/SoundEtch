import { EffectEditorContext, EffectModule } from '../Effect'
import { EqualizerEffectMetadata, getEqualizerParameterId } from './EqualizerMetadata'
import { EqualizerRuntime } from './soundetch-eq/EqualizerRuntime'
import { DEFAULT_SPEC, readSpec, type EqParameter } from './soundetch-eq/spec'

export class EqualizerEffect implements EffectModule {
  readonly metadata = EqualizerEffectMetadata

  private runtime: EqualizerRuntime | null = null
  private destination: AudioNode | null = null
  private state = readSpec(DEFAULT_SPEC)

  async connect(audioContext: BaseAudioContext, destination: AudioNode) {
    const runtime = this.getRuntime(audioContext)
    if (this.destination) {
      runtime.output.disconnect(this.destination)
    }
    runtime.output.connect(destination)
    this.destination = destination
    return runtime.input
  }

  disconnect() {
    this.runtime?.dispose()
    this.destination = null
    this.runtime = null
  }

  async getParameters(audioContext: BaseAudioContext) {
    const runtime = this.getRuntime(audioContext)
    return Object.fromEntries(
      runtime.parameters.flatMap((parameters, band) =>
        Object.entries(parameters).map(([parameter, value]) => [
          getEqualizerParameterId(band, parameter as EqParameter),
          value,
        ]),
      ),
    )
  }

  setState(state: unknown) {
    this.state = readSpec(state)
    this.runtime?.setState(this.state)
  }

  async createEditor(context: EffectEditorContext) {
    if (!this.runtime) {
      throw new Error('Equalizer runtime has not been initialized')
    }
    const { createEqualizerEditor } = await import('./soundetch-eq/EqualizerEditor')
    if (context.signal.aborted) {
      return null
    }
    const body = document.createElement('div')
    body.className = 'effect-editor-body equalizer-editor'
    body.appendChild(createEqualizerEditor(this.runtime, context))
    return body
  }

  private getRuntime(audioContext: BaseAudioContext) {
    if (this.runtime?.audioContext != audioContext) {
      this.disconnect()
      this.runtime = new EqualizerRuntime(audioContext, this.state)
    }
    return this.runtime
  }
}
