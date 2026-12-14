import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'

import { forgetSample, rememberedSample } from './own-voice-store.ts'

interface Failing {
  open?: boolean
  request?: boolean
}

// A request that settles on the next tick, as IndexedDB's do.
function settle<T>(fails: boolean, result: T): IDBRequest<T> {
  const request = { result, error: null as DOMException | null, onsuccess: null, onerror: null } as unknown as IDBRequest<T>
  queueMicrotask(() => {
    if (fails) {
      Object.assign(request, { error: new DOMException('the disk is full', 'QuotaExceededError') })
      request.onerror?.(new Event('error'))
    } else {
      request.onsuccess?.(new Event('success'))
    }
  })
  return request
}

// Just enough of IndexedDB for the store: a database whose open, or whose
// every request, can fail.
function fakeIndexedDB(failing: Failing): IDBFactory {
  const store = {
    get: () => settle(Boolean(failing.request), undefined),
    delete: () => settle(Boolean(failing.request), undefined),
    put: () => settle(Boolean(failing.request), 'sample'),
  }
  const db = { transaction: () => ({ objectStore: () => store }), close: () => {}, createObjectStore: () => store }
  return { open: () => settle(Boolean(failing.open), db) } as unknown as IDBFactory
}

function useIndexedDB(failing: Failing): void {
  Object.defineProperty(globalThis, 'indexedDB', { value: fakeIndexedDB(failing), configurable: true })
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'indexedDB')
})

test('deleting a recording that was never kept succeeds', async () => {
  useIndexedDB({})
  await forgetSample()
})

test('a delete that failed is reported, not taken for one that worked', async () => {
  useIndexedDB({ request: true })
  await assert.rejects(forgetSample(), /the disk is full/)
})

test('storage that cannot be opened is reported when deleting', async () => {
  useIndexedDB({ open: true })
  await assert.rejects(forgetSample(), /the disk is full/)
})

test('a read that failed is reported, not taken for no recording', async () => {
  useIndexedDB({ request: true })
  await assert.rejects(rememberedSample(), /the disk is full/)
})
