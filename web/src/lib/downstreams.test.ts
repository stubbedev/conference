import assert from 'node:assert/strict'
import { test } from 'node:test'

import { downstreamId, Downstreams, sourceOf, type Answering } from './downstreams.ts'

class FakeConnection implements Answering {
  remoteDescription: RTCSessionDescriptionInit | null = null
  readonly added: string[] = []
  readonly serial: number

  constructor(serial: number) {
    this.serial = serial
  }

  answer(): void {
    this.remoteDescription = { type: 'offer', sdp: `v=0 ${this.serial}` }
  }

  async addIceCandidate(candidate: RTCIceCandidateInit): Promise<void> {
    this.added.push(candidate.candidate ?? '')
  }
}

interface FakeDown {
  pc: FakeConnection
}

function registry(): { downs: Downstreams<FakeDown>; opened: string[]; closed: number[] } {
  const opened: string[] = []
  const closed: number[] = []
  let serial = 0
  const downs = new Downstreams<FakeDown>({
    open: (sourceId) => {
      opened.push(sourceId)
      serial += 1
      return { pc: new FakeConnection(serial) }
    },
    close: (_, down) => void closed.push(down.pc.serial),
    iceFailed: (sourceId, err) => assert.fail(`ice from ${sourceId}: ${String(err)}`),
  })
  return { downs, opened, closed }
}

const candidate = (name: string): RTCIceCandidateInit => ({ candidate: name, sdpMid: '0', sdpMLineIndex: 0 })

test('a downstream connection is named for its source and back', () => {
  assert.equal(downstreamId('bo'), 'down-bo')
  assert.equal(sourceOf(downstreamId('bo')), 'bo')
})

function offer(downs: Downstreams<FakeDown>, sourceId: string): Promise<FakeConnection> {
  let offered: FakeConnection | undefined
  return downs
    .offered(sourceId, ({ pc }) => {
      offered = pc
      pc.answer()
      downs.flush(sourceId)
      return Promise.resolve()
    })
    .then(() => {
      assert.ok(offered, `the offer from ${sourceId} reached no connection`)
      return offered
    })
}

test('one connection is opened per source, on its first offer', async () => {
  const { downs, opened } = registry()
  const first = await offer(downs, 'bo')
  assert.equal(await offer(downs, 'bo'), first)
  assert.deepEqual(opened, ['bo'])
  assert.deepEqual([...downs].map(([sourceId]) => sourceId), ['bo'])
})

test('candidates wait for the offer and reach the connection once it is applied', async () => {
  const { downs } = registry()
  void downs.candidate('bo', candidate('early'))
  const pc = await offer(downs, 'bo')
  await downs.candidate('bo', candidate('late'))
  assert.deepEqual(pc.added, ['early', 'late'])
})

test('a closed connection is replaced by a fresh one on the next offer, which gets only its own candidates', async () => {
  const { downs, opened, closed } = registry()
  const stale = await offer(downs, 'bo')

  await downs.close('bo')
  assert.deepEqual(closed, [stale.serial])
  assert.equal(downs.get('bo'), undefined)

  await downs.candidate('bo', candidate('for the fresh connection'))
  const fresh = await offer(downs, 'bo')
  assert.notEqual(fresh, stale)
  assert.deepEqual(opened, ['bo', 'bo'])
  assert.deepEqual(fresh.added, ['for the fresh connection'])
  assert.deepEqual(stale.added, [])
})

test('an offer, close, fresh offer and its candidate for one source are handled strictly in order', async () => {
  const { downs, opened, closed } = registry()
  const steps: string[] = []
  let release = (): void => assert.fail('the first offer never started')
  const applying = new Promise<void>((resolve) => {
    release = resolve
  })

  const first = downs.offered('bo', async ({ pc }) => {
    steps.push(`answering ${pc.serial}`)
    await applying
    pc.answer()
    steps.push(`answered ${pc.serial}`)
  })
  const closing = downs.close('bo').then(() => void steps.push(`closed ${closed.join()}`))
  const fresh = offer(downs, 'bo')
  const late = downs.candidate('bo', candidate('for the fresh connection'))
  const other = offer(downs, 'cy')

  await other
  assert.deepEqual(steps, ['answering 1'])
  assert.deepEqual(closed, [])

  release()
  await Promise.all([first, closing, late])
  const freshPC = await fresh
  assert.deepEqual(steps, ['answering 1', 'answered 1', 'closed 1'])
  assert.deepEqual(opened, ['bo', 'cy', 'bo'])
  assert.equal(downs.get('bo')?.pc, freshPC)
  assert.deepEqual(freshPC.added, ['for the fresh connection'])
})

test('a failed offer does not hold up what follows for its source', async () => {
  const { downs, closed } = registry()
  const failing = downs.offered('bo', () => Promise.reject(new Error('unanswerable')))
  const closing = downs.close('bo')
  await assert.rejects(failing, /unanswerable/)
  await closing
  assert.deepEqual(closed, [1])
})

test('closing a source with no connection forgets what was queued for it', async () => {
  const { downs, closed } = registry()
  void downs.candidate('bo', candidate('from a source that left'))
  await downs.close('bo')
  assert.deepEqual(closed, [])

  const pc = await offer(downs, 'bo')
  assert.deepEqual(pc.added, [])
})

test('closing every connection closes each once and drops what was still to come', async () => {
  const { downs, opened, closed } = registry()
  const bo = (await offer(downs, 'bo')).serial
  const cy = (await offer(downs, 'cy')).serial
  const late = downs.offered('dy', () => Promise.reject(new Error('an offer answered after every connection closed')))
  downs.closeAll()
  downs.closeAll()
  await late
  assert.deepEqual(closed, [bo, cy])
  assert.deepEqual(opened, ['bo', 'cy'])
  assert.deepEqual([...downs], [])
})
