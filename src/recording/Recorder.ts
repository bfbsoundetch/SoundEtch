import { Track } from '../project/Track'
import { RingBuffer } from 'ringbuf.js'
import { AudioInput } from '../audioinputs/AudioInput'
import { AudioInputs } from '../audioinputs/AudioInputs'
import type { VideoInput } from '../videoinputs/VideoInputs'
import { RecordingModeSetting } from './RecordingMode'
import { NetworkUtils } from '../NetworkUtils'
import { ProjectManager } from '../project/ProjectManager'
import { WorkerController } from '../audiocontext/WorkerController'
import { JobType } from '../audiocontext/ControllableWorkerJob'
import { AudioControl, AudioState } from '../audiocontext/AudioControl'
import type { EnhancedAudioContext } from '../audiocontext/EnhancedAudioContext'
import { cloneWithGetters } from '../global/ObjectUtils'
import { NotificationsController } from '../ui/NotificationsController'
import { MediaImporter } from './MediaImporter'
import { VideoRecordingSession } from './VideoRecordingSession'
import { trackUnsettledRecording } from './UnsettledRecordings'
import { RecordingSessions } from './RecordingSessions'
import type { Clip } from '../project/Clip'
import type { Project } from '../project/Project'
import type { ProcessingModalController } from '../ui/ProcessingModalController'
import type { TrackListController } from '../ui/timeline/TrackListController'

type RecorderWindow = typeof window & {
  readonly processingModalController?: ProcessingModalController
  readonly trackListController: TrackListController
}

export class Recorder {
  private static writingWorkerController: WorkerController | null = null
  /**
   * The latest recording's audio job. The next recording starts after it because both share one worker, and a stale
   * `finished` would end the new recording's worklets through `WorkerController.finish()`.
   */
  private static audioWriting: Promise<void> = Promise.resolve()

  static async startRecordingActiveInputs() {
    const activeProject = await ProjectManager.getActiveProject()
    if (!activeProject) {
      throw new Error('No active project.')
    }
    return Recorder.startRecording(AudioInputs.gatherActiveAudioInputs(), RecordingModeSetting.gatherVideoInputs())
  }

  /** One new track per source; a person's or device's audio and video share one linked clip. */
  static async startRecording(audioInputs: Array<AudioInput>, videoInputs: Array<VideoInput>) {
    await Recorder.audioWriting
    const project = await ProjectManager.getActiveProject()
    const audioContext = await AudioControl.createNewAudioContext(AudioState.RECORDING)
    let failed = false
    const onError = (error: Error) => {
      if (failed) return
      failed = true
      if (audioContext.state != 'closed') void audioContext.close()
      NotificationsController.showErrorMessage(
        error.name == 'QuotaExceededError'
          ? 'Recording stopped because browser storage is full. The saved portion has been kept; the end may be missing. Free space before recording again.'
          : `Recording stopped: ${error.message}`,
      )
    }
    const writers = new Array<Promise<void>>()
    const clipsByInputId = new Map<string, Clip>()
    const connected = Recorder.connectRecording(
      audioContext,
      project,
      audioInputs,
      videoInputs,
      onError,
      writers,
      clipsByInputId,
    ).catch((error) => onError(error instanceof Error ? error : new Error(String(error))))
    const settled = connected.then(() => Promise.allSettled(writers)).then(() => undefined)
    trackUnsettledRecording(settled)
    await connected
    if (!failed && clipsByInputId.size > 0) {
      RecordingSessions.publish({
        dirname: project.directoryName,
        clipsByInputId,
        finished: settled,
        openPatchPort: () => Recorder.openHighQualityPatchPort(),
      })
    }
  }

  /** Hands the writing worker a port over which high-quality audio patches the recording's files. */
  static openHighQualityPatchPort(): MessagePort {
    const { port1, port2 } = new MessageChannel()
    Recorder.getWritingWorkerController().worker.postMessage({ type: 'hqPort', port: port2 }, [port2])
    return port1
  }

  private static async connectRecording(
    audioContext: EnhancedAudioContext,
    project: Project,
    audioInputs: Array<AudioInput>,
    videoInputs: Array<VideoInput>,
    onError: (error: Error) => void,
    writers: Array<Promise<void>>,
    clipsByInputId: Map<string, Clip>,
  ) {
    const workerController = Recorder.getWritingWorkerController()
    const unusedAddModuleResult = audioContext.audioWorklet.addModule('./assets/recordingAudioWorklet.js')
    const videoSession =
      videoInputs.length > 0
        ? new VideoRecordingSession(audioContext, project, (tracks) => Recorder.showRecordedVideo(tracks), onError)
        : null
    videoSession?.start()
    if (videoSession) writers.push(videoSession.settled)
    const unpairedVideoInputs = new Map(videoInputs.map((videoInput) => [videoInput.id, videoInput]))
    // A camera records its person's microphone too, as silence while it is off, so it can be turned on mid-recording.
    const audioSources = [
      ...audioInputs.map((input) => ({ id: input.id, name: input.name, channelCount: input.channelCount, input })),
      ...videoInputs
        .filter((videoInput) => videoInput.camera && !audioInputs.some((input) => input.id == videoInput.id))
        .map((videoInput) => ({ id: videoInput.id, name: videoInput.name, channelCount: 1, input: null })),
    ]
    const awaitedInputs = new Map<string, AudioWorkletNode>()
    const inputs = []
    const audioWorkletNodes = []
    let trackIndex = 0
    for (const { id, name, channelCount, input } of audioSources) {
      const track = await ProjectManager.addClipWithTrack(
        'Recording: ' + name,
        channelCount,
        0,
        AudioControl.startPosition,
        trackIndex++,
      )
      const clipView = track.clipViews[0]!
      clipsByInputId.set(id, clipView.clip)
      const ringBufferArray = RingBuffer.getStorageForCapacity(64 * 1024, Float32Array)
      const overrunSampleCount = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)
      inputs.push({
        dirname: project.directoryName,
        ringBufferArray: ringBufferArray,
        channelCount: channelCount,
        clip: cloneWithGetters(clipView.clip),
        overrunSampleCount: overrunSampleCount,
      })

      await unusedAddModuleResult
      const recordingWorkletNode = new AudioWorkletNode(audioContext, 'DiskRecordingAudioWorkletProcessor', {
        processorOptions: {
          ringBufferArray: ringBufferArray,
          channelCount: channelCount,
          overrunSampleCount: overrunSampleCount,
        },
      })
      if (input) await input.connect(recordingWorkletNode)
      else awaitedInputs.set(id, recordingWorkletNode)
      audioWorkletNodes.push(recordingWorkletNode)
      workerController.worker.addEventListener('message', clipView.clip.summary.getWorkerMessageListener())

      const videoInput = unpairedVideoInputs.get(id)
      if (videoInput) {
        unpairedVideoInputs.delete(id)
        await videoSession!.add(videoInput, clipView.clip, track)
      }
    }
    // Screens shared without audio: a share's audio is chosen when sharing starts.
    for (const videoInput of unpairedVideoInputs.values()) {
      const track = await ProjectManager.addClipWithTrack(
        'Recording: ' + videoInput.name,
        1,
        0,
        AudioControl.startPosition,
        trackIndex++,
      )
      const clip = track.clipViews[0]!.clip
      clip.audioPresent = false
      await videoSession!.add(videoInput, clip, track)
    }

    if (audioWorkletNodes.length == 0) {
      if (!videoSession) {
        audioContext.close()
        return
      }
      // No audio writer resumes the context once it is ready, and the video clock is its sample position.
      await audioContext.resume()
      return
    }
    workerController.setAudioWorkletNodes(audioWorkletNodes, onError)
    const audioWritten = workerController.start(JobType.RECORDER, inputs)
    Recorder.audioWriting = audioWritten
    writers.push(audioWritten)
    Recorder.connectInputsWhenOn(audioContext, awaitedInputs)
    // Stop pressed while connecting: the context closed before setAudioWorkletNodes listened for it.
    if (audioContext.state == 'closed') workerController.worker.postMessage({ type: 'stop' })
  }

  /**
   * Connects each awaited audio input to its clip's recording worklet once the input is on, as when a person turns on
   * their microphone or a guest unmutes after the recording started; the worklet records silence until then. A
   * connected input stays connected when it is turned off and on again.
   */
  private static connectInputsWhenOn(audioContext: AudioContext, awaited: Map<string, AudioWorkletNode>) {
    if (awaited.size == 0) return
    const connectInputsThatAreOn = () => {
      if (audioContext.state != 'closed') {
        for (const input of AudioInputs.gatherActiveAudioInputs()) {
          const node = awaited.get(input.id)
          if (!node) continue
          awaited.delete(input.id)
          void input.connect(node).catch((error: unknown) => {
            NotificationsController.showErrorMessage(
              `Could not start recording ${input.name}: ${error instanceof Error ? error.message : String(error)}`,
            )
          })
        }
      }
      if (awaited.size == 0 || audioContext.state == 'closed') {
        stopListening()
        audioContext.removeEventListener('statechange', connectInputsThatAreOn)
      }
    }
    const stopListening = AudioInputs.addListener(connectInputsThatAreOn)
    audioContext.addEventListener('statechange', connectInputsThatAreOn)
    connectInputsThatAreOn()
  }

  private static showRecordedVideo(tracks: Array<Track>) {
    const trackListController = (window as RecorderWindow).trackListController
    trackListController.draw()
    if (tracks.length > 0) {
      void trackListController.revealTrack(tracks[0]).catch((error) => {
        NotificationsController.showError(error instanceof Error ? error : new Error(String(error)))
      })
    }
  }

  static async createFromUrl(url: string): Promise<Track | null> {
    const abortController = new AbortController()
    ;(window as RecorderWindow).processingModalController?.show('Downloading media...', () => abortController.abort())
    const filename = Recorder.filenameFromUrl(url)

    try {
      const importedFile = await NetworkUtils.downloadFile(
        url,
        filename,
        (progress) => (window as RecorderWindow).processingModalController?.setProgress(progress),
        abortController.signal,
      )
      ;(window as RecorderWindow).processingModalController?.setTitle('Importing media...')
      ;(window as RecorderWindow).processingModalController?.setProgress(0)
      return await Recorder.createFromSourceFile(importedFile, abortController.signal)
    } catch (error) {
      if (isAbortError(error)) {
        Recorder.showImportCanceledNotification()
        return null
      }
      Recorder.showImportError(filename, error)
      throw error
    } finally {
      ;(window as RecorderWindow).processingModalController?.hide()
    }
  }

  static async createFromFile(file: File): Promise<Track | null> {
    const abortController = new AbortController()
    ;(window as RecorderWindow).processingModalController?.show('Importing media...', () => abortController.abort())

    try {
      return await Recorder.createFromSourceFile(file, abortController.signal)
    } catch (error) {
      if (isAbortError(error)) {
        Recorder.showImportCanceledNotification()
        return null
      }
      Recorder.showImportError(file.name, error)
      throw error
    } finally {
      ;(window as RecorderWindow).processingModalController?.hide()
    }
  }

  private static async createFromSourceFile(file: File, signal?: AbortSignal): Promise<Track> {
    const track = await MediaImporter.importFile(file, {
      signal,
      onProgress: (progress) => (window as RecorderWindow).processingModalController?.setProgress(progress),
    })
    ;(window as RecorderWindow).trackListController.draw()
    if (track.clipViews.some((view) => view.clip.videoSegments.length > 0)) {
      await (window as RecorderWindow).trackListController.revealTrack(track)
    }
    return track
  }

  private static filenameFromUrl(url: string): string {
    try {
      const urlObject = new URL(url)
      const pathname = decodeURIComponent(urlObject.pathname)
      const basename = pathname.split('/').pop()
      return basename && basename.length > 0 ? basename : url
    } catch (_) {
      return url
    }
  }

  static getWritingWorkerController(): WorkerController {
    if (Recorder.writingWorkerController) {
      return Recorder.writingWorkerController
    }
    return (Recorder.writingWorkerController = new WorkerController())
  }

  private static showImportCanceledNotification() {
    NotificationsController.showShortDurationMessage('Media import canceled.')
  }

  private static showImportError(name: string, error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    NotificationsController.showErrorMessage(`Could not import ${name}: ${message}`)
  }
}

function isAbortError(error: unknown) {
  return error instanceof DOMException && error.name === 'AbortError'
}
