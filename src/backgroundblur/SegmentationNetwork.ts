import type { Activation, Model, ModelOperator } from './TfliteModel'

/**
 * An NHWC activation (batch 1) in an RGBA16F texture: channels in groups of four, the groups side by side, so the
 * texture is `width * slices` texels wide and `height` tall. Row 0 is the top of the image.
 */
export interface GpuTensor {
  readonly width: number
  readonly height: number
  readonly slices: number
  readonly texture: WebGLTexture
  readonly framebuffer: WebGLFramebuffer
}

type ComputeOperator = Exclude<ModelOperator, { type: 'relu' | 'hardSwish' | 'logistic' }>

interface Step {
  readonly operator: ComputeOperator
  output: number
  activation: Activation
}

interface Program {
  readonly program: WebGLProgram
  readonly uniforms: Map<string, WebGLUniformLocation | null>
}

interface Pass {
  readonly program: Program
  readonly output: GpuTensor
  readonly textures: readonly WebGLTexture[]
  readonly setUniforms: () => void
}

const ACTIVATIONS: Record<Activation, string> = {
  none: 'x',
  relu: 'max(x, 0.0)',
  relu6: 'clamp(x, 0.0, 6.0)',
  hardSwish: 'x * clamp(x + 3.0, 0.0, 6.0) / 6.0',
  logistic: '1.0 / (1.0 + exp(-x))',
}

export const FULLSCREEN_VERTEX_SHADER = `#version 300 es
void main() {
  vec2 corner = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`

/** Output texel → (channel group, x, y) of an output tensor `u_outputWidth` wide. */
const OUTPUT_POSITION = `
  ivec2 position = ivec2(gl_FragCoord.xy);
  int slice = position.x / u_outputWidth;
  int x = position.x - slice * u_outputWidth;
  int y = position.y;`

/** Adds the 4×4 weight block at `column` of row `slice` times the input group at (t, ix, iy). */
const MATRIX_PRODUCT = `
        vec4 value = texelFetch(u_input, ivec2(t * u_inputShape.x + ix, iy), 0);
        int c = column + 4 * t;
        sum += mat4(
          texelFetch(u_weights, ivec2(c, slice), 0),
          texelFetch(u_weights, ivec2(c + 1, slice), 0),
          texelFetch(u_weights, ivec2(c + 2, slice), 0),
          texelFetch(u_weights, ivec2(c + 3, slice), 0)) * value;`

const SHADERS = {
  // Weights: column 0 holds the bias; 1 + ((ky * KW + kx) * slicesIn + t) * 4 + j holds input channel 4t + j's
  // weights for the four output channels of row `slice`.
  conv2d: `
uniform int u_outputWidth;
uniform ivec4 u_geometry; // stride x, stride y, padding x, padding y
void main() {${OUTPUT_POSITION}
  vec4 sum = texelFetch(u_weights, ivec2(0, slice), 0);
  for (int ky = 0; ky < KERNEL_HEIGHT; ++ky) {
    int iy = y * u_geometry.y - u_geometry.w + ky;
    if (iy < 0 || iy >= u_inputShape.y) continue;
    for (int kx = 0; kx < KERNEL_WIDTH; ++kx) {
      int ix = x * u_geometry.x - u_geometry.z + kx;
      if (ix < 0 || ix >= u_inputShape.x) continue;
      int column = 1 + (ky * KERNEL_WIDTH + kx) * u_inputShape.z * 4;
      for (int t = 0; t < u_inputShape.z; ++t) {${MATRIX_PRODUCT}
      }
    }
  }
  result = activate(sum);
}`,
  // Weights: column 0 holds the bias, 1 + ky * KW + kx the kernel tap, both per channel group `slice`.
  depthwiseConv2d: `
uniform int u_outputWidth;
uniform ivec4 u_geometry;
void main() {${OUTPUT_POSITION}
  vec4 sum = texelFetch(u_weights, ivec2(0, slice), 0);
  for (int ky = 0; ky < KERNEL_HEIGHT; ++ky) {
    int iy = y * u_geometry.y - u_geometry.w + ky;
    if (iy < 0 || iy >= u_inputShape.y) continue;
    for (int kx = 0; kx < KERNEL_WIDTH; ++kx) {
      int ix = x * u_geometry.x - u_geometry.z + kx;
      if (ix < 0 || ix >= u_inputShape.x) continue;
      sum += texelFetch(u_weights, ivec2(1 + ky * KERNEL_WIDTH + kx, slice), 0)
        * texelFetch(u_input, ivec2(slice * u_inputShape.x + ix, iy), 0);
    }
  }
  result = activate(sum);
}`,
  // Kernel equal to the stride: each output takes one input position. Weights are laid out as for conv2d.
  transposeConv2d: `
uniform int u_outputWidth;
void main() {${OUTPUT_POSITION}
  int iy = y / KERNEL_HEIGHT;
  int ix = x / KERNEL_WIDTH;
  int column = 1 + ((y - iy * KERNEL_HEIGHT) * KERNEL_WIDTH + x - ix * KERNEL_WIDTH) * u_inputShape.z * 4;
  vec4 sum = texelFetch(u_weights, ivec2(0, slice), 0);
  for (int t = 0; t < u_inputShape.z; ++t) {${MATRIX_PRODUCT}
  }
  result = activate(sum);
}`,
  add: `
uniform sampler2D u_other;
void main() {
  ivec2 position = ivec2(gl_FragCoord.xy);
  result = activate(texelFetch(u_input, position, 0) + texelFetch(u_other, position, 0));
}`,
  // Multiplies by a per-channel vector, as squeeze-and-excitation blocks do.
  mul: `
uniform sampler2D u_other;
uniform int u_outputWidth;
void main() {
  ivec2 position = ivec2(gl_FragCoord.xy);
  vec4 scale = texelFetch(u_other, ivec2(position.x / u_outputWidth, 0), 0);
  result = activate(texelFetch(u_input, position, 0) * scale);
}`,
  // The spatial average of channel group `slice`; the output is 1×1.
  mean: `
void main() {
  int slice = int(gl_FragCoord.x);
  vec4 sum = vec4(0.0);
  for (int y = 0; y < u_inputShape.y; ++y) {
    for (int x = 0; x < u_inputShape.x; ++x) {
      sum += texelFetch(u_input, ivec2(slice * u_inputShape.x + x, y), 0);
    }
  }
  result = activate(sum / float(u_inputShape.x * u_inputShape.y));
}`,
  // TensorFlow Lite's ResizeBilinear, including its edge clamping.
  resizeBilinear: `
uniform int u_outputWidth;
uniform vec3 u_transform; // scale x, scale y, half-pixel offset
void main() {${OUTPUT_POSITION}
  vec2 source = (vec2(x, y) + u_transform.z) * u_transform.xy - u_transform.z;
  ivec2 low = max(ivec2(floor(source)), ivec2(0));
  ivec2 high = min(ivec2(ceil(source)), u_inputShape.xy - 1);
  vec2 f = source - vec2(low);
  int base = slice * u_inputShape.x;
  vec4 top = mix(texelFetch(u_input, ivec2(base + low.x, low.y), 0), texelFetch(u_input, ivec2(base + high.x, low.y), 0), f.x);
  vec4 bottom = mix(texelFetch(u_input, ivec2(base + low.x, high.y), 0), texelFetch(u_input, ivec2(base + high.x, high.y), 0), f.x);
  result = activate(mix(top, bottom, f.y));
}`,
} as const satisfies Record<ComputeOperator['type'], string>

/**
 * Runs a parsed TensorFlow Lite model on the GPU with WebGL2, one fragment-shader pass per operator. Activations that
 * follow an operator are applied in its pass. The input tensor is left for the caller to render into; `run()` writes
 * the output tensor, which is bilinear-filterable for sampling.
 */
export class SegmentationNetwork {
  readonly input: GpuTensor
  readonly output: GpuTensor
  private readonly passes: Pass[] = []
  private readonly programs = new Map<string, Program>()
  private readonly ownedTextures: WebGLTexture[] = []
  private readonly framebuffers: WebGLFramebuffer[] = []
  private readonly vertexShader: WebGLShader

  constructor(
    private readonly gl: WebGL2RenderingContext,
    private readonly model: Model,
  ) {
    this.vertexShader = compileShader(gl, gl.VERTEX_SHADER, FULLSCREEN_VERTEX_SHADER)
    const tensors = new Map<number, GpuTensor>()
    this.input = this.createTensor(model.input, false)
    tensors.set(model.input, this.input)
    for (const step of planSteps(model)) {
      const output = this.createTensor(step.output, step.output == model.output)
      tensors.set(step.output, output)
      this.passes.push(
        this.createPass(step, output, (index) => {
          const tensor = tensors.get(index)
          if (!tensor) throw new Error(`Tensor ${model.tensors[index]?.name} is not computed before it is used`)
          return tensor
        }),
      )
    }
    const output = tensors.get(model.output)
    if (!output) throw new Error('The model output is never computed')
    this.output = output
  }

  /** Computes the output from what was rendered into the input. */
  run(): void {
    const gl = this.gl
    for (const pass of this.passes) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, pass.output.framebuffer)
      gl.viewport(0, 0, pass.output.width * pass.output.slices, pass.output.height)
      gl.useProgram(pass.program.program)
      pass.textures.forEach((texture, unit) => {
        gl.activeTexture(gl.TEXTURE0 + unit)
        gl.bindTexture(gl.TEXTURE_2D, texture)
      })
      pass.setUniforms()
      gl.drawArrays(gl.TRIANGLES, 0, 3)
    }
  }

  dispose(): void {
    const gl = this.gl
    for (const texture of this.ownedTextures) gl.deleteTexture(texture)
    for (const framebuffer of this.framebuffers) gl.deleteFramebuffer(framebuffer)
    for (const { program } of this.programs.values()) gl.deleteProgram(program)
    gl.deleteShader(this.vertexShader)
  }

  private createPass(step: Step, output: GpuTensor, tensor: (index: number) => GpuTensor): Pass {
    const gl = this.gl
    const op = step.operator
    const shapeOf = (index: number) => this.model.tensors[index]!.shape
    const constant = (index: number) => {
      const data = this.model.tensors[index]!.data
      if (!(data instanceof Float32Array)) throw new Error(`Tensor ${this.model.tensors[index]?.name} is not constant`)
      return data
    }
    const inputShape = (input: GpuTensor) => [input.width, input.height, input.slices] as const

    switch (op.type) {
      case 'conv2d':
      case 'depthwiseConv2d':
      case 'transposeConv2d': {
        const input = tensor(op.input)
        const [, kernelHeight, kernelWidth, filterChannels] = shapeOf(op.filter) as [number, number, number, number]
        const inputChannels = channelsOf(shapeOf(op.input))
        const outputChannels = channelsOf(shapeOf(step.output))
        const program = this.program(op.type, step.activation, kernelHeight, kernelWidth)
        let weights: WebGLTexture
        let setGeometry = () => {}
        if (op.type == 'transposeConv2d') {
          if (kernelHeight != op.strideY || kernelWidth != op.strideX) {
            throw new Error('Only transposed convolutions whose kernel equals their stride are supported')
          }
          expectShape(shapeOf(step.output), [input.height * op.strideY, input.width * op.strideX, outputChannels])
          weights = this.matrixWeights(
            constant(op.filter),
            constant(op.bias),
            outputChannels,
            kernelHeight,
            kernelWidth,
            inputChannels,
          )
        } else {
          const vertical = convolutionGeometry(input.height, kernelHeight, op.strideY, op.padding)
          const horizontal = convolutionGeometry(input.width, kernelWidth, op.strideX, op.padding)
          if (op.type == 'conv2d') {
            if (filterChannels != inputChannels) throw new Error('Convolution input channels do not match')
            weights = this.matrixWeights(
              constant(op.filter),
              constant(op.bias),
              outputChannels,
              kernelHeight,
              kernelWidth,
              inputChannels,
            )
          } else {
            if (filterChannels != inputChannels || outputChannels != inputChannels) {
              throw new Error('Depthwise convolution channels do not match')
            }
            weights = this.depthwiseWeights(
              constant(op.filter),
              constant(op.bias),
              inputChannels,
              kernelHeight * kernelWidth,
            )
          }
          expectShape(shapeOf(step.output), [vertical.size, horizontal.size, outputChannels])
          setGeometry = () =>
            gl.uniform4i(
              program.uniforms.get('u_geometry')!,
              op.strideX,
              op.strideY,
              horizontal.padding,
              vertical.padding,
            )
        }
        return {
          program,
          output,
          textures: [input.texture, weights],
          setUniforms: () => {
            gl.uniform3i(program.uniforms.get('u_inputShape')!, ...inputShape(input))
            gl.uniform1i(program.uniforms.get('u_outputWidth')!, output.width)
            setGeometry()
          },
        }
      }
      case 'add':
      case 'mul': {
        const [a, b] = op.inputs.map((index) => tensor(index)) as [GpuTensor, GpuTensor]
        const isVector = (t: GpuTensor) => t.width == 1 && t.height == 1
        // Addition takes equal shapes; multiplication scales each channel by a 1×1 vector.
        const [first, second] = op.type == 'mul' && !isVector(b) ? [b, a] : [a, b]
        const supported =
          first.slices == second.slices &&
          (op.type == 'mul' ? isVector(second) : first.width == second.width && first.height == second.height)
        if (!supported) throw new Error(`Unsupported ${op.type} operand shapes`)
        const program = this.program(op.type, step.activation)
        return {
          program,
          output,
          textures: [first.texture, second.texture],
          setUniforms: () => {
            if (op.type == 'mul') gl.uniform1i(program.uniforms.get('u_outputWidth')!, output.width)
          },
        }
      }
      case 'mean': {
        const input = tensor(op.input)
        const axes = this.model.tensors[op.axes]!.data
        if (!(axes instanceof Int32Array) || axes.length != 2 || axes[0] != 1 || axes[1] != 2) {
          throw new Error('Only spatial means are supported')
        }
        expectShape(shapeOf(step.output), [1, 1, channelsOf(shapeOf(op.input))])
        const program = this.program('mean', step.activation)
        return {
          program,
          output,
          textures: [input.texture],
          setUniforms: () => gl.uniform3i(program.uniforms.get('u_inputShape')!, ...inputShape(input)),
        }
      }
      case 'resizeBilinear': {
        const input = tensor(op.input)
        if (input.slices != output.slices) throw new Error('Resizing must keep the channel count')
        const scale = (inputSize: number, outputSize: number) =>
          op.alignCorners && outputSize > 1 ? (inputSize - 1) / (outputSize - 1) : inputSize / outputSize
        const program = this.program('resizeBilinear', step.activation)
        return {
          program,
          output,
          textures: [input.texture],
          setUniforms: () => {
            gl.uniform3i(program.uniforms.get('u_inputShape')!, ...inputShape(input))
            gl.uniform1i(program.uniforms.get('u_outputWidth')!, output.width)
            gl.uniform3f(
              program.uniforms.get('u_transform')!,
              scale(input.width, output.width),
              scale(input.height, output.height),
              op.halfPixelCenters ? 0.5 : 0,
            )
          },
        }
      }
    }
  }

  private createTensor(index: number, filterable: boolean): GpuTensor {
    const gl = this.gl
    const shape = this.model.tensors[index]!.shape
    if (shape.length != 4 || shape[0] != 1) throw new Error(`Tensor ${this.model.tensors[index]!.name} is not NHWC`)
    const [, height, width, channels] = shape as [number, number, number, number]
    const slices = Math.ceil(channels / 4)
    const texture = this.texture(filterable ? gl.LINEAR : gl.NEAREST)
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, width * slices, height)
    const framebuffer = gl.createFramebuffer()!
    this.framebuffers.push(framebuffer)
    gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) != gl.FRAMEBUFFER_COMPLETE) {
      throw new Error('This graphics driver cannot render to half-float textures')
    }
    return { width, height, slices, texture, framebuffer }
  }

  /** Weights for conv2d and transposeConv2d from an OHWI filter; see the conv2d shader for the layout. */
  private matrixWeights(
    filter: Float32Array,
    bias: Float32Array,
    outputChannels: number,
    kernelHeight: number,
    kernelWidth: number,
    inputChannels: number,
  ): WebGLTexture {
    const inputSlices = Math.ceil(inputChannels / 4)
    const width = 1 + kernelHeight * kernelWidth * inputSlices * 4
    const data = new Float32Array(width * Math.ceil(outputChannels / 4) * 4)
    for (let o = 0; o < outputChannels; ++o) {
      const row = (o >> 2) * width
      data[row * 4 + (o & 3)] = bias[o]!
      for (let k = 0; k < kernelHeight * kernelWidth; ++k) {
        for (let c = 0; c < inputChannels; ++c) {
          const column = 1 + (k * inputSlices + (c >> 2)) * 4 + (c & 3)
          data[(row + column) * 4 + (o & 3)] = filter[(o * kernelHeight * kernelWidth + k) * inputChannels + c]!
        }
      }
    }
    return this.weightTexture(data, width, Math.ceil(outputChannels / 4))
  }

  /** Weights for depthwiseConv2d from a 1HWC filter; see the depthwiseConv2d shader for the layout. */
  private depthwiseWeights(filter: Float32Array, bias: Float32Array, channels: number, taps: number): WebGLTexture {
    const width = 1 + taps
    const data = new Float32Array(width * Math.ceil(channels / 4) * 4)
    for (let c = 0; c < channels; ++c) {
      const row = (c >> 2) * width
      data[row * 4 + (c & 3)] = bias[c]!
      for (let k = 0; k < taps; ++k) data[(row + 1 + k) * 4 + (c & 3)] = filter[k * channels + c]!
    }
    return this.weightTexture(data, width, Math.ceil(channels / 4))
  }

  private weightTexture(data: Float32Array, width: number, height: number): WebGLTexture {
    const gl = this.gl
    const texture = this.texture(gl.NEAREST)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, width, height, 0, gl.RGBA, gl.FLOAT, data)
    return texture
  }

  private texture(filter: number): WebGLTexture {
    const gl = this.gl
    const texture = gl.createTexture()!
    this.ownedTextures.push(texture)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return texture
  }

  private program(type: ComputeOperator['type'], activation: Activation, kernelHeight = 0, kernelWidth = 0): Program {
    const key = `${type} ${activation} ${kernelHeight}x${kernelWidth}`
    const cached = this.programs.get(key)
    if (cached) return cached
    const gl = this.gl
    const source = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
#define KERNEL_HEIGHT ${kernelHeight}
#define KERNEL_WIDTH ${kernelWidth}
uniform sampler2D u_input;
uniform sampler2D u_weights;
uniform ivec3 u_inputShape; // width, height, slices
out vec4 result;
vec4 activate(vec4 x) { return ${ACTIVATIONS[activation]}; }
${SHADERS[type]}`
    const program = linkProgram(gl, this.vertexShader, compileShader(gl, gl.FRAGMENT_SHADER, source))
    const uniforms = new Map<string, WebGLUniformLocation | null>()
    for (const name of ['u_inputShape', 'u_outputWidth', 'u_geometry', 'u_transform']) {
      uniforms.set(name, gl.getUniformLocation(program, name))
    }
    gl.useProgram(program)
    gl.uniform1i(gl.getUniformLocation(program, 'u_input'), 0)
    gl.uniform1i(gl.getUniformLocation(program, 'u_weights'), 1)
    gl.uniform1i(gl.getUniformLocation(program, 'u_other'), 1)
    const result = { program, uniforms }
    this.programs.set(key, result)
    return result
  }
}

/** Merges each activation operator into the operator that computes its input, which must have no other consumer. */
function planSteps(model: Model): Step[] {
  const consumers = new Map<number, number>()
  const use = (index: number) => consumers.set(index, (consumers.get(index) ?? 0) + 1)
  for (const op of model.operators) {
    if (op.type == 'add' || op.type == 'mul') op.inputs.forEach(use)
    else use(op.input)
  }
  const steps: Step[] = []
  const producers = new Map<number, Step>()
  for (const op of model.operators) {
    if (op.type == 'relu' || op.type == 'hardSwish' || op.type == 'logistic') {
      const producer = producers.get(op.input)
      if (!producer || producer.activation != 'none' || consumers.get(op.input) != 1 || op.input == model.output) {
        throw new Error(`Activation of ${model.tensors[op.input]?.name} cannot be merged into its operator`)
      }
      producers.delete(op.input)
      producer.activation = op.type
      producer.output = op.output
      producers.set(op.output, producer)
      continue
    }
    const step: Step = { operator: op, output: op.output, activation: 'activation' in op ? op.activation : 'none' }
    steps.push(step)
    producers.set(op.output, step)
  }
  return steps
}

/** TensorFlow Lite's output size and leading padding for one spatial axis. */
function convolutionGeometry(size: number, kernel: number, stride: number, padding: 'same' | 'valid') {
  if (padding == 'valid') return { size: Math.ceil((size - kernel + 1) / stride), padding: 0 }
  const output = Math.ceil(size / stride)
  return { size: output, padding: Math.floor(Math.max((output - 1) * stride + kernel - size, 0) / 2) }
}

function channelsOf(shape: readonly number[]): number {
  return shape[shape.length - 1]!
}

function expectShape(shape: readonly number[], [height, width, channels]: readonly number[]) {
  if (shape[1] != height || shape[2] != width || shape[3] != channels) {
    throw new Error(`Unexpected tensor shape ${shape.join('×')}`)
  }
}

export function compileShader(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type)!
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS) && !gl.isContextLost()) {
    throw new Error(`Shader compilation failed: ${gl.getShaderInfoLog(shader)}`)
  }
  return shader
}

/** Links `fragmentShader` with `vertexShader`; the fragment shader is deleted with the program. */
export function linkProgram(gl: WebGL2RenderingContext, vertexShader: WebGLShader, fragmentShader: WebGLShader) {
  const program = gl.createProgram()!
  gl.attachShader(program, vertexShader)
  gl.attachShader(program, fragmentShader)
  gl.linkProgram(program)
  gl.deleteShader(fragmentShader)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS) && !gl.isContextLost()) {
    throw new Error(`Shader linking failed: ${gl.getProgramInfoLog(program)}`)
  }
  return program
}
