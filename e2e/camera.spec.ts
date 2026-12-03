import type { Locator, Page } from '@playwright/test'
import { expect, importFile, test, toneFile } from './fixtures'

test.use({ permissions: ['microphone', 'camera'] })

async function setBackgroundBlur(page: Page, on: boolean) {
  await page.getByRole('button', { name: 'Main menu' }).click()
  await page.locator('#menu-dropdown').getByRole('button', { name: 'Settings', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'Settings', exact: true })
  const checkbox = dialog.getByRole('checkbox', { name: 'Background blur' })
  if (!(await checkbox.isVisible())) await dialog.getByText('Camera', { exact: true }).click()
  await checkbox.setChecked(on)
  await dialog.getByRole('button', { name: 'Apply' }).click()
  await expect(dialog).toBeHidden()
}

/**
 * Mean color change between neighboring pixels around the timestamp that Chromium's fake camera draws in its top-left
 * corner. The segmentation model takes none of that corner for a person, so blurring flattens it.
 */
function timestampDetail(picture: Locator): Promise<number> {
  return picture.evaluate(async (video: HTMLVideoElement) => {
    await new Promise((resolve) => video.requestVideoFrameCallback(resolve))
    const width = Math.round(video.videoWidth * 0.3)
    const height = Math.round(video.videoHeight * 0.08)
    const context = new OffscreenCanvas(width, height).getContext('2d')!
    context.drawImage(video, 0, 0)
    const { data } = context.getImageData(0, 0, width, height)
    let sum = 0
    for (let i = 4; i < data.length; i += 4) {
      sum +=
        Math.abs(data[i]! - data[i - 4]!) +
        Math.abs(data[i + 1]! - data[i - 3]!) +
        Math.abs(data[i + 2]! - data[i - 2]!)
    }
    return sum / (width * height)
  })
}

test('background blur softens the camera picture until it is turned off', async ({ page }) => {
  // The top panel, which shows the camera's picture, is hidden on the welcome page.
  await importFile(page, toneFile)
  await setBackgroundBlur(page, true)
  await page.getByRole('button', { name: 'Enable Camera' }).click()
  const picture = page.getByLabel('Microphone and camera picture')
  await expect(picture).toBeVisible()
  const blurred = await timestampDetail(picture)

  // Applying the setting swaps the running camera's picture back to the sharp one.
  await setBackgroundBlur(page, false)
  await expect.poll(() => timestampDetail(picture)).toBeGreaterThan(4 * blurred + 1)
})
