import { type ClipView, cloneClipViewWithNewStartPosition } from '../project/ClipView'
import type { Project } from '../project/Project'
import {
  planTimelineCut,
  rippleCrossfadeSamples,
  splitClipView,
  type OtherTracksOnCut,
  type TimelinePlan,
} from '../project/TimelineEdit'
import type { Track } from '../project/Track'
import {
  getTrackTranscriptEntries,
  getTranscriptEntriesInRange,
  planTranscriptDelete,
} from '../ui/transcript/TrackTranscript'
import type { EditorHistory } from '../ui/undo/EditorHistory'
import type { Undoable } from '../ui/undo/Undoable'
import {
  BatchCommand,
  DeleteTrackCommand,
  MoveClipViewBetweenTracksCommand,
  RemoveClipViewCommand,
  ReplaceClipViewCommand,
  SetTrackPropertyCommand,
  SetTrackSwitchCommand,
  TrackProperty,
  TrackSwitch,
  setTrackLayoutsCommand,
} from '../ui/undo/UndoableActions'
import { AgentToolError, defineTool, type AgentTool, type NumberSchema, type ObjectSchema } from './AgentTool'

/** What the project tools act on, and the editor state they respect. */
export interface AgentContext {
  /** The project the editor shows. */
  getProject(): Promise<Project>
  readonly history: EditorHistory
  /** Whether the user could edit now; see `TrackListController.canEdit`. */
  canEdit(): boolean
  /** What edits do to tracks outside them; see `EditingSettings.otherTracks`. */
  otherTracks(): OtherTracksOnCut
  /** Tells assistive technology about an edit the user did not make. */
  announce(message: string): void
}

/** Transcript entries one get_transcript call lists at most; `nextStart` continues after them. */
const TRANSCRIPT_PAGE_ENTRIES = 1000
/** The range of the track header's gain slider. */
const MIN_GAIN_DB = -36
const MAX_GAIN_DB = 36

const TRACK_ID: NumberSchema = { type: 'integer', description: 'A trackId that get_project lists.' }
const CLIP_ID = { type: 'string', description: 'A clipId that get_project or an edit result lists.' } as const
const NO_INPUT: ObjectSchema = { type: 'object', properties: {}, additionalProperties: false }

function seconds(description: string): NumberSchema {
  return { type: 'number', minimum: 0, description: `${description}, in seconds from the start of the timeline.` }
}

/** Tools that read and edit the open project, each edit one step of the editor's undo history. */
export function createProjectTools(context: AgentContext): AgentTool[] {
  // Clip views never change: an edit replaces them, and undo restores the same objects. So an ID
  // names exactly the clip the agent saw, and a clip edited since then is not found.
  const clipIds = new WeakMap<ClipView, string>()
  let lastClipId = 0
  const clipIdOf = (clipView: ClipView) => {
    let id = clipIds.get(clipView)
    if (id === undefined) {
      id = `clip-${++lastClipId}`
      clipIds.set(clipView, id)
    }
    return id
  }

  const toSamples = (project: Project, time: number) => Math.round(time * project.sampleRate)
  // Microseconds keep every sample distinct at any supported sample rate.
  const toSeconds = (project: Project, samples: number) => Math.round((samples / project.sampleRate) * 1e6) / 1e6

  const timeRange = (project: Project, start: number, end: number): [number, number] => {
    const range: [number, number] = [toSamples(project, start), toSamples(project, end)]
    if (range[1] <= range[0]) {
      throw new AgentToolError('end must be after start.')
    }
    return range
  }

  const findTrack = (project: Project, trackId: number): Track => {
    const track = project.getTracks().find((candidate) => candidate.id === trackId)
    if (!track) {
      throw new AgentToolError(`No track has trackId ${trackId}; get_project lists the tracks.`)
    }
    return track
  }

  const findClip = (project: Project, clipId: string): { track: Track; clipView: ClipView } => {
    for (const track of project.getTracks()) {
      const clipView = track.clipViews.find((candidate) => clipIds.get(candidate) === clipId)
      if (clipView) return { track, clipView }
    }
    throw new AgentToolError(
      `No clip has clipId ${clipId} now: each edit gives a clip a new ID. get_project lists them.`,
    )
  }

  const requireEditable = () => {
    if (!context.canEdit()) {
      throw new AgentToolError(
        'The editor is playing, recording or editing automation. Edits can be made once it stops.',
      )
    }
  }

  const layoutsOf = (plan: TimelinePlan<Track>): Map<Track, ClipView[]> => {
    if ('error' in plan) {
      throw new AgentToolError(plan.error)
    }
    return plan.layouts
  }

  const describeTrack = (project: Project, track: Track) => ({
    trackId: track.id,
    name: track.name,
    channels: track.getChannelCount(),
    gainDb: Math.round(20 * Math.log10(track.getGain()) * 100) / 100,
    pan: track.getPan(),
    muted: track.isMuted(),
    soloed: track.isSoloed(),
    audible: project.isTrackAudible(track),
    end: toSeconds(project, track.length),
    hasTranscript: getTrackTranscriptEntries(track).length > 0,
    clips: track.clipViews.map((clipView) => ({
      clipId: clipIdOf(clipView),
      name: clipView.clip.name,
      start: toSeconds(project, clipView.startPosition),
      end: toSeconds(project, clipView.getEndPosition()),
      sourceStart: toSeconds(project, clipView.offset),
      audio: clipView.clip.audioPresent,
      video: clipView.clip.videoLength > 0,
    })),
  })

  /** Makes `command` the next step of the undo history, and describes the tracks it changed. */
  const edit = async (project: Project, command: Undoable, changed: Iterable<Track>) => {
    await context.history.execute(command)
    const action = String(command)
    context.announce(`Agent: ${action}`)
    const tracks = new Set(changed)
    return {
      action,
      tracks: project
        .getTracks()
        .filter((track) => tracks.has(track))
        .map((track) => describeTrack(project, track)),
    }
  }

  const unchanged = { action: null, tracks: [] }

  return [
    defineTool<Record<string, never>>(
      {
        name: 'get_project',
        description:
          'Lists the open project: each track with its mix settings and its clips, with times in seconds on the ' +
          'project timeline. Also says which edit undo and redo would change, whether the editor can be edited now, ' +
          'and what edits do to tracks outside them (otherTracksOnCut: stay, cut, or shift). An edit gives the ' +
          'clips it changes new clipIds; call this again after the user edits.',
        inputSchema: NO_INPUT,
        annotations: { readOnlyHint: true, untrustedContentHint: true },
      },
      async () => {
        const project = await context.getProject()
        const tracks = project.getTracks()
        return {
          title: project.title,
          sampleRate: project.sampleRate,
          duration: toSeconds(project, Math.max(0, ...tracks.map((track) => track.length))),
          canEdit: context.canEdit(),
          otherTracksOnCut: context.otherTracks(),
          undo: context.history.undoActionString,
          redo: context.history.redoActionString,
          tracks: tracks.map((track) => describeTrack(project, track)),
        }
      },
    ),

    defineTool<{ trackId: number; start?: number; end?: number }>(
      {
        name: 'get_transcript',
        description:
          "Lists a track's transcript as it plays on the timeline: words with their text, and stretches of " +
          'silence and of untranscribed sound, each with start and end in seconds. start and end read part of a ' +
          'long transcript; when more follows, nextStart is where to continue.',
        inputSchema: {
          type: 'object',
          properties: {
            trackId: TRACK_ID,
            start: seconds('Where to start reading, 0 by default'),
            end: seconds('Where to stop reading, the end of the track by default'),
          },
          required: ['trackId'],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: true, untrustedContentHint: true },
      },
      async (input) => {
        const project = await context.getProject()
        const track = findTrack(project, input.trackId)
        const start = toSamples(project, input.start ?? 0)
        const end = input.end === undefined ? Infinity : toSamples(project, input.end)
        if (end <= start) {
          throw new AgentToolError('end must be after start.')
        }
        const entries = getTranscriptEntriesInRange(getTrackTranscriptEntries(track), start, end)
        const page = entries.slice(0, TRANSCRIPT_PAGE_ENTRIES)
        return {
          entries: page.map((entry) => ({
            start: toSeconds(project, entry.startSample),
            end: toSeconds(project, entry.endSample),
            ...(entry.kind ? { kind: entry.kind } : { text: entry.text }),
          })),
          ...(page.length < entries.length ? { nextStart: toSeconds(project, page[page.length - 1].endSample) } : {}),
        }
      },
    ),

    defineTool<{ trackId: number; start: number; end: number }>(
      {
        name: 'delete_transcript_words',
        description:
          "Removes the audio of a track's transcript entries between start and end, as get_transcript lists them, " +
          'and closes the gap, as deleting words in the Transcript view does: each word goes whole, and the join ' +
          'falls in the pause beside it with a short crossfade. Other tracks follow otherTracksOnCut. One undoable edit.',
        inputSchema: {
          type: 'object',
          properties: {
            trackId: TRACK_ID,
            start: seconds('The start of the first entry to remove'),
            end: seconds('The end of the last entry to remove'),
          },
          required: ['trackId', 'start', 'end'],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false, untrustedContentHint: false },
      },
      async (input) => {
        requireEditable()
        const project = await context.getProject()
        const track = findTrack(project, input.trackId)
        const [start, end] = timeRange(project, input.start, input.end)
        const entries = getTrackTranscriptEntries(track)
        // Entries whose middle is in the range, so rounded times still select whole entries.
        const selected = entries.filter(
          (entry) => entry.startSample + entry.endSample >= 2 * start && entry.startSample + entry.endSample <= 2 * end,
        )
        if (selected.length === 0) {
          throw new AgentToolError(
            `${track.name} has no transcript between ${input.start} and ${input.end} seconds; get_transcript lists it.`,
          )
        }
        const cut = planTranscriptDelete(entries, selected, project.sampleRate)
        const layouts = layoutsOf(
          planTimelineCut(
            project.getTracks(),
            [track],
            cut.startSample,
            cut.endSample,
            true,
            context.otherTracks(),
            rippleCrossfadeSamples(project.sampleRate),
          ),
        )
        return {
          ...(await edit(project, setTrackLayoutsCommand(layouts, 'delete audio'), layouts.keys())),
          removed: { start: toSeconds(project, cut.startSample), end: toSeconds(project, cut.endSample) },
        }
      },
    ),

    defineTool<{ trackIds: number[]; start: number; end: number; closeGap: boolean }>(
      {
        name: 'delete_time_range',
        description:
          'Deletes the audio between start and end on the given tracks. With closeGap, the rest of each track moves ' +
          'back to close the gap, with a 30 ms crossfade at the join; without it, silence takes its place. Other ' +
          'tracks follow otherTracksOnCut. One undoable edit.',
        inputSchema: {
          type: 'object',
          properties: {
            trackIds: { type: 'array', items: TRACK_ID, minItems: 1 },
            start: seconds('The start of the audio to delete'),
            end: seconds('The end of the audio to delete'),
            closeGap: { type: 'boolean', description: 'Whether the rest of each track moves back to close the gap.' },
          },
          required: ['trackIds', 'start', 'end', 'closeGap'],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false, untrustedContentHint: false },
      },
      async (input) => {
        requireEditable()
        const project = await context.getProject()
        const tracks = input.trackIds.map((trackId) => findTrack(project, trackId))
        const [start, end] = timeRange(project, input.start, input.end)
        const layouts = layoutsOf(
          planTimelineCut(
            project.getTracks(),
            tracks,
            start,
            end,
            input.closeGap,
            context.otherTracks(),
            rippleCrossfadeSamples(project.sampleRate),
          ),
        )
        return layouts.size === 0 ? unchanged : edit(project, setTrackLayoutsCommand(layouts, 'delete'), layouts.keys())
      },
    ),

    defineTool<{ clipId: string; at: number }>(
      {
        name: 'split_clip',
        description: 'Splits a clip in two at a time inside it. One undoable edit.',
        inputSchema: {
          type: 'object',
          properties: { clipId: CLIP_ID, at: seconds('Where to split') },
          required: ['clipId', 'at'],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false, untrustedContentHint: false },
      },
      async (input) => {
        requireEditable()
        const project = await context.getProject()
        const { track, clipView } = findClip(project, input.clipId)
        const clipViews = splitClipView(track.clipViews, clipView, toSamples(project, input.at))
        if (!clipViews) {
          throw new AgentToolError(
            `at must be inside the clip: after ${toSeconds(project, clipView.startPosition)} and before ` +
              `${toSeconds(project, clipView.getEndPosition())} seconds.`,
          )
        }
        return edit(project, setTrackLayoutsCommand(new Map([[track, clipViews]]), 'split clip'), [track])
      },
    ),

    defineTool<{ clipId: string; start: number; trackId?: number }>(
      {
        name: 'move_clip',
        description:
          'Moves a clip to start at a given time, on its own track or on another track with the same number of ' +
          'channels. A clip can partly overlap one other clip, and playback crossfades between them. One undoable edit.',
        inputSchema: {
          type: 'object',
          properties: {
            clipId: CLIP_ID,
            start: seconds('Where the clip starts once moved'),
            trackId: { ...TRACK_ID, description: 'The track to move the clip to; its own track by default.' },
          },
          required: ['clipId', 'start'],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false, untrustedContentHint: false },
      },
      async (input) => {
        requireEditable()
        const project = await context.getProject()
        const { track, clipView } = findClip(project, input.clipId)
        const target = input.trackId === undefined ? track : findTrack(project, input.trackId)
        if (target.getChannelCount() !== clipView.clip.getChannelCount()) {
          throw new AgentToolError(
            `${target.name} has ${target.getChannelCount()} channels and the clip ` +
              `${clipView.clip.getChannelCount()}; it can only move to a track with as many.`,
          )
        }
        const moved = cloneClipViewWithNewStartPosition(
          clipView,
          toSamples(project, input.start) - clipView.startPosition,
        )
        const fits =
          target === track
            ? track.canReplaceClipView(track.clipViews.indexOf(clipView), moved)
            : target.canAddClipView(moved)
        if (!fits) {
          throw new AgentToolError(
            'A clip can only partly overlap one other clip, and never play entirely within or around one.',
          )
        }
        if (target !== track) {
          return edit(project, new MoveClipViewBetweenTracksCommand(track, target, clipView, moved), [track, target])
        }
        return moved.startPosition === clipView.startPosition
          ? unchanged
          : edit(project, new ReplaceClipViewCommand(track, clipView, moved, 'move clip view'), [track])
      },
    ),

    defineTool<{ clipId: string }>(
      {
        name: 'delete_clip',
        description: 'Removes a clip from its track, leaving silence where it played. One undoable edit.',
        inputSchema: {
          type: 'object',
          properties: { clipId: CLIP_ID },
          required: ['clipId'],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false, untrustedContentHint: false },
      },
      async (input) => {
        requireEditable()
        const project = await context.getProject()
        const { track, clipView } = findClip(project, input.clipId)
        return edit(project, new RemoveClipViewCommand(clipView, track), [track])
      },
    ),

    defineTool<{ trackId: number; name?: string; gainDb?: number; pan?: number; muted?: boolean; soloed?: boolean }>(
      {
        name: 'set_track',
        description:
          'Renames a track or changes its mix: gain, pan, mute and solo. Only the given settings change. One undoable edit.',
        inputSchema: {
          type: 'object',
          properties: {
            trackId: TRACK_ID,
            name: { type: 'string', minLength: 1 },
            gainDb: {
              type: 'number',
              minimum: MIN_GAIN_DB,
              maximum: MAX_GAIN_DB,
              description: 'Gain in dB; 0 is unchanged.',
            },
            pan: { type: 'number', minimum: -1, maximum: 1, description: '-1 is left, 0 center, 1 right.' },
            muted: { type: 'boolean' },
            soloed: { type: 'boolean', description: 'While any track is soloed, only soloed tracks play.' },
          },
          required: ['trackId'],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false, untrustedContentHint: false },
      },
      async (input) => {
        requireEditable()
        const project = await context.getProject()
        const track = findTrack(project, input.trackId)
        const commands: Undoable[] = []
        if (input.name !== undefined) {
          const name = input.name.trim()
          if (!name) {
            throw new AgentToolError('name must not be blank.')
          }
          if (name !== track.name)
            commands.push(new SetTrackPropertyCommand(track, TrackProperty.TITLE, track.name, name))
        }
        if (input.gainDb !== undefined) {
          const gain = 10 ** (input.gainDb / 20)
          if (gain !== track.getGain()) {
            commands.push(new SetTrackPropertyCommand(track, TrackProperty.GAIN, track.getGain(), gain))
          }
        }
        if (input.pan !== undefined && input.pan !== track.getPan()) {
          commands.push(new SetTrackPropertyCommand(track, TrackProperty.PAN, track.getPan(), input.pan))
        }
        if (input.muted !== undefined && input.muted !== track.isMuted()) {
          commands.push(new SetTrackSwitchCommand(project, track, TrackSwitch.MUTE, track.isMuted(), input.muted))
        }
        if (input.soloed !== undefined && input.soloed !== track.isSoloed()) {
          commands.push(new SetTrackSwitchCommand(project, track, TrackSwitch.SOLO, track.isSoloed(), input.soloed))
        }
        if (commands.length === 0) {
          return unchanged
        }
        return edit(project, commands.length === 1 ? commands[0] : new BatchCommand(commands, 'change track'), [track])
      },
    ),

    defineTool<{ trackId: number }>(
      {
        name: 'delete_track',
        description: 'Deletes a track with its clips. One undoable edit.',
        inputSchema: {
          type: 'object',
          properties: { trackId: TRACK_ID },
          required: ['trackId'],
          additionalProperties: false,
        },
        annotations: { readOnlyHint: false, untrustedContentHint: false },
      },
      async (input) => {
        requireEditable()
        const project = await context.getProject()
        return edit(project, new DeleteTrackCommand(project, findTrack(project, input.trackId)), [])
      },
    ),

    defineTool<Record<string, never>>(
      {
        name: 'undo',
        description: "Undoes the latest edit, the agent's or the user's, as Ctrl+Z does in the editor.",
        inputSchema: NO_INPUT,
        annotations: { readOnlyHint: false, untrustedContentHint: false },
      },
      async () => {
        requireEditable()
        const action = context.history.undoActionString
        if (action === null) {
          throw new AgentToolError('There is nothing to undo.')
        }
        await context.history.undo()
        context.announce(`Agent: undid ${action}`)
        return { undid: action, undo: context.history.undoActionString, redo: context.history.redoActionString }
      },
    ),

    defineTool<Record<string, never>>(
      {
        name: 'redo',
        description: 'Redoes the latest undone edit, as Ctrl+Shift+Z does in the editor.',
        inputSchema: NO_INPUT,
        annotations: { readOnlyHint: false, untrustedContentHint: false },
      },
      async () => {
        requireEditable()
        const action = context.history.redoActionString
        if (action === null) {
          throw new AgentToolError('There is nothing to redo.')
        }
        await context.history.redo()
        context.announce(`Agent: redid ${action}`)
        return { redid: action, undo: context.history.undoActionString, redo: context.history.redoActionString }
      },
    ),
  ]
}
