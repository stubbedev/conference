import assert from 'node:assert/strict'
import { test } from 'node:test'

import { MIN_SAMPLE_SECONDS, SAMPLE_RATE, SAMPLE_SECONDS, SampleRecorder, type PcmCapture } from './sample-recorder.ts'

const TRACK = {} as MediaStreamTrack

function fakeCapture() {
  let loaded!: () => void
  let onChunk: ((chunk: Int16Array) => void) | null = null
  const state = { recording: false, closed: false }
  const capture: PcmCapture = {
    record(_track, chunks) {
      state.recording = true
      onChunk = chunks
    },
    close() {
      state.closed = true
    },
  }
  const load = () =>
    new Promise<PcmCapture>((resolve) => {
      loaded = () => resolve(capture)
    })
  return {
    state,
    load,
    finishLoading: () => loaded(),
    feed: (seconds: number) => onChunk?.(new Int16Array(seconds * SAMPLE_RATE)),
  }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

test('a recording stopped while the worklet loads never starts and closes its audio context', async () => {
  for (const [end, length] of [['stop', 0], ['discard', undefined]] as const) {
    const fake = fakeCapture()
    const recorder = new SampleRecorder(() => {}, fake.load)
    const result = recorder.start(TRACK)
    await tick()
    recorder[end]()
    fake.finishLoading()
    const pcm = await result
    assert.deepEqual(fake.state, { recording: false, closed: true }, end)
    assert.equal(pcm?.length, length, end)
  }
})

test('stop keeps what was recorded and closes the capture', async () => {
  const fake = fakeCapture()
  const recorder = new SampleRecorder(() => {}, fake.load)
  const result = recorder.start(TRACK)
  await tick()
  fake.finishLoading()
  await tick()
  fake.feed(MIN_SAMPLE_SECONDS)
  recorder.stop()
  assert.equal((await result)?.length, MIN_SAMPLE_SECONDS * SAMPLE_RATE)
  assert.equal(fake.state.closed, true)
})

test('discard drops what was recorded, and nothing heard after it counts', async () => {
  const fake = fakeCapture()
  const progress: number[] = []
  const recorder = new SampleRecorder((seconds: number) => progress.push(seconds), fake.load)
  const result = recorder.start(TRACK)
  await tick()
  fake.finishLoading()
  await tick()
  fake.feed(MIN_SAMPLE_SECONDS)
  recorder.discard()
  recorder.stop()
  fake.feed(1)
  assert.equal(await result, null)
  assert.deepEqual(progress, [MIN_SAMPLE_SECONDS])
  assert.equal(fake.state.closed, true)
})

test('a recording stops by itself at the full length', async () => {
  const fake = fakeCapture()
  const recorder = new SampleRecorder(() => {}, fake.load)
  const result = recorder.start(TRACK)
  await tick()
  fake.finishLoading()
  await tick()
  fake.feed(SAMPLE_SECONDS)
  assert.equal((await result)?.length, SAMPLE_SECONDS * SAMPLE_RATE)
  assert.equal(fake.state.closed, true)
})

test('a recording ended before it starts never loads the worklet', async () => {
  let loads = 0
  const recorder = new SampleRecorder(
    () => {},
    () => {
      loads += 1
      return fakeCapture().load()
    },
  )
  recorder.discard()
  assert.equal(await recorder.start(TRACK), null)
  assert.equal(loads, 0)
})
