import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

import { STILL_SCREEN } from './browser.mjs'
import { fakeDisplay, shareMode, STILL_REFRESH_MS, stillStallMs } from './share.mjs'

async function standIn(stillScreen) {
  const page = { now: 0, drawn: [], tick: null }
  const ctx = { fillRect: () => page.drawn.push(page.now), fillText: () => {} }
  const canvas = { getContext: () => ctx, captureStream: () => ({}) }
  const window = {}
  const navigator = { mediaDevices: {} }
  runInNewContext(fakeDisplay(stillScreen), {
    window,
    navigator,
    document: { createElement: () => canvas },
    performance: { now: () => page.now },
    setInterval: (draw, ms) => {
      page.tick = { draw, ms }
    },
  })
  await navigator.mediaDevices.getDisplayMedia()
  return {
    tickMs: page.tick.ms,
    show(mode) {
      runInNewContext(shareMode(mode), { window })
    },
    run(ms) {
      const from = page.now
      for (const end = page.now + ms; page.now < end; ) {
        page.now += page.tick.ms
        page.tick.draw()
      }
      return page.drawn.filter((at) => at > from)
    },
  }
}

const ticksIn = (screen, ms) => Math.ceil(ms / screen.tickMs)

const longestGap = (frames) => Math.max(...frames.slice(1).map((at, index) => at - frames[index]))

for (const stillScreen of Object.values(STILL_SCREEN)) {
  test(`a still stand-in screen keeps delivering its picture where the capturer ${stillScreen}`, async () => {
    const screen = await standIn(stillScreen)
    screen.show('still')
    const frames = screen.run(30_000)

    assert.ok(frames.length > 0, 'a still screen delivered no frame in 30 s')
    assert.ok(longestGap(frames) <= STILL_REFRESH_MS[stillScreen] + screen.tickMs, `a still screen went ${longestGap(frames)} ms without a frame`)
    assert.ok(frames.at(-1) > 30_000 - STILL_REFRESH_MS[stillScreen] - screen.tickMs, `a still screen stopped delivering at ${frames.at(-1)} ms`)
  })

  test(`a moving stand-in screen is drawn at every tick where the capturer ${stillScreen}`, async () => {
    const screen = await standIn(stillScreen)
    screen.show('scrolling')

    assert.equal(screen.run(1000).length, ticksIn(screen, 1000))
  })
}

test("a still stand-in screen is delivered once a refresh where Chrome's capturer refreshes it", async () => {
  const screen = await standIn(STILL_SCREEN.refreshes)
  screen.show('scrolling')
  screen.run(1000)
  screen.show('still')

  const frames = screen.run(10_000).length
  assert.ok(frames <= 10_000 / STILL_REFRESH_MS[STILL_SCREEN.refreshes], `${frames} frames of a still screen in 10 s`)
})

test("a still stand-in screen is delivered at every tick where Firefox's capturer repeats it", async () => {
  const screen = await standIn(STILL_SCREEN.repeats)
  screen.show('still')

  assert.equal(screen.run(1000).length, ticksIn(screen, 1000))
})

const shownEvery = (ms, from, to) => Array.from({ length: Math.floor((to - from) / ms) }, (_, index) => from + (index + 1) * ms)

test("a still share shown at Chrome's refresh is not stalled", () => {
  const refreshMs = STILL_REFRESH_MS[STILL_SCREEN.refreshes]
  assert.equal(stillStallMs(STILL_SCREEN.refreshes, shownEvery(refreshMs + 100, 0, 10_000), 0, 10_000), 0)
})

test('a still share whose frames stop is stalled for the rest of the window', () => {
  const stalled = stillStallMs(STILL_SCREEN.refreshes, [500, 1000], 0, 10_000)
  assert.ok(stalled > 7000, `stalled ${stalled} ms`)
})

test('a still share that misses one refresh is stalled for less than one', () => {
  const refreshMs = STILL_REFRESH_MS[STILL_SCREEN.refreshes]
  const frames = shownEvery(refreshMs, 0, 10_000).filter((at) => at !== 5000)
  const stalled = stillStallMs(STILL_SCREEN.refreshes, frames, 0, 10_000)
  assert.ok(stalled > 0 && stalled < refreshMs, `stalled ${stalled} ms`)
})

test("a still share is stalled by a gap Firefox's repeating capturer never leaves", () => {
  assert.equal(stillStallMs(STILL_SCREEN.repeats, shownEvery(16, 0, 10_000), 0, 10_000), 0)
  assert.ok(stillStallMs(STILL_SCREEN.repeats, shownEvery(1000, 0, 10_000), 0, 10_000) > 0)
})

test('frames outside the window do not count against a still share', () => {
  assert.equal(stillStallMs(STILL_SCREEN.refreshes, [-5000, 900, 1800, 2700, 3000, 20_000], 0, 3000), 0)
})
