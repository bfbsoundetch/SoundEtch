import { NotificationsController } from './NotificationsController'

/** What the camera picture shows behind the person: the room as it is, the room blurred, or the stored image. */
export type CameraBackground = 'none' | 'blur' | 'image'

const CAMERA_BACKGROUNDS: readonly CameraBackground[] = ['none', 'blur', 'image']

export interface CameraSettings {
  /** Applies wherever the camera picture is shown, recorded, or sent. */
  readonly background: CameraBackground
}

const CAMERA_SETTINGS_STORAGE_KEY = 'soundetch.camera-settings'

export const DEFAULT_CAMERA_SETTINGS: CameraSettings = Object.freeze({ background: 'none' })

function normalizeCameraSettings(value: unknown): CameraSettings {
  const candidate = value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  // The previous release saved only whether to blur; keeping that on keeps hidden what its users chose to hide.
  const stored = candidate.background ?? (candidate.backgroundBlur === true ? 'blur' : undefined)
  const background = CAMERA_BACKGROUNDS.find((option) => option === stored) ?? 'none'
  return Object.freeze({ background })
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
    const changed = settings.background !== this.settings.background
    this.settings = settings
    if (changed) for (const listener of this.listeners) listener(settings)
  }
}

export const cameraSettings = new CameraSettingsStore()

/**
 * Cache Storage keeps the image: Safari before 26 cannot write OPFS files from the page. The key resolves against the
 * page's URL.
 */
const IMAGE_CACHE = 'soundetch-camera'
const IMAGE_KEY = 'camera-background-image'
/** Stored images are scaled down to what covers the largest camera picture recorded. */
const IMAGE_WIDTH = 1920
const IMAGE_HEIGHT = 1080

/** The image that an 'image' background shows, kept in this browser's storage. */
class CameraBackgroundImageStore {
  private image: Promise<Blob | null> | null = null
  private readonly listeners = new Set<() => void>()

  /** The stored image, or null when none was chosen; the same Blob until another image is stored. */
  get(): Promise<Blob | null> {
    this.image ??= caches
      .open(IMAGE_CACHE)
      .then((cache) => cache.match(IMAGE_KEY))
      .then((response) => response?.blob() ?? null)
      .catch(() => null)
    return this.image
  }

  /** Stores `file` in place of the current image; rejects when the browser cannot open it as an image. */
  async set(file: Blob): Promise<void> {
    const image = await scaleDown(file)
    await (await caches.open(IMAGE_CACHE)).put(IMAGE_KEY, new Response(image))
    this.image = Promise.resolve(image)
    for (const listener of this.listeners) listener()
  }

  addChangeListener(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
}

export const cameraBackgroundImage = new CameraBackgroundImageStore()

/** Stores the image chosen in the file `input`, reporting a file that is not one; resolves whether it was stored. */
export async function storeChosenBackgroundImage(input: HTMLInputElement): Promise<boolean> {
  const file = input.files?.[0]
  // Lets the same file be chosen again later.
  input.value = ''
  if (!file) return false
  try {
    await cameraBackgroundImage.set(file)
    return true
  } catch (error) {
    NotificationsController.showErrorMessage(
      `The background image could not be stored: ${error instanceof Error ? error.message : String(error)}`,
    )
    return false
  }
}

/** `file` as a JPEG no larger than it takes to cover IMAGE_WIDTH×IMAGE_HEIGHT. */
async function scaleDown(file: Blob): Promise<Blob> {
  let bitmap: ImageBitmap
  try {
    bitmap = await createImageBitmap(file)
  } catch {
    throw new Error('The browser cannot open this file as an image.')
  }
  try {
    const scale = Math.min(1, Math.max(IMAGE_WIDTH / bitmap.width, IMAGE_HEIGHT / bitmap.height))
    const canvas = new OffscreenCanvas(
      Math.max(1, Math.round(bitmap.width * scale)),
      Math.max(1, Math.round(bitmap.height * scale)),
    )
    const context = canvas.getContext('2d')!
    context.imageSmoothingQuality = 'high'
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    return await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.9 })
  } finally {
    bitmap.close()
  }
}
