/// <reference lib="webworker" />

import { BackgroundBlurRenderer } from './BackgroundBlurRenderer'
import modelUrl from './selfie_segmenter_landscape.tflite?url'

/**
 * Chromium hands over its page-side track processor's frames and track generator's sink; Safari, which exposes the
 * standard API only in workers, hands over a clone of the camera track and gets the blurred track back.
 */
export type BackgroundBlurRequest =
  | {
      readonly type: 'start'
      readonly readable: ReadableStream<VideoFrame>
      readonly writable: WritableStream<VideoFrame>
    }
  | { readonly type: 'start'; readonly track: MediaStreamTrack }
  | { readonly type: 'stop' }

/** `error` before `ready` means the blur never started; after it, that the blurred track no longer gets frames. */
export type BackgroundBlurResponse =
  { readonly type: 'ready'; readonly track?: MediaStreamTrack } | { readonly type: 'error'; readonly message: string }

type StartRequest = Extract<BackgroundBlurRequest, { type: 'start' }>

// Not in TypeScript's libraries: the standard worker-side track API (Safari 18).
declare const MediaStreamTrackProcessor: new (init: { track: MediaStreamTrack }) => {
  readonly readable: ReadableStream<VideoFrame>
}
declare const VideoTrackGenerator: new () => {
  readonly track: MediaStreamTrack
  readonly writable: WritableStream<VideoFrame>
}

const worker = self as unknown as DedicatedWorkerGlobalScope
let stopped = false
let source: MediaStreamTrack | null = null
let reader: ReadableStreamDefaultReader<VideoFrame> | null = null

worker.onmessage = ({ data }: MessageEvent<BackgroundBlurRequest>) => {
  if (data.type == 'stop') {
    stopped = true
    source?.stop()
    void reader?.cancel().catch(() => {})
    return
  }
  run(data)
    .catch((error: unknown) =>
      respond({ type: 'error', message: error instanceof Error ? error.message : String(error) }),
    )
    .finally(() => {
      source?.stop()
      worker.close()
    })
}

function respond(response: BackgroundBlurResponse, transfer: Transferable[] = []) {
  worker.postMessage(response, transfer)
}

async function run(request: StartRequest) {
  if ('track' in request) source = request.track
  const response = await fetch(modelUrl)
  if (!response.ok) throw new Error(`The segmentation model could not be loaded (HTTP ${response.status})`)
  const model = new Uint8Array(await response.arrayBuffer())
  if (stopped) return
  const renderer = new BackgroundBlurRenderer(new OffscreenCanvas(1, 1), model)
  try {
    // Drivers compile shaders on first use; doing that now keeps the first camera frame from arriving late.
    const blank = new VideoFrame(new Uint8Array(4 * 16 * 9), {
      format: 'RGBA',
      codedWidth: 16,
      codedHeight: 9,
      timestamp: 0,
    })
    try {
      renderer.render(blank).close()
    } finally {
      blank.close()
    }
    let readable: ReadableStream<VideoFrame>
    let writable: WritableStream<VideoFrame>
    if ('track' in request) {
      readable = new MediaStreamTrackProcessor({ track: request.track }).readable
      const generator = new VideoTrackGenerator()
      writable = generator.writable
      respond({ type: 'ready', track: generator.track }, [generator.track as unknown as Transferable])
    } else {
      ;({ readable, writable } = request)
      respond({ type: 'ready' })
    }
    reader = readable.getReader()
    const writer = writable.getWriter()
    // A slow frame holds up only this loop: the processor drops the frames that queue up meanwhile.
    while (!stopped) {
      const { done, value: frame } = await reader.read()
      if (done) break
      let blurred: VideoFrame
      try {
        blurred = renderer.render(frame)
      } finally {
        frame.close()
      }
      // The generator closes the frames written to it.
      await writer.write(blurred)
    }
  } finally {
    renderer.dispose()
  }
}
