import assert from 'node:assert/strict'
import { test } from 'node:test'

import { SentenceLag } from './voice-lag.ts'

const MAX_LAG_S = 10

test('a sentence that starts on time is played whole, however late its last pieces', () => {
  const lag = new SentenceLag(MAX_LAG_S)
  assert.equal(lag.judge('en', 'anna-1', 9), 'play')
  assert.equal(lag.judge('en', 'anna-1', 12), 'play')
  assert.equal(lag.judge('en', 'anna-1', 15), 'play')
})

test('a sentence that starts late is skipped whole, even once the queue has drained', () => {
  const lag = new SentenceLag(MAX_LAG_S)
  assert.equal(lag.judge('en', 'anna-2', 11), 'skip-sentence')
  assert.equal(lag.judge('en', 'anna-2', 2), 'skip-piece')
  assert.equal(lag.judge('en', 'anna-2', 0), 'skip-piece')
})

test('every sentence is judged anew, in each language on its own', () => {
  const lag = new SentenceLag(MAX_LAG_S)
  assert.equal(lag.judge('en', 'anna-3', 11), 'skip-sentence')
  assert.equal(lag.judge('de', 'anna-3', 1), 'play')
  assert.equal(lag.judge('en', 'anna-4', 1), 'play')
  assert.equal(lag.judge('de', 'anna-4', 11), 'skip-sentence')
})
