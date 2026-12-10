import 'fake-indexeddb/auto'
import { expect, test, vi } from 'vitest'
import { DatabasePersister, type PersistedObject } from '../../persistence/DatabasePersister'
import { Project } from '../../project/Project'
import { Track } from '../../project/Track'
import { BackStack } from './BackStack'
import { DeleteTrackCommand, SetTrackSwitchCommand, TrackSwitch } from './UndoableActions'

async function restoreProject(project: Project): Promise<Project> {
  const graph = await DatabasePersister.getPersistedObjectGraph(project.id!)
  const record = graph.find((candidate) => candidate.id === project.id)!
  return (await DatabasePersister.fromPersistedObject(JSON.parse(JSON.stringify(record)) as PersistedObject)) as Project
}

test('undoing a track delete puts it back in its place, as the scene and caption source it was, in storage too', async () => {
  const project = new Project('delete track', 48_000)
  const first = new Track('first', 1)
  const deleted = new Track('deleted', 1)
  const last = new Track('last', 1)
  for (const track of [first, deleted, last]) {
    await DatabasePersister.save(track)
    project.addTrack(track)
  }
  project.outputScenes = [
    { startSample: 0, layout: 'side-by-side', fit: 'cover', tracks: [deleted, last] },
    { startSample: 100, layout: 'single', fit: 'contain', tracks: [first, null] },
  ]
  project.outputCaptions = { ...project.outputCaptions, enabled: true, track: deleted }
  await DatabasePersister.save(project)
  const history = new BackStack()

  await history.execute(new DeleteTrackCommand(project, deleted))
  expect(project.getTracks()).toEqual([first, last])
  expect(project.outputScenes.map((scene) => scene.tracks)).toEqual([
    [null, last],
    [first, null],
  ])
  expect(project.outputCaptions).toMatchObject({ enabled: false, track: null })
  expect((await restoreProject(project)).getTracks().map((track) => track.name)).toEqual(['first', 'last'])

  await history.undo()
  expect(project.getTracks()).toEqual([first, deleted, last])
  expect(project.outputScenes.map((scene) => scene.tracks)).toEqual([
    [deleted, last],
    [first, null],
  ])
  expect(project.outputCaptions).toMatchObject({ enabled: true, track: deleted })
  const restored = await restoreProject(project)
  const restoredTrack = restored.getTracks()[1]
  expect(restored.getTracks().map((track) => track.name)).toEqual(['first', 'deleted', 'last'])
  expect(restored.outputScenes[0].tracks[0]).toBe(restoredTrack)
  expect(restored.outputCaptions.track).toBe(restoredTrack)

  await history.redo()
  expect(project.getTracks()).toEqual([first, last])
  expect((await restoreProject(project)).getTracks().map((track) => track.name)).toEqual(['first', 'last'])
})

test('undoing a solo lets the other tracks play again', async () => {
  const project = new Project('solo', 48_000)
  const soloed = new Track('soloed', 1)
  const other = new Track('other', 1)
  project.addTrack(soloed)
  project.addTrack(other)
  const gainNode = { gain: { value: 1 } } as GainNode
  const playerNode = {
    disconnect: vi.fn(),
    context: { state: 'running', addEventListener: vi.fn(), removeEventListener: vi.fn() },
  } as unknown as AudioWorkletNode
  other.registerNewPlayback(playerNode, gainNode, { pan: { value: 0 } } as StereoPannerNode)
  const history = new BackStack()

  await history.execute(new SetTrackSwitchCommand(project, soloed, TrackSwitch.SOLO, false, true))
  expect(gainNode.gain.value).toBe(0)

  await history.undo()
  expect(soloed.isSoloed()).toBe(false)
  expect(gainNode.gain.value).toBe(1)
})
