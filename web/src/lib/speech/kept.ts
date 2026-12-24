import { errorMessage } from '../errors'
import { readBody } from './fetching'
import { fetchRetrying, reportLoading, reportWarning } from './loading'

/** What a file belongs to: the cache it is kept in and the name its download is reported under. */
export interface Keeper {
  cache: string
  name: string
}

/** The bytes at url, kept on this device so the next visit does not download them again. */
export async function keptBytes(url: string, { cache: cacheName, name }: Keeper): Promise<Uint8Array<ArrayBuffer>> {
  const cache = await caches.open(cacheName)
  const cached = await cache.match(url)
  const response = cached ?? (await fetchRetrying(url))
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`fetching ${url} failed: ${response.status} ${response.statusText}`)
  }

  const bytes = await readBody(response, (loaded, total) => reportLoading({ status: 'progress', name, file: url, loaded, total }))

  if (!cached) {
    await cache.put(url, new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream' } })).catch((err: unknown) => {
      reportWarning(`${url} could not be kept on this device, so it will be downloaded again next time: ${errorMessage(err)}`)
    })
  }
  return bytes
}
