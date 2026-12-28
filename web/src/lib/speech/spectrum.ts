export const BANDS = 20
export const HOP_SECONDS = 0.016
const WINDOW_SECONDS = 0.032
const LOWEST_HZ = 200
const HIGHEST_HZ = 6_500

const melOf = (hz: number): number => 2595 * Math.log10(1 + hz / 700)
const hzOf = (mel: number): number => 700 * (10 ** (mel / 2595) - 1)

const EDGES_HZ = Array.from({ length: BANDS + 1 }, (_, edge) => hzOf(melOf(LOWEST_HZ) + ((melOf(HIGHEST_HZ) - melOf(LOWEST_HZ)) * edge) / BANDS))

class Fourier {
  readonly real: Float64Array
  readonly imaginary: Float64Array
  private readonly cosines: Float64Array
  private readonly sines: Float64Array

  constructor(size: number) {
    this.real = new Float64Array(size)
    this.imaginary = new Float64Array(size)
    this.cosines = Float64Array.from({ length: size / 2 }, (_, at) => Math.cos((2 * Math.PI * at) / size))
    this.sines = Float64Array.from({ length: size / 2 }, (_, at) => -Math.sin((2 * Math.PI * at) / size))
  }

  transform(): void {
    this.reorder()
    const { real, imaginary, cosines, sines } = this
    const size = real.length
    for (let half = 1; half < size; half *= 2) {
      const stride = size / (2 * half)
      for (let start = 0; start < size; start += 2 * half) {
        for (let at = 0; at < half; at++) {
          const low = start + at
          const high = low + half
          const cosine = cosines[at * stride]
          const sine = sines[at * stride]
          const re = real[high] * cosine - imaginary[high] * sine
          const im = real[high] * sine + imaginary[high] * cosine
          real[high] = real[low] - re
          imaginary[high] = imaginary[low] - im
          real[low] += re
          imaginary[low] += im
        }
      }
    }
  }

  private reorder(): void {
    const { real, imaginary } = this
    for (let at = 1, reversed = 0; at < real.length; at++) {
      let bit = real.length >> 1
      for (; reversed & bit; bit >>= 1) reversed ^= bit
      reversed ^= bit
      if (at >= reversed) continue
      ;[real[at], real[reversed]] = [real[reversed], real[at]]
      ;[imaginary[at], imaginary[reversed]] = [imaginary[reversed], imaginary[at]]
    }
  }
}

/**
 * How much power audio has in each band, BANDS values for every hop. One
 * complex transform reads two hops, one as its real and one as its imaginary part.
 */
export function bandPowers(audio: Float32Array, rate: number): Float32Array {
  const window = Math.round(WINDOW_SECONDS * rate)
  const hops = Math.max(0, Math.floor((audio.length - window) / (HOP_SECONDS * rate)) + 1)
  const taper = Float64Array.from({ length: window }, (_, at) => 0.5 - 0.5 * Math.cos((2 * Math.PI * at) / window))
  const size = 2 ** Math.ceil(Math.log2(window))
  const edges = EDGES_HZ.map((hz) => Math.min(size / 2, Math.round((hz / rate) * size)))
  const fourier = new Fourier(size)
  const { real, imaginary } = fourier

  const powers = new Float32Array(hops * BANDS)
  const sampleOf = (hop: number): number => Math.round(hop * HOP_SECONDS * rate)
  for (let hop = 0; hop < hops; hop += 2) {
    const paired = hop + 1 < hops
    const even = sampleOf(hop)
    const odd = sampleOf(hop + 1)
    real.fill(0)
    imaginary.fill(0)
    for (let at = 0; at < window; at++) {
      real[at] = audio[even + at] * taper[at]
      if (paired) imaginary[at] = audio[odd + at] * taper[at]
    }
    fourier.transform()

    for (let band = 0; band < BANDS; band++) {
      let evenPower = 0
      let oddPower = 0
      for (let bin = edges[band]; bin < edges[band + 1]; bin++) {
        const mirror = size - bin
        evenPower += (real[bin] + real[mirror]) ** 2 + (imaginary[bin] - imaginary[mirror]) ** 2
        oddPower += (imaginary[bin] + imaginary[mirror]) ** 2 + (real[mirror] - real[bin]) ** 2
      }
      powers[hop * BANDS + band] = evenPower / 4
      if (paired) powers[(hop + 1) * BANDS + band] = oddPower / 4
    }
  }
  return powers
}
