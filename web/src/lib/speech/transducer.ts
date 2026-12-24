// The arithmetic of a token-and-duration transducer (NVIDIA's Parakeet
// TDT): at each frame the joint network scores every token and how many
// frames to skip next, and the best of both is taken until the frames run
// out.

const WORD_START = '▁'

const MAX_TOKENS_PER_FRAME = 10

/** The joint network's answer at one frame: the scores of every token, then of every duration, and its state after that token. */
export interface Joined<S> {
  scores: Float32Array
  state: S
}

export type Joint<S> = (frame: Float32Array, previous: number, state: S) => Promise<Joined<S>>

/** The tokens of a NeMo vocabulary file, one per line with its id; the last is the blank. */
export function readVocabulary(text: string): string[] {
  return text
    .trimEnd()
    .split('\n')
    .map((line, id) => {
      const cut = line.lastIndexOf(' ')
      if (cut < 1 || Number(line.slice(cut + 1)) !== id) throw new Error(`line ${id + 1} of the vocabulary is not a token and its id: ${JSON.stringify(line)}`)
      return line.slice(0, cut)
    })
}

/** The words tokens spell. */
export function spell(tokens: readonly number[], vocabulary: readonly string[]): string {
  return tokens
    .map((token) => vocabulary[token])
    .join('')
    .replaceAll(WORD_START, ' ')
    .trim()
}

/** The frames of an encoder's output, which holds each of size values for all frames in turn. */
export function framesOf(output: Float32Array, size: number, count: number): Float32Array[] {
  const stride = output.length / size
  return Array.from({ length: count }, (_, frame) => Float32Array.from({ length: size }, (_value, i) => output[i * stride + frame]))
}

function best(scores: Float32Array): number {
  let winner = 0
  for (let i = 1; i < scores.length; i++) if (scores[i] > scores[winner]) winner = i
  return winner
}

/** The best tokens for frames, where blank is the token that says nothing. */
export async function decode<S>(frames: readonly Float32Array[], blank: number, start: S, joint: Joint<S>): Promise<number[]> {
  const tokens: number[] = []
  let state = start
  let previous = blank
  let atFrame = 0

  for (let frame = 0; frame < frames.length; ) {
    const joined = await joint(frames[frame], previous, state)
    const token = best(joined.scores.subarray(0, blank + 1))
    const skip = best(joined.scores.subarray(blank + 1))

    if (token !== blank) {
      tokens.push(token)
      previous = token
      state = joined.state
      atFrame += 1
    }

    const stuck = skip === 0 && (token === blank || atFrame === MAX_TOKENS_PER_FRAME)
    if (skip > 0 || stuck) atFrame = 0
    frame += stuck ? 1 : skip
  }
  return tokens
}
