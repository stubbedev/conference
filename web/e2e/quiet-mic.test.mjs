import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'

import { NoiseGate } from '../src/lib/noise-gate.ts'
import { FIXTURES, readOracle } from './fidelity.mjs'
import { wavFormat, wavSamples } from './wav.mjs'

const RENDER_QUANTUM = 128
const RECORDED_DBFS = -26
const QUIET_DBFS = -60

const energy = (samples) => samples.reduce((sum, sample) => sum + sample ** 2, 0)

for (const { recording } of readOracle().filter(({ speech }) => speech === 'recorded')) {
  test(`the noise gate lets ${recording} through at the level of a microphone without automatic gain`, () => {
    const file = join(FIXTURES, recording)
    const quiet = wavSamples(file).map((sample) => sample * 10 ** ((QUIET_DBFS - RECORDED_DBFS) / 20))
    const heard = new Float32Array(quiet.length)
    const gate = new NoiseGate(wavFormat(file).rate)
    for (let at = 0; at < quiet.length; at += RENDER_QUANTUM) gate.process([quiet.subarray(at, at + RENDER_QUANTUM)], [heard.subarray(at, at + RENDER_QUANTUM)])

    for (let from = 0; from < quiet.length; from += quiet.length / 6) {
      const spoken = energy(quiet.subarray(from, from + quiet.length / 6))
      const passed = energy(heard.subarray(from, from + quiet.length / 6))
      assert.ok(passed > 0.95 * spoken, `${((100 * passed) / spoken).toFixed(0)}% of the sound from ${(from / wavFormat(file).rate).toFixed(0)} s on`)
    }
  })
}
