// A speaker's own voice, recorded before the call: a few sentences read
// aloud, which the speech service clones their translated voice from.
// It stays in this browser: in memory, or, only if the speaker asks,
// in this device's IndexedDB. It is sent to the speech service while
// live translation runs, which keeps it for that connection only.

import { isMobileDevice } from '@/hooks/media'
import captureWorkletUrl from '@/lib/translate/pcm-capture.worklet.ts?worker&url'

export const SAMPLE_RATE = 16_000
/** Long enough for a good clone; the service needs at least 6 s of it. */
export const SAMPLE_SECONDS = 15
export const MIN_SAMPLE_SECONDS = 6

export type { OwnVoiceSample } from '@/lib/translate/own-voice-store'

/**
 * The call's microphone (deviceId, '' for the default) without the call's
 * echo cancellation, noise suppression and gain control, which flatten a
 * voice; null when the browser can't give it, and on phones, where a
 * second capture of the microphone can silence the call's. The caller
 * stops it.
 */
export async function unprocessedMicrophone(deviceId: string): Promise<MediaStreamTrack | null> {
  if (isMobileDevice()) return null
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
        channelCount: 1,
      },
    })
    const raw = stream.getAudioTracks()[0]
    const settings = raw?.getSettings()
    if (raw && !settings?.echoCancellation && !settings?.noiseSuppression && !settings?.autoGainControl) return raw
    for (const t of stream.getTracks()) t.stop()
    return null
  } catch {
    return null
  }
}

/** Records the microphone until stop() or SAMPLE_SECONDS, at 16 kHz. */
export class SampleRecorder {
  private context: AudioContext | null = null
  private chunks: Int16Array[] = []
  private samples = 0
  private finished: ((pcm: Int16Array<ArrayBuffer>) => void) | null = null
  // stop() before start() (the settings closed while the microphone was
  // still opening) cancels the recording.
  private cancelled = false

  private readonly onProgress: (seconds: number) => void

  constructor(onProgress: (seconds: number) => void) {
    this.onProgress = onProgress
  }

  async start(track: MediaStreamTrack): Promise<Int16Array<ArrayBuffer>> {
    if (this.cancelled) return new Int16Array(0)
    const context = new AudioContext({ sampleRate: SAMPLE_RATE })
    this.context = context
    await context.audioWorklet.addModule(captureWorkletUrl)
    const source = context.createMediaStreamSource(new MediaStream([track]))
    const node = new AudioWorkletNode(context, 'pcm-capture')
    // A worklet only runs while the graph pulls it, so it feeds a muted gain.
    const mute = context.createGain()
    mute.gain.value = 0
    source.connect(node).connect(mute).connect(context.destination)

    const done = new Promise<Int16Array<ArrayBuffer>>((resolve) => {
      this.finished = resolve
    })
    node.port.onmessage = (ev: MessageEvent<ArrayBuffer>) => {
      const chunk = new Int16Array(ev.data)
      this.chunks.push(chunk)
      this.samples += chunk.length
      this.onProgress(this.samples / SAMPLE_RATE)
      if (this.samples >= SAMPLE_SECONDS * SAMPLE_RATE) this.stop()
    }
    return done
  }

  stop(): void {
    const finished = this.finished
    if (!finished) {
      this.cancelled = true
      return
    }
    this.finished = null
    void this.context?.close()
    this.context = null
    const pcm = new Int16Array(this.samples)
    let offset = 0
    for (const chunk of this.chunks) {
      pcm.set(chunk, offset)
      offset += chunk.length
    }
    this.chunks = []
    finished(pcm)
  }
}
