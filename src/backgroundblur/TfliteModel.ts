/**
 * Reads the parts of a TensorFlow Lite flatbuffer that SegmentationNetwork runs: one subgraph of float tensors and the
 * operators of MediaPipe's selfie segmenter. Anything else is rejected rather than run incorrectly.
 */

export type Activation = 'none' | 'relu' | 'relu6' | 'hardSwish' | 'logistic'

export interface ModelTensor {
  readonly name: string
  /** NHWC for activations. */
  readonly shape: readonly number[]
  /** Constant values (float tensors widened to float32), or null for values computed while running. */
  readonly data: Float32Array | Int32Array | null
}

interface Convolution {
  readonly input: number
  readonly filter: number
  readonly bias: number
  readonly output: number
  readonly strideX: number
  readonly strideY: number
  readonly padding: 'same' | 'valid'
  readonly activation: Activation
}

interface Elementwise {
  readonly inputs: readonly [number, number]
  readonly output: number
  readonly activation: Activation
}

interface Unary {
  readonly input: number
  readonly output: number
}

export type ModelOperator =
  | ({ readonly type: 'conv2d' } & Convolution)
  | ({ readonly type: 'depthwiseConv2d' } & Convolution)
  | ({ readonly type: 'transposeConv2d' } & Convolution)
  | ({ readonly type: 'add' } & Elementwise)
  | ({ readonly type: 'mul' } & Elementwise)
  | ({ readonly type: 'mean'; readonly axes: number } & Unary)
  | ({ readonly type: 'resizeBilinear'; readonly alignCorners: boolean; readonly halfPixelCenters: boolean } & Unary)
  | ({ readonly type: 'relu' } & Unary)
  | ({ readonly type: 'hardSwish' } & Unary)
  | ({ readonly type: 'logistic' } & Unary)

export interface Model {
  readonly tensors: readonly ModelTensor[]
  /** In execution order; DEQUANTIZE operators are already applied to their constant inputs. */
  readonly operators: readonly ModelOperator[]
  readonly input: number
  readonly output: number
}

// schema.fbs enum values.
const BUILTIN = {
  ADD: 0,
  CONV_2D: 3,
  DEPTHWISE_CONV_2D: 4,
  DEQUANTIZE: 6,
  LOGISTIC: 14,
  MUL: 18,
  RELU: 19,
  RESIZE_BILINEAR: 23,
  CUSTOM: 32,
  MEAN: 40,
  HARD_SWISH: 117,
} as const
const TENSOR_FLOAT32 = 0
const TENSOR_FLOAT16 = 1
const TENSOR_INT32 = 2
const FUSED_ACTIVATIONS: Record<number, Activation> = { 0: 'none', 1: 'relu', 3: 'relu6' }
/** MediaPipe's transposed convolution, whose custom options are a raw TfLiteTransposeConvParams. */
const TRANSPOSE_CONV_CUSTOM_CODE = 'Convolution2DTransposeBias'

export function parseTfliteModel(bytes: Uint8Array): Model {
  const reader = new FlatBufferReader(bytes)
  if (reader.identifier() != 'TFL3') throw new Error('Not a TensorFlow Lite model')
  const model = reader.root()
  const buffers = reader.tables(model, 4)
  const subgraphs = reader.tables(model, 2)
  if (subgraphs.length != 1) throw new Error(`Expected one subgraph, found ${subgraphs.length}`)
  const subgraph = subgraphs[0]!
  const codes = reader.tables(model, 1).map((code) => {
    const custom = reader.string(code, 1)
    // Codes below 127 are only guaranteed in the deprecated byte field.
    const builtin = Math.max(reader.int8(code, 0, 0), reader.int32(code, 3, 0))
    return { builtin, custom }
  })

  const tensors: ModelTensor[] = reader.tables(subgraph, 0).map((tensor) => {
    const shape = Array.from(reader.int32Vector(tensor, 0))
    const type = reader.int8(tensor, 1, TENSOR_FLOAT32)
    const buffer = buffers[reader.uint32(tensor, 2, 0)]
    const raw = buffer === undefined ? null : reader.bytes(buffer, 0)
    if (buffer !== undefined && reader.uint64(buffer, 1) != 0n) throw new Error('External tensor data is unsupported')
    return { name: reader.string(tensor, 3) ?? '', shape, data: raw && raw.length > 0 ? decode(raw, type) : null }
  })

  const operators: ModelOperator[] = []
  for (const operator of reader.tables(subgraph, 3)) {
    const code = codes[reader.uint32(operator, 0, 0)]!
    const inputs = Array.from(reader.int32Vector(operator, 1))
    const outputs = Array.from(reader.int32Vector(operator, 2))
    const options = reader.table(operator, 4)
    const output = outputs[0]!
    const activation = (field: number) => {
      const value = options ? reader.int8(options, field, 0) : 0
      const result = FUSED_ACTIVATIONS[value]
      if (result === undefined) throw new Error(`Unsupported fused activation ${value}`)
      return result
    }
    const convolution = (activationField: number) => {
      if (!options) throw new Error('Convolution without options')
      if (reader.int32(options, activationField + 1, 1) != 1 || reader.int32(options, activationField + 2, 1) != 1) {
        throw new Error('Dilated convolutions are unsupported')
      }
      return {
        input: inputs[0]!,
        filter: inputs[1]!,
        bias: inputs[2]!,
        output,
        padding: reader.int8(options, 0, 0) == 0 ? ('same' as const) : ('valid' as const),
        strideX: reader.int32(options, 1, 1),
        strideY: reader.int32(options, 2, 1),
        activation: activation(activationField),
      }
    }
    switch (code.builtin) {
      case BUILTIN.DEQUANTIZE: {
        const source = tensors[inputs[0]!]!
        if (!source.data) throw new Error('Only constant tensors can be dequantized')
        tensors[output] = { ...tensors[output]!, data: source.data }
        break
      }
      case BUILTIN.CONV_2D:
        operators.push({ type: 'conv2d', ...convolution(3) })
        break
      case BUILTIN.DEPTHWISE_CONV_2D: {
        // Depthwise options put depth_multiplier before the activation.
        if (reader.int32(options!, 3, 1) != 1) throw new Error('Depth multipliers other than 1 are unsupported')
        operators.push({ type: 'depthwiseConv2d', ...convolution(4) })
        break
      }
      case BUILTIN.ADD:
      case BUILTIN.MUL:
        operators.push({
          type: code.builtin == BUILTIN.ADD ? 'add' : 'mul',
          inputs: [inputs[0]!, inputs[1]!],
          output,
          activation: activation(0),
        })
        break
      case BUILTIN.MEAN:
        if (!options || !reader.bool(options, 0)) throw new Error('MEAN must keep its dimensions')
        operators.push({ type: 'mean', input: inputs[0]!, axes: inputs[1]!, output })
        break
      case BUILTIN.RESIZE_BILINEAR:
        operators.push({
          type: 'resizeBilinear',
          input: inputs[0]!,
          output,
          alignCorners: options ? reader.bool(options, 2) : false,
          halfPixelCenters: options ? reader.bool(options, 3) : false,
        })
        break
      case BUILTIN.RELU:
        operators.push({ type: 'relu', input: inputs[0]!, output })
        break
      case BUILTIN.HARD_SWISH:
        operators.push({ type: 'hardSwish', input: inputs[0]!, output })
        break
      case BUILTIN.LOGISTIC:
        operators.push({ type: 'logistic', input: inputs[0]!, output })
        break
      case BUILTIN.CUSTOM: {
        if (code.custom != TRANSPOSE_CONV_CUSTOM_CODE) throw new Error(`Unsupported custom operator ${code.custom}`)
        const params = reader.bytes(operator, 5)
        if (!params || params.length < 12) throw new Error('Transposed convolution without parameters')
        const view = new DataView(params.buffer, params.byteOffset, params.byteLength)
        operators.push({
          type: 'transposeConv2d',
          input: inputs[0]!,
          filter: inputs[1]!,
          bias: inputs[2]!,
          output,
          // TfLitePadding: 1 is SAME, 2 is VALID.
          padding: view.getInt32(0, true) == 2 ? 'valid' : 'same',
          strideX: view.getInt32(4, true),
          strideY: view.getInt32(8, true),
          activation: 'none',
        })
        break
      }
      default:
        throw new Error(`Unsupported operator ${code.builtin}`)
    }
  }

  const graphInputs = reader.int32Vector(subgraph, 1)
  const graphOutputs = reader.int32Vector(subgraph, 2)
  if (graphInputs.length != 1 || graphOutputs.length != 1) throw new Error('Expected one input and one output')
  return { tensors, operators, input: graphInputs[0]!, output: graphOutputs[0]! }
}

function decode(raw: Uint8Array, type: number): Float32Array | Int32Array {
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
  switch (type) {
    case TENSOR_FLOAT32:
      return Float32Array.from({ length: raw.length / 4 }, (_, i) => view.getFloat32(i * 4, true))
    case TENSOR_FLOAT16:
      return Float32Array.from({ length: raw.length / 2 }, (_, i) => halfToFloat(view.getUint16(i * 2, true)))
    case TENSOR_INT32:
      return Int32Array.from({ length: raw.length / 4 }, (_, i) => view.getInt32(i * 4, true))
    default:
      throw new Error(`Unsupported tensor type ${type}`)
  }
}

function halfToFloat(bits: number): number {
  const sign = bits & 0x8000 ? -1 : 1
  const exponent = (bits >> 10) & 0x1f
  const fraction = bits & 0x3ff
  if (exponent == 0) return sign * fraction * 2 ** -24
  if (exponent == 0x1f) return fraction ? NaN : sign * Infinity
  return sign * (1 + fraction / 1024) * 2 ** (exponent - 15)
}

/** Positions are absolute byte offsets of tables; fields are vtable slots in schema order. */
class FlatBufferReader {
  private readonly view: DataView

  constructor(private readonly buffer: Uint8Array) {
    this.view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  }

  identifier(): string {
    return String.fromCharCode(...this.buffer.subarray(4, 8))
  }

  root(): number {
    return this.view.getUint32(0, true)
  }

  /** The absolute position of `field` in `table`, or 0 when absent. */
  private field(table: number, field: number): number {
    const vtable = table - this.view.getInt32(table, true)
    const slot = 4 + 2 * field
    if (slot >= this.view.getUint16(vtable, true)) return 0
    const offset = this.view.getUint16(vtable + slot, true)
    return offset == 0 ? 0 : table + offset
  }

  private indirect(position: number): number {
    return position + this.view.getUint32(position, true)
  }

  int8(table: number, field: number, fallback: number): number {
    const position = this.field(table, field)
    return position ? this.view.getInt8(position) : fallback
  }

  bool(table: number, field: number): boolean {
    return this.int8(table, field, 0) != 0
  }

  int32(table: number, field: number, fallback: number): number {
    const position = this.field(table, field)
    return position ? this.view.getInt32(position, true) : fallback
  }

  uint32(table: number, field: number, fallback: number): number {
    const position = this.field(table, field)
    return position ? this.view.getUint32(position, true) : fallback
  }

  uint64(table: number, field: number): bigint {
    const position = this.field(table, field)
    return position ? this.view.getBigUint64(position, true) : 0n
  }

  table(table: number, field: number): number | null {
    const position = this.field(table, field)
    return position ? this.indirect(position) : null
  }

  private vector(table: number, field: number): { start: number; length: number } | null {
    const position = this.field(table, field)
    if (!position) return null
    const vector = this.indirect(position)
    return { start: vector + 4, length: this.view.getUint32(vector, true) }
  }

  tables(table: number, field: number): number[] {
    const vector = this.vector(table, field)
    if (!vector) return []
    return Array.from({ length: vector.length }, (_, i) => this.indirect(vector.start + 4 * i))
  }

  int32Vector(table: number, field: number): Int32Array {
    const vector = this.vector(table, field)
    if (!vector) return new Int32Array(0)
    return Int32Array.from({ length: vector.length }, (_, i) => this.view.getInt32(vector.start + 4 * i, true))
  }

  bytes(table: number, field: number): Uint8Array | null {
    const vector = this.vector(table, field)
    return vector ? this.buffer.subarray(vector.start, vector.start + vector.length) : null
  }

  string(table: number, field: number): string | null {
    const bytes = this.bytes(table, field)
    return bytes ? new TextDecoder().decode(bytes) : null
  }
}
