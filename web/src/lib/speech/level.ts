import { FRAME, RATE } from './vad.ts'

const SILENCE_DBFS = -120
const LEVELLED_DBFS = -26
const MAX_GAIN_DB = 40
const FALL_DB_PER_FRAME = (3 * FRAME) / RATE

export function dbfs(samples: Float32Array): number {
  let sum = 0
  for (const sample of samples) sum += sample ** 2
  return Math.max(SILENCE_DBFS, 10 * Math.log10(sum / samples.length))
}

export class Leveller {
  private loudest = SILENCE_DBFS

  level(frame: Float32Array): Float32Array {
    this.loudest = Math.max(dbfs(frame), this.loudest - FALL_DB_PER_FRAME)
    const gain = 10 ** (Math.min(MAX_GAIN_DB, Math.max(0, LEVELLED_DBFS - this.loudest)) / 20)
    return frame.map((sample) => sample * gain)
  }
}
