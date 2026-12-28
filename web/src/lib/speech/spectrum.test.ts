import assert from 'node:assert/strict'
import { test } from 'node:test'

import { BANDS, bandPowers, HOP_SECONDS } from './spectrum.ts'

function tone(hz: number, rate: number, seconds: number): Float32Array {
  return Float32Array.from({ length: Math.round(seconds * rate) }, (_, at) => 0.5 * Math.sin((2 * Math.PI * hz * at) / rate))
}

function loudestBand(powers: Float32Array, hop: number): number {
  const bands = powers.subarray(hop * BANDS, (hop + 1) * BANDS)
  return bands.indexOf(Math.max(...bands))
}

test('a tone is loudest in the same band at every hop, whatever rate it is sampled at', () => {
  for (const [hz, band] of [[300, 1], [1_000, 6], [3_000, 13], [6_000, 19]]) {
    for (const rate of [16_000, 22_050, 24_000]) {
      const powers = bandPowers(tone(hz, rate, 0.5), rate)
      for (let hop = 0; hop < powers.length / BANDS; hop++) assert.equal(loudestBand(powers, hop), band, `${hz} Hz at ${rate}, hop ${hop}`)
    }
  }
})

test('a hop has the power of its own time only', () => {
  const rate = 16_000
  const audio = new Float32Array(rate)
  audio.set(tone(1_000, rate, 0.5), rate / 2)
  const powers = bandPowers(audio, rate)
  const total = (hop: number) => powers.subarray(hop * BANDS, (hop + 1) * BANDS).reduce((sum, power) => sum + power, 0)
  assert.equal(total(Math.floor(0.45 / HOP_SECONDS)), 0)
  assert.ok(total(Math.ceil(0.5 / HOP_SECONDS)) > 1)
})

test('audio shorter than a window has no hops', () => {
  assert.equal(bandPowers(new Float32Array(100), 16_000).length, 0)
})
