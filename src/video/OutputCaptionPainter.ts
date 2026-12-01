import { DEFAULT_OUTPUT_CAPTIONS, type OutputCaptionCue, type OutputCaptionSettings } from '../project/OutputCaptions'
import { transcriptWordSeparator } from '../project/Transcription'

type CaptionContext = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D

interface CaptionLayout {
  cue: OutputCaptionCue
  fontFamily: string
  fontSize: number
  width: number
  height: number
  font: string
  scale: number
  edgeInset: number
  textHeight: number
  words: { text: string; x: number; y: number }[]
}

// A context retains only its current cue, never a project's transcript or settings/track references.
const layouts = new WeakMap<CaptionContext, CaptionLayout>()

function createLayout(
  context: CaptionContext,
  cue: OutputCaptionCue,
  settings: Readonly<OutputCaptionSettings>,
  width: number,
  height: number,
): CaptionLayout {
  const viewportScale = Math.min(width / 1920, height / 1080)
  const font = `700 ${settings.fontSize}px ${settings.fontFamily}`
  context.font = font
  const space = context.measureText(' ').width
  const widths: number[] = []
  // Each word's left edge on one unbroken line; Japanese and Chinese words have no space between them.
  const starts: number[] = []
  let lineEnd = 0
  let ascent = settings.fontSize * 0.8
  let descent = settings.fontSize * 0.2
  cue.words.forEach((word, index) => {
    const metrics = context.measureText(word.text)
    if (index > 0 && transcriptWordSeparator(cue.words[index - 1].text, word.text)) lineEnd += space
    starts.push(lineEnd)
    widths.push(metrics.width)
    lineEnd += metrics.width
    ascent = Math.max(ascent, metrics.actualBoundingBoxAscent)
    descent = Math.max(descent, metrics.actualBoundingBoxDescent)
  })
  const lineWidth = (start: number, end: number): number => starts[end - 1] + widths[end - 1] - starts[start]
  const availableWidth = width / viewportScale - 2 * 116
  const fullWidth = lineWidth(0, cue.words.length)
  let split = cue.words.length
  let widest = fullWidth
  if (fullWidth > availableWidth) {
    // The most balanced word-boundary split gives the largest legible font when two lines need shrinking.
    for (let index = 1; index < cue.words.length; ++index) {
      const candidate = Math.max(lineWidth(0, index), lineWidth(index, cue.words.length))
      if (candidate < widest) {
        widest = candidate
        split = index
      }
    }
  }
  const lines = split === cue.words.length ? [cue.words.length] : [split, cue.words.length]
  const lineHeight = Math.max(settings.fontSize, ascent + descent) * 1.25
  const textHeight = ascent + descent + (lines.length - 1) * lineHeight
  const shrink = Math.min(1, availableWidth / Math.max(1, widest), ((height / viewportScale) * 0.3) / textHeight)
  const scale = viewportScale * shrink
  const words: CaptionLayout['words'] = []
  let start = 0
  lines.forEach((end, line) => {
    const lineStart = -lineWidth(start, end) / 2 - starts[start]
    const wordY = -descent - (lines.length - line - 1) * lineHeight
    for (let index = start; index < end; ++index) {
      words.push({ text: cue.words[index].text, x: lineStart + starts[index], y: wordY })
    }
    start = end
  })
  return {
    cue,
    fontFamily: settings.fontFamily,
    fontSize: settings.fontSize,
    width,
    height,
    font,
    scale,
    edgeInset: 72 * viewportScale,
    textHeight: textHeight * scale,
    words,
  }
}

/** Paints the final, horizontally centered overlay in the supplied 16:9 viewport without clearing or resetting transforms. */
export function paintOutputCaption(
  context: CaptionContext,
  cue: OutputCaptionCue,
  activeWord: number,
  settings: Readonly<OutputCaptionSettings>,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  if (!settings.enabled || !cue.words.length || width <= 0 || height <= 0 || settings.fontSize <= 0) return
  context.save()
  try {
    context.textAlign = 'left'
    context.textBaseline = 'alphabetic'
    context.direction = 'ltr'
    context.fontKerning = 'normal'
    context.letterSpacing = '0px'
    let layout = layouts.get(context)
    if (
      !layout ||
      layout.cue !== cue ||
      layout.fontFamily !== settings.fontFamily ||
      layout.fontSize !== settings.fontSize ||
      layout.width !== width ||
      layout.height !== height
    ) {
      layout = createLayout(context, cue, settings, width, height)
      layouts.set(context, layout)
    }
    context.font = layout.font
    const bottom =
      settings.position === 'top'
        ? layout.edgeInset + layout.textHeight
        : settings.position === 'middle'
          ? (height + layout.textHeight) / 2
          : height - layout.edgeInset
    context.translate(x + width / 2, y + bottom)
    context.scale(layout.scale, layout.scale)
    context.globalCompositeOperation = 'source-over'
    context.shadowOffsetX = 0
    context.shadowOffsetY = 0
    const shadowScale = (settings.shadowSize ?? DEFAULT_OUTPUT_CAPTIONS.shadowSize!) / 100
    if (shadowScale > 0) {
      // Canvas blur is in device pixels, so scale it explicitly with the text.
      const shadowSize = settings.fontSize * layout.scale * shadowScale
      const shadowColor = settings.shadowColor ?? '#000000'
      context.fillStyle = shadowColor
      context.shadowColor = shadowColor
      // An extra-wide glow surrounds the broad halo and two dense inner passes.
      for (let pass = 0; pass < 4; ++pass) {
        context.shadowBlur = shadowSize * (pass === 0 ? 0.7 : pass === 1 ? 0.35 : 0.12)
        for (const word of layout.words) context.fillText(word.text, word.x, word.y)
      }
    }
    // Paint every halo before the crisp fills so neighboring shadows cannot muddy them.
    context.shadowColor = 'transparent'
    context.shadowBlur = 0
    for (let index = 0; index < layout.words.length; ++index) {
      const word = layout.words[index]
      context.fillStyle = index === activeWord ? settings.highlightColor : settings.color
      context.fillText(word.text, word.x, word.y)
    }
  } finally {
    context.restore()
  }
}
