import 'fake-indexeddb/auto'
import { expect, test, vi } from 'vitest'
import { DatabasePersister } from '../persistence/DatabasePersister'
import { Clip } from '../project/Clip'
import { ClipView } from '../project/ClipView'
import { Project } from '../project/Project'
import type { OtherTracksOnCut } from '../project/TimelineEdit'
import { Track } from '../project/Track'
import type { TranscribedRange } from '../project/Transcription'
import { EditorHistory } from '../ui/undo/EditorHistory'
import { AgentToolRegistry } from './AgentTool'
import { createProjectTools } from './ProjectTools'

interface TrackState {
  trackId: number
  end: number
  clips: { clipId: string; start: number; end: number }[]
}
interface Transcript {
  entries: { start: number; end: number; text?: string; kind?: string }[]
  nextStart?: number
}

/** A mono track at 1 kHz with one clip of `length` samples at 0, and `transcription` on it. */
function track(name: string, length: number, transcription: TranscribedRange[] = []): Track {
  const clip = new Clip(name, 1, length)
  clip.transcription = transcription
  const track = new Track(name, 1)
  track.addClipView(new ClipView(clip, 0, 0, length))
  return track
}

async function setup(tracks: Track[], otherTracks: OtherTracksOnCut = 'stay') {
  const project = new Project('agent', 1000)
  for (const track of tracks) {
    await DatabasePersister.save(track)
    project.addTrack(track)
  }
  const history = new EditorHistory()
  const state = { canEdit: true }
  const announce = vi.fn()
  const registry = new AgentToolRegistry(
    createProjectTools({
      getProject: async () => project,
      history,
      canEdit: () => state.canEdit,
      otherTracks: () => otherTracks,
      announce,
    }),
  )
  const call = async <T>(name: string, input?: object) => (await registry.callTool(name, input)) as T
  return { history, state, announce, call }
}

test('a clip ID names the clip the agent saw: an edit retires it, and undo brings it back', async () => {
  const speech = track('speech', 10_000)
  const { history, state, call } = await setup([speech])
  const [{ clipId }] = (await call<{ tracks: TrackState[] }>('get_project')).tracks[0].clips

  const split = await call<{ action: string; tracks: TrackState[] }>('split_clip', { clipId, at: 4 })
  expect(split.action).toBe('split clip')
  expect(split.tracks[0].clips.map(({ start, end }) => [start, end])).toEqual([
    [0, 4],
    [4, 10],
  ])
  await expect(call('split_clip', { clipId, at: 2 })).rejects.toThrow(`No clip has clipId ${clipId} now`)

  await expect(call('undo')).resolves.toMatchObject({ undid: 'split clip', undo: null, redo: 'split clip' })
  await expect(call('move_clip', { clipId, start: 1 })).resolves.toMatchObject({
    action: 'move clip view',
    tracks: [{ end: 11 }],
  })

  // Input the schema refuses, or an editor that is playing, changes nothing.
  const latest = (await call<{ tracks: TrackState[] }>('get_project')).tracks[0].clips[0].clipId
  await expect(call('split_clip', { clipId: latest, at: '4' })).rejects.toThrow('input.at must be a number.')
  await expect(call('split_clip', { clipId: latest, at: 4, track: 1 })).rejects.toThrow(
    'input has no property track; it takes clipId, at.',
  )
  await expect(call('split_clip', { clipId: latest })).rejects.toThrow('input.at is required.')
  await expect(call('split_clip', { clipId: latest, at: 0.5 })).rejects.toThrow('at must be inside the clip')
  state.canEdit = false
  await expect(call('split_clip', { clipId: latest, at: 4 })).rejects.toThrow('The editor is playing')
  expect(history.undoActionString).toBe('move clip view')
  expect(speech.clipViews).toHaveLength(1)
})

test('deleting a transcript word cuts a track that is cut too in sync, and undo restores both', async () => {
  const speech = track('speech', 10_000, [
    { text: '', kind: 'silence', startSample: 0, endSample: 1000 },
    { text: 'hello', startSample: 1000, endSample: 1500 },
    { text: 'um', startSample: 1500, endSample: 1800 },
    { text: '', kind: 'silence', startSample: 1800, endSample: 3000 },
    { text: 'world', startSample: 3000, endSample: 3600 },
  ])
  const music = track('music', 10_000)
  const { announce, call } = await setup([speech, music], 'cut')
  const words = async () =>
    (await call<Transcript>('get_transcript', { trackId: speech.id })).entries.flatMap(({ text }) => text ?? [])
  const { entries } = await call<Transcript>('get_transcript', { trackId: speech.id })
  const um = entries.find(({ text }) => text === 'um')!
  expect(um).toEqual({ start: 1.5, end: 1.8, text: 'um' })

  const deleted = await call<{ action: string; removed: object; tracks: TrackState[] }>('delete_transcript_words', {
    trackId: speech.id,
    start: um.start,
    end: um.end,
  })
  // The cut reaches 120 ms into the silence after the word.
  expect(deleted).toMatchObject({ action: 'delete audio', removed: { start: 1.5, end: 1.92 } })
  expect(deleted.tracks.map(({ trackId, end }) => [trackId, end])).toEqual([
    [speech.id, 9.58],
    [music.id, 9.58],
  ])
  expect(await words()).toEqual(['hello', 'world'])
  expect(announce).toHaveBeenLastCalledWith('Agent: delete audio')

  await call('undo')
  expect([speech.length, music.length]).toEqual([10_000, 10_000])
  expect(await words()).toEqual(['hello', 'um', 'world'])
  expect(announce).toHaveBeenLastCalledWith('Agent: undid delete audio')
})

test('a long transcript reads in pages that continue where the last one ended', async () => {
  const words = Array.from({ length: 1500 }, (_, i) => ({ text: `w${i}`, startSample: i * 10, endSample: i * 10 + 10 }))
  const speech = track('speech', 15_000, words)
  const { call } = await setup([speech])

  const first = await call<Transcript>('get_transcript', { trackId: speech.id })
  expect(first.entries).toHaveLength(1000)
  expect(first.nextStart).toBe(10)
  const second = await call<Transcript>('get_transcript', { trackId: speech.id, start: first.nextStart })
  expect(second.nextStart).toBeUndefined()
  expect([...first.entries, ...second.entries].map(({ text }) => text)).toEqual(words.map(({ text }) => text))
})
