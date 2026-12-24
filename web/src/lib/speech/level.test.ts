import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dbfs, Leveller } from './level.ts'
import { FRAME, RATE } from './vad.ts'

const tone = (level: number): Float32Array => {
  const peak = Math.SQRT2 * 10 ** (level / 20)
  return Float32Array.from({ length: FRAME }, (_, i) => peak * Math.sin((2 * Math.PI * 8 * i) / FRAME))
}
const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.1, `${actual} dBFS, expected ${expected}`)

test('speech is brought to one level from its first frame, however quiet the microphone', () => {
  for (const level of [-30, -45, -60]) near(dbfs(new Leveller().level(tone(level))), -26)
})

test('speech that is loud enough is left as it is', () => {
  const frame = tone(-15)
  assert.deepEqual(new Leveller().level(frame), frame)
})

test('a pause stays a pause', () => {
  const leveller = new Leveller()
  leveller.level(tone(-60))
  near(dbfs(leveller.level(tone(-85))), -51)
})

test('a quiet speaker after a loud one is levelled within a few seconds', () => {
  const leveller = new Leveller()
  leveller.level(tone(-26))
  let levelled = leveller.level(tone(-40))
  for (let at = 0; at < (5 * RATE) / FRAME; at++) levelled = leveller.level(tone(-40))
  near(dbfs(levelled), -26)
})

test('digital silence stays silent', () => {
  assert.equal(dbfs(new Leveller().level(new Float32Array(FRAME))), -120)
})
