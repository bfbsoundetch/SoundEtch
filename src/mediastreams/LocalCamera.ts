import { startBackgroundBlur, type BackgroundBlur } from '../backgroundblur/BackgroundBlur'
import { cameraBackgroundImage, cameraSettings } from '../ui/CameraSettings'
import { NotificationsController } from '../ui/NotificationsController'

/** Where a camera puts its picture: LocalMediaStreams' stream, whose listeners it notifies. */
export interface LocalCameraHost {
  /** `next` takes `previous`'s place as the camera's picture; `previous` is null when the camera opens. */
  replaceTrack(previous: MediaStreamTrack | null, next: MediaStreamTrack): void
  /** The camera ended on its own, because the device went away or its background effect failed. */
  ended(): void
}

/**
 * This machine's camera and, while Settings › Camera › Background blurs or replaces the background, the worker that
 * does so. The page gets the processed track then, so it never sees what the setting hides. Switching between blur
 * and image keeps the worker; turning the effect on or off swaps the track.
 */
export class LocalCamera {
  private blur: BackgroundBlur | null = null
  /** The image the worker shows in place of the background, null while it blurs. */
  private image: Blob | null = null
  private closed = false
  /** Serializes background changes. */
  private backgroundChange = Promise.resolve()
  private removeListeners = () => {}

  private constructor(
    private readonly device: MediaStreamTrack,
    private readonly host: LocalCameraHost,
  ) {}

  /**
   * Opens the camera and hands its picture to `host`. When its background cannot be blurred or replaced as set, the
   * camera stays off and this rejects.
   */
  static async open(host: LocalCameraHost): Promise<LocalCamera> {
    if (!navigator.mediaDevices.getUserMedia) {
      throw Error('Device recording not supported by the browser.')
    }
    const mediaStream = await navigator.mediaDevices.getUserMedia({
      // Recordings keep this resolution; meeting connections scale it down as their bandwidth requires.
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
    })
    const camera = new LocalCamera(mediaStream.getVideoTracks()[0]!, host)
    const background = cameraSettings.current.background
    if (background != 'none') {
      try {
        const image = background == 'image' ? await cameraBackgroundImage.get() : null
        camera.blur = await camera.startBlur(image)
        camera.image = image
      } catch (error) {
        // An unprocessed picture would show what the setting is there to hide.
        camera.device.stop()
        const message =
          `The camera stays off because its background could not be blurred or replaced (${errorMessage(error)}). ` +
          'Set Settings › Camera › Background to None to use the camera without it.'
        NotificationsController.showErrorMessage(message)
        throw new Error(message)
      }
    }
    camera.device.onended = () => camera.end()
    const update = () => camera.updateBackground()
    const removers = [cameraSettings.addChangeListener(update), cameraBackgroundImage.addChangeListener(update)]
    camera.removeListeners = () => removers.forEach((remove) => remove())
    host.replaceTrack(null, camera.track)
    // The setting or image may have changed while the worker started.
    camera.updateBackground()
    return camera
  }

  /** The picture the page uses: processed while the background is blurred or replaced, else the camera's own. */
  get track(): MediaStreamTrack {
    return this.blur?.track ?? this.device
  }

  /** Stops the camera and its worker. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.removeListeners()
    this.device.stop()
    this.blur?.stop()
  }

  private end() {
    if (!this.closed) this.host.ended()
  }

  /** A missing image blurs the background instead. */
  private startBlur(image: Blob | null): Promise<BackgroundBlur> {
    return startBackgroundBlur(this.device, image, (error) => {
      if (this.closed) return
      NotificationsController.showErrorMessage(
        `The camera was turned off because its background could no longer be blurred or replaced: ${error.message}`,
      )
      this.end()
    })
  }

  private updateBackground() {
    this.backgroundChange = this.backgroundChange
      .then(() => this.applyBackground())
      .catch((error: unknown) => {
        NotificationsController.showErrorMessage(`Camera background: ${errorMessage(error)}`)
      })
  }

  /** Applies the setting and image: a running worker switches between them, turning it on or off swaps the track. */
  private async applyBackground() {
    const background = cameraSettings.current.background
    const image = background == 'image' ? await cameraBackgroundImage.get() : null
    if (this.closed || (background == 'none' && !this.blur)) return
    if (background != 'none' && this.blur) {
      if (image !== this.image) {
        this.image = image
        this.blur.setImage(image)
      }
      return
    }
    const previous = this.blur
    let next: BackgroundBlur | null = null
    if (background != 'none') {
      try {
        next = await this.startBlur(image)
      } catch (error) {
        NotificationsController.showErrorMessage(
          `The camera background could not be blurred or replaced: ${errorMessage(error)}`,
        )
        return
      }
      if (this.closed) return next.stop()
    }
    const previousTrack = this.track
    this.blur = next
    this.image = image
    this.host.replaceTrack(previousTrack, this.track)
    previous?.stop()
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
