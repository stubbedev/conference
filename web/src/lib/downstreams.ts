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
  private readonly lifecycle: DownstreamLifecycle<D>

  constructor(lifecycle: DownstreamLifecycle<D>) {
    this.lifecycle = lifecycle
  }

  [Symbol.iterator](): IterableIterator<[string, D]> {
    return this.bySource.entries()
  }

  get(sourceId: string): D | undefined {
    return this.bySource.get(sourceId)
  }

  offered(sourceId: string): D {
    const known = this.bySource.get(sourceId)
    if (known) return known

    const down = this.lifecycle.open(sourceId)
    this.bySource.set(sourceId, down)
    return down
  }

  close(sourceId: string): void {
    this.queued.delete(sourceId)
    const down = this.bySource.get(sourceId)
    if (!down) return

    this.bySource.delete(sourceId)
    this.lifecycle.close(sourceId, down)
  }

  closeAll(): void {
    for (const sourceId of [...this.bySource.keys()]) this.close(sourceId)
  }

  candidate(sourceId: string, candidate: RTCIceCandidateInit): void {
    const pc = this.bySource.get(sourceId)?.pc
    if (!pc?.remoteDescription) {
      const queue = this.queued.get(sourceId) ?? []
      queue.push(candidate)
      this.queued.set(sourceId, queue)
      return
    }

    this.add(sourceId, pc, candidate)
  }

  flush(sourceId: string): void {
    const pc = this.bySource.get(sourceId)?.pc
    const queue = this.queued.get(sourceId)
    if (!pc || !queue) return

    this.queued.delete(sourceId)
    for (const candidate of queue) this.add(sourceId, pc, candidate)
  }

  private add(sourceId: string, pc: Answering, candidate: RTCIceCandidateInit): void {
    pc.addIceCandidate(candidate).catch((err: unknown) => this.lifecycle.iceFailed(sourceId, err))
  }
}
