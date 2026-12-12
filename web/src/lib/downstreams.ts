import { settled } from './settled.ts'
import { DOWN_PREFIX, type DownstreamId } from './signalling.ts'

export function downstreamId(sourceId: string): DownstreamId {
  return `${DOWN_PREFIX}${sourceId}`
}

export function sourceOf(id: DownstreamId): string {
  return id.slice(DOWN_PREFIX.length)
}

export interface Answering {
  readonly remoteDescription: RTCSessionDescriptionInit | null
  addIceCandidate(candidate: RTCIceCandidateInit): Promise<void>
}

export interface DownstreamLifecycle<D> {
  open: (sourceId: string) => D
  close: (sourceId: string, down: D) => void
  iceFailed: (sourceId: string, err: unknown) => void
}

export class Downstreams<D extends { pc: Answering }> implements Iterable<[string, D]> {
  private readonly bySource = new Map<string, D>()
  private readonly queued = new Map<string, RTCIceCandidateInit[]>()
  private readonly turns = new Map<string, Promise<void>>()
  private readonly lifecycle: DownstreamLifecycle<D>
  private shut = false

  constructor(lifecycle: DownstreamLifecycle<D>) {
    this.lifecycle = lifecycle
  }

  [Symbol.iterator](): IterableIterator<[string, D]> {
    return this.bySource.entries()
  }

  get(sourceId: string): D | undefined {
    return this.bySource.get(sourceId)
  }

  offered(sourceId: string, answer: (down: D) => Promise<void>): Promise<void> {
    return this.inTurn(sourceId, () => answer(this.bySource.get(sourceId) ?? this.open(sourceId)))
  }

  close(sourceId: string): Promise<void> {
    return this.inTurn(sourceId, () => this.forget(sourceId))
  }

  closeAll(): void {
    this.shut = true
    this.queued.clear()
    for (const sourceId of [...this.bySource.keys()]) this.forget(sourceId)
  }

  candidate(sourceId: string, candidate: RTCIceCandidateInit): Promise<void> {
    return this.inTurn(sourceId, () => this.deliver(sourceId, candidate))
  }

  flush(sourceId: string): void {
    const pc = this.bySource.get(sourceId)?.pc
    const queue = this.queued.get(sourceId)
    if (!pc || !queue) return

    this.queued.delete(sourceId)
    for (const candidate of queue) this.add(sourceId, pc, candidate)
  }

  private inTurn(sourceId: string, task: () => Promise<void> | void): Promise<void> {
    const next = (this.turns.get(sourceId) ?? Promise.resolve()).then(() => (this.shut ? undefined : task()))
    const tail = settled(next)
    this.turns.set(sourceId, tail)
    void tail.then(() => {
      if (this.turns.get(sourceId) === tail) this.turns.delete(sourceId)
    })
    return next
  }

  private open(sourceId: string): D {
    const down = this.lifecycle.open(sourceId)
    this.bySource.set(sourceId, down)
    return down
  }

  private forget(sourceId: string): void {
    this.queued.delete(sourceId)
    const down = this.bySource.get(sourceId)
    if (!down) return

    this.bySource.delete(sourceId)
    this.lifecycle.close(sourceId, down)
  }

  private deliver(sourceId: string, candidate: RTCIceCandidateInit): void {
    const pc = this.bySource.get(sourceId)?.pc
    if (!pc?.remoteDescription) {
      const queue = this.queued.get(sourceId) ?? []
      queue.push(candidate)
      this.queued.set(sourceId, queue)
      return
    }

    this.add(sourceId, pc, candidate)
  }

  private add(sourceId: string, pc: Answering, candidate: RTCIceCandidateInit): void {
    pc.addIceCandidate(candidate).catch((err: unknown) => this.lifecycle.iceFailed(sourceId, err))
  }
}
