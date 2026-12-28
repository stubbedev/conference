import { ECHO_LATENCY_MS, type Span } from './echo.ts'
import type { Voiced } from './engines.ts'
import { toFloat32 } from './pcm.ts'
import { bandPowers, BANDS, HOP_SECONDS } from './spectrum.ts'
import { RATE } from './vad.ts'

const HOP_MS = HOP_SECONDS * 1000
const REMEMBERED_HOPS = Math.round(120 / HOP_SECONDS)

const EARLIEST_LAG = -3
const LATEST_LAG = Math.ceil(ECHO_LATENCY_MS / HOP_MS)

const LOUD_DB = 18
const AUDIBLE_DB = 30
const HEARD_RANGE_DB = 25
const VOICE_RANGE_DB = 30
const NOISE_QUANTILE = 0.1
const ABOVE_NOISE_DB = 3
const REVERB_DECAY = 0.7

const LIKENESS_HOPS = 25
const ECHO_LIKENESS = 0.55

const GAIN_QUANTILE = 0.7
const GAIN_RANGE_DB = 20
const UNEXPLAINED_FROM_DB = 5
const UNEXPLAINED_MOST_DB = 20
const UNEXPLAINED_HOPS = 8
const ECHO_UNEXPLAINED_DB = 0.5

const BAND_INDEXES = Array.from({ length: BANDS }, (_, band) => band)

interface Sound {
  from: number
  powers: Float32Array
}

interface Alignment {
  lag: number
  likeness: number
}

const ratio = (db: number): number => 10 ** (db / 10)
const hopsOf = (powers: Float32Array): number => powers.length / BANDS

function quantile(values: readonly number[], share: number): number {
  return Float32Array.from(values).sort()[Math.floor(share * values.length)]
}

function bandOf(powers: Float32Array, band: number): number[] {
  return Array.from({ length: hopsOf(powers) }, (_, hop) => powers[hop * BANDS + band])
}

function levels(powers: Float32Array, floors: readonly number[]): Float32Array {
  return powers.map((power, at) => 10 * Math.log10(Math.max(power, floors[at % BANDS])))
}

function belowPeak(powers: Float32Array, band: number, db: number): number {
  return Math.max(Number.MIN_VALUE, bandOf(powers, band).reduce((peak, power) => Math.max(peak, power), 0) / ratio(db))
}

function hopsWithin(powers: Float32Array, db: number): number[] {
  const totals = Array.from({ length: hopsOf(powers) }, (_, hop) => powers.subarray(hop * BANDS, (hop + 1) * BANDS).reduce((sum, power) => sum + power, 0))
  const least = totals.reduce((peak, total) => Math.max(peak, total), 0) / ratio(db)
  return totals.flatMap((total, hop) => (total > least ? [hop] : []))
}

function reverberated(powers: Float32Array): Float32Array {
  const smeared = powers.slice()
  for (let at = BANDS; at < smeared.length; at++) smeared[at] = Math.max(smeared[at], REVERB_DECAY * smeared[at - BANDS])
  return smeared
}

function centred(level: Float32Array, hops: readonly number[]): Float32Array {
  const picked = new Float32Array(hops.length * BANDS)
  for (let band = 0; band < BANDS; band++) {
    const mean = hops.reduce((sum, hop) => sum + level[hop * BANDS + band], 0) / hops.length
    hops.forEach((hop, at) => {
      picked[at * BANDS + band] = level[hop * BANDS + band] - mean
    })
  }
  return picked
}

const correlation = (product: number, heard: number, voice: number): number => (heard > 0 && voice > 0 ? product / Math.sqrt(heard * voice) : 0)

function likenessAt(heard: Float32Array, voice: Float32Array, hops: readonly number[], offset: number): number {
  const sums = new Float64Array(BANDS)
  let product = 0
  let heardSquares = 0
  let voiceSquares = 0
  for (let at = 0; at < hops.length; at++) {
    for (let band = 0; band < BANDS; band++) {
      const x = heard[at * BANDS + band]
      const y = voice[(hops[at] + offset) * BANDS + band]
      product += x * y
      heardSquares += x * x
      voiceSquares += y * y
      sums[band] += y
    }
  }
  return correlation(product, heardSquares, sums.reduce((left, sum) => left - sum ** 2 / hops.length, voiceSquares))
}

function align(heard: Float32Array, voice: Float32Array, hops: readonly number[]): Alignment {
  let best: Alignment = { lag: EARLIEST_LAG, likeness: -1 }
  for (let lag = EARLIEST_LAG; lag <= LATEST_LAG; lag++) {
    const likeness = likenessAt(heard, voice, hops, LATEST_LAG - lag)
    if (likeness > best.likeness) best = { lag, likeness }
  }
  return best
}

function leastLikeness(heard: Float32Array, voice: Float32Array): number {
  const products = heard.map((x, at) => x * voice[at])
  const window = LIKENESS_HOPS * BANDS
  let product = 0
  let heardSquares = 0
  let voiceSquares = 0
  let least = 1
  for (let at = 0; at < heard.length; at++) {
    product += products[at]
    heardSquares += heard[at] ** 2
    voiceSquares += voice[at] ** 2
    if (at >= window) {
      product -= products[at - window]
      heardSquares -= heard[at - window] ** 2
      voiceSquares -= voice[at - window] ** 2
    }
    if (at >= window - 1 && (at + 1) % BANDS === 0) least = Math.min(least, correlation(product, heardSquares, voiceSquares))
  }
  return least
}

function bandGain(heard: Float32Array, voice: Float32Array, hops: readonly number[], band: number): number {
  const loudest = bandOf(voice, band).reduce((peak, level) => Math.max(peak, level), -Infinity)
  const gains = hops.map((hop) => hop * BANDS + band).filter((at) => voice[at] > loudest - GAIN_RANGE_DB).map((at) => heard[at] - voice[at])
  return gains.length > 0 ? quantile(gains, GAIN_QUANTILE) : -Infinity
}

function mostUnexplained(unexplained: Float32Array): number {
  let sum = 0
  let most = 0
  for (let hop = 0; hop < unexplained.length; hop++) {
    sum += unexplained[hop] - (unexplained[hop - UNEXPLAINED_HOPS] ?? 0)
    most = Math.max(most, sum / UNEXPLAINED_HOPS)
  }
  return most
}

/**
 * Whether everything loud in heard is the voice, at one delay. A stretch that
 * does not rise and fall with the voice in every band, or that is louder than
 * the voice explains, is somebody speaking.
 */
function onlyVoice(heard: Float32Array, voice: Float32Array): boolean {
  const loud = hopsWithin(heard, LOUD_DB)
  if (loud.length < LIKENESS_HOPS) return false

  const floors = BAND_INDEXES.map((band) => Math.max(belowPeak(heard, band, HEARD_RANGE_DB), quantile(bandOf(heard, band), NOISE_QUANTILE) * ratio(ABOVE_NOISE_DB)))
  const heardLevels = levels(heard, floors)
  const reverb = reverberated(voice)
  const voiceLevels = levels(reverb, BAND_INDEXES.map((band) => belowPeak(reverb, band, VOICE_RANGE_DB)))

  const heardLoud = centred(heardLevels, loud)
  const { lag, likeness } = align(heardLoud, voiceLevels, loud)
  if (likeness <= ECHO_LIKENESS) return false

  const from = (LATEST_LAG - lag) * BANDS
  const aligned = voiceLevels.subarray(from, from + heardLevels.length)
  if (leastLikeness(heardLoud, centred(aligned, loud)) <= ECHO_LIKENESS) return false

  const gains = BAND_INDEXES.map((band) => bandGain(heardLevels, aligned, loud, band))
  const audible = floors.map((floor) => 10 * Math.log10(floor) + ABOVE_NOISE_DB)
  const unexplained = new Float32Array(hopsOf(heard))
  for (const hop of hopsWithin(heard, AUDIBLE_DB)) {
    const excess = BAND_INDEXES.reduce((sum, band) => {
      const at = hop * BANDS + band
      if (heardLevels[at] < audible[band]) return sum
      return sum + Math.min(UNEXPLAINED_MOST_DB, Math.max(0, heardLevels[at] - aligned[at] - gains[band] - UNEXPLAINED_FROM_DB))
    }, 0)
    unexplained[hop] = excess / BANDS
  }
  return mostUnexplained(unexplained) < ECHO_UNEXPLAINED_DB
}

/** The sound of the voices this page played, to tell their echo from speech. */
export class EchoSounds {
  private newestFirst: readonly Sound[] = []

  play({ pcm, rate }: Voiced, from: number): void {
    let room = REMEMBERED_HOPS
    this.newestFirst = [{ from, powers: bandPowers(pcm, rate) }, ...this.newestFirst].filter(({ powers }) => {
      room -= hopsOf(powers)
      return room >= 0
    })
  }

  /** Whether audio, at RATE, holds nothing but the echo of what played. */
  echoes(audio: Int16Array, said: Span): boolean {
    const from = said.from - LATEST_LAG * HOP_MS
    const audible = this.newestFirst.filter((sound) => sound.from < said.until && sound.from + hopsOf(sound.powers) * HOP_MS > from)
    if (audible.length === 0) return false

    const heard = bandPowers(toFloat32(audio), RATE)
    const voice = new Float32Array(heard.length + (LATEST_LAG - EARLIEST_LAG) * BANDS)
    for (const sound of audible) {
      const start = Math.round((sound.from - from) / HOP_MS) * BANDS
      for (let at = Math.max(0, -start); at < sound.powers.length && at + start < voice.length; at++) voice[at + start] += sound.powers[at]
    }
    return onlyVoice(heard, voice)
  }
}
