import { NotificationsController } from '../ui/NotificationsController'
import { LocalCamera } from './LocalCamera'

type Listener = (added: boolean, track: MediaStreamTrack) => any

export class LocalMediaStreams {
  private static avDeviceChangeListeners = new Array<Listener>()
  private static screenChangeListeners = new Array<Listener>()
  private static camera: LocalCamera | null = null
  private static cameraStart: Promise<MediaStream> | null = null

  static readonly localScreenMediaStream = new MediaStream()
  static readonly localAVDeviceMediaStream = new MediaStream()

  static async startAudioDevice(): Promise<MediaStream> {
    if (LocalMediaStreams.localAVDeviceMediaStream.getAudioTracks().length > 0) {
      return Promise.resolve(LocalMediaStreams.localAVDeviceMediaStream)
    }
    if (!navigator.mediaDevices.getUserMedia) {
      throw Error('Device recording not supported by the browser.')
    }
    const mediaStream = await navigator.mediaDevices.getUserMedia({
      audio: {
        autoGainControl: true,
        noiseSuppression: false,
        voiceIsolation: true,
        echoCancellation: true,
      } as MediaTrackConstraints, // VS Code doesn't recognize voiceIsolation
    })
    console.debug(
      'Got mic with capabilities:',
      JSON.stringify(mediaStream.getAudioTracks()[0].getCapabilities?.()),
      'and constraints:',
      JSON.stringify(mediaStream.getAudioTracks()[0].getConstraints()),
      ' and settings:',
      JSON.stringify(mediaStream.getAudioTracks()[0].getSettings()),
    )
    mediaStream.getAudioTracks().forEach((track) => {
      track.onended = (_) => {
        LocalMediaStreams.localAVDeviceMediaStream.removeTrack(track)
        LocalMediaStreams.updateAVDeviceListeners(false, track)
      }
      LocalMediaStreams.localAVDeviceMediaStream.addTrack(track)
      LocalMediaStreams.updateAVDeviceListeners(true, track)
    })
    return mediaStream
  }

  static startVideoDevice(): Promise<MediaStream> {
    if (LocalMediaStreams.localAVDeviceMediaStream.getVideoTracks().length > 0) {
      return Promise.resolve(LocalMediaStreams.localAVDeviceMediaStream)
    }
    // Starting the background blur takes a moment; clicking again meanwhile must not open a second camera.
    LocalMediaStreams.cameraStart ??= LocalCamera.open({
      replaceTrack: (previous, next) => LocalMediaStreams.replaceVideoTrack(previous, next),
      ended: () => LocalMediaStreams.endVideoDeviceStream(),
    })
      .then((camera) => {
        LocalMediaStreams.camera = camera
        return LocalMediaStreams.localAVDeviceMediaStream
      })
      .finally(() => (LocalMediaStreams.cameraStart = null))
    return LocalMediaStreams.cameraStart
  }

  private static replaceVideoTrack(previous: MediaStreamTrack | null, next: MediaStreamTrack) {
    const stream = LocalMediaStreams.localAVDeviceMediaStream
    if (previous) stream.removeTrack(previous)
    stream.addTrack(next)
    // Listeners already find the replacement in the stream, so a recording switches pictures without a black frame.
    if (previous) LocalMediaStreams.updateAVDeviceListeners(false, previous)
    LocalMediaStreams.updateAVDeviceListeners(true, next)
  }

  static async startCapturingTab(): Promise<MediaStream> {
    if (LocalMediaStreams.localScreenMediaStream.getTracks().length > 0) {
      return LocalMediaStreams.localScreenMediaStream
    }
    if (!navigator.mediaDevices.getDisplayMedia) {
      throw Error('Screen recording not supported by the browser.')
    }
    console.error(
      'Supported media device constraints: ' + JSON.stringify(navigator.mediaDevices.getSupportedConstraints()),
    )
    const mediaStream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: {
        noiseSuppression: false,
        echoCancellation: false,
        channelCount: 2,
        autoGainControl: false,
        sampleSize: 32,
      },
    })
    mediaStream.getTracks().forEach((track) => LocalMediaStreams.localScreenMediaStream.addTrack(track))
    // Firefox returns video without shared audio; both kinds remain available to the recorder.
    mediaStream.getTracks().forEach((track) => {
      track.onended = (_) => {
        LocalMediaStreams.localScreenMediaStream.removeTrack(track)
        LocalMediaStreams.updateScreenListeners(false, track)
      }
      LocalMediaStreams.updateScreenListeners(true, track)
    })
    if (mediaStream.getAudioTracks().length == 0) {
      NotificationsController.showLongDurationMessage('No screen audio detected.')
    }
    return mediaStream
  }

  static endVideoDeviceStream() {
    LocalMediaStreams.camera?.close()
    LocalMediaStreams.camera = null
    LocalMediaStreams.localAVDeviceMediaStream.getVideoTracks().forEach((track) => {
      track.stop()
      LocalMediaStreams.localAVDeviceMediaStream.removeTrack(track)
      LocalMediaStreams.updateAVDeviceListeners(false, track)
    })
  }

  static endAudioDeviceStream() {
    LocalMediaStreams.localAVDeviceMediaStream.getAudioTracks().forEach((track) => {
      track.stop()
      LocalMediaStreams.localAVDeviceMediaStream.removeTrack(track)
      LocalMediaStreams.updateAVDeviceListeners(false, track)
    })
  }

  static endScreenShare() {
    LocalMediaStreams.localScreenMediaStream.getTracks().forEach((track) => {
      track.stop()
      LocalMediaStreams.localScreenMediaStream.removeTrack(track)
      LocalMediaStreams.updateScreenListeners(false, track)
    })
  }

  static registerAVDeviceListener(listener: Listener) {
    LocalMediaStreams.avDeviceChangeListeners.push(listener)
    LocalMediaStreams.localAVDeviceMediaStream.getTracks().forEach((t) => listener(true, t))
  }

  private static updateAVDeviceListeners(added: boolean, track: MediaStreamTrack) {
    LocalMediaStreams.avDeviceChangeListeners.forEach((listener) => listener(added, track))
  }

  static registerScreenListener(listener: Listener) {
    LocalMediaStreams.screenChangeListeners.push(listener)
    if (LocalMediaStreams.localScreenMediaStream) {
      // Screen share is video+audio or video-only
      LocalMediaStreams.localScreenMediaStream.getTracks().forEach((t) => listener(true, t))
    } else {
      listener(false, new MediaStreamTrack())
    }
  }

  private static updateScreenListeners(added: boolean, track: MediaStreamTrack) {
    LocalMediaStreams.screenChangeListeners.forEach((listener) => listener(added, track))
  }
}
