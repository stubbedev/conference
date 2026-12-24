const MIN_CLAUSE = 24
const BREAK = /(?<=[,;:.!?…。！？])\s+/u

const SENTENCE_BREAK = /(?<=[.!?…])\s+(?=[\p{Lu}\p{N}¿¡"“„«])/u
const ABBREVIATION = /(?:^|[\s.(])(?:\p{L}|bzw|ca|dr|etc|evtl|fr|hr|inkl|jr|mr|mrs|ms|nr|prof|st|usw|vs|zzgl)\.$/iu

/** The sentences of text, where a full stop after an abbreviation ends none. */
export function sentencesIn(text: string): string[] {
  const sentences: string[] = []
  for (const piece of text.trim().split(SENTENCE_BREAK).filter(Boolean)) {
    const last = sentences.at(-1)
    if (last !== undefined && ABBREVIATION.test(last)) sentences[sentences.length - 1] = `${last} ${piece}`
    else sentences.push(piece)
  }
  return sentences
}

export function clauses(text: string): string[] {
  const pieces = text.trim().split(BREAK).filter(Boolean)
  const merged: string[] = []
  for (const piece of pieces) {
    const last = merged.at(-1)
    if (last !== undefined && last.length < MIN_CLAUSE) merged[merged.length - 1] = `${last} ${piece}`
    else merged.push(piece)
  }
  const tail = merged.at(-1)
  if (merged.length > 1 && tail !== undefined && tail.length < MIN_CLAUSE) {
    merged.pop()
    merged[merged.length - 1] = `${merged.at(-1)} ${tail}`
  }
  return merged
}
