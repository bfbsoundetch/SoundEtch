import { expect, importFile, test, toneFile } from './fixtures'

test('equalizer resizes with the panel and reflects undo while its audio context is suspended', async ({ page }) => {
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

  const editor = page.locator('.soundetch-eq')
  const body = page.locator('.equalizer-editor')
  const graph = editor.locator('.soundetch-eq-graph')
  await expect(graph).toBeVisible()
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
