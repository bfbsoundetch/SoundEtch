import type { BackgroundBlurRequest, BackgroundBlurResponse } from './BackgroundBlurWorker'

/** A camera picture with its background blurred or replaced by an image, produced by a worker until stopped. */
export interface BackgroundBlur {
  /** The processed picture; frames keep the camera's capture timestamps. */
  readonly track: MediaStreamTrack
  /** Replaces the background with `image` from the next frames on, or blurs it again when null. */
  setImage(image: Blob | null): void
  /** Stops the processed track and the worker; the camera track is left as it is. */
  stop(): void
}

// Not in TypeScript's DOM library: Chromium's page-side breakout-box API.
type TrackProcessor = new (init: { track: MediaStreamTrack }) => { readonly readable: ReadableStream<VideoFrame> }
type TrackGenerator = new (init: {
  kind: 'video'
}) => MediaStreamTrack & { readonly writable: WritableStream<VideoFrame> }
const globals = globalThis as typeof globalThis & {
  MediaStreamTrackProcessor?: TrackProcessor
  MediaStreamTrackGenerator?: TrackGenerator
}

let support: Promise<boolean> | null = null

/** Whether this browser can process camera frames in a worker: Chromium's page-side API, or the standard one in workers. */
export function isBackgroundBlurSupported(): Promise<boolean> {
  support ??= detectSupport()
  return support
}

async function detectSupport(): Promise<boolean> {
  if (typeof OffscreenCanvas != 'function' || typeof VideoFrame != 'function') return false
  if (globals.MediaStreamTrackProcessor && globals.MediaStreamTrackGenerator) return true
  // Safari exposes the standard API only in workers.
  const probe =
    'postMessage(typeof MediaStreamTrackProcessor == "function" && typeof VideoTrackGenerator == "function")'
  const url = URL.createObjectURL(new Blob([probe], { type: 'text/javascript' }))
  const { promise, resolve } = Promise.withResolvers<boolean>()
  let worker: Worker | null = null
  try {
    worker = new Worker(url)
    worker.onmessage = (event) => resolve(event.data === true)
    worker.onerror = () => resolve(false)
    return await promise
  } catch {
    return false
  } finally {
    worker?.terminate()
    URL.revokeObjectURL(url)
  }
}

/**
 * Starts blurring the background of `camera`, or replacing it with `image`; the camera stays the caller's to stop.
 * Resolves once the model and image are loaded, so the track never shows an unprocessed frame; rejects when the blur
 * cannot run here. `onError` reports a later failure, after which the track gets no more frames.
 */
export async function startBackgroundBlur(
  camera: MediaStreamTrack,
  image: Blob | null,
  onError: (error: Error) => void,
): Promise<BackgroundBlur> {
  const worker = new Worker(new URL('./BackgroundBlurWorker.ts', import.meta.url), { type: 'module' })
  const ready = Promise.withResolvers<MediaStreamTrack>()
  let track: MediaStreamTrack | null = null
  let started = false
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    track?.stop()
    worker.postMessage({ type: 'stop' } satisfies BackgroundBlurRequest)
  }
  const fail = (error: Error) => {
    if (stopped) return
    if (started) onError(error)
    else ready.reject(error)
  }
  worker.onmessage = ({ data }: MessageEvent<BackgroundBlurResponse>) => {
    if (data.type == 'error') return fail(new Error(data.message))
    if (stopped) return data.track?.stop()
    track ??= data.track ?? null
    if (!track) return fail(new Error('The camera background worker returned no track'))
    started = true
    ready.resolve(track)
  }
  worker.onerror = (event) => {
    event.preventDefault()
    fail(new Error(event.message || 'The camera background worker failed'))
  }

  try {
    const { MediaStreamTrackProcessor: Processor, MediaStreamTrackGenerator: Generator } = globals
    if (Processor && Generator) {
      const { readable } = new Processor({ track: camera })
      const generator = new Generator({ kind: 'video' })
      track = generator
      const request: BackgroundBlurRequest = { type: 'start', image, readable, writable: generator.writable }
      worker.postMessage(request, [readable, generator.writable])
    } else {
      const clone = camera.clone()
      const request: BackgroundBlurRequest = { type: 'start', image, track: clone }
      try {
        worker.postMessage(request, [clone as unknown as Transferable])
      } catch (error) {
        // Without the standard API, tracks cannot be transferred to workers either.
        clone.stop()
        throw error
      }
    }
    const setImage = (image: Blob | null) =>
      worker.postMessage({ type: 'image', image } satisfies BackgroundBlurRequest)
    return { track: await ready.promise, setImage, stop }
  } catch (error) {
    stopped = true
    track?.stop()
    worker.terminate()
    throw error
  }
}
