import type { EffectEditorContext } from '../../Effect'
import type { EqualizerRuntime } from './EqualizerRuntime'
import { getBandLabel, type EqFilterSpec, type EqParameter, type EqSpec } from './spec'

const PARAMETERS: EqParameter[] = ['frequency', 'gain', 'Q']
const MIN_FREQUENCY = 10
const GAIN_RANGE = 18
const RESPONSE_POINTS = 512
const FREQUENCY_MARKS = [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]
const DASHED_LINE = [4, 4]
const SOLID_LINE: number[] = []

type Gesture = {
  kind: 'pointer' | 'keyboard' | 'number'
  index: number
  before: EqSpec
  patch: Partial<EqFilterSpec>
  pointerId?: number
  pointerX?: number
  pointerY?: number
  target?: HTMLElement
}

/** A light-DOM editor; the runtime remains the source of truth, including automation. */
export function createEqualizerEditor(runtime: EqualizerRuntime, context: EffectEditorContext): HTMLElement {
  const root = document.createElement('div')
  root.className = 'soundetch-eq'
  if (context.signal.aborted) return root

  const graph = document.createElement('div')
  graph.className = 'soundetch-eq-graph'
  graph.setAttribute('role', 'group')
  graph.setAttribute('aria-label', 'Equalizer frequency response and live output spectrum')
  const gridCanvas = document.createElement('canvas')
  const spectrumCanvas = document.createElement('canvas')
  const responseCanvas = document.createElement('canvas')
  for (const canvas of [gridCanvas, spectrumCanvas, responseCanvas]) {
    canvas.setAttribute('aria-hidden', 'true')
    graph.appendChild(canvas)
  }
  const grid = gridCanvas.getContext('2d')!
  const spectrum = spectrumCanvas.getContext('2d')!
  const response = responseCanvas.getContext('2d')!
  const sidebar = document.createElement('div')
  sidebar.className = 'soundetch-eq-sidebar'
  const selectors = document.createElement('div')
  selectors.className = 'soundetch-eq-bands'
  selectors.setAttribute('role', 'group')
  selectors.setAttribute('aria-label', 'Select filter')
  const controls = document.createElement('div')
  controls.className = 'soundetch-eq-controls'
  const heading = document.createElement('strong')
  heading.className = 'soundetch-eq-heading'
  const enabledLabel = document.createElement('label')
  enabledLabel.className = 'soundetch-eq-enabled'
  const enabled = document.createElement('input')
  enabled.type = 'checkbox'
  enabledLabel.append(enabled, ' Enabled')
  const typeLabel = document.createElement('label')
  typeLabel.className = 'soundetch-eq-field'
  const type = document.createElement('select')
  for (const [value, label] of [
    ['peaking', 'Peak'],
    ['lowshelf', 'Low shelf'],
    ['highshelf', 'High shelf'],
  ]) {
    type.add(new Option(label, value))
  }
  typeLabel.append('Shape', type)
  const slopeLabel = document.createElement('label')
  slopeLabel.className = 'soundetch-eq-field'
  const slope = document.createElement('select')
  slope.add(new Option('12 dB/octave', '12'))
  slope.add(new Option('24 dB/octave', '24'))
  slopeLabel.append('Slope', slope)
  const inputs = new Map<EqParameter, HTMLInputElement>()
  const fields = new Map<EqParameter, HTMLLabelElement>()
  for (const [parameter, label, min, max, step] of [
    ['frequency', 'Frequency (Hz)', 10, 24000, 1],
    ['gain', 'Gain (dB)', -15, 15, 0.1],
    ['Q', 'Q', 0.1, 18, 0.01],
  ] as const) {
    const field = document.createElement('label')
    field.className = 'soundetch-eq-field'
    const input = document.createElement('input')
    input.type = 'number'
    input.min = String(min)
    input.max = String(max)
    input.step = String(step)
    field.append(label, input)
    inputs.set(parameter, input)
    fields.set(parameter, field)
  }
  controls.append(heading, enabledLabel, typeLabel, slopeLabel, ...fields.values())
  const hint = document.createElement('p')
  hint.className = 'soundetch-eq-hint'
  hint.textContent =
    'Drag a filter to adjust it. Arrow keys: frequency / gain; Shift: fine adjustment. Escape: cancel. Spectrum shows output.'
  const status = document.createElement('p')
  status.className = 'soundetch-eq-status'
  status.setAttribute('role', 'status')
  status.hidden = true
  sidebar.append(selectors, controls, hint, status)
  root.append(sidebar, graph)

  let state = runtime.getState()
  let selected = 0
  let gesture: Gesture | null = null
  /** Finished edits whose saves are still settling, oldest first. */
  const pending: Gesture[] = []
  let disposed = false
  let width = 0
  let height = 0
  let ratio = 1
  let frame = 0
  let lastSpectrumTime = -Infinity
  let spectrumVisible = false
  let responseDirty = true
  let gridDirty = true
  let controlsDirty = true
  let colors = { text: '', muted: '', spectrum: '' }
  const maxFrequency = Math.min(24000, (runtime.audioContext.sampleRate / 2) * 0.9999)
  const logRange = Math.log(maxFrequency / MIN_FREQUENCY)
  inputs.get('frequency')!.max = String(Math.floor(maxFrequency))
  const frequencies = new Float32Array(RESPONSE_POINTS)
  const magnitudes = new Float32Array(RESPONSE_POINTS)
  const phases = new Float32Array(RESPONSE_POINTS)
  const totalDb = new Float32Array(RESPONSE_POINTS)
  const bandDb = new Float32Array(6 * RESPONSE_POINTS)
  const bandDirty = new Uint8Array(6).fill(1)
  const responseX = new Float32Array(RESPONSE_POINTS)
  for (let i = 0; i < RESPONSE_POINTS; i++) {
    frequencies[i] = MIN_FREQUENCY * Math.exp((logRange * i) / (RESPONSE_POINTS - 1))
  }
  const analyser = runtime.audioContext.createAnalyser()
  analyser.fftSize = 4096
  analyser.smoothingTimeConstant = 0.8
  analyser.minDecibels = -100
  analyser.maxDecibels = 0
  const spectrumData = new Float32Array(analyser.frequencyBinCount)
  const spectrumX = new Float32Array(analyser.frequencyBinCount)
  runtime.output.connect(analyser)

  const handles: HTMLButtonElement[] = []
  const bandButtons: HTMLButtonElement[] = []
  const listenerOptions = { signal: context.signal }
  const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
  const plotLeft = () => 38
  const plotWidth = () => Math.max(1, width - 68)
  const plotTop = () => 16
  const plotHeight = () => Math.max(1, height - 42)
  const frequencyX = (frequency: number) =>
    plotLeft() + (Math.log(clamp(frequency, MIN_FREQUENCY, maxFrequency) / MIN_FREQUENCY) / logRange) * plotWidth()
  const gainY = (gain: number) => plotTop() + ((GAIN_RANGE - gain) / (2 * GAIN_RANGE)) * plotHeight()
  const formatFrequency = (value: number) =>
    value >= 1000 ? `${Number((value / 1000).toFixed(2))} kHz` : `${Math.round(value)} Hz`
  const formatValue = (parameter: EqParameter, value: number) =>
    parameter === 'frequency' ? String(Math.round(value)) : String(Number(value.toFixed(parameter === 'Q' ? 2 : 1)))

  function readState() {
    const next = runtime.getState()
    // AudioParam.value can lag a fresh edit, and each settling save reloads its own older snapshot.
    for (const edit of pending) Object.assign(next[edit.index], edit.patch)
    if (gesture) Object.assign(next[gesture.index], gesture.patch)
    return next
  }

  function editing(index: number, parameter: EqParameter) {
    if (gesture?.index === index && parameter in gesture.patch) return true
    return pending.some((edit) => edit.index === index && parameter in edit.patch)
  }

  function updateControls(force = false) {
    const band = state[selected]
    const pass = selected >= 4
    heading.textContent = getBandLabel(selected)
    enabled.checked = !band.bypass
    typeLabel.hidden = pass
    slopeLabel.hidden = !pass
    type.value = band.type
    slope.value = String(band.slope)
    for (const parameter of PARAMETERS) {
      const input = inputs.get(parameter)!
      fields.get(parameter)!.hidden = pass && parameter !== 'frequency'
      input.disabled = parameter === 'Q' && band.type !== 'peaking'
      input.title = parameter === 'Q' && band.type !== 'peaking' ? 'Q is used by peak filters only' : ''
      if (force || gesture?.target !== input) input.value = formatValue(parameter, band[parameter])
    }
    for (let index = 0; index < state.length; index++) {
      const filter = state[index]
      const label = getBandLabel(index)
      const active = selected === index
      const button = bandButtons[index]
      button.setAttribute('aria-pressed', String(active))
      button.dataset.bypassed = String(filter.bypass)
      button.title = `${label}: ${filter.bypass ? 'bypassed' : 'enabled'}`
      const handle = handles[index]
      handle.dataset.selected = String(active)
      handle.dataset.bypassed = String(filter.bypass)
      handle.setAttribute(
        'aria-label',
        `${label}, ${formatFrequency(filter.frequency)}${index < 4 ? `, ${Number(filter.gain.toFixed(1))} dB` : ''}, ${filter.bypass ? 'bypassed' : 'enabled'}. Use arrow keys to adjust.`,
      )
    }
    controlsDirty = false
  }

  function select(index: number) {
    if (selected === index) return
    cancelGesture()
    selected = index
    updateControls(true)
    responseDirty = true
    schedule()
  }

  function begin(kind: Gesture['kind'], index: number, target?: HTMLElement, pointerId?: number) {
    if (disposed) return false
    if (gesture) cancelGesture()
    gesture = { kind, index, before: readState(), patch: {}, target, pointerId }
    return true
  }

  function apply(patch: Partial<EqFilterSpec>) {
    if (!gesture) return
    Object.assign(gesture.patch, patch)
    runtime.setBand(gesture.index, patch)
  }

  function restore(current: Gesture) {
    const patch: Partial<EqFilterSpec> = {}
    for (const key of Object.keys(current.patch) as Array<keyof EqFilterSpec>)
      Object.assign(patch, { [key]: current.before[current.index][key] })
    runtime.setBand(current.index, patch)
  }

  function cancelGesture() {
    if (!gesture) return
    const current = gesture
    gesture = null
    restore(current)
    if (current.pointerId !== undefined && current.target?.hasPointerCapture(current.pointerId)) {
      current.target.releasePointerCapture(current.pointerId)
    }
    updateControls(true)
  }

  function finishGesture() {
    if (!gesture) return
    const current = gesture
    const spec = readState()
    gesture = null
    if (
      !Object.keys(current.patch).some(
        (key) =>
          spec[current.index][key as keyof EqFilterSpec] !== current.before[current.index][key as keyof EqFilterSpec],
      )
    ) {
      updateControls(true)
      return
    }
    const parameters: Record<string, number> = {}
    for (let index = 0; index < runtime.parameters.length; index++) {
      for (const parameter of PARAMETERS) {
        if (runtime.parameters[index][parameter])
          parameters[`band${index + 1}.${parameter.toLowerCase()}`] = spec[index][parameter]
      }
    }
    pending.push(current)
    state = spec
    bandDirty[current.index] = 1
    responseDirty = true
    schedule()
    status.hidden = true
    updateControls(true)
    let failure: unknown = null
    void context
      .commit(parameters, spec, 'change equalizer')
      .catch((error: unknown) => {
        failure = error
      })
      .finally(() => {
        if (disposed) return
        pending.splice(pending.indexOf(current), 1)
        if (failure !== null) {
          restore(current)
          status.textContent = failure instanceof Error ? failure.message : 'Unable to save equalizer change.'
          status.hidden = false
        }
        // This save reloaded its own snapshot into the runtime; edits made since must survive it.
        for (const edit of pending) runtime.setBand(edit.index, edit.patch)
        if (gesture) runtime.setBand(gesture.index, gesture.patch)
        syncState()
        updateControls()
      })
  }

  function change(patch: Partial<EqFilterSpec>) {
    if (!begin('number', selected)) return
    apply(patch)
    finishGesture()
  }

  function movePointer(event: PointerEvent) {
    if (gesture?.kind !== 'pointer' || gesture.pointerId !== event.pointerId) return
    const deltaX = event.clientX - gesture.pointerX!
    const deltaY = event.clientY - gesture.pointerY!
    if (gesture.patch.frequency === undefined && deltaX === 0 && deltaY === 0) return
    const original = gesture.before[gesture.index]
    const frequency = clamp(
      original.frequency * Math.exp((deltaX / plotWidth()) * logRange),
      MIN_FREQUENCY,
      maxFrequency,
    )
    const patch: Partial<EqFilterSpec> = { frequency }
    if (gesture.index < 4) patch.gain = clamp(original.gain - (deltaY / plotHeight()) * GAIN_RANGE * 2, -15, 15)
    apply(patch)
  }

  function finishPointer(event: PointerEvent) {
    const current = gesture
    if (current?.kind !== 'pointer' || current.pointerId !== event.pointerId) return
    // Capture loss has no final coordinates; retain the last move's preview.
    if (event.type === 'pointerup') movePointer(event)
    finishGesture()
    if (current.target?.hasPointerCapture(event.pointerId)) current.target.releasePointerCapture(event.pointerId)
  }

  for (let index = 0; index < 6; index++) {
    const handle = document.createElement('button')
    handle.type = 'button'
    handle.className = 'soundetch-eq-handle'
    handle.textContent = index < 4 ? String(index + 1) : index === 4 ? 'HP' : 'LP'
    handle.style.setProperty('--eq-band-color', `var(--waveform-${index})`)
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'soundetch-eq-band'
    button.textContent = getBandLabel(index)
    button.style.setProperty('--eq-band-color', `var(--waveform-${index})`)
    button.addEventListener('click', () => select(index), listenerOptions)
    handle.addEventListener('focus', () => select(index), listenerOptions)
    handle.addEventListener(
      'pointerdown',
      (event) => {
        if (event.button !== 0) return
        event.preventDefault()
        select(index)
        handle.focus({ preventScroll: true })
        if (!begin('pointer', index, handle, event.pointerId)) return
        gesture!.pointerX = event.clientX
        gesture!.pointerY = event.clientY
        handle.setPointerCapture(event.pointerId)
      },
      listenerOptions,
    )
    handle.addEventListener('pointermove', movePointer, listenerOptions)
    handle.addEventListener('pointerup', finishPointer, listenerOptions)
    handle.addEventListener('pointercancel', cancelGesture, listenerOptions)
    // Chrome on macOS can drop pointerup after a fast release (crbug.com/489633223).
    // Explicit cancellation clears the gesture first, so remaining capture loss commits it.
    handle.addEventListener('lostpointercapture', finishPointer, listenerOptions)
    handle.addEventListener(
      'keydown',
      (event) => {
        if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)) return
        event.preventDefault()
        if (!gesture && !begin('keyboard', index, handle)) return
        if (gesture?.kind !== 'keyboard') return
        const filter = state[index]
        const fine = event.shiftKey
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          const direction = event.key === 'ArrowLeft' ? -1 : 1
          apply({
            frequency: clamp(
              filter.frequency * Math.pow(2, direction / (fine ? 120 : 12)),
              MIN_FREQUENCY,
              maxFrequency,
            ),
          })
        } else if (index < 4) {
          apply({ gain: clamp(filter.gain + (event.key === 'ArrowUp' ? 1 : -1) * (fine ? 0.1 : 0.5), -15, 15) })
        }
      },
      listenerOptions,
    )
    handle.addEventListener(
      'keyup',
      (event) => {
        if (gesture?.kind === 'keyboard' && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key))
          finishGesture()
      },
      listenerOptions,
    )
    handle.addEventListener(
      'blur',
      () => {
        if (gesture?.target === handle) cancelGesture()
      },
      listenerOptions,
    )
    handles.push(handle)
    bandButtons.push(button)
    graph.appendChild(handle)
    selectors.appendChild(button)
  }
  enabled.addEventListener('change', () => change({ bypass: !enabled.checked }), listenerOptions)
  type.addEventListener('change', () => change({ type: type.value as EqFilterSpec['type'] }), listenerOptions)
  slope.addEventListener('change', () => change({ slope: Number(slope.value) as 12 | 24 }), listenerOptions)
  for (const [parameter, input] of inputs) {
    input.addEventListener(
      'input',
      () => {
        if (!gesture && !begin('number', selected, input)) return
        if (gesture?.target !== input || !input.validity.valid || !Number.isFinite(input.valueAsNumber)) return
        apply({ [parameter]: input.valueAsNumber })
      },
      listenerOptions,
    )
    input.addEventListener(
      'change',
      () => {
        if (gesture?.target !== input) return
        if (input.validity.valid && Number.isFinite(input.valueAsNumber)) finishGesture()
        else cancelGesture()
      },
      listenerOptions,
    )
    input.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Enter') {
          event.preventDefault()
          if (gesture?.target === input) {
            if (input.validity.valid) finishGesture()
            else cancelGesture()
          }
        }
      },
      listenerOptions,
    )
    input.addEventListener(
      'blur',
      () => {
        if (gesture?.target === input) cancelGesture()
        updateControls()
      },
      listenerOptions,
    )
  }
  root.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape' || !gesture) return
      event.preventDefault()
      event.stopPropagation()
      cancelGesture()
    },
    listenerOptions,
  )
  window.addEventListener('blur', cancelGesture, listenerOptions)

  function positionHandles() {
    for (let index = 0; index < 6; index++) {
      handles[index].style.left = `${frequencyX(state[index].frequency)}px`
      handles[index].style.top = `${gainY(index < 4 ? state[index].gain : 0)}px`
    }
  }

  function readColors() {
    const style = getComputedStyle(root)
    colors = {
      text: style.getPropertyValue('--color').trim(),
      muted: style.getPropertyValue('--muted-text-color').trim(),
      spectrum: style.getPropertyValue('--alt-background').trim(),
    }
    gridDirty = true
    responseDirty = true
  }

  function drawGrid() {
    grid.clearRect(0, 0, width, height)
    grid.strokeStyle = colors.muted
    grid.fillStyle = colors.muted
    grid.font = '11px system-ui, sans-serif'
    grid.lineWidth = 1
    grid.textBaseline = 'middle'
    grid.textAlign = 'right'
    for (let db = -12; db <= 12; db += 6) {
      const y = gainY(db)
      grid.globalAlpha = db === 0 ? 0.5 : 0.18
      grid.beginPath()
      grid.moveTo(plotLeft(), y)
      grid.lineTo(plotLeft() + plotWidth(), y)
      grid.stroke()
      grid.globalAlpha = 1
      grid.fillText(`${db > 0 ? '+' : ''}${db}`, plotLeft() - 6, y)
    }
    grid.textAlign = 'center'
    grid.textBaseline = 'bottom'
    let previousLabel = -Infinity
    for (const frequency of FREQUENCY_MARKS) {
      if (frequency > maxFrequency) continue
      const x = frequencyX(frequency)
      grid.globalAlpha = 0.18
      grid.beginPath()
      grid.moveTo(x, plotTop())
      grid.lineTo(x, plotTop() + plotHeight())
      grid.stroke()
      if (x - previousLabel < 40 || x > width - 20) continue
      grid.globalAlpha = 1
      grid.fillText(frequency >= 1000 ? `${frequency / 1000}k` : String(frequency), x, height - 3)
      previousLabel = x
    }
    grid.globalAlpha = 1
    gridDirty = false
  }

  function drawResponse() {
    response.clearRect(0, 0, width, height)
    totalDb.fill(0)
    response.save()
    response.beginPath()
    response.rect(plotLeft(), plotTop(), plotWidth(), plotHeight())
    response.clip()
    for (let index = 0; index < 6; index++) {
      const offset = index * RESPONSE_POINTS
      if (bandDirty[index]) {
        runtime.getFrequencyResponse(state[index], frequencies, magnitudes, phases)
        for (let point = 0; point < RESPONSE_POINTS; point++) {
          bandDb[offset + point] = 20 * Math.log10(Math.max(1e-12, magnitudes[point]))
        }
        bandDirty[index] = 0
      }
      response.beginPath()
      for (let point = 0; point < RESPONSE_POINTS; point++) {
        const db = bandDb[offset + point]
        totalDb[point] += db
        if (index === selected) {
          const x = responseX[point]
          const y = gainY(db)
          if (point === 0) response.moveTo(x, y)
          else response.lineTo(x, y)
        }
      }
      if (index === selected) {
        response.strokeStyle = colors.muted
        response.globalAlpha = 0.65
        response.lineWidth = 1
        response.setLineDash(DASHED_LINE)
        response.stroke()
      }
    }
    response.setLineDash(SOLID_LINE)
    response.globalAlpha = 1
    response.lineWidth = 2
    response.strokeStyle = colors.text
    response.beginPath()
    for (let point = 0; point < RESPONSE_POINTS; point++) {
      const x = responseX[point]
      const y = gainY(totalDb[point])
      if (point === 0) response.moveTo(x, y)
      else response.lineTo(x, y)
    }
    response.stroke()
    response.restore()
    positionHandles()
    responseDirty = false
  }

  function drawSpectrum() {
    analyser.getFloatFrequencyData(spectrumData)
    spectrum.clearRect(0, 0, width, height)
    spectrum.save()
    spectrum.beginPath()
    spectrum.rect(plotLeft(), plotTop(), plotWidth(), plotHeight())
    spectrum.clip()
    spectrum.beginPath()
    spectrum.moveTo(plotLeft(), plotTop() + plotHeight())
    for (let bin = 1; bin < spectrumData.length; bin++) {
      if (spectrumX[bin] < plotLeft()) continue
      if (spectrumX[bin] > plotLeft() + plotWidth()) break
      const level = clamp((spectrumData[bin] + 100) / 100, 0, 1)
      spectrum.lineTo(spectrumX[bin], plotTop() + (1 - level) * plotHeight())
    }
    spectrum.lineTo(plotLeft() + plotWidth(), plotTop() + plotHeight())
    spectrum.closePath()
    spectrum.fillStyle = colors.spectrum
    spectrum.fill()
    spectrum.strokeStyle = colors.muted
    spectrum.globalAlpha = 0.45
    spectrum.lineWidth = 1
    spectrum.stroke()
    spectrum.restore()
  }

  function drawDirty() {
    if (gridDirty) drawGrid()
    if (!responseDirty) return false
    drawResponse()
    return true
  }

  function animate(timestamp: number) {
    frame = 0
    if (disposed || document.hidden || !width || !height || !root.isConnected) return
    // Read stable AudioParams directly: automation need not emit runtime notifications.
    for (let index = 0; index < runtime.parameters.length; index++) {
      for (const parameter of PARAMETERS) {
        if (editing(index, parameter)) continue
        const audioParam = runtime.parameters[index][parameter]
        if (audioParam && state[index][parameter] !== audioParam.value) {
          state[index][parameter] = audioParam.value
          bandDirty[index] = 1
          responseDirty = true
          if (index === selected) controlsDirty = true
        }
      }
    }
    if (drawDirty()) controlsDirty = true
    if (controlsDirty) updateControls()
    if (runtime.audioContext.state === 'running') {
      if (timestamp - lastSpectrumTime >= 1000 / 30) {
        drawSpectrum()
        lastSpectrumTime = timestamp
        spectrumVisible = true
      }
    } else if (spectrumVisible) {
      spectrum.clearRect(0, 0, width, height)
      spectrumVisible = false
    }
    schedule()
  }

  function schedule() {
    if (!disposed && !frame && !document.hidden && width && height) frame = requestAnimationFrame(animate)
  }

  function syncState() {
    const next = readState()
    for (let index = 0; index < next.length; index++) {
      const previous = state[index]
      const band = next[index]
      if (
        previous.frequency !== band.frequency ||
        previous.gain !== band.gain ||
        previous.Q !== band.Q ||
        previous.type !== band.type ||
        previous.slope !== band.slope ||
        previous.bypass !== band.bypass
      ) {
        bandDirty[index] = 1
      }
    }
    state = next
    responseDirty = true
    controlsDirty = true
    schedule()
  }

  const unsubscribe = runtime.subscribe(() => {
    if (!disposed) syncState()
  })
  const observer = new ResizeObserver((entries) => {
    const box = entries[0].contentRect
    width = box.width
    height = box.height
    ratio = window.devicePixelRatio || 1
    for (const canvas of [gridCanvas, spectrumCanvas, responseCanvas]) {
      canvas.width = Math.max(1, Math.round(width * ratio))
      canvas.height = Math.max(1, Math.round(height * ratio))
      canvas.getContext('2d')!.setTransform(ratio, 0, 0, ratio, 0, 0)
    }
    for (let point = 0; point < RESPONSE_POINTS; point++) {
      responseX[point] = plotLeft() + (point / (RESPONSE_POINTS - 1)) * plotWidth()
    }
    for (let bin = 1; bin < spectrumX.length; bin++) {
      const frequency = (bin * runtime.audioContext.sampleRate) / analyser.fftSize
      spectrumX[bin] = plotLeft() + (Math.log(frequency / MIN_FREQUENCY) / logRange) * plotWidth()
    }
    readColors()
    if (!width || !height) return
    // Resizing cleared the canvases; repaint before this frame is presented.
    drawDirty()
    if (spectrumVisible) drawSpectrum()
    schedule()
  })
  observer.observe(graph)
  const colorScheme = matchMedia('(prefers-color-scheme: dark)')
  colorScheme.addEventListener(
    'change',
    () => {
      readColors()
      schedule()
    },
    listenerOptions,
  )
  document.addEventListener(
    'visibilitychange',
    () => {
      if (document.hidden) {
        cancelGesture()
        cancelAnimationFrame(frame)
        frame = 0
      } else schedule()
    },
    listenerOptions,
  )
  context.signal.addEventListener(
    'abort',
    () => {
      cancelGesture()
      disposed = true
      cancelAnimationFrame(frame)
      observer.disconnect()
      unsubscribe()
      try {
        runtime.output.disconnect(analyser)
      } catch (error) {
        // Context replacement can dispose the old runtime before its editor is aborted.
        if (!(error instanceof DOMException) || error.name !== 'InvalidAccessError') throw error
      } finally {
        analyser.disconnect()
      }
    },
    { once: true },
  )
  updateControls(true)
  return root
}
