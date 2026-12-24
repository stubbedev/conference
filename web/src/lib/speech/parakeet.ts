// Parakeet TDT, the transcription model for a browser without a usable
// GPU: a whole utterance goes through one encoder pass, so it costs what
// the utterance lasts rather than Whisper's fixed 30 seconds. It hears
// which of its languages is spoken by itself. It runs on ONNX Runtime
// directly, because transformers.js has no transducer.

import { asError } from '../errors'
import { configureOrt, ort } from './ort'
import { keptBytes } from './kept'
import { PARAKEET_FILES } from './models'
import { DownloadFailed } from './runtime'
import { decode, framesOf, readVocabulary, spell, type Joined } from './transducer'
import { modelURL } from './urls'
import { MODEL_CACHE, type Runtime } from './wasm'

const STATE_DIMS = [2, 1, 640]

interface State {
  hidden: ort.Tensor
  cell: ort.Tensor
}

interface Sessions {
  features: ort.InferenceSession
  encoder: ort.InferenceSession
  decoder: ort.InferenceSession
}

function floats(tensor: ort.Tensor): Float32Array {
  if (!(tensor.data instanceof Float32Array)) throw new Error(`the transcription model answered with ${tensor.type} instead of float32`)
  return tensor.data
}

function silentState(): State {
  const zeros = () => new ort.Tensor('float32', new Float32Array(STATE_DIMS.reduce((size, dim) => size * dim)), STATE_DIMS)
  return { hidden: zeros(), cell: zeros() }
}

export class Parakeet {
  private readonly sessions: Sessions
  private readonly vocabulary: readonly string[]

  private constructor(sessions: Sessions, vocabulary: readonly string[]) {
    this.sessions = sessions
    this.vocabulary = vocabulary
  }

  static async load(base: string, model: string, runtime: Runtime): Promise<Parakeet> {
    configureOrt('model', runtime)
    const file = (name: string) =>
      keptBytes(modelURL(base, model, name), { cache: MODEL_CACHE, name: model }).catch((err: unknown) => {
        throw new DownloadFailed(asError(err))
      })
    const session = async (name: string) => ort.InferenceSession.create(await file(name), { executionProviders: ['wasm'] })

    const vocabulary = readVocabulary(new TextDecoder().decode(await file(PARAKEET_FILES.vocabulary)))
    const features = await session(PARAKEET_FILES.features)
    const decoder = await session(PARAKEET_FILES.decoder)
    const encoder = await session(PARAKEET_FILES.encoder)
    return new Parakeet({ features, encoder, decoder }, vocabulary)
  }

  async transcribe(audio: Float32Array): Promise<string> {
    const { features, encoder } = this.sessions
    const heard = await features.run({
      waveforms: new ort.Tensor('float32', audio, [1, audio.length]),
      waveforms_lens: new ort.Tensor('int64', BigInt64Array.of(BigInt(audio.length)), [1]),
    })
    const { outputs, encoded_lengths: lengths } = await encoder.run({ audio_signal: heard.features, length: heard.features_lens })
    const frames = framesOf(floats(outputs), outputs.dims[1], Number(lengths.data[0]))

    const blank = this.vocabulary.length - 1
    const tokens = await decode(frames, blank, silentState(), (frame, previous, state) => this.join(frame, previous, state))
    return spell(tokens, this.vocabulary)
  }

  async dispose(): Promise<void> {
    await Promise.all(Object.values(this.sessions).map((session: ort.InferenceSession) => session.release()))
  }

  private async join(frame: Float32Array, previous: number, state: State): Promise<Joined<State>> {
    const answer = await this.sessions.decoder.run({
      encoder_outputs: new ort.Tensor('float32', frame, [1, frame.length, 1]),
      targets: new ort.Tensor('int32', Int32Array.of(previous), [1, 1]),
      target_length: new ort.Tensor('int32', Int32Array.of(1), [1]),
      input_states_1: state.hidden,
      input_states_2: state.cell,
    })
    return { scores: floats(answer.outputs), state: { hidden: answer.output_states_1, cell: answer.output_states_2 } }
  }
}
