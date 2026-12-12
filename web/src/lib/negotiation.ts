import { settled } from './settled.ts'

export class AnswerTimeout extends Error {
  constructor(what: string, ms: number) {
    super(`No answer arrived for the offer on ${what} within ${ms} ms.`)
    this.name = 'AnswerTimeout'
  }
}

export class OfferRefused extends Error {
  constructor(what: string, code: string, text: string) {
    super(`The server refused the offer on ${what} (${code}): ${text}`)
    this.name = 'OfferRefused'
  }
}

interface Waiting {
  resolve: () => void
  reject: (err: unknown) => void
}

export class Negotiation {
  private tail: Promise<void> = Promise.resolve()
  private waiting: Waiting | null = null
  private closed = false
  private readonly what: string
  private readonly answerTimeoutMs: number

  constructor(what: string, answerTimeoutMs: number) {
    this.what = what
    this.answerTimeoutMs = answerTimeoutMs
  }

  offer(send: () => Promise<void>): Promise<void> {
    const next = this.tail.then(() => this.round(send))
    this.tail = settled(next)
    return next
  }

  async answered(apply: () => Promise<void>): Promise<void> {
    const waiting = this.waiting
    if (!waiting) throw new Error(`An answer arrived on ${this.what} with no offer waiting for it.`)

    this.waiting = null
    try {
      await apply()
      waiting.resolve()
    } catch (err) {
      waiting.reject(err)
    }
  }

  refused(code: string, text: string): void {
    const waiting = this.waiting
    if (!waiting) throw new Error(`The server refused an offer on ${this.what} with no offer waiting: ${text} (${code}).`)

    this.waiting = null
    waiting.reject(new OfferRefused(this.what, code, text))
  }

  close(): void {
    this.closed = true
    this.waiting?.resolve()
    this.waiting = null
  }

  private async round(send: () => Promise<void>): Promise<void> {
    if (this.closed) return

    const answer = new Promise<void>((resolve, reject) => {
      this.waiting = { resolve, reject }
    })
    try {
      await send()
    } catch (err) {
      this.waiting = null
      throw err
    }
    if (this.closed) return

    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        this.waiting = null
        reject(new AnswerTimeout(this.what, this.answerTimeoutMs))
      }, this.answerTimeoutMs)
    })
    try {
      await Promise.race([answer, timeout])
    } finally {
      clearTimeout(timer)
    }
  }
}
