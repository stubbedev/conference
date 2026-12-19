// A speaker's own voice, recorded before the call: a few sentences read
// aloud, which the speech service clones their translated voice from.
// It stays in this browser: in memory, or, only if the speaker asks,
// in this device's IndexedDB. It is sent to the speech service while
// live translation runs, which keeps it for that connection only.

import { isMobileDevice } from '@/hooks/media'
import captureWorkletUrl from '@/lib/translate/pcm-capture.worklet.ts?worker&url'
import { type PcmCapture, SAMPLE_RATE } from '@/lib/translate/sample-recorder'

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

/** An AudioContext at 16 kHz with the PCM capture worklet loaded. */
export async function loadPcmCapture(): Promise<PcmCapture> {
  const context = new AudioContext({ sampleRate: SAMPLE_RATE })
  try {
    await context.audioWorklet.addModule(captureWorkletUrl)
  } catch (err) {
    void context.close()
    throw new Error(`loading the capture worklet ${captureWorkletUrl}`, { cause: err })
  }
  return {
    record(track, onChunk) {
      const source = context.createMediaStreamSource(new MediaStream([track]))
      const node = new AudioWorkletNode(context, 'pcm-capture')
      // A worklet only runs while the graph pulls it, so it feeds a muted gain.
      const mute = context.createGain()
      mute.gain.value = 0
      source.connect(node).connect(mute).connect(context.destination)
      node.port.onmessage = (ev: MessageEvent<ArrayBuffer>) => onChunk(new Int16Array(ev.data))
    },
    close() {
      void context.close()
    },
  }
}
