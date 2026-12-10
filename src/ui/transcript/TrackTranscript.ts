import type { Clip } from '../../project/Clip'
import type { ClipView } from '../../project/ClipView'
import { findRemovedAudio, findSeam, type RemovedAudio, type RemovedAudioSpan } from '../../project/TimelineEdit'
import type { Track } from '../../project/Track'
import type { TranscriptGapKind } from '../../project/Transcription'
import { projectVisibleTranscribedRanges } from '../timeline/TranscriptionOverlay'

export interface TrackTranscriptEntry {
  readonly clipView: ClipView
  readonly placementIndex: number
  readonly rangeIndex: number
  readonly text: string
  readonly startSample: number
  readonly endSample: number
  /** The VAD-region onset in clip source samples. */
  readonly speechStartSample?: number
  readonly kind?: TranscriptGapKind
  /** The recognizer's own casing and punctuation; see `TranscribedRange.punctuated`. */
  readonly punctuated?: true
  /**
   * Set on transcript of audio a ripple edit took out after `clipView`. It plays nowhere, so
   * `startSample` and `endSample` are both the seam it was taken out at.
   */
  readonly removed?: RemovedTranscript
}

export interface RemovedTranscript {
  readonly audio: RemovedAudio
  /** The part of the removed clip source this entry covers. */
  readonly sourceStartSample: number
  readonly sourceEndSample: number
}

/**
 * The transcript each placement plays, in timeline order. Across a crossfade each side stops at the
 * seam. `includeRemoved` adds the transcript of audio ripple edits took out, at its seam.
 */
export function getTrackTranscriptEntries(
  track: Pick<Track, 'clipViews'>,
  includeRemoved = false,
): TrackTranscriptEntry[] {
  const entries: TrackTranscriptEntry[] = []
  const clipViews = track.clipViews
  clipViews.forEach((clipView, placementIndex) => {
    if (clipView.length <= 0) return
    const previous = clipViews[placementIndex - 1]
    const next = clipViews[placementIndex + 1]
    const windowStart = previous ? (findSeam(previous, clipView) ?? clipView.startPosition) : clipView.startPosition
    const placementEnd = clipView.getEndPosition()
    const windowEnd = next ? (findSeam(clipView, next) ?? placementEnd) : placementEnd
    const ranges = projectVisibleTranscribedRanges(
      clipView.clip.transcription,
      clipView.offset,
      clipView.offset + clipView.length,
      clipView.startPosition,
      windowStart,
      windowEnd,
    )
    ranges.forEach((range, rangeIndex) => {
      const startSample = Math.max(windowStart, range.startSample)
      const endSample = Math.min(windowEnd, range.endSample)
      if ((range.kind === undefined && range.text.trim().length === 0) || startSample >= endSample) return
      entries.push({
        clipView,
        placementIndex,
        rangeIndex,
        text: range.text,
        startSample,
        endSample,
        speechStartSample:
          range.speechStartSample === undefined
            ? undefined
            : range.speechStartSample - clipView.startPosition + clipView.offset,
        kind: range.kind,
        punctuated: range.punctuated,
      })
    })
  })

  if (includeRemoved) {
    for (const audio of findRemovedAudio(clipViews)) {
      const clipView = clipViews[audio.index]
      // An identity projection selects the source ranges the removed audio intersects.
      const ranges = projectVisibleTranscribedRanges(
        clipView.clip.transcription,
        audio.sourceStartSample,
        audio.sourceEndSample,
        audio.sourceStartSample,
        audio.sourceStartSample,
        audio.sourceEndSample,
      )
      ranges.forEach((range, rangeIndex) => {
        if (range.kind === undefined && range.text.trim().length === 0) return
        entries.push({
          clipView,
          placementIndex: audio.index,
          rangeIndex,
          text: range.text,
          startSample: audio.seamSample,
          endSample: audio.seamSample,
          speechStartSample: range.speechStartSample,
          kind: range.kind,
          punctuated: range.punctuated,
          removed: {
            audio,
            sourceStartSample: Math.max(audio.sourceStartSample, range.startSample),
            sourceEndSample: Math.min(audio.sourceEndSample, range.endSample),
          },
        })
      })
    }
  }

  return entries.sort(
    (a, b) =>
      a.startSample - b.startSample ||
      a.endSample - b.endSample ||
      a.placementIndex - b.placementIndex ||
      a.rangeIndex - b.rangeIndex,
  )
}

/**
 * Groups sorted entries into one paragraph per VAD speech region. Silence
 * belongs to no region: it ends the current paragraph, or opens the transcript.
 */
export function splitTranscriptParagraphs(entries: readonly TrackTranscriptEntry[]): TrackTranscriptEntry[][] {
  const paragraphs: TrackTranscriptEntry[][] = []
  let region: TrackTranscriptEntry | null = null
  for (const entry of entries) {
    const paragraph = paragraphs[paragraphs.length - 1]
    if (entry.kind === 'silence') {
      if (paragraph) paragraph.push(entry)
      else paragraphs.push([entry])
      continue
    }
    if (
      !region ||
      entry.speechStartSample !== region.speechStartSample ||
      (entry.speechStartSample !== undefined && !playsOn(region, entry))
    )
      paragraphs.push([entry])
    else paragraph.push(entry)
    region = entry
  }
  return paragraphs
}

/**
 * Whether `entry` plays on from `previous` in the same clip source: within one placement, across a
 * split, or across a seam where a ripple edit skipped ahead.
 */
function playsOn(previous: TrackTranscriptEntry, entry: TrackTranscriptEntry): boolean {
  const before = previous.clipView
  const after = entry.clipView
  if (before.clip !== after.clip) return false
  if (previous.placementIndex === entry.placementIndex) return true
  if (before.startPosition - before.offset === after.startPosition - after.offset) return true
  const seam = findSeam(before, after)
  return seam !== null && before.offset + seam - before.startPosition <= after.offset + seam - after.startPosition
}

export function getTranscriptEntriesInRange(
  entries: readonly TrackTranscriptEntry[],
  startSample: number,
  endSample: number,
): TrackTranscriptEntry[] {
  if (startSample >= endSample) return []
  return entries.filter((entry) => entry.startSample < endSample && entry.endSample > startSample)
}

/** How far a transcript delete reaches into the silence beside it; see `transcriptDeleteRange`. */
const DELETE_REACH_INTO_SILENCE_MS = 120

/**
 * The timeline range a ripple delete of the `selected` playing entries takes out. Word and sound
 * boundaries are estimates, and a word's quiet onset or tail often lies in the silence beside it. So
 * each end that is not silence itself reaches `reach` samples into a silence ending or starting within
 * `reach` of it, taking any sound in between too: the deleted word goes whole, and the join's
 * crossfade fades silence. It never passes the middle of that silence.
 */
export function transcriptDeleteRange(
  entries: readonly TrackTranscriptEntry[],
  selected: readonly TrackTranscriptEntry[],
  reach: number,
): { startSample: number; endSample: number } {
  let first = selected[0]
  let last = selected[0]
  for (const entry of selected) {
    if (entry.startSample < first.startSample) first = entry
    if (entry.endSample > last.endSample) last = entry
  }
  let startSample = first.startSample
  let endSample = last.endSample
  let before: TrackTranscriptEntry | undefined
  let after: TrackTranscriptEntry | undefined
  // Removed entries sit at their seam with no length, so they are nobody's neighbor.
  for (const entry of entries) {
    if (entry.startSample >= entry.endSample) continue
    if (entry.endSample <= startSample && (!before || entry.endSample > before.endSample)) before = entry
    if (entry.startSample >= endSample && (!after || entry.startSample < after.startSample)) after = entry
  }
  if (first.kind !== 'silence' && before?.kind === 'silence' && startSample - before.endSample <= reach) {
    startSample = Math.max(before.endSample - reach, Math.floor((before.startSample + before.endSample) / 2))
  }
  if (last.kind !== 'silence' && after?.kind === 'silence' && after.startSample - endSample <= reach) {
    endSample = Math.min(after.startSample + reach, Math.ceil((after.startSample + after.endSample) / 2))
  }
  return { startSample, endSample }
}

/** What a ripple delete of transcript entries takes out. */
export interface TranscriptDelete {
  /** The timeline range cut out; see `transcriptDeleteRange`. */
  readonly startSample: number
  readonly endSample: number
  /** The clip source that range plays, including the slices of silence beside the selection. */
  readonly sources: readonly { readonly clip: Clip; readonly startSample: number; readonly endSample: number }[]
}

/** What a ripple delete of the `selected` playing entries of `entries` takes out, at `sampleRate`. */
export function planTranscriptDelete(
  entries: readonly TrackTranscriptEntry[],
  selected: readonly TrackTranscriptEntry[],
  sampleRate: number,
): TranscriptDelete {
  const reach = Math.round((sampleRate * DELETE_REACH_INTO_SILENCE_MS) / 1000)
  const { startSample, endSample } = transcriptDeleteRange(entries, selected, reach)
  const sources = getTranscriptEntriesInRange(entries, startSample, endSample)
    .filter(({ removed }) => !removed)
    .map(({ clipView, startSample: entryStart, endSample: entryEnd }) => ({
      clip: clipView.clip,
      startSample: clipView.offset + Math.max(startSample, entryStart) - clipView.startPosition,
      endSample: clipView.offset + Math.min(endSample, entryEnd) - clipView.startPosition,
    }))
  return { startSample, endSample, sources }
}

/** Whether `entry`, of the transcript once `cut` is made, is audio that `cut` took out. */
export function isRemovedBy(entry: TrackTranscriptEntry, cut: TranscriptDelete): boolean {
  const removed = entry.removed
  return (
    !!removed &&
    entry.startSample === cut.startSample &&
    cut.sources.some(
      (source) =>
        source.clip === entry.clipView.clip &&
        removed.sourceStartSample < source.endSample &&
        removed.sourceEndSample > source.startSample,
    )
  )
}

/** What restoring the removed audio of transcript entries plays again. */
export interface TranscriptRestore {
  /** One span per seam, from the first to the last selected entry removed there, sorted by seam. */
  readonly spans: readonly RemovedAudioSpan[]
  /** Where each span plays once restored: each restore pushes the later seams back by what it put back. */
  readonly restored: readonly { readonly startSample: number; readonly endSample: number }[]
}

/** What restoring the removed audio the `selected` entries cover plays again, and where. */
export function planTranscriptRestore(selected: readonly TrackTranscriptEntry[]): TranscriptRestore {
  const spans = new Map<RemovedAudio, { sourceStartSample: number; sourceEndSample: number }>()
  for (const { removed } of selected) {
    if (!removed) continue
    const span = spans.get(removed.audio)
    if (span) {
      span.sourceStartSample = Math.min(span.sourceStartSample, removed.sourceStartSample)
      span.sourceEndSample = Math.max(span.sourceEndSample, removed.sourceEndSample)
    } else {
      spans.set(removed.audio, {
        sourceStartSample: removed.sourceStartSample,
        sourceEndSample: removed.sourceEndSample,
      })
    }
  }
  const ordered = [...spans].sort(([a], [b]) => a.index - b.index).map(([audio, span]) => ({ audio, ...span }))
  let pushed = 0
  const restored = ordered.map(({ audio, sourceStartSample, sourceEndSample }) => {
    const startSample = audio.seamSample + pushed
    pushed += sourceEndSample - sourceStartSample
    return { startSample, endSample: audio.seamSample + pushed }
  })
  return { spans: ordered, restored }
}
