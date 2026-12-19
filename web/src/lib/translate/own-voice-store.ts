// "Remember my voice on this device": IndexedDB, this site only. Apart
// from the recorder, so it loads without a browser's audio APIs.

export interface OwnVoiceSample {
  /** 16 kHz mono PCM16. */
  pcm: Int16Array<ArrayBuffer>
  /** The language it is spoken in. */
  lang: string
}

const DB = 'conference'
const STORE = 'own-voice'
const KEY = 'sample'

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB, 1)
    request.onupgradeneeded = () => request.result.createObjectStore(STORE)
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('IndexedDB unavailable'))
  })
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDB()
  try {
    return await new Promise<T>((resolve, reject) => {
      const request = run(db.transaction(STORE, mode).objectStore(STORE))
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'))
    })
  } finally {
    db.close()
  }
}

export async function rememberSample(sample: OwnVoiceSample): Promise<void> {
  await withStore('readwrite', (store) => store.put({ pcm: sample.pcm.buffer, lang: sample.lang }, KEY))
}

export async function rememberedSample(): Promise<OwnVoiceSample | null> {
  const stored = await withStore<{ pcm?: ArrayBuffer; lang?: string } | undefined>('readonly', (store) => store.get(KEY))
  if (!stored?.pcm || typeof stored.lang !== 'string') return null
  return { pcm: new Int16Array(stored.pcm), lang: stored.lang }
}

// Deleting a key that was never stored succeeds, so a rejection always
// means a recording may still be on this device.
export async function forgetSample(): Promise<void> {
  await withStore('readwrite', (store) => store.delete(KEY))
}
