import { compileShader, FULLSCREEN_VERTEX_SHADER, linkProgram, SegmentationNetwork } from './SegmentationNetwork'
import { parseTfliteModel } from './TfliteModel'

/** The background is blurred at this fraction of the frame size, which keeps a wide blur cheap. */
const BLUR_DOWNSCALE = 4
/** Gaussian taps on each side, and its standard deviation, in downscaled texels. */
const BLUR_RADIUS = 8
const BLUR_SIGMA = 4

interface Target {
  readonly texture: WebGLTexture
  readonly framebuffer: WebGLFramebuffer
  readonly width: number
  readonly height: number
}

interface Program {
  readonly program: WebGLProgram
  readonly size: WebGLUniformLocation | null
  readonly step: WebGLUniformLocation | null
  readonly cover: WebGLUniformLocation | null
}

const FRAGMENT_HEADER = `#version 300 es
precision highp float;
uniform vec2 u_size;
out vec4 result;
// The model's person confidence, sharpened: low values are background, high values the person.
float person(float confidence, float low, float high) { return smoothstep(low, high, confidence); }
vec3 average(sampler2D source, vec2 uv) {
  // Four bilinear taps cover four by four source texels when downscaling up to fourfold.
  vec2 d = 0.25 / u_size;
  return 0.25 * (texture(source, uv - d).rgb + texture(source, uv + d).rgb
    + texture(source, uv + vec2(d.x, -d.y)).rgb + texture(source, uv + vec2(-d.x, d.y)).rgb);
}`

/** Scales the frame down to the network's input. Row 0 is the top of the picture, as in every texture here. */
const INPUT_SHADER = `${FRAGMENT_HEADER}
uniform sampler2D u_frame;
void main() {
  result = vec4(average(u_frame, gl_FragCoord.xy / u_size), 0.0);
}`

/**
 * The frame's colors weighted by how surely each pixel is background, with that weight in alpha. Blurring this and
 * dividing by alpha averages only the background, so the person does not bleed into it as a halo.
 */
const BACKGROUND_SHADER = `${FRAGMENT_HEADER}
uniform sampler2D u_frame;
uniform sampler2D u_mask;
void main() {
  vec2 uv = gl_FragCoord.xy / u_size;
  float weight = 1.0 - person(texture(u_mask, uv).r, 0.1, 0.5);
  result = vec4(average(u_frame, uv) * weight, weight);
}`

const BLUR_SHADER = `${FRAGMENT_HEADER}
uniform sampler2D u_source;
uniform vec2 u_step;
const float WEIGHTS[${BLUR_RADIUS + 1}] = float[](${gaussianWeights()
  .map((weight) => weight.toFixed(8))
  .join(', ')});
void main() {
  vec2 uv = gl_FragCoord.xy / u_size;
  vec4 sum = texture(u_source, uv) * WEIGHTS[0];
  for (int i = 1; i <= ${BLUR_RADIUS}; ++i) {
    vec2 offset = float(i) * u_step;
    sum += (texture(u_source, uv + offset) + texture(u_source, uv - offset)) * WEIGHTS[i];
  }
  result = sum;
}`

/** Draws onto the canvas, whose bottom row is gl_FragCoord.y 0. */
const COMPOSITE_SHADER = `${FRAGMENT_HEADER}
uniform sampler2D u_frame;
uniform sampler2D u_mask;
uniform sampler2D u_background;
uniform sampler2D u_image;
// Scale and offset from frame to image coordinates, so the image fills the frame cropped rather than stretched; a
// zero scale shows the blurred background instead.
uniform vec4 u_cover;
void main() {
  vec2 uv = vec2(gl_FragCoord.x, u_size.y - gl_FragCoord.y) / u_size;
  vec3 sharp = texture(u_frame, uv).rgb;
  vec3 background;
  if (u_cover.x > 0.0) {
    background = texture(u_image, uv * u_cover.xy + u_cover.zw).rgb;
  } else {
    vec4 blurred = texture(u_background, uv);
    // Deep inside the person no background is near; the sharp picture shows there anyway.
    background = blurred.a > 0.004 ? blurred.rgb / blurred.a : sharp;
  }
  result = vec4(mix(background, sharp, person(texture(u_mask, uv).r, 0.25, 0.75)), 1.0);
}`

/**
 * Blurs or replaces what is behind the person in camera frames on the GPU: a selfie segmentation network finds the
 * person, the background is blurred at a quarter of the frame size or taken from an image, and the two are blended
 * along the network's confidence.
 */
export class BackgroundBlurRenderer {
  private readonly gl: WebGL2RenderingContext
  private readonly network: SegmentationNetwork
  private readonly vertexShader: WebGLShader
  private readonly frameTexture: WebGLTexture
  private readonly programs: Record<'input' | 'background' | 'blur' | 'composite', Program>
  private blurTargets: [Target, Target] | null = null
  private image: { readonly texture: WebGLTexture; readonly width: number; readonly height: number } | null = null

  constructor(
    private readonly canvas: OffscreenCanvas,
    model: Uint8Array,
  ) {
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      powerPreference: 'low-power',
    })
    if (!gl) throw new Error('WebGL 2 is unavailable')
    if (!gl.getExtension('EXT_color_buffer_float') && !gl.getExtension('EXT_color_buffer_half_float')) {
      throw new Error('This graphics driver cannot render to floating-point textures')
    }
    this.gl = gl
    this.network = new SegmentationNetwork(gl, parseTfliteModel(model))
    this.vertexShader = compileShader(gl, gl.VERTEX_SHADER, FULLSCREEN_VERTEX_SHADER)
    this.programs = {
      input: this.createProgram(INPUT_SHADER, ['u_frame']),
      background: this.createProgram(BACKGROUND_SHADER, ['u_frame', 'u_mask']),
      blur: this.createProgram(BLUR_SHADER, ['u_source']),
      composite: this.createProgram(COMPOSITE_SHADER, ['u_frame', 'u_mask', 'u_background', 'u_image']),
    }
    this.frameTexture = this.createTexture()
  }

  /** Replaces the background with `image`, scaled to fill the frame, or blurs it again when null. */
  setBackgroundImage(image: ImageBitmap | null): void {
    const gl = this.gl
    if (this.image) gl.deleteTexture(this.image.texture)
    this.image = null
    if (!image) return
    const texture = this.createTexture()
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image)
    // Images are usually larger than the frame; mipmaps keep them from aliasing when scaled down.
    gl.generateMipmap(gl.TEXTURE_2D)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
    this.image = { texture, width: image.width, height: image.height }
  }

  /** Returns `frame` with its background blurred or replaced and its timestamp kept; the caller still owns `frame`. */
  render(frame: VideoFrame): VideoFrame {
    const gl = this.gl
    const width = frame.displayWidth
    const height = frame.displayHeight
    if (!this.blurTargets || this.canvas.width != width || this.canvas.height != height) {
      this.canvas.width = width
      this.canvas.height = height
      this.resizeBlurTargets(width, height)
    }
    const [blurred, scratch] = this.blurTargets!
    const { blur, composite } = this.programs
    gl.bindTexture(gl.TEXTURE_2D, this.frameTexture)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, frame)

    const input = this.network.input
    this.draw(this.programs.input, { ...input, width: input.width * input.slices }, [this.frameTexture])
    this.network.run()
    const mask = this.network.output.texture
    if (!this.image) {
      this.draw(this.programs.background, blurred, [this.frameTexture, mask])
      this.draw(blur, scratch, [blurred.texture], () => gl.uniform2f(blur.step, 1 / scratch.width, 0))
      this.draw(blur, blurred, [scratch.texture], () => gl.uniform2f(blur.step, 0, 1 / blurred.height))
    }
    const cover = this.image ? coverTransform(width, height, this.image) : [0, 0, 0, 0]
    this.draw(
      composite,
      { framebuffer: null, width, height },
      [this.frameTexture, mask, blurred.texture, this.image?.texture ?? blurred.texture],
      () => gl.uniform4fv(composite.cover, cover),
    )

    if (gl.isContextLost()) throw new Error('The graphics context was lost')
    return new VideoFrame(this.canvas, {
      timestamp: frame.timestamp,
      ...(frame.duration !== null && { duration: frame.duration }),
    })
  }

  dispose(): void {
    const gl = this.gl
    this.network.dispose()
    this.deleteBlurTargets()
    this.setBackgroundImage(null)
    gl.deleteTexture(this.frameTexture)
    for (const { program } of Object.values(this.programs)) gl.deleteProgram(program)
    gl.deleteShader(this.vertexShader)
  }

  private draw(
    program: Program,
    target: { framebuffer: WebGLFramebuffer | null; width: number; height: number },
    textures: readonly WebGLTexture[],
    setUniforms = () => {},
  ) {
    const gl = this.gl
    gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer)
    gl.viewport(0, 0, target.width, target.height)
    gl.useProgram(program.program)
    textures.forEach((texture, unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit)
      gl.bindTexture(gl.TEXTURE_2D, texture)
    })
    gl.uniform2f(program.size, target.width, target.height)
    setUniforms()
    gl.drawArrays(gl.TRIANGLES, 0, 3)
  }

  private resizeBlurTargets(width: number, height: number) {
    this.deleteBlurTargets()
    const create = (): Target => {
      const gl = this.gl
      const texture = this.createTexture()
      const targetWidth = Math.ceil(width / BLUR_DOWNSCALE)
      const targetHeight = Math.ceil(height / BLUR_DOWNSCALE)
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA16F, targetWidth, targetHeight)
      const framebuffer = gl.createFramebuffer()!
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer)
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0)
      return { texture, framebuffer, width: targetWidth, height: targetHeight }
    }
    this.blurTargets = [create(), create()]
  }

  private deleteBlurTargets() {
    for (const target of this.blurTargets ?? []) {
      this.gl.deleteTexture(target.texture)
      this.gl.deleteFramebuffer(target.framebuffer)
    }
    this.blurTargets = null
  }

  private createTexture(): WebGLTexture {
    const gl = this.gl
    const texture = gl.createTexture()!
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    return texture
  }

  private createProgram(source: string, samplers: readonly string[]): Program {
    const gl = this.gl
    const program = linkProgram(gl, this.vertexShader, compileShader(gl, gl.FRAGMENT_SHADER, source))
    gl.useProgram(program)
    samplers.forEach((name, unit) => gl.uniform1i(gl.getUniformLocation(program, name), unit))
    return {
      program,
      size: gl.getUniformLocation(program, 'u_size'),
      step: gl.getUniformLocation(program, 'u_step'),
      cover: gl.getUniformLocation(program, 'u_cover'),
    }
  }
}

/** Scale and offset of frame coordinates that crop `image` to the frame's shape, centered, instead of stretching it. */
function coverTransform(width: number, height: number, image: { width: number; height: number }): number[] {
  const excess = image.width / image.height / (width / height)
  return excess > 1 ? [1 / excess, 1, (1 - 1 / excess) / 2, 0] : [1, excess, 0, (1 - excess) / 2]
}

function gaussianWeights(): number[] {
  const weights = Array.from({ length: BLUR_RADIUS + 1 }, (_, i) => Math.exp(-(i * i) / (2 * BLUR_SIGMA * BLUR_SIGMA)))
  const total = weights[0]! + 2 * weights.slice(1).reduce((sum, weight) => sum + weight, 0)
  return weights.map((weight) => weight / total)
}
