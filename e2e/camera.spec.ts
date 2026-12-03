import type { Locator, Page } from '@playwright/test'
import { expect, importFile, test, toneFile } from './fixtures'

test.use({ permissions: ['microphone', 'camera'] })

/** A single opaque red pixel. */
const RED_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==',
  'base64',
)

/** Sets Settings › Camera › Background, choosing `image` first when given. */
async function setCameraBackground(page: Page, background: 'None' | 'Blur' | 'Image', image?: Buffer) {
  await page.getByRole('button', { name: 'Main menu' }).click()
  await page.locator('#menu-dropdown').getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  const select = dialog.getByLabel('Background', { exact: true })
  if (!(await select.isVisible())) await dialog.getByText('Camera', { exact: true }).click()
  if (image) {
    const fileChooser = page.waitForEvent('filechooser')
    await dialog.getByRole('button', { name: 'Choose image…' }).click()
    await (await fileChooser).setFiles({ name: 'background.png', mimeType: 'image/png', buffer: image })
    await expect(select).toHaveValue('image')
  }
  await select.selectOption({ label: background })
  await dialog.getByRole('button', { name: 'Apply' }).click()
  await expect(dialog).toBeHidden()
}

/**
 * The mean color, and the mean color change between neighboring pixels, around the timestamp that Chromium's fake
 * camera draws in its top-left corner. The segmentation model takes none of that corner for a person.
 */
function corner(picture: Locator): Promise<{ color: number[]; detail: number }> {
  return picture.evaluate(async (video: HTMLVideoElement) => {
    await new Promise((resolve) => video.requestVideoFrameCallback(resolve))
    const width = Math.round(video.videoWidth * 0.3)
    const height = Math.round(video.videoHeight * 0.08)
    const context = new OffscreenCanvas(width, height).getContext('2d')!
    context.drawImage(video, 0, 0)
    const { data } = context.getImageData(0, 0, width, height)
    const color = [0, 0, 0]
    let detail = 0
    for (let i = 0; i < data.length; i += 4) {
      for (let channel = 0; channel < 3; channel++) {
        color[channel]! += data[i + channel]! / (width * height)
        if (i > 0) detail += Math.abs(data[i + channel]! - data[i + channel - 4]!) / (width * height)
      }
    }
    return { color, detail }
  })
}

test('the camera background is blurred or replaced by an image until set back to none', async ({ page }) => {
  // The top panel, which shows the camera's picture, is hidden on the welcome page.
  await importFile(page, toneFile)
  await setCameraBackground(page, 'Blur')
  await page.getByRole('button', { name: 'Enable Camera' }).click()
  const picture = page.getByLabel('Microphone and camera picture')
  await expect(picture).toBeVisible()
  const blurred = (await corner(picture)).detail

  // Applying the setting changes the running camera's picture: here, the corner turns the image's red.
  await setCameraBackground(page, 'Image', RED_PNG)
  await expect
    .poll(async () => {
      const [red, green, blue] = (await corner(picture)).color
      return red! > 200 && green! + blue! < 40
    })
    .toBe(true)

  await setCameraBackground(page, 'None')
  await expect.poll(async () => (await corner(picture)).detail).toBeGreaterThan(4 * blurred + 1)
})
