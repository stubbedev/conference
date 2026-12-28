import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test } from 'node:test'

import { EchoSounds } from './echo-sound.ts'
import { ECHO_LATENCY_MS } from './echo.ts'
import { RATE } from './vad.ts'

const { wavSamples }: { wavSamples(file: URL): Float32Array } = createRequire(import.meta.url)('../../../e2e/wav.mjs')

const PLAYED_AT = 10_000
const ROOM_SECONDS = 0.4
const REFLECTIONS = 400
const CANCELLED_DB = -30

const recorded = (name: string): Float32Array => wavSamples(new URL(`../../../../fixtures/${name}.wav`, import.meta.url))
const cut = (audio: Float32Array, from: number, until: number): Float32Array => audio.slice(from * RATE, until * RATE)
const gain = (db: number): number => 10 ** (db / 20)
const loudness = (audio: Float32Array): number => Math.sqrt(audio.reduce((sum, sample) => sum + sample ** 2, 0) / audio.length)

function levelled(audio: Float32Array, dbfs: number): Float32Array {
  const scale = gain(dbfs) / loudness(audio)
  return audio.map((sample) => sample * scale)
}

function seeded(seed: number): () => number {
  let state = seed
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0
    return state / 2 ** 32
  }
}

function inRoom(audio: Float32Array, random: () => number): Float32Array {
  const heard = audio.slice()
  for (let n = 0; n < REFLECTIONS; n++) {
    const delay = Math.round((0.002 + random() * ROOM_SECONDS) * RATE)
    const strength = (random() - 0.5) * 0.35 * 10 ** ((-3 * delay) / (ROOM_SECONDS * RATE))
    for (let at = delay; at < heard.length; at++) heard[at] += strength * audio[at - delay]
  }
  return heard
}

function delayed(audio: Float32Array, seconds: number): Float32Array {
  const heard = new Float32Array(audio.length)
  const delay = Math.round(seconds * RATE)
  heard.set(audio.subarray(0, audio.length - delay), delay)
  return heard
}

function mixed(...sounds: Float32Array[]): Float32Array {
  const sum = new Float32Array(Math.max(...sounds.map((sound) => sound.length)))
  for (const sound of sounds) sound.forEach((sample, at) => (sum[at] += sample))
  return sum
}

function after(seconds: number, audio: Float32Array): Float32Array {
  const later = new Float32Array(Math.round(seconds * RATE) + audio.length)
  later.set(audio, later.length - audio.length)
  return later
}

function noise(length: number, dbfs: number, random: () => number): Float32Array {
  return levelled(Float32Array.from({ length }, () => random() - 0.5), dbfs)
}

function microphone(sound: Float32Array, random: () => number, { level = 0, noiseDbfs = -45 } = {}): Int16Array {
  return Int16Array.from(mixed(sound, noise(sound.length, noiseDbfs, random)), (sample) => Math.max(-1, Math.min(1, sample * gain(level))) * 0x7fff)
}

function cancelledExcept(echo: Float32Array, from: number, until: number): Float32Array {
  return echo.map((sample, at) => (at >= from * RATE && at < until * RATE ? sample : sample * gain(CANCELLED_DB)))
}

const VOICES = {
  english: levelled(cut(recorded('english'), 2, 6), -24),
  german: levelled(cut(recorded('german'), 4, 8), -24),
  swedish: levelled(cut(recorded('fleurs-swedish'), 1, 5), -24),
}
const SPEECH = {
  english: levelled(cut(recorded('fleurs-english'), 1, 5), -24),
  german: levelled(cut(recorded('fleurs-german'), 1, 5), -24),
  swedish: levelled(cut(recorded('swedish'), 3, 7), -24),
}

function heardDuring(voice: Float32Array, audio: Int16Array): boolean {
  const sounds = new EchoSounds()
  sounds.play({ pcm: voice, rate: RATE }, PLAYED_AT)
  return sounds.echoes(audio, { from: PLAYED_AT, until: PLAYED_AT + (audio.length / RATE) * 1000 })
}

for (const [name, voice] of Object.entries(VOICES)) {
  for (const { delay, level, noiseDbfs } of [
    { delay: 0.04, level: 0, noiseDbfs: -45 },
    { delay: 0.3, level: -25, noiseDbfs: -45 },
    { delay: 0.12, level: 10, noiseDbfs: -40 },
  ]) {
    test(`the ${name} voice heard through a room ${delay * 1000} ms later, at a gain of ${level} dB and over noise at ${noiseDbfs} dBFS, is an echo`, () => {
      const random = seeded(1)
      assert.equal(heardDuring(voice, microphone(delayed(inRoom(voice, random), delay), random, { level, noiseDbfs })), true)
    })
  }
}

for (const [name, voice] of Object.entries(VOICES)) {
  test(`the ${name} voice let through while the echo canceller drops out is an echo`, () => {
    const random = seeded(2)
    assert.equal(heardDuring(voice, microphone(cancelledExcept(delayed(inRoom(voice, random), 0.1), 1, 2.5), random)), true)
  })
}

test('two voices played back to back and heard as one utterance are an echo', () => {
  const random = seeded(3)
  const sounds = new EchoSounds()
  sounds.play({ pcm: VOICES.english, rate: RATE }, PLAYED_AT)
  sounds.play({ pcm: VOICES.german, rate: RATE }, PLAYED_AT + 4_200)
  const both = mixed(VOICES.english, after(4.2, VOICES.german))
  const heard = microphone(delayed(inRoom(both, random), 0.1), random)
  assert.equal(sounds.echoes(heard, { from: PLAYED_AT, until: PLAYED_AT + 8_200 }), true)
})

for (const [spoken, speech] of Object.entries(SPEECH)) {
  for (const [name, voice] of Object.entries(VOICES)) {
    test(`${spoken} speech while the ${name} voice plays in headphones is the member speaking`, () => {
      assert.equal(heardDuring(voice, microphone(speech, seeded(4))), false)
    })

    for (const louder of [-5, 0, 10]) {
      test(`${spoken} speech ${louder} dB louder than the echo of the ${name} voice it talks over is the member speaking`, () => {
        const random = seeded(5)
        const echo = delayed(inRoom(voice, random), 0.1)
        assert.equal(heardDuring(voice, microphone(mixed(levelled(speech, -24 + louder), echo), random)), false)
      })
    }

    test(`a short ${spoken} reply in the same utterance as the echo of the ${name} voice is the member speaking`, () => {
      const random = seeded(6)
      const echo = delayed(inRoom(voice, random), 0.1)
      assert.equal(heardDuring(voice, microphone(mixed(echo, after(4.1, cut(speech, 1, 2))), random)), false)
    })

    test(`one word of ${spoken} spoken over the ${name} voice is the member speaking`, () => {
      const random = seeded(7)
      const echo = delayed(inRoom(voice, random), 0.1)
      assert.equal(heardDuring(voice, microphone(mixed(echo, after(1.5, levelled(cut(speech, 1, 1.6), -21))), random)), false)
    })
  }
}

test('the sound of a voice once it has long finished is not its echo', () => {
  const random = seeded(8)
  const sounds = new EchoSounds()
  sounds.play({ pcm: VOICES.german, rate: RATE }, PLAYED_AT)
  const later = PLAYED_AT + 4_000 + ECHO_LATENCY_MS + 100
  assert.equal(sounds.echoes(microphone(inRoom(VOICES.german, random), random), { from: later, until: later + 4_000 }), false)
})

test('too little sound to compare, and silence, are not an echo', () => {
  assert.equal(heardDuring(VOICES.german, microphone(VOICES.german.subarray(0, RATE * 0.3), seeded(9))), false)
  assert.equal(heardDuring(VOICES.german, new Int16Array(2 * RATE)), false)
})

test('only the last two minutes of voices are remembered', () => {
  const heard = microphone(VOICES.german, seeded(10))
  const said = { from: PLAYED_AT, until: PLAYED_AT + 4_000 }
  const sounds = new EchoSounds()
  sounds.play({ pcm: VOICES.german, rate: RATE }, PLAYED_AT)
  sounds.play({ pcm: new Float32Array(100 * RATE), rate: RATE }, PLAYED_AT + 4_000)
  assert.equal(sounds.echoes(heard, said), true)
  sounds.play({ pcm: new Float32Array(20 * RATE), rate: RATE }, PLAYED_AT + 104_000)
  assert.equal(sounds.echoes(heard, said), false)
})
