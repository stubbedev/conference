export const FIRST_GPU_BUDGET_MS = 60_000
export const MIN_GPU_BUDGET_MS = 10_000
const GPU_BUDGET_FACTOR = 4

export interface GpuHistory<P extends string> {
  readonly setup: string
  readonly quietMs: Readonly<Record<string, number>>
  readonly unusable: readonly P[]
}

export function fingerprint(text: string): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < text.length; index++) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

function freshHistory<P extends string>(setup: string): GpuHistory<P> {
  return { setup, quietMs: {}, unusable: [] }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseHistory<P extends string>(stored: unknown, setup: string, purposes: readonly P[]): GpuHistory<P> {
  if (!isRecord(stored) || stored.setup !== setup || !isRecord(stored.quietMs) || !Array.isArray(stored.unusable)) return freshHistory(setup)

  const quietMs: Record<string, number> = {}
  for (const [key, ms] of Object.entries(stored.quietMs)) {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) quietMs[key] = ms
  }
  const remembered: readonly unknown[] = stored.unusable
  const unusable = purposes.filter((purpose) => remembered.includes(purpose))
  return { setup, quietMs, unusable }
}

/** How long work named by key may go without activity: longer where this GPU has not run it before. */
export function budgetFor<P extends string>(history: GpuHistory<P>, key: string): number {
  if (!Object.hasOwn(history.quietMs, key)) return FIRST_GPU_BUDGET_MS
  const quiet = history.quietMs[key]
  return Math.min(Math.max(quiet * GPU_BUDGET_FACTOR, MIN_GPU_BUDGET_MS), FIRST_GPU_BUDGET_MS)
}

export function withQuiet<P extends string>(history: GpuHistory<P>, key: string, ms: number): GpuHistory<P> {
  if (Object.hasOwn(history.quietMs, key) && history.quietMs[key] >= ms) return history
  return { ...history, quietMs: { ...history.quietMs, [key]: ms } }
}

export function withUnusable<P extends string>(history: GpuHistory<P>, purpose: P): GpuHistory<P> {
  if (history.unusable.includes(purpose)) return history
  return { ...history, unusable: [...history.unusable, purpose] }
}
