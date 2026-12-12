// A shared screen as the tests see it: a stand-in for the screen picker,
// which headless browsers do not have, and the counters both ends of a
// share expose.
import { accessibleName, callJs, sleep, STILL_SCREEN } from './browser.mjs'

// A control is a button on the bar or an item in its "More options"
// menu, which Radix opens on pointerdown rather than click.
function clickButtonByLabel(label) {
  const find = () => [...document.querySelectorAll('button, [role="menuitem"]')].find((b) => accessibleName(b) === label)
  let control = find()
  if (!control) {
    const more = document.querySelector('button[aria-label="More options"]')
    if (!more || more.getAttribute('aria-expanded') === 'true') return false
    more.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }))
    control = find()
  }
  if (!control) {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    return false
  }
  control.click()
  return true
}

export async function clickButtonByTitle(browser, label) {
  for (let t = 0; t < 20; t++) {
    const clicked = await callJs(browser, clickButtonByLabel, label)
    if (clicked) return true
    await sleep(250)
  }
  return false
}

export const SHARE_WIDTH = 1600
export const SHARE_HEIGHT = 900

// What the stand-in screen shows, set with shareMode: a page of text whose
// counters tick every frame, the page scrolling fast, or nothing changing.
export const SHARE_MODES = ['typing', 'scrolling', 'still']

export const shareMode = (mode) => {
  if (!SHARE_MODES.includes(mode)) throw new Error(`unknown share mode ${mode}`)
  return `window.__shareMode = ${JSON.stringify(mode)}`
}

const SCROLL_PX_PER_FRAME = 12

export const STILL_REFRESH_MS = Object.freeze({ [STILL_SCREEN.refreshes]: 1000, [STILL_SCREEN.repeats]: 0 })

// The share is a canvas handed out where getDisplayMedia would hand out a
// screen; everything after the picker is the call's own path. Like a
// screen it shows a picture from the start, whatever the mode, and keeps
// delivering a still one as often as the presenter's own capturer does
// (stillScreen in browser.mjs).
export const fakeDisplay = (stillScreen) => {
  const refreshMs = STILL_REFRESH_MS[stillScreen]
  if (refreshMs === undefined) throw new Error(`unknown still screen capture ${stillScreen}`)
  return `(() => {
  window.__shareMode = 'typing'
  navigator.mediaDevices.getDisplayMedia = async () => {
    const canvas = document.createElement('canvas')
    canvas.width = ${SHARE_WIDTH}
    canvas.height = ${SHARE_HEIGHT}
    const ctx = canvas.getContext('2d')
    const lineHeight = 18
    const words = ['the', 'quick', 'brown', 'fox', 'jumps', 'over', 'lazy', 'dog', 'packet', 'frame', 'estimate', 'scroll']
    const text = (index) => Array.from({ length: 14 }, (_, k) => words[(index * 7 + k * 5 + ((index * k) % 11)) % words.length]).join(' ')
    let frame = 0
    let offset = 0
    let drawnAt = -Infinity
    const draw = () => {
      const mode = window.__shareMode
      const now = performance.now()
      if (mode === 'still' && now - drawnAt < ${refreshMs}) return
      drawnAt = now
      if (mode === 'scrolling') offset += ${SCROLL_PX_PER_FRAME}
      ctx.fillStyle = '#fff'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.fillStyle = '#000'
      ctx.font = '14px monospace'
      const first = Math.floor(offset / lineHeight)
      for (let line = 0; line <= canvas.height / lineHeight; line++) {
        const index = first + line
        const y = line * lineHeight - (offset % lineHeight) + lineHeight
        ctx.fillText('line ' + index + ' frame ' + frame + ' ' + text(index), 10, y)
      }
      if (mode !== 'still') frame++
    }
    setInterval(draw, 16)
    return canvas.captureStream(60)
  }
  return true
})()`
}

const sharePeerConnection = `window.__pcs.find((pc) => pc.signalingState !== 'closed' && pc.getTransceivers().some((t) => t.sender.track?.contentHint === 'detail'))`

export const screenSent = `
(async () => {
  const pc = ${sharePeerConnection}
  if (!pc) return null
  const mid = pc.getTransceivers().find((t) => t.sender.track?.contentHint === 'detail').mid
  const layers = {}
  let available = 0
  const stats = await pc.getStats()
  for (const r of stats.values()) {
    if (r.type === 'outbound-rtp' && r.mid === mid && r.rid) layers[r.rid] = { bytes: r.bytesSent || 0, frames: r.framesEncoded || 0, width: r.frameWidth || 0, fps: r.framesPerSecond || 0, target: r.targetBitrate || 0, limit: r.qualityLimitationReason, codec: stats.get(r.codecId)?.mimeType ?? '' }
    if (r.type === 'candidate-pair' && r.nominated && r.availableOutgoingBitrate) available = r.availableOutgoingBitrate
  }
  return { layers, available, twcc: /transport-cc/.test(pc.remoteDescription?.sdp ?? '') }
})()
`

// The publisher's open uploads, the share's apart from the camera's, and
// whether the server answered each with transport-wide congestion control.
export const uploads = `
window.__pcs
  .filter((pc) => pc.signalingState !== 'closed' && pc.getSenders().some((s) => s.track))
  .map((pc) => ({ share: pc.getSenders().some((s) => s.track?.contentHint === 'detail'), twcc: /transport-cc/.test(pc.remoteDescription?.sdp ?? '') }))
`

// Why a share is or is not going out, for a failing test to print: the
// state of its connection, what each encoding has encoded and sent, the
// presenter's estimate, and what the E2EE worker has moved through each
// transform that encrypts (TransformCounts in lib/e2ee).
export const shareState = `
(async () => {
  const pc = ${sharePeerConnection}
  if (!pc) return null
  const encodings = {}
  let estimate = null
  for (const r of (await pc.getStats()).values()) {
    if (r.type === 'outbound-rtp' && r.kind === 'video') encodings[r.rid ?? ''] = { active: r.active ?? null, encoded: r.framesEncoded || 0, packets: r.packetsSent || 0, bytes: r.bytesSent || 0, limit: r.qualityLimitationReason ?? null }
    if (r.type === 'candidate-pair' && r.nominated && r.availableOutgoingBitrate !== undefined) estimate = r.availableOutgoingBitrate
  }
  return {
    ice: pc.iceConnectionState,
    connection: pc.connectionState,
    signaling: pc.signalingState,
    encodings,
    estimate,
    encrypting: (window.__e2ee?.transforms ?? []).filter((transform) => transform.purpose === 'send'),
    errors: window.__errors,
  }
})()
`

export function tileByLabel(suffix) {
  return [...document.querySelectorAll('.group')].find((g) => g.querySelector('.hud-label')?.textContent.trim().endsWith(suffix))
}

export const remoteScreen = `
(() => {
  const tile = (${tileByLabel.toString()})('screen')
  const video = tile?.querySelector('video')
  return video ? { width: video.videoWidth, frames: video.getVideoPlaybackQuality().totalVideoFrames } : null
})()
`

export const watchShareFrames = `
(() => {
  const video = (${tileByLabel.toString()})('screen')?.querySelector('video')
  if (!video) return null
  const frames = (window.__shareFrames = [])
  const shown = (now) => {
    frames.push(now)
    video.requestVideoFrameCallback(shown)
  }
  video.requestVideoFrameCallback(shown)
  return performance.now()
})()
`

export const shareFramesShown = `({ at: performance.now(), frames: window.__shareFrames ?? [] })`

const STILL_FRAME_SLACK_MS = 500

export function stillStallMs(stillScreen, frames, from, to) {
  const refreshMs = STILL_REFRESH_MS[stillScreen]
  if (refreshMs === undefined) throw new Error(`unknown still screen capture ${stillScreen}`)
  const marks = [from, ...frames.filter((at) => at > from && at < to), to]
  return marks.slice(1).reduce((stalled, at, index) => stalled + Math.max(0, at - marks[index] - refreshMs - STILL_FRAME_SLACK_MS), 0)
}

// What the viewer received of the share and what became of it, read at
// `at` on the page's clock and taken at `stamp` on the clock both
// browsers stamp their statistics with, and every layer the page has
// asked the SFU for on a share, with when it asked on the page's clock.
export const shareReceiveCounters = `
(async () => {
  const tile = (${tileByLabel.toString()})('screen')
  const trackId = tile?.querySelector('video')?.srcObject?.getVideoTracks()[0]?.id
  for (const pc of window.__pcs.filter((pc) => pc.signalingState !== 'closed')) {
    for (const r of (await pc.getStats()).values()) {
      if (r.type === 'inbound-rtp' && r.kind === 'video' && r.trackIdentifier === trackId) {
        return { at: performance.now(), stamp: r.timestamp, asks: window.__layerRequests.filter((request) => request.kind === 'screen'), received: r.framesReceived || 0, decoded: r.framesDecoded || 0, dropped: r.framesDropped || 0, keyframes: r.keyFramesDecoded || 0, freezes: r.freezeCount || 0, frozenMs: Math.round((r.totalFreezesDuration || 0) * 1000), plis: r.pliCount || 0, lost: r.packetsLost || 0, nacks: r.nackCount || 0, width: r.frameWidth || 0 }
      }
    }
  }
  return null
})()
`

// The share's outgoing encodings by rid, read at `at` on the page's
// clock and each taken at its `stamp`, found by the share's own
// connection, which carries no other video.
export const shareSendCounters = `
(async () => {
  const pc = ${sharePeerConnection}
  if (!pc) return null
  const layers = {}
  for (const r of (await pc.getStats()).values()) {
    if (r.type === 'outbound-rtp' && r.kind === 'video' && r.rid) layers[r.rid] = { ssrc: r.ssrc, stamp: r.timestamp, encoded: r.framesEncoded || 0, keyframes: r.keyFramesEncoded || 0, plis: r.pliCount || 0, firs: r.firCount || 0, limit: r.qualityLimitationReason, bytes: r.bytesSent || 0, target: r.targetBitrate || 0, nacks: r.nackCount || 0, retransmitted: r.retransmittedBytesSent || 0 }
  }
  return { at: performance.now(), layers }
})()
`
