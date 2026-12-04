import type { Clip } from './Clip'

export interface VideoSegment {
  index: number
  // One-based ordinal in the stored file's Mediabunny video-track list.
  trackNumber: number
  startSample: number
  length: number
  mediaStartSeconds: number
  mimeType: string
}

/** Whether `clip` has a video channel: saved footage, or footage a recording has not finished saving. */
export function hasVideoChannel(clip: Clip): boolean {
  return clip.videoSegments.length > 0 || clip.videoRecordingInProgress
}
