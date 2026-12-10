export class DereverbProcessor {
  static readonly parameterDescriptors: AudioParamDescriptor[]
  readonly latencySamples: number
  constructor(options?: AudioWorkletNodeOptions & { processorOptions?: { sampleRate?: number } })
  process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean
}
