import { startBackgroundBlur, type BackgroundBlur } from '../backgroundblur/BackgroundBlur'
import { cameraSettings } from '../ui/CameraSettings'
import { NotificationsController } from '../ui/NotificationsController'

/** Where a camera puts its picture: LocalMediaStreams' stream, whose listeners it notifies. */
export interface LocalCameraHost {
  /** `next` takes `previous`'s place as the camera's picture; `previous` is null when the camera opens. */
  replaceTrack(previous: MediaStreamTrack | null, next: MediaStreamTrack): void
  /** The camera ended on its own, because the device went away or its background blur failed. */
  ended(): void
}

/**
 * This machine's camera and, while Settings › Camera › Background blur is on, the worker that blurs its background.
 * The page gets the blurred track then, so it never sees the unblurred picture; changing the setting swaps the track.
 */
export class LocalCamera {
  private blur: BackgroundBlur | null = null
  private closed = false
  /** Serializes turning the blur on and off. */
  private blurChange = Promise.resolve()
  private removeSettingsListener = () => {}

  private constructor(
    private readonly device: MediaStreamTrack,
    private readonly host: LocalCameraHost,
  ) {}

  /** Opens the camera and hands its picture to `host`. When the blur cannot start, the camera stays off and this rejects. */
  static async open(host: LocalCameraHost): Promise<LocalCamera> {
    if (!navigator.mediaDevices.getUserMedia) {
      throw Error('Device recording not supported by the browser.')
    }
    const mediaStream = await navigator.mediaDevices.getUserMedia({
      // Recordings keep this resolution; meeting connections scale it down as their bandwidth requires.
      video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
    })
    const camera = new LocalCamera(mediaStream.getVideoTracks()[0]!, host)
    if (cameraSettings.current.backgroundBlur) {
      try {
        camera.blur = await camera.startBlur()
      } catch (error) {
        // An unblurred picture would show what the blur was turned on to hide.
        camera.device.stop()
        const message =
          `The camera stays off because background blur could not start (${errorMessage(error)}). ` +
          'Turn background blur off in Settings › Camera to use the camera without it.'
        NotificationsController.showErrorMessage(message)
        throw new Error(message)
      }
    }
    camera.device.onended = () => camera.end()
    camera.removeSettingsListener = cameraSettings.addChangeListener(() => camera.updateBlur())
    host.replaceTrack(null, camera.track)
    // The setting may have changed while the blur started.
    camera.updateBlur()
    return camera
  }

  /** The picture the page uses: blurred while the blur is on, else the camera's own. */
  get track(): MediaStreamTrack {
    return this.blur?.track ?? this.device
  }

  /** Stops the camera and its blur. */
  close(): void {
    if (this.closed) return
    this.closed = true
    this.removeSettingsListener()
    this.device.stop()
    this.blur?.stop()
  }

  private end() {
    if (!this.closed) this.host.ended()
  }

  private startBlur(): Promise<BackgroundBlur> {
    return startBackgroundBlur(this.device, (error) => {
      if (this.closed) return
      NotificationsController.showErrorMessage(
        `Background blur stopped, so the camera was turned off: ${error.message}`,
      )
      this.end()
    })
  }

  private updateBlur() {
    this.blurChange = this.blurChange
      .then(() => this.applyBlur())
      .catch((error: unknown) => {
        NotificationsController.showErrorMessage(`Background blur: ${errorMessage(error)}`)
      })
  }

  /** Starts or stops the blur as the setting now says, swapping the page's track. */
  private async applyBlur() {
    const wanted = cameraSettings.current.backgroundBlur
    if (this.closed || wanted == (this.blur !== null)) return
    const previous = this.blur
    let next: BackgroundBlur | null = null
    if (wanted) {
      try {
        next = await this.startBlur()
      } catch (error) {
        NotificationsController.showErrorMessage(`Background blur could not start: ${errorMessage(error)}`)
        return
      }
      if (this.closed) return next.stop()
    }
    const previousTrack = this.track
    this.blur = next
    this.host.replaceTrack(previousTrack, this.track)
    previous?.stop()
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
