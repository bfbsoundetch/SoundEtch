export interface CameraSettings {
  /** Whether the camera picture, wherever it is shown, recorded, or sent, blurs what is behind the person. */
  readonly backgroundBlur: boolean
}

const CAMERA_SETTINGS_STORAGE_KEY = 'soundetch.camera-settings'

export const DEFAULT_CAMERA_SETTINGS: CameraSettings = Object.freeze({ backgroundBlur: false })

function normalizeCameraSettings(value: unknown): CameraSettings {
  const candidate = value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return Object.freeze({ backgroundBlur: candidate.backgroundBlur === true })
}

function loadStoredSettings(): CameraSettings {
  try {
    const stored = window.localStorage.getItem(CAMERA_SETTINGS_STORAGE_KEY)
    return stored === null ? DEFAULT_CAMERA_SETTINGS : normalizeCameraSettings(JSON.parse(stored))
  } catch {
    return DEFAULT_CAMERA_SETTINGS
  }
}

/** Camera preferences, kept in this browser; listeners apply a change to a camera that is already on. */
class CameraSettingsStore {
  private settings = loadStoredSettings()
  private readonly listeners = new Set<(settings: CameraSettings) => void>()

  get current(): CameraSettings {
    return this.settings
  }

  set(settings: CameraSettings): void {
    this.update(normalizeCameraSettings(settings))
    try {
      window.localStorage.setItem(CAMERA_SETTINGS_STORAGE_KEY, JSON.stringify(this.settings))
    } catch {
      // The in-memory setting remains usable when browser storage is unavailable.
    }
  }

  reset(): void {
    this.update(DEFAULT_CAMERA_SETTINGS)
    try {
      window.localStorage.removeItem(CAMERA_SETTINGS_STORAGE_KEY)
    } catch {
      // The in-memory setting still resets when browser storage is unavailable.
    }
  }

  addChangeListener(listener: (settings: CameraSettings) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private update(settings: CameraSettings) {
    const changed = settings.backgroundBlur !== this.settings.backgroundBlur
    this.settings = settings
    if (changed) for (const listener of this.listeners) listener(settings)
  }
}

export const cameraSettings = new CameraSettingsStore()
