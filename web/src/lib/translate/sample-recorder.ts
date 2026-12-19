export const SAMPLE_RATE = 16_000
/** Long enough for a good clone; the service needs at least 6 s of it. */
export const SAMPLE_SECONDS = 15
export const MIN_SAMPLE_SECONDS = 6

export interface PcmCapture {
  record(track: MediaStreamTrack, onChunk: (chunk: Int16Array) => void): void
  close(): void
}

/**
 * Records the microphone until stop() or SAMPLE_SECONDS, at 16 kHz, and
 * resolves with what it heard; discard() resolves with null instead.
 * Either one, at any time, ends the recording.
 */
export class SampleRecorder {
  private capture: PcmCapture | null = null
  private chunks: Int16Array[] = []
  private samples = 0
  private settle: ((pcm: Int16Array<ArrayBuffer> | null) => void) | null = null
  private readonly result: Promise<Int16Array<ArrayBuffer> | null>

  private readonly onProgress: (seconds: number) => void
  private readonly load: () => Promise<PcmCapture>

  constructor(onProgress: (seconds: number) => void, load: () => Promise<PcmCapture>) {
    this.onProgress = onProgress
    this.load = load
    this.result = new Promise((resolve) => {
      this.settle = resolve
    })
  }

  async start(track: MediaStreamTrack): Promise<Int16Array<ArrayBuffer> | null> {
    if (!this.settle) return this.result
    const capture = await this.load()
    if (!this.settle) {
      capture.close()
      return this.result
    }
    this.capture = capture
    capture.record(track, (chunk) => {
      if (!this.settle) return
      this.chunks.push(chunk)
      this.samples += chunk.length
      this.onProgress(this.samples / SAMPLE_RATE)
      if (this.samples >= SAMPLE_SECONDS * SAMPLE_RATE) this.stop()
    })
    return this.result
  }

  stop(): void {
    this.end(() => {
      const pcm = new Int16Array(this.samples)
      let offset = 0
      for (const chunk of this.chunks) {
        pcm.set(chunk, offset)
        offset += chunk.length
      }
      return pcm
    })
  }

  discard(): void {
    this.end(() => null)
  }

  private end(result: () => Int16Array<ArrayBuffer> | null): void {
    const settle = this.settle
    if (!settle) return
    this.settle = null
    this.capture?.close()
    this.capture = null
    settle(result())
    this.chunks = []
  }
}
