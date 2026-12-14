// A translated sentence reaches the speaker's browser in pieces, in
// order, one sentence after another in each language. A voice engine
// that falls behind has its sentences skipped, but a sentence is judged
// once, on its first piece, so a listener never hears its end without
// its start.

export type Verdict = 'play' | 'skip-sentence' | 'skip-piece'

export class SentenceLag {
  private readonly judged = new Map<string, { segId: string; skipped: boolean }>()
  private readonly maxLagS: number

  constructor(maxLagS: number) {
    this.maxLagS = maxLagS
  }

  /**
   * What to do with a piece of segId in lang, with backlogS seconds of
   * voice still queued ahead of it: play it, skip a newly late sentence,
   * or skip another piece of one already skipped.
   */
  judge(lang: string, segId: string, backlogS: number): Verdict {
    const earlier = this.judged.get(lang)
    if (earlier?.segId === segId) return earlier.skipped ? 'skip-piece' : 'play'

    const skipped = backlogS > this.maxLagS
    this.judged.set(lang, { segId, skipped })
    return skipped ? 'skip-sentence' : 'play'
  }
}
