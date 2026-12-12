import assert from 'node:assert/strict'
import { test } from 'node:test'

import { AnswerTimeout, Negotiation, OfferRefused } from './negotiation.ts'

const LONG_MS = 60_000

const turn = () => new Promise((resolve) => setTimeout(resolve, 0))

test('a second offer is made only once the first one is answered', async () => {
  const negotiation = new Negotiation('media', LONG_MS)
  const sent: string[] = []
  const first = negotiation.offer(async () => void sent.push('mic'))
  const second = negotiation.offer(async () => void sent.push('mic+camera'))
  await turn()
  assert.deepEqual(sent, ['mic'])

  const applied: string[] = []
  await negotiation.answered(async () => void applied.push('answer to mic'))
  await first
  await turn()
  assert.deepEqual(sent, ['mic', 'mic+camera'])

  await negotiation.answered(async () => void applied.push('answer to mic+camera'))
  await second
  assert.deepEqual(applied, ['answer to mic', 'answer to mic+camera'])
})

test('an answer that cannot be applied fails its offer, and the next offer still goes out', async () => {
  const negotiation = new Negotiation('media', LONG_MS)
  const sent: number[] = []
  const first = negotiation.offer(async () => void sent.push(1))
  const second = negotiation.offer(async () => void sent.push(2))
  await turn()
  await negotiation.answered(async () => {
    throw new Error('rejected answer')
  })
  await assert.rejects(first, /rejected answer/)
  await turn()
  assert.deepEqual(sent, [1, 2])
  await negotiation.answered(async () => {})
  await second
})

test('an answer nobody offered for is refused', async () => {
  const negotiation = new Negotiation('media', LONG_MS)
  let applied = false
  await assert.rejects(
    negotiation.answered(async () => {
      applied = true
    }),
    /An answer arrived on media with no offer waiting for it/,
  )
  assert.equal(applied, false)
})

test('closing ends the offer in flight and makes no further offers', async () => {
  const negotiation = new Negotiation('screen', LONG_MS)
  const sent: number[] = []
  const first = negotiation.offer(async () => void sent.push(1))
  const second = negotiation.offer(async () => void sent.push(2))
  await turn()
  negotiation.close()
  await first
  await second
  assert.deepEqual(sent, [1])
})

test('an offer that is never answered fails with the connection it was made on, and frees the next one', async () => {
  const negotiation = new Negotiation('media', 5)
  const sent: number[] = []
  const first = negotiation.offer(async () => void sent.push(1))
  const second = negotiation.offer(async () => void sent.push(2))
  await assert.rejects(first, (err: unknown) => err instanceof AnswerTimeout && /offer on media within 5 ms/.test(err.message))
  await turn()
  assert.deepEqual(sent, [1, 2])
  await negotiation.answered(async () => {})
  await second
})

test('an offer that cannot be made fails and frees the next one', async () => {
  const negotiation = new Negotiation('media', LONG_MS)
  const first = negotiation.offer(async () => {
    throw new Error('createOffer failed')
  })
  const second = negotiation.offer(async () => {})
  await assert.rejects(first, /createOffer failed/)
  await turn()
  await negotiation.answered(async () => {})
  await second
})

test('an offer the server refuses fails at once with the reason, and frees the next one', async () => {
  const negotiation = new Negotiation('up-screen', LONG_MS)
  const sent: number[] = []
  const first = negotiation.offer(async () => void sent.push(1))
  const second = negotiation.offer(async () => void sent.push(2))
  await turn()
  negotiation.refused('srd', 'sfu: bad request')
  await assert.rejects(
    first,
    (err: unknown) =>
      err instanceof OfferRefused && err.message === 'The server refused the offer on up-screen (srd): sfu: bad request',
  )
  await turn()
  assert.deepEqual(sent, [1, 2])
  await negotiation.answered(async () => {})
  await second
})

test('a refusal nobody offered for is refused', () => {
  const negotiation = new Negotiation('up', LONG_MS)
  assert.throws(() => negotiation.refused('srd', 'sfu: bad request'), /refused an offer on up with no offer waiting: sfu: bad request \(srd\)/)
})
