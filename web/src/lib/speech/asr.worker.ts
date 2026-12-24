import { pipeline } from '@huggingface/transformers'
import type { DataType } from '@huggingface/transformers'

import { configureTransformers, loadingModel } from './hf'
import { attempting, expectLoading, gpuCapabilities, reportLoading, reportRefused } from './loading'
import { asrRungs, exportKey, PARAKEET, type AsrChoice, type AsrRung, type AsrTier, type Sizes } from './models'
import { Parakeet } from './parakeet'
import { toFloat32 } from './pcm'
import { errorMessage } from '../errors'
import { firstThatRuns, type Capabilities } from './runtime'
import { serve } from './serve'
import { RATE } from './vad'
import { parseRuntime, type Runtime } from './wasm'

const TOKENS_PER_SECOND = 10
const TOKEN_SLACK = 10
const WARM_UP_SECONDS = 1

interface Transcriber {
  transcribe(audio: Float32Array, lang: string): Promise<string>
  dispose(): Promise<void>
}

interface EncoderDecoder {
  (audio: Float32Array, options: { language: string; task: 'transcribe'; max_new_tokens: number }): Promise<{ text: string }>
  dispose(): Promise<void>
}

interface Loaded {
  rung: AsrRung
  transcriber: Transcriber
}

interface Served {
  base: string
  runtime: Runtime
  choice: AsrChoice
}

let served: Served | null = null
let capabilities: Capabilities = { gpu: false, halves: false }
let sizes: Sizes = {}
let floor: AsrTier = 'primary'
let loaded: Loaded | null = null
const refused = new Set<string>()

function rungKey(rung: AsrRung): string {
  return `${rung.device}:${exportKey(rung)}`
}

function setUp(): Served {
  if (!served) throw new Error('transcription was asked before it was set up')
  return served
}

function rungsLeft(lang: string): AsrRung[] {
  return asrRungs(setUp().choice, lang, capabilities, sizes, floor).filter((rung) => !refused.has(rungKey(rung)))
}

async function ensureLoaded(lang: string): Promise<Loaded> {
  const rungs = rungsLeft(lang)
  if (loaded && rungs[0] && rungKey(loaded.rung) === rungKey(rungs[0])) return loaded

  const previous = loaded
  loaded = null
  await previous?.transcriber.dispose()

  try {
    loaded = await firstThatRuns(
      rungs,
      (rung) => attempting(rung.model, rung, () => start(rung, lang)),
      (rung, err) => {
        refused.add(rungKey(rung))
        reportRefused('transcription', rung.model, rung, err)
      },
    )
    return loaded
  } catch (err) {
    throw new Error(`transcribing ${lang} could not start: ${errorMessage(err)}`, { cause: err })
  }
}

async function loadEncoderDecoder(rung: AsrRung): Promise<Transcriber> {
  const model = (await loadingModel(() =>
    pipeline('automatic-speech-recognition', rung.model, {
      device: rung.device,
      dtype: rung.dtype as DataType,
      progress_callback: reportLoading,
    }),
  )) as unknown as EncoderDecoder

  return {
    transcribe: async (audio, lang) => {
      const seconds = audio.length / RATE
      const { text } = await model(audio, { language: lang, task: 'transcribe', max_new_tokens: Math.ceil(seconds * TOKENS_PER_SECOND) + TOKEN_SLACK })
      return text
    },
    dispose: () => model.dispose(),
  }
}

function load(rung: AsrRung): Promise<Transcriber> {
  const { base, runtime } = setUp()
  return rung.model === PARAKEET ? Parakeet.load(base, rung.model, runtime) : loadEncoderDecoder(rung)
}

async function start(rung: AsrRung, lang: string): Promise<Loaded> {
  expectLoading(rung.model, exportKey(rung))
  const transcriber = await load(rung)

  try {
    await transcriber.transcribe(new Float32Array(RATE * WARM_UP_SECONDS), lang)
  } catch (err) {
    await transcriber.dispose()
    throw err
  }
  return { rung, transcriber }
}

serve(async (request) => {
  const lang = String(request.lang)

  switch (request.type) {
    case 'init': {
      served = { base: String(request.base), runtime: parseRuntime(request.runtime), choice: request.asr as AsrChoice }
      configureTransformers(served.base, served.runtime)
      sizes = request.sizes as Sizes
      if (request.gpu) capabilities = await gpuCapabilities('transcription')
      await ensureLoaded(lang)
      return
    }

    case 'transcribe': {
      const { transcriber } = await ensureLoaded(lang)
      return [{ text: await transcriber.transcribe(toFloat32(request.audio as Int16Array), lang) }]
    }

    case 'step-down': {
      if (!setUp().choice.fallback || loaded?.rung.tier === 'fallback') return [{ model: null }]
      floor = 'fallback'
      const { rung } = await ensureLoaded(lang)
      return [{ model: rung.model }]
    }

    default:
      throw new Error(`transcription does not know "${request.type}"`)
  }
})
