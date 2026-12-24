import { readFileSync } from 'node:fs'

export function wavChunk(file, wanted) {
  const bytes = readFileSync(file)
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const id = bytes.toString('latin1', offset, offset + 4)
    const length = bytes.readUInt32LE(offset + 4)
    if (id === wanted) return bytes.subarray(offset + 8, offset + 8 + length)
    offset += 8 + length + (length % 2)
  }
  throw new Error(`${file} has no ${wanted.trim()} chunk`)
}

export function wavFormat(file) {
  const format = wavChunk(file, 'fmt ')
  return { format: format.readUInt16LE(0), channels: format.readUInt16LE(2), rate: format.readUInt32LE(4), bits: format.readUInt16LE(14) }
}

export function wavSamples(file) {
  const data = wavChunk(file, 'data')
  return Float32Array.from({ length: data.length / 2 }, (_, at) => data.readInt16LE(2 * at) / 0x8000)
}
