import assert from 'node:assert/strict'
import { test } from 'node:test'

import { decode, framesOf, readVocabulary, spell, type Joined } from './transducer.ts'

const VOCABULARY = readVocabulary('▁good 0\n▁mor 1\nning 2\n<blk> 3\n')
const BLANK = 3
const DURATIONS = 5

interface Call {
  frame: number
  previous: number
  state: number
}

function scripted(answers: readonly { token: number; skip: number }[]) {
  const calls: Call[] = []
  const joint = (frame: Float32Array, previous: number, state: number): Promise<Joined<number>> => {
    const { token, skip } = answers[Math.min(calls.length, answers.length - 1)]
    calls.push({ frame: frame[0], previous, state })
    const scores = new Float32Array(BLANK + 1 + DURATIONS)
    scores[token] = 1
    scores[BLANK + 1 + skip] = 1
    return Promise.resolve({ scores, state: state + 1 })
  }
  return { joint, calls }
}

const frames = (count: number): Float32Array[] => Array.from({ length: count }, (_, i) => Float32Array.of(i))

test('tokens are taken in order, each skipping the frames it lasts', async () => {
  const { joint, calls } = scripted([
    { token: 0, skip: 2 },
    { token: BLANK, skip: 1 },
    { token: 1, skip: 0 },
    { token: 2, skip: 4 },
  ])

  const tokens = await decode(frames(5), BLANK, 0, joint)

  assert.equal(spell(tokens, VOCABULARY), 'good morning')
  assert.deepEqual(calls, [
    { frame: 0, previous: BLANK, state: 0 },
    { frame: 2, previous: 0, state: 1 },
    { frame: 3, previous: 0, state: 1 },
    { frame: 3, previous: 1, state: 2 },
  ])
})

test('a frame that never moves on is left, whether it says nothing or too much', async () => {
  assert.deepEqual(await decode(frames(3), BLANK, 0, scripted([{ token: BLANK, skip: 0 }]).joint), [])
  assert.equal((await decode(frames(3), BLANK, 0, scripted([{ token: 0, skip: 0 }]).joint)).length, 30)
})

test('no frames say nothing', async () => {
  assert.deepEqual(await decode([], BLANK, 0, scripted([{ token: 0, skip: 1 }]).joint), [])
})

test('the frames of an encoder are read across its values, up to the length it gives', () => {
  assert.deepEqual(framesOf(Float32Array.of(1, 2, 3, 10, 20, 30), 2, 2), [Float32Array.of(1, 10), Float32Array.of(2, 20)])
})

test('a vocabulary whose lines are not in order is refused by line', () => {
  assert.throws(() => readVocabulary('a 0\nb 2\n'), /line 2 of the vocabulary/)
})
