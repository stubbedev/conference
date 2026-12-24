import { browserFetchDeps, headFirstFetch, resilientFetch } from './fetching'
import { errorMessage } from '../errors'
import { exportKey } from './models'
import type { Capabilities, Rung } from './runtime'
import { notify } from './serve'
import { webgpuAvailable, webgpuHalves } from './webgpu'

interface ProgressInfo {
  status: string
  name?: string
  file?: string
  loaded?: number
  total?: number
}

const deps = browserFetchDeps((retrying) => notify('retrying', { ...retrying }))

export function expectLoading(model: string, key: string): void {
  notify('expect', { model, key })
}

export function reportLoading(info: ProgressInfo): void {
  if (info.status !== 'progress' || !info.file || info.total === undefined || info.loaded === undefined) return
  notify('loading', { file: `${info.name ?? ''}/${info.file}`, loaded: info.loaded, total: info.total })
}

/** Runs work on the GPU under the page's watch, which times each kind of work, named by key, on its own. */
export async function attemptingGpu<T>(key: string, work: () => Promise<T>): Promise<T> {
  notify('gpu-started', { key })
  let ran = false
  try {
    const done = await work()
    ran = true
    return done
  } finally {
    notify('gpu-settled', { key, ran })
  }
}

export function attempting<T>(model: string, rung: Rung, work: () => Promise<T>): Promise<T> {
  return rung.device === 'webgpu' ? attemptingGpu(exportKey({ model, dtype: rung.dtype }), work) : work()
}

export function reportWarning(warning: string): void {
  notify('warning', { message: warning })
}

export function webgpuFailed(err: unknown, instead: string): false {
  reportWarning(`WebGPU failed (${errorMessage(err)}), so ${instead}.`)
  return false
}

const ADAPTER = 'adapter'

export function gpuCapabilities(what: string): Promise<Capabilities> {
  return attemptingGpu(ADAPTER, async () => {
    const gpu = await webgpuAvailable().catch((err: unknown) => webgpuFailed(err, `${what} runs on the CPU`))
    if (!gpu) return { gpu, halves: false }
    return { gpu, halves: await webgpuHalves().catch((err: unknown) => webgpuFailed(err, `${what} runs without 16-bit floats`)) }
  })
}

export function reportRefused(what: string, model: string, rung: Rung, err: unknown): void {
  if (rung.device === 'webgpu') notify('gpu-refused', {})
  reportWarning(`The ${what} model ${model} could not run as ${rung.dtype} on the ${rung.device === 'webgpu' ? 'GPU' : 'CPU'}: ${errorMessage(err)}`)
}

export function fetchRetrying(url: string, init: RequestInit = {}): Promise<Response> {
  return resilientFetch(url, init, deps)
}

export function fetchHeadFirst(url: string, init: RequestInit = {}): Promise<Response> {
  return headFirstFetch(url, init, deps)
}
