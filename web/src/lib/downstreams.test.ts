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

test('one connection is opened per source, on its first offer', () => {
  const { downs, opened } = registry()
  const first = downs.offered('bo')
  assert.equal(downs.offered('bo'), first)
  assert.deepEqual(opened, ['bo'])
  assert.deepEqual([...downs].map(([sourceId]) => sourceId), ['bo'])
})

test('candidates wait for the offer and reach the connection once it is applied', () => {
  const { downs } = registry()
  downs.candidate('bo', candidate('early'))
  const { pc } = downs.offered('bo')
  pc.answer()
  downs.flush('bo')
  downs.candidate('bo', candidate('late'))
  assert.deepEqual(pc.added, ['early', 'late'])
})

test('a closed connection is replaced by a fresh one on the next offer, which gets only its own candidates', () => {
  const { downs, opened, closed } = registry()
  downs.candidate('bo', candidate('before the first offer'))
  const stale = downs.offered('bo').pc
  downs.candidate('bo', candidate('still queued for the stale connection'))

  downs.close('bo')
  assert.deepEqual(closed, [stale.serial])
  assert.equal(downs.get('bo'), undefined)

  downs.candidate('bo', candidate('for the fresh connection'))
  const fresh = downs.offered('bo').pc
  assert.notEqual(fresh, stale)
  assert.deepEqual(opened, ['bo', 'bo'])

  fresh.answer()
  downs.flush('bo')
  assert.deepEqual(fresh.added, ['for the fresh connection'])
  assert.deepEqual(stale.added, [])
})

test('closing a source with no connection forgets what was queued for it', () => {
  const { downs, closed } = registry()
  downs.candidate('bo', candidate('from a source that left'))
  downs.close('bo')
  assert.deepEqual(closed, [])

  const { pc } = downs.offered('bo')
  pc.answer()
  downs.flush('bo')
  assert.deepEqual(pc.added, [])
})

test('closing every connection closes each once', () => {
  const { downs, closed } = registry()
  const bo = downs.offered('bo').pc.serial
  const cy = downs.offered('cy').pc.serial
  downs.closeAll()
  downs.closeAll()
  assert.deepEqual(closed, [bo, cy])
  assert.deepEqual([...downs], [])
})
