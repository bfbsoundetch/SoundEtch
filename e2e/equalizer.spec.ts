import type { Page } from '@playwright/test'
import { expect, importFile, test, toneFile } from './fixtures'

async function openEqualizer(page: Page) {
  await page.setViewportSize({ width: 1280, height: 900 })
  await importFile(page, toneFile)
  await page.getByRole('button', { name: 'Effects', exact: true }).first().click()
  await page.getByRole('button', { name: 'Add New Effect' }).click()
  await page
    .locator('.effect-catalog-item')
    .filter({ has: page.getByText('Equalizer', { exact: true }) })
    .getByRole('button', { name: 'Add to track' })
    .click()
  await page.locator('.effect-chain-open').click()
  return page.locator('.soundetch-eq')
}

test('equalizer resizes with the panel and reflects undo while its audio context is suspended', async ({ page }) => {
  const editor = await openEqualizer(page)
  const body = page.locator('.equalizer-editor')
  const graph = editor.locator('.soundetch-eq-graph')
  await expect(graph).toBeVisible()
  const sidebar = editor.locator('.soundetch-eq-sidebar')
  const sidebarBox = (await sidebar.boundingBox())!
  const graphBox = (await graph.boundingBox())!
  expect(sidebarBox.x + sidebarBox.width).toBeLessThanOrEqual(graphBox.x)
  expect(Math.abs(sidebarBox.y - graphBox.y)).toBeLessThanOrEqual(1)
  await expect
    .poll(() => body.evaluate((element) => element.scrollHeight - element.clientHeight))
    .toBeLessThanOrEqual(1)
  const halfHeight = (await graph.boundingBox())!.height
  await page.getByRole('button', { name: 'Increase panel height' }).click()
  await expect.poll(async () => (await graph.boundingBox())!.height).toBeGreaterThan(halfHeight + 200)

  await editor.getByRole('button', { name: 'Band 2', exact: true }).click()
  await expect(editor.getByRole('combobox', { name: 'Slope', exact: true })).toBeHidden()
  const gain = editor.getByLabel('Gain (dB)', { exact: true })
  await gain.fill('6')
  await gain.press('Enter')
  await editor.getByRole('button', { name: 'Band 2', exact: true }).click()
  await page.keyboard.press('ControlOrMeta+z')
  await expect(gain).toHaveValue('0')
  await page.keyboard.press('ControlOrMeta+Shift+z')
  await expect(gain).toHaveValue('6')

  const frequency = editor.getByLabel('Frequency (Hz)', { exact: true })
  const handle = editor.locator('.soundetch-eq-handle').nth(1)
  const originalFrequency = Number(await frequency.inputValue())
  let box = (await handle.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height / 2, { steps: 8 })
  await page.mouse.up()
  await expect.poll(async () => Number(await frequency.inputValue())).toBeGreaterThan(originalFrequency)

  const draggedFrequency = await frequency.inputValue()
  box = (await handle.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2 + 15, { steps: 6 })
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(frequency).toHaveValue(draggedFrequency)

  // A release can carry the final position before any intermediate move was delivered.
  // Native CDP input keeps pointer capture real while making this case deterministic.
  const input = await page.context().newCDPSession(page)
  box = (await handle.boundingBox())!
  const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  const end = { x: start.x + 60, y: start.y - 20 }
  await input.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...start })
  await input.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...start, button: 'left', clickCount: 1 })
  await input.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...end, button: 'left', clickCount: 1 })
  await input.detach()
  await expect.poll(async () => Number(await frequency.inputValue())).toBeGreaterThan(Number(draggedFrequency))
  await expect
    .poll(async () => {
      const moved = (await handle.boundingBox())!
      return Math.abs(moved.x + moved.width / 2 - end.x)
    })
    .toBeLessThanOrEqual(1)
  const rapidFrequency = await frequency.inputValue()
  const rapidGain = await gain.inputValue()

  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await page.locator('.effect-chain-open').click()
  await editor.getByRole('button', { name: 'Band 2', exact: true }).click()
  await expect(frequency).toHaveValue(rapidFrequency)
  await expect(gain).toHaveValue(rapidGain)
  await page.keyboard.press('ControlOrMeta+z')
  await expect(frequency).toHaveValue(draggedFrequency)
  await page.keyboard.press('ControlOrMeta+Shift+z')
  await expect(frequency).toHaveValue(rapidFrequency)

  await editor.getByRole('button', { name: 'High-pass', exact: true }).click()
  await expect(editor.getByRole('combobox', { name: 'Shape', exact: true })).toBeHidden()
  await expect(gain).toBeHidden()
  await editor.getByLabel('Enabled', { exact: true }).check()
  await editor.getByRole('combobox', { name: 'Slope', exact: true }).selectOption('24')
  await expect(editor.getByRole('combobox', { name: 'Slope', exact: true })).toHaveValue('24')

  await page.getByRole('button', { name: 'Decrease panel height' }).click()
  await expect.poll(async () => Math.abs((await graph.boundingBox())!.height - halfHeight)).toBeLessThanOrEqual(1)
  await expect
    .poll(() => body.evaluate((element) => element.scrollHeight - element.clientHeight))
    .toBeLessThanOrEqual(1)
})

test('equalizer retains its last preview when Chrome drops pointerup and releases capture', async ({ page }) => {
  const editor = await openEqualizer(page)
  const band = editor.getByRole('button', { name: 'Band 2', exact: true })
  await band.click()
  const frequency = editor.getByLabel('Frequency (Hz)', { exact: true })
  const gain = editor.getByLabel('Gain (dB)', { exact: true })
  const initialFrequency = await frequency.inputValue()
  const initialGain = await gain.inputValue()
  const handle = editor.locator('.soundetch-eq-handle').nth(1)
  const box = (await handle.boundingBox())!
  const start = { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  await page.mouse.move(start.x, start.y)
  await page.mouse.down()
  await page.mouse.move(start.x + 60, start.y - 20, { steps: 4 })
  await expect.poll(async () => Number(await frequency.inputValue())).toBeGreaterThan(Number(initialFrequency))
  const previewFrequency = await frequency.inputValue()
  const previewGain = await gain.inputValue()

  // Drop delivery of pointerup, not the native release: Chromium must still end
  // the real pointer capture, exactly as in the macOS missing-pointerup case.
  await page.evaluate(() => {
    window.addEventListener('pointerup', (event) => event.stopImmediatePropagation(), { capture: true, once: true })
  })
  await page.mouse.up()
  await expect(band).toBeEnabled()
  await page.mouse.move(start.x + 140, start.y - 40)
  await expect(frequency).toHaveValue(previewFrequency)
  await expect(gain).toHaveValue(previewGain)

  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await page.locator('.effect-chain-open').click()
  await band.click()
  await expect(frequency).toHaveValue(previewFrequency)
  await expect(gain).toHaveValue(previewGain)
  await page.keyboard.press('ControlOrMeta+z')
  await expect(frequency).toHaveValue(initialFrequency)
  await expect(gain).toHaveValue(initialGain)
  await page.keyboard.press('ControlOrMeta+Shift+z')
  await expect(frequency).toHaveValue(previewFrequency)
  await expect(gain).toHaveValue(previewGain)
})

test('equalizer releases and panel resizes paint without dimmed controls or blank canvases', async ({ page }) => {
  const editor = await openEqualizer(page)
  const graph = editor.locator('.soundetch-eq-graph')
  await expect(graph).toBeVisible()
  const probe = await page.evaluateHandle(() => {
    const editor = document.querySelector('.soundetch-eq')!
    const graph = editor.querySelector('.soundetch-eq-graph')!
    const state = { flashes: new Array<string>(), resizes: 0 }
    const flashes = state.flashes
    // Disabling controls while an edit saves dims them for a frame and drops the handle's focus.
    new MutationObserver((records) => {
      for (const { target } of records) {
        if (target instanceof Element && target.matches(':disabled')) flashes.push(`disabled ${target.className}`)
      }
    }).observe(editor, { attributes: true, attributeFilter: ['disabled'], subtree: true })
    // Created after the editor's observer, so it sees each resized frame just before it paints.
    const canvases = graph.querySelectorAll('canvas')
    const grid = canvases[0]
    const response = canvases[2]
    const blank = (canvas: HTMLCanvasElement) => {
      const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height).data
      for (let index = 3; index < pixels.length; index += 4) if (pixels[index]) return false
      return true
    }
    new ResizeObserver(() => {
      state.resizes++
      if (blank(grid) || blank(response)) flashes.push(`blank canvas at ${graph.clientHeight}px`)
    }).observe(graph)
    return state
  })

  await editor.getByRole('button', { name: 'Band 2', exact: true }).click()
  const frequency = editor.getByLabel('Frequency (Hz)', { exact: true })
  const handle = editor.locator('.soundetch-eq-handle').nth(1)
  const box = (await handle.boundingBox())!
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  await page.mouse.down()
  await page.mouse.move(box.x + box.width / 2 + 50, box.y + box.height / 2 - 20, { steps: 5 })
  await page.mouse.up()
  await expect(handle).toBeFocused()
  const released = Number(await frequency.inputValue())
  // The released edit may still be saving; keyboard adjustment resumes on the same handle afterwards.
  await expect
    .poll(async () => {
      await page.keyboard.press('ArrowRight')
      return Number(await frequency.inputValue())
    })
    .toBeGreaterThan(released)

  const halfHeight = (await graph.boundingBox())!.height
  await page.getByRole('button', { name: 'Increase panel height' }).click()
  await expect.poll(async () => (await graph.boundingBox())!.height).toBeGreaterThan(halfHeight + 200)
  await page.getByRole('button', { name: 'Decrease panel height' }).click()
  await expect.poll(async () => Math.abs((await graph.boundingBox())!.height - halfHeight)).toBeLessThanOrEqual(1)
  expect(await probe.evaluate((state) => state.resizes)).toBeGreaterThan(2)
  expect(await probe.evaluate((state) => state.flashes)).toEqual([])
})
