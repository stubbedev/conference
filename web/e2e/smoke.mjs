#!/usr/bin/env node
// End-to-end smoke test: two real Chromes with fake cameras join one
// room through a freshly started server and must actually exchange
// media. It fails the build when anything in the pipeline silently
// breaks — an encoded-transform API that does not exist in the
// browser, an SFU that forwards packets the receiver drops, a tile
// rendered twice — none of which unit tests or type checks can see.
//
//   node web/e2e/smoke.mjs [--server path/to/binary] [--chrome binary] [--seconds N] [--stagger MS]
//
// Without --server the binary is built with the race detector, which
// stops the server at the first data race the calls provoke. Chrome needs
// no internet access; the server gets free ICE and TURN ports. A final
// pair of browsers is forced through the embedded TURN relay (one over
// UDP, one over TCP) via the machine's LAN address, since Chrome does
// not relay TURN/UDP to loopback. Exit code 0 means every assertion
// held on every browser.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import {
  accessibleName,
  callJs,
  check,
  checkCall,
  consoleOf,
  clickJoin,
  createRoom,
  evalJs,
  findChrome,
  hook,
  joinRoom,
  launchChrome,
  sleep,
  stopProcess,
  waitFor,
  waitForCall,
} from './browser.mjs'
import { buildServer, parseArgs, serverEnv, startServer } from './server.mjs'
import { blurToggleLabel } from '../src/lib/blur-state.ts'
import { translateToggleLabel } from '../src/lib/translate-toggle.ts'
import { LAYER_RIDS, SCREEN_LAYER_RIDS } from '../src/lib/encodings.ts'
import {
  clickButtonByTitle,
  fakeDisplay,
  remoteScreen,
  screenSent,
  SHARE_WIDTH,
  shareMode,
  shareReceiveCounters,
  shareSendCounters,
  shareFramesShown,
  shareState,
  stillStallMs,
  tileByLabel,
  uploads,
  watchShareFrames,
} from './share.mjs'

const args = parseArgs(process.argv.slice(2))
const seconds = Number(args.seconds ?? 8)
const stagger = Number(args.stagger ?? 500)
const chromeBinary = args.chrome ?? process.env.CHROME ?? findChrome()
const launch = (idx, dir, extraArgs) => launchChrome(chromeBinary, idx, dir, extraArgs)

function lanAddress() {
  for (const addrs of Object.values(networkInterfaces())) {
    const lan = addrs?.find((a) => a.family === 'IPv4' && !a.internal)
    if (lan) return lan.address
  }
  throw new Error('no non-loopback IPv4 address: Chrome only relays TURN/UDP to a routable host')
}

async function controlPresent(label) {
  const find = () => [...document.querySelectorAll('button, [role="menuitem"]')].some((b) => accessibleName(b) === label)
  if (find()) return true
  const more = document.querySelector('button[aria-label="More options"]')
  if (!more) return false
  more.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }))
  for (let i = 0; i < 20 && !find(); i++) await new Promise((resolve) => setTimeout(resolve, 50))
  const present = find()
  document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  return present
}

// Chrome's fake microphone beeps at about -10 dB; silence is below -60.
const REMOTE_VOICE_MIN_DB = -40

// The loudest moment of a recording's audio, in dB (needs ffmpeg).
function maxVolume(file) {
  const res = spawnSync('ffmpeg', ['-hide_banner', '-i', file, '-map', '0:a', '-af', 'volumedetect', '-f', 'null', '-'], { encoding: 'utf8' })
  if (res.error) throw new Error('ffmpeg is needed to check the recording: install it or put it on PATH')
  const match = /max_volume: (-?[\d.]+) dB/.exec(res.stderr)
  return match ? Number(match[1]) : null
}

// The timestamps, in seconds, of a recording's video frames (needs ffprobe).
function frameTimes(file) {
  const res = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'frame=pts_time', '-of', 'csv=p=0', file], { encoding: 'utf8' })
  if (res.error) throw new Error('ffprobe is needed to check the recording: install ffmpeg or put it on PATH')
  return res.stdout
    .split('\n')
    .filter((line) => line !== '')
    .map(Number)
    .filter(Number.isFinite)
}

function medianFrameGap(times, from, to) {
  const inside = times.filter((t) => t >= from && t < to).sort((a, b) => a - b)
  if (inside.length < 2) return Infinity
  const gaps = inside.slice(1).map((t, index) => t - inside[index]).sort((a, b) => a - b)
  return gaps[Math.floor(gaps.length / 2)]
}

const formatGap = (gap) => (gap === Infinity ? 'unbounded, fewer than two frames' : `${Math.round(gap * 1000)} ms`)

function checkKeepsPaceHidden(failures, label, subject, visibleGap, hiddenGap) {
  console.log(`${label}: median frame gap ${formatGap(visibleGap)} visible, ${formatGap(hiddenGap)} hidden`)
  check(
    failures,
    label,
    hiddenGap < THROTTLED_TIMER_S / 2,
    `${subject}'s median frame gap was ${formatGap(hiddenGap)} while its tab was hidden, against ${formatGap(visibleGap)} visible: its frame clock is throttled or stalled with the tab`,
  )
}

// A hidden tab: another tab in front of it, which is what throttles a page's
// timers and stops its animation frames.
async function hideTab(browser) {
  const { targetId } = await browser.cdp.send('Target.createTarget', { url: 'about:blank' })
  await browser.cdp.send('Target.activateTarget', { targetId })
  return async () => {
    await browser.cdp.send('Target.closeTarget', { targetId })
  }
}

const RECORDING_VISIBLE_S = 5
const RECORDING_HIDDEN_S = 8
const THROTTLED_TIMER_S = 1

const recordingBadgePresent = `(() => { const h = document.querySelector('header'); return Boolean(h && [...h.querySelectorAll('span')].some(s => s.textContent.trim() === 'Recording')); })()`

// A camera whose pixels change at random from frame to frame: what a test
// needs to see a blur at all, since a picture of a flat wall looks the
// same blurred or sharp. Written here rather than shot with ffmpeg so the
// check depends on nothing but node.
function writeNoiseVideo(file, { width = 320, height = 240, frames = 30, rate = 30 } = {}) {
  const frame = Buffer.alloc(width * height + 2 * ((width / 2) * (height / 2)), 128)
  const parts = [Buffer.from(`YUV4MPEG2 W${width} H${height} F${rate}:1 Ip A1:1 C420jpeg\n`)]

  for (let index = 0; index < frames; index++) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        frame[y * width + x] = (x * 71 + y * 113 + index * 37 + ((x * y) % 251)) & 0xff
      }
    }
    parts.push(Buffer.from('FRAME\n'), frame)
  }

  writeFileSync(file, Buffer.concat(parts))
}

const previewSharpness = `(() => {
  const video = document.querySelector('video')
  if (!video || !video.videoWidth) return -1
  const canvas = document.createElement('canvas')
  canvas.width = 320
  canvas.height = 240
  const ctx = canvas.getContext('2d')
  ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
  let energy = 0
  for (let y = 1; y < canvas.height; y++) {
    for (let x = 1; x < canvas.width; x++) {
      const at = (y * canvas.width + x) * 4
      energy += Math.abs(data[at] - data[at - 4]) + Math.abs(data[at] - data[at - canvas.width * 4])
    }
  }
  return energy / (canvas.width * canvas.height)
})()`

const BLUR_LABELS = { off: blurToggleLabel('off'), blurring: blurToggleLabel('on') }

const previewBlurState = `(() => {
  const toasts = [...document.querySelectorAll('[data-sonner-toast]')].map((toast) => toast.textContent.trim())
  const control = (label) => document.querySelector(\`button[aria-label="\${label}"]\`)
  const on = control(${JSON.stringify(BLUR_LABELS.blurring)})
  if (on) return { state: on.getAttribute('aria-busy') === 'true' ? 'starting' : 'on', toasts }
  return { state: control(${JSON.stringify(BLUR_LABELS.off)}) ? 'off' : 'missing', toasts }
})()`

const BLUR_CLICK_CAP_MS = 10000
const BLUR_START_CAP_MS = 180000
const PREVIEW_SETTLE_FRAMES = 3
const PREVIEW_FRAME_CAP_MS = 30000

const settledPreviewSharpness = `new Promise((resolve) => {
  const video = document.querySelector('video')
  let frames = 0
  const next = () => video.requestVideoFrameCallback(() => {
    frames += 1
    if (frames >= ${PREVIEW_SETTLE_FRAMES}) resolve(${previewSharpness})
    else next()
  })
  setTimeout(() => resolve(null), ${PREVIEW_FRAME_CAP_MS})
  next()
})`

const previewCameraLabel = `(() => {
  const video = document.querySelector('video')
  const track = video && video.srcObject && video.srcObject.getVideoTracks()[0]
  return track ? track.label : ''
})()`

// Starting a meeting from the home page goes straight to the join screen as
// its host, and once in, offers a joining link that carries the room key.
async function checkNewMeeting(failures, dir, base) {
  const browser = await launch(6, dir)
  try {
    const session = browser.sessionId
    await browser.cdp.send('Page.enable', {}, session)
    await browser.cdp.send('Page.navigate', { url: `${base}/` }, session)
    const started = await waitFor(
      browser,
      `(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'New meeting'); if (b && !b.disabled) { b.click(); return true } return false })()`,
      Boolean,
      15000,
    )
    check(failures, 'new meeting', started.ok, 'no New meeting button on the home page')
    const lobby = await waitFor(browser, `location.pathname.startsWith('/r/') && location.search.startsWith('?p=') && location.hash.startsWith('#k=')`, Boolean, 15000)
    check(failures, 'new meeting', lobby.ok, 'New meeting did not open the room as its host')
    const joined = await waitFor(
      browser,
      `(() => { const b = [...document.querySelectorAll('button')].find((x) => x.textContent.trim() === 'Join call'); if (b && !b.disabled) { b.click(); return true } return false })()`,
      Boolean,
      20000,
    )
    check(failures, 'new meeting', joined.ok, 'the new meeting could not be joined')
    const card = await waitFor(
      browser,
      `document.querySelector('section[aria-label="Your meeting\\'s ready"]')?.textContent ?? ''`,
      (text) => text.includes('/r/') && text.includes('#k='),
      15000,
    )
    check(failures, 'new meeting', card.ok, `no joining link with the room key after starting a meeting: ${JSON.stringify(card.value)}`)
  } finally {
    await stopProcess(browser.proc)
  }
}

const inboundVideoFrames = `(async () => {
  let frames = 0
  for (const pc of window.__pcs) {
    if (pc.connectionState === 'closed') continue
    for (const r of (await pc.getStats()).values()) if (r.type === 'inbound-rtp' && r.kind === 'video') frames += r.framesDecoded || 0
  }
  return frames
})()`

// Someone whose browser blocks the camera and microphone can still join,
// receives the others, and is published into the call as soon as access
// is granted, without rejoining.
async function checkJoinWithoutMedia(failures, dir, base) {
  const label = 'join without media'
  const room = await createRoom(base, 'no-media')
  const origin = new URL(base).origin
  const blocked = await launchChrome(chromeBinary, 7, dir, [], { fakeUi: false })
  const other = await launch(8, dir)
  try {
    const setMedia = (setting) =>
      Promise.all(
        ['camera', 'microphone'].map((name) =>
          blocked.cdp.send('Browser.setPermission', { permission: { name }, setting, origin }),
        ),
      )
    await setMedia('denied')
    const session = blocked.sessionId
    await blocked.cdp.send('Page.enable', {}, session)
    await blocked.cdp.send('Runtime.enable', {}, session)
    await blocked.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: hook() }, session)
    await blocked.cdp.send('Page.navigate', { url: room.url }, session)
    const joined = await waitForCall(blocked, clickJoin, ['Join without camera and microphone'], Boolean, 20000)
    check(failures, label, joined.ok, 'no way to join with the camera and microphone blocked')
    if (!joined.ok) return

    await joinRoom(other, room.url)
    const allow = await waitFor(blocked, `Boolean(document.querySelector('button[aria-label="Allow camera"]'))`, Boolean, 15000)
    check(failures, label, allow.ok, 'the call does not show that the camera is blocked')
    const seesOther = await waitFor(blocked, inboundVideoFrames, (frames) => frames > 0, 20000)
    check(failures, label, seesOther.ok, 'the member without media does not receive the others')
    const leaked = await evalJs(other, inboundVideoFrames)
    check(failures, label, leaked === 0, `${leaked} video frames arrived from a member whose camera is blocked`)

    await setMedia('granted')
    const published = await waitFor(other, inboundVideoFrames, (frames) => frames > 0, 30000)
    check(failures, label, published.ok, 'granting access mid-call did not publish the camera')
    // The camera and microphone published mid-call arrive one after the
    // other; the tile must end up playing both, not just the later one.
    const tile = await waitFor(other, tileMedia, (media) => media.videoTracks > 0 && media.audioTracks > 0, 15000)
    check(failures, label, tile.ok, `the tile of a member who got media mid-call does not play both camera and microphone: ${JSON.stringify(tile.value)}`)
  } finally {
    await stopProcess(blocked.proc)
    await stopProcess(other.proc)
  }
}

const recordPreviewFrames = `(() => {
  const track = document.querySelector('video').srcObject.getVideoTracks()[0].clone()
  const reader = new MediaStreamTrackProcessor({ track }).readable.getReader()
  window.__previewFrameTimes = []
  void (async () => {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      value.close()
      window.__previewFrameTimes.push(performance.now() / 1000)
    }
  })()
  return true
})()`

const pageSeconds = 'performance.now() / 1000'
const PREVIEW_VISIBLE_S = 3
const PREVIEW_HIDDEN_S = 4

async function checkBackgroundBlur(failures, dir, base) {
  const camera = join(dir, 'blur-camera.y4m')
  writeNoiseVideo(camera)

  const browser = await launch(5, dir, [`--use-file-for-fake-video-capture=${camera}`])
  try {
    const room = await createRoom(base, 'blur')
    const session = browser.sessionId
    await browser.cdp.send('Page.enable', {}, session)
    await browser.cdp.send('Runtime.enable', {}, session)
    await browser.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: hook() }, session)
    await browser.cdp.send('Page.navigate', { url: room.url }, session)

    const prejoined = await waitFor(browser, previewSharpness, (value) => value > 0, 20000)
    check(failures, 'blur', prejoined.ok, `the prejoin preview never showed a camera (${prejoined.value})`)

    const before = await evalJs(browser, previewSharpness)
    const cameraLabel = await evalJs(browser, previewCameraLabel)
    if (!(await clickButtonByTitle(browser, BLUR_LABELS.off))) {
      check(failures, 'blur', false, 'no blur button on the prejoin')
      return
    }

    const started = await waitFor(browser, previewBlurState, ({ state }) => state === 'starting' || state === 'on', BLUR_CLICK_CAP_MS)
    if (!started.ok) {
      check(failures, 'blur', false, `the blur button did not turn blur on: ${JSON.stringify(started.value)}`)
      return
    }
    const startedAt = performance.now()
    const settled = await waitFor(browser, previewBlurState, ({ state }) => state !== 'starting', BLUR_START_CAP_MS)
    const startMs = Math.round(performance.now() - startedAt)
    console.log(`blur: the pipeline settled ${settled.value.state} ${startMs} ms after the click registered`)
    if (settled.value.state !== 'on') {
      const outcome = settled.ok ? `turned itself off (the pipeline reported an error: ${settled.value.toasts.join(' | ') || 'no message'})` : `was still starting after ${BLUR_START_CAP_MS} ms`
      check(failures, 'blur', false, `the blur ${outcome}`)
      return
    }

    const after = await evalJs(browser, settledPreviewSharpness)
    if (after === null) {
      check(failures, 'blur', false, `the preview presented fewer than ${PREVIEW_SETTLE_FRAMES} frames in ${PREVIEW_FRAME_CAP_MS} ms after the blur started`)
      return
    }
    console.log(`blur: preview sharpness ${before.toFixed(2)} before, ${after.toFixed(2)} after`)
    check(failures, 'blur', after > 0 && after < before / 2, `the blur is running but did not blur the camera (sharpness ${after.toFixed(2)} against ${before.toFixed(2)})`)

    const composited = await evalJs(browser, previewCameraLabel)
    check(failures, 'blur', composited !== cameraLabel, `the preview still carries the raw camera (${composited})`)

    await evalJs(browser, recordPreviewFrames)
    const visibleFrom = await evalJs(browser, pageSeconds)
    await sleep(PREVIEW_VISIBLE_S * 1000)
    const show = await hideTab(browser)
    const hiddenFrom = await evalJs(browser, pageSeconds)
    await sleep(PREVIEW_HIDDEN_S * 1000)
    const hiddenTo = await evalJs(browser, pageSeconds)
    await show()
    const previewTimes = await evalJs(browser, 'window.__previewFrameTimes')
    checkKeepsPaceHidden(failures, 'blur', 'the blurred camera', medianFrameGap(previewTimes, visibleFrom, hiddenFrom), medianFrameGap(previewTimes, hiddenFrom, hiddenTo))

    const errors = await evalJs(browser, 'window.__errors')
    check(failures, 'blur', errors.length === 0, `blur page errors: ${errors.join(' | ')}`)

    // The choice belongs to the camera preferences, so it has to survive
    // a reload — the same person rejoining the same way they left.
    await browser.cdp.send('Page.reload', {}, session)
    const remembered = await waitFor(
      browser,
      `Boolean(document.querySelector('button[aria-label=${JSON.stringify(BLUR_LABELS.blurring)}]'))`,
      Boolean,
      20000,
    )
    check(failures, 'blur', remembered.ok, 'blur did not survive a reload')

    check(failures, 'blur', await clickButtonByTitle(browser, BLUR_LABELS.blurring), 'no blur-off button after the reload')
    const cleared = await waitFor(browser, previewCameraLabel, (label) => label === cameraLabel, 20000)
    check(failures, 'blur', cleared.ok, `turning blur off did not restore the camera (${cleared.value})`)
  } finally {
    await stopProcess(browser.proc)
  }
}

// waitForBadge polls until the badge reaches the wanted state, so the
// assertions do not depend on event-arrival timing.
async function waitForBadge(browser, present, timeoutMs = 8000) {
  for (let t = 0; t < timeoutMs; t += 250) {
    const has = await evalJs(browser, present ? recordingBadgePresent : `!(${recordingBadgePresent})`)
    if (has) return true
    await sleep(250)
  }
  return false
}

async function waitForDownload(dir, timeoutMs = 15000) {
  for (let t = 0; t < timeoutMs; t += 500) {
    const files = readdirSync(dir).filter((f) => /\.(webm|mp4)$/.test(f))
    if (files.length > 0 && statSync(join(dir, files[0])).size > 0) {
      return { name: files[0], size: statSync(join(dir, files[0])).size }
    }
    await sleep(500)
  }
  return null
}

const tileMedia = `
(() => {
  const remote = document.querySelector('audio')?.closest('.group');
  const video = remote?.querySelector('video');
  const audio = remote?.querySelector('audio');
  const live = (el) => (el?.srcObject?.getTracks() ?? []).filter((t) => t.readyState === 'live').length;
  return {
    found: Boolean(video && audio),
    unpinButtons: [...document.querySelectorAll('button')].filter((b) => b.getAttribute('aria-label') === 'Unpin').length,
    videoFrames: video ? video.getVideoPlaybackQuality().totalVideoFrames : 0,
    videoPaused: video ? video.paused : true,
    videoTracks: live(video),
    audioTime: audio ? audio.currentTime : 0,
    audioPaused: audio ? audio.paused : true,
    audioTracks: live(audio),
  };
})()
`

function clickRemotePin(label) {
  const remote = document.querySelector('audio')?.closest('.group')
  const button = remote && [...remote.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === label)
  if (!button) return false
  button.click()
  return true
}

async function checkRemoteTilePlays(failures, label, browser, phase) {
  const before = await evalJs(browser, tileMedia)
  await sleep(2000)
  const after = await evalJs(browser, tileMedia)
  console.log(`${label} ${phase}: ${JSON.stringify(before)} → frames ${after.videoFrames}, audio t=${after.audioTime.toFixed(2)}`)
  check(failures, label, after.found, `${phase}: remote tile has no video/audio element`)
  if (!after.found) return after
  check(failures, label, after.videoTracks > 0, `${phase}: remote video element has no live track`)
  check(failures, label, after.audioTracks > 0, `${phase}: remote audio element has no live track`)
  check(failures, label, !after.videoPaused, `${phase}: remote video is paused`)
  check(failures, label, !after.audioPaused, `${phase}: remote audio is paused`)
  check(failures, label, after.videoFrames > before.videoFrames, `${phase}: remote video stopped rendering (${before.videoFrames}→${after.videoFrames})`)
  check(failures, label, after.audioTime > before.audioTime, `${phase}: remote audio stopped playing (t=${before.audioTime}→${after.audioTime})`)
  return after
}

const ENCODING_WINDOW_MS = 3000
const ENCODING_SETTLE_MS = 20000

const videoReceived = (findVideo) => `
(async () => {
  const video = (${findVideo})()
  const trackId = video?.srcObject?.getVideoTracks()[0]?.id
  for (const pc of window.__pcs.filter((pc) => pc.signalingState !== 'closed')) {
    for (const r of (await pc.getStats()).values()) {
      if (r.type === 'inbound-rtp' && r.kind === 'video' && r.trackIdentifier === trackId) {
        return { width: video.videoWidth, rendered: video.getVideoPlaybackQuality().totalVideoFrames, received: r.framesReceived || 0, decoded: r.framesDecoded || 0, bytes: r.bytesReceived || 0, frameWidth: r.frameWidth || 0, fps: r.framesPerSecond || 0, lost: r.packetsLost || 0, plis: r.pliCount || 0, freezes: r.freezeCount || 0, dropped: r.framesDropped || 0, keyframes: r.keyFramesDecoded || 0 }
      }
    }
  }
  return null
})()
`

const countMismatch = (received, sent) => (received > 0 && sent > 0 ? Math.abs(Math.log(received / sent)) : received === sent ? 0 : Infinity)

function closestEncoding(received, encodings) {
  const distances = Object.entries(encodings).map(([rid, sent]) => [rid, countMismatch(received.frames, sent.frames) + countMismatch(received.bytes, sent.bytes) + countMismatch(received.width, sent.width)])
  const [rid, distance] = distances.reduce((best, next) => (next[1] < best[1] ? next : best), [null, Infinity])
  return distance === Infinity ? null : rid
}

async function receivedEncoding({ publisher, sent, viewer, received }) {
  const sample = () => Promise.all([evalJs(viewer, received), evalJs(publisher, sent)])
  const [viewedBefore, sentBefore] = await sample()
  await sleep(ENCODING_WINDOW_MS)
  const [viewedAfter, sentAfter] = await sample()
  const encodings = Object.fromEntries(
    Object.entries(sentAfter ?? {}).map(([rid, layer]) => {
      const before = sentBefore?.[rid]
      return [rid, { frames: layer.encoded - (before?.encoded ?? 0), bytes: layer.bytes - (before?.bytes ?? 0), width: layer.width, limit: layer.limit }]
    }),
  )
  if (!viewedBefore || !viewedAfter) return { width: 0, fps: 0, decoded: 0, received: null, encoding: null, encodings, stats: viewedAfter }
  const counts = { frames: viewedAfter.received - viewedBefore.received, bytes: viewedAfter.bytes - viewedBefore.bytes, width: viewedAfter.frameWidth }
  return { width: viewedAfter.width, fps: (viewedAfter.rendered - viewedBefore.rendered) / (ENCODING_WINDOW_MS / 1000), decoded: viewedAfter.decoded - viewedBefore.decoded, received: counts, encoding: closestEncoding(counts, encodings), encodings, stats: viewedAfter }
}

const describeCounts = ({ frames, bytes, width }) => `${frames} frames, ${bytes} bytes, ${width}px`

async function settledEncoding(label, stream, rids) {
  const deadline = Date.now() + ENCODING_SETTLE_MS
  for (;;) {
    const measured = await receivedEncoding(stream)
    const encoded = Object.entries(measured.encodings).map(([name, encoding]) => `${name} ${describeCounts(encoding)} (${encoding.limit})`)
    console.log(`  ${label} ${measured.width}px at ${measured.fps.toFixed(1)} fps, received ${measured.received ? describeCounts(measured.received) : 'nothing'} in ${ENCODING_WINDOW_MS / 1000} s: the ${measured.encoding ?? 'unidentified'} encoding; ${JSON.stringify(measured.stats)}; publisher sent ${encoded.join(', ')}`)
    if ((rids.includes(measured.encoding) && measured.fps > 0) || Date.now() > deadline) return measured
  }
}

function checkEncoding(failures, label, where, measured, rids) {
  console.log(`${label} ${where}: ${measured.width}px at ${measured.fps.toFixed(1)} fps on the ${measured.encoding ?? 'unidentified'} encoding`)
  check(failures, label, measured.fps > 0, `${where}: the video does not play`)
  check(failures, label, rids.includes(measured.encoding), `${where}: the viewer plays the ${measured.encoding ?? 'unidentified'} encoding (received ${JSON.stringify(measured.received)} against ${JSON.stringify(measured.encodings)}), not ${rids.join(' or ')}`)
}

const sentLayers = `
(async () => {
  const layers = {};
  for (const pc of window.__pcs.filter((pc) => pc.signalingState !== 'closed')) {
    for (const sender of pc.getSenders().filter((sender) => sender.track?.kind === 'video')) {
      const stats = {};
      for (const r of (await sender.getStats()).values()) {
        if (r.type === 'outbound-rtp' && r.rid) stats[r.rid] = r;
      }
      for (const { rid, active } of sender.getParameters().encodings.filter((encoding) => encoding.rid)) {
        layers[rid] = { active, bytes: stats[rid]?.bytesSent || 0, encoded: stats[rid]?.framesEncoded || 0, width: stats[rid]?.frameWidth || 0, limit: stats[rid]?.qualityLimitationReason };
      }
    }
  }
  return layers;
})()
`

const remoteCameraReceived = videoReceived("() => document.querySelector('audio')?.closest('.group')?.querySelector('video')")

const [, , TOP_LAYER_RID] = LAYER_RIDS
const BELOW_TOP_LAYER_RIDS = LAYER_RIDS.filter((rid) => rid !== TOP_LAYER_RID)

function clickLocalPin(label) {
  const local = [...document.querySelectorAll('.group')].find((g) => g.querySelector('video') && !g.querySelector('audio'))
  const button = local && [...local.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === label)
  if (!button) return false
  button.click()
  return true
}

const LAYER_PAUSE_TIMEOUT_MS = 30000
const LAYER_IDLE_MS = 3000

function pausedFor(rid, ms) {
  const seen = []
  return (layers) => {
    const layer = layers[rid]
    if (!layer) return false
    const at = Date.now()
    seen.push({ at, bytes: layer.bytes })
    const idleSince = seen.findLast((sample) => at - sample.at >= ms)
    return !layer.active && idleSince?.bytes === layer.bytes
  }
}

async function checkLayerPaused(failures, publisher, rid, detail) {
  const paused = await waitFor(publisher, sentLayers, pausedFor(rid, LAYER_IDLE_MS), LAYER_PAUSE_TIMEOUT_MS)
  console.log(`simulcast ${rid} layer ${paused.ok ? 'paused' : 'not paused'}: ${JSON.stringify(paused.value)}`)
  check(failures, 'simulcast', paused.ok, `${detail}: ${JSON.stringify(paused.value)}`)
}

// The publisher encodes only the layers some viewer wants (and always the
// lowest): in a grid of two nobody needs the middle one, so it is paused.
async function checkSimulcast(failures, publisher, viewer) {
  const sent = await waitFor(publisher, sentLayers, (layers) => ['l', 'h'].every((rid) => layers[rid]?.bytes > 0), 20000)
  console.log(`simulcast sent: ${JSON.stringify(sent.value)}`)
  check(failures, 'simulcast', sent.ok, `publisher is not sending the lowest and the wanted layer: ${JSON.stringify(sent.value)}`)
  await checkLayerPaused(failures, publisher, 'm', 'the middle layer is still encoded although nobody in a grid of two wants it')

  const camera = { publisher, sent: sentLayers, viewer, received: remoteCameraReceived }
  checkEncoding(failures, 'simulcast', 'grid of two', await settledEncoding('simulcast', camera, [TOP_LAYER_RID]), [TOP_LAYER_RID])

  check(failures, 'simulcast', await callJs(viewer, clickLocalPin, 'Pin to main view'), 'no "Pin to main view" button on the viewer\'s own tile')
  checkEncoding(failures, 'simulcast', 'filmstrip', await settledEncoding('simulcast', camera, BELOW_TOP_LAYER_RIDS), BELOW_TOP_LAYER_RIDS)
  await checkLayerPaused(failures, publisher, TOP_LAYER_RID, 'the top layer is still encoded although the only viewer shows a thumbnail')

  check(failures, 'simulcast', await callJs(viewer, clickLocalPin, 'Unpin'), 'no "Unpin" button on the viewer\'s own tile')
  checkEncoding(failures, 'simulcast', 'grid again', await settledEncoding('simulcast', camera, [TOP_LAYER_RID]), [TOP_LAYER_RID])
}

function clickTilePin(suffix, label) {
  const tile = [...document.querySelectorAll('.group')].find((g) => g.querySelector('.hud-label')?.textContent.trim().endsWith(suffix))
  const button = tile && [...tile.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === label)
  if (!button) return false
  button.click()
  return true
}

const [SLOW_SHARE_RID, FLUID_SHARE_RID] = SCREEN_LAYER_RIDS

const TIMELINE_SECONDS = 20

async function shareTimeline(publisher, viewer) {
  const samples = []
  let previous = null
  for (let second = 0; second <= TIMELINE_SECONDS; second++) {
    const [recv, send] = await Promise.all([evalJs(viewer, shareReceiveCounters), evalJs(publisher, shareSendCounters)])
    const estimate = send?.layers.h ? await publisher.outgoingEstimate(send.layers.h.ssrc) : null
    const sample = { recv, send }
    if (previous?.recv && recv) {
      const h = send?.layers.h ?? {}
      const ph = previous.send?.layers.h ?? {}
      const l = send?.layers.l ?? {}
      const pl = previous.send?.layers.l ?? {}
      console.log(
        `  t=${second}s viewer: ${recv.decoded - previous.recv.decoded} fps, +${recv.keyframes - previous.recv.keyframes} key, +${recv.freezes - previous.recv.freezes} freeze (${recv.frozenMs - previous.recv.frozenMs} ms), +${recv.plis - previous.recv.plis} pli, +${recv.lost - previous.recv.lost} lost, ${recv.width}px` +
          ` | presenter h: ${(h.encoded ?? 0) - (ph.encoded ?? 0)} fps, +${(h.keyframes ?? 0) - (ph.keyframes ?? 0)} key, +${(h.plis ?? 0) - (ph.plis ?? 0)} pli, ${(((h.bytes ?? 0) - (ph.bytes ?? 0)) * 8 / 1e6).toFixed(1)} Mbps (target ${((h.target ?? 0) / 1e6).toFixed(1)}), ${h.limit}` +
          ` l: +${(l.keyframes ?? 0) - (pl.keyframes ?? 0)} key, +${(l.plis ?? 0) - (pl.plis ?? 0)} pli` +
          ` | share estimate ${((estimate ?? 0) / 1e6).toFixed(1)} Mbps`,
      )
    }
    samples.push(sample)
    previous = sample
    await sleep(1000)
  }
  return samples
}

const screenReceived = videoReceived(`() => (${tileByLabel.toString()})('screen')?.querySelector('video')`)

const shareLayersSent = `(async () => {
  const sent = await ${screenSent}
  return sent && Object.fromEntries(Object.entries(sent.layers).map(([rid, layer]) => [rid, { ...layer, encoded: layer.frames }]))
})()`

const shareStream = (publisher, viewer) => ({ publisher, sent: shareLayersSent, viewer, received: screenReceived })

function checkFluidKeepsUp(failures, where, share) {
  const encoded = share.encodings[FLUID_SHARE_RID]?.frames ?? 0
  console.log(`screen share ${where}: the viewer decoded ${share.decoded} of the ${encoded} fluid frames the presenter encoded in ${ENCODING_WINDOW_MS / 1000} s`)
  check(failures, 'screen share', encoded > 0, `the presenter encoded no fluid frame while the share was ${where}: ${JSON.stringify(share.encodings)}`)
  check(failures, 'screen share', share.decoded >= encoded * FLUID_SHARE_MIN_DECODED, `the share ${where} decoded ${share.decoded} of the ${encoded} frames the presenter encoded in the fluid encoding in the same ${ENCODING_WINDOW_MS / 1000} s, under ${FLUID_SHARE_MIN_DECODED * 100}%`)
}

const FLUID_SHARE_MIN_DECODED = 0.8

const STILL_SETTLE_MS = 4000
const STILL_WINDOW_MS = 10_000
const STILL_MAX_KEYFRAMES = 1
const STILL_MAX_STALL_MS = 1000

// A share goes out as a fluid and a slow encoding, both at full size: a
// pinned share plays the fluid one, a share shrunk into the strip under a
// pinned camera gets the slow one, and the camera thumbnails the viewer
// asks for do not drag the share's layer down with them.
async function checkScreenShare(failures, publisher, viewer) {
  const publisherConsole = await consoleOf(publisher)
  await evalJs(publisher, fakeDisplay(publisher.stillScreen))
  check(failures, 'screen share', await clickButtonByTitle(publisher, 'Share your screen'), 'no "Share your screen" button')

  const sent = await waitFor(publisher, screenSent, (s) => s && ['l', 'h'].every((rid) => s.layers[rid]?.frames > 0), 20000)
  console.log(`screen share sent: ${JSON.stringify(sent.value)}`)
  const unsent = sent.ok ? null : await evalJs(publisher, shareState)
  check(failures, 'screen share', sent.ok, `the share is not sent as a slow and a fluid encoding: ${JSON.stringify(sent.value)}; its connection: ${JSON.stringify(unsent)}; console up to here: ${publisherConsole.join(' | ')}`)
  const open = await evalJs(publisher, uploads)
  console.log(`screen share uploads: ${JSON.stringify(open)}`)
  check(failures, 'screen share', open.filter((up) => up.share).length === 1, `the share is not published on a connection of its own: ${JSON.stringify(open)}`)
  check(failures, 'screen share', open.some((up) => !up.share && up.twcc), `the camera's upload lost transport-wide congestion control: ${JSON.stringify(open)}`)
  check(failures, 'screen share', sent.value?.twcc === false, "the server negotiated transport-wide congestion control on the share's upload, which holds its estimate down while the screen is still")
  for (const rid of ['l', 'h']) {
    const width = sent.value?.layers[rid]?.width
    check(failures, 'screen share', width === SHARE_WIDTH, `the ${rid} encoding of the share is ${width}px wide, not the full ${SHARE_WIDTH}px`)
  }

  const pinned = await waitFor(viewer, remoteScreen, (v) => v?.width === SHARE_WIDTH, 20000)
  check(failures, 'screen share', pinned.ok, `the pinned share arrives ${pinned.value?.width}px wide, not ${SHARE_WIDTH}px`)
  console.log('screen share timeline while pinned:')
  await shareTimeline(publisher, viewer)
  const share = shareStream(publisher, viewer)
  const fluid = await settledEncoding('screen share', share, [FLUID_SHARE_RID])
  checkEncoding(failures, 'screen share', 'pinned', fluid, [FLUID_SHARE_RID])
  checkFluidKeepsUp(failures, 'pinned', fluid)

  check(failures, 'screen share', await callJs(viewer, clickTilePin, '(you)', 'Pin to main view'), 'no "Pin to main view" button on the viewer\'s own tile')
  const slow = await settledEncoding('screen share', share, [SLOW_SHARE_RID])
  checkEncoding(failures, 'screen share', 'in the strip', slow, [SLOW_SHARE_RID])
  check(failures, 'screen share', slow.width === SHARE_WIDTH, `the share in the strip arrives ${slow.width}px wide, not at full size`)

  check(failures, 'screen share', await callJs(viewer, clickTilePin, '(you)', 'Unpin'), 'no "Unpin" button on the viewer\'s own tile')
  check(failures, 'screen share', await callJs(viewer, clickTilePin, 'screen', 'Pin to main view'), 'no "Pin to main view" button on the share')
  const back = await settledEncoding('screen share', share, [FLUID_SHARE_RID])
  checkEncoding(failures, 'screen share', 'pinned again', back, [FLUID_SHARE_RID])
  checkFluidKeepsUp(failures, 'pinned again', back)
  await checkSidebarBesidePinned(failures, viewer)

  await evalJs(publisher, shareMode('still'))
  await sleep(STILL_SETTLE_MS)
  const stillFrom = await evalJs(viewer, shareReceiveCounters)
  const watchedFrom = await evalJs(viewer, watchShareFrames)
  await sleep(STILL_WINDOW_MS)
  const stillTo = await evalJs(viewer, shareReceiveCounters)
  const shown = await evalJs(viewer, shareFramesShown)
  const stillKeyframes = (stillTo?.keyframes ?? 0) - (stillFrom?.keyframes ?? 0)
  check(failures, 'screen share', stillKeyframes <= STILL_MAX_KEYFRAMES, `a still share brought ${stillKeyframes} keyframes in ${STILL_WINDOW_MS / 1000} s: its viewers are switching layers`)
  if (watchedFrom === null) {
    check(failures, 'screen share', false, 'the viewer showed no share to watch while it was held still')
  } else {
    const stalledMs = Math.round(stillStallMs(publisher.stillScreen, shown.frames, watchedFrom, shown.at))
    console.log(`screen share held still for ${STILL_WINDOW_MS / 1000} s: +${stillKeyframes} keyframes, ${shown.frames.length} frames shown, stalled ${stalledMs} ms beyond its refresh`)
    check(failures, 'screen share', stalledMs <= STILL_MAX_STALL_MS, `a still share stalled ${stalledMs} ms beyond its refresh in ${STILL_WINDOW_MS / 1000} s, showing ${shown.frames.length} frames`)
  }

  check(failures, 'screen share', await clickButtonByTitle(publisher, 'Stop sharing'), 'no "Stop sharing" button')
  const gone = await waitFor(viewer, remoteScreen, (v) => v === null, 20000)
  check(failures, 'screen share', gone.ok, 'the share tile stayed after the share stopped')
  const left = await evalJs(publisher, uploads)
  check(failures, 'screen share', !left.some((up) => up.share), `the share's connection stayed open after the share stopped: ${JSON.stringify(left)}`)
  check(failures, 'screen share', left.some((up) => !up.share), `stopping the share closed the camera's upload too: ${JSON.stringify(left)}`)
}

// Tailwind's md breakpoint: the narrowest window where the side panel takes
// a column of its own instead of sliding over the stage.
const SIDEBAR_COLUMN_MIN_WIDTH = 768

const sidebarGeometry = `(() => {
  const aside = document.querySelector('aside')
  const main = document.querySelector('main')
  if (!aside || !main) return null
  const a = aside.getBoundingClientRect()
  const m = main.getBoundingClientRect()
  return {
    asideLeft: Math.round(a.left),
    asideRight: Math.round(a.right),
    asideBottom: Math.round(a.bottom),
    footerTop: Math.round(document.querySelector('footer').getBoundingClientRect().top),
    mainLeft: Math.round(m.left),
    mainRight: Math.round(m.right),
    scrollWidth: document.documentElement.scrollWidth,
    width: window.innerWidth,
  }
})()`

const SIDEBAR_LAYOUTS = [
  {
    name: 'column',
    width: SIDEBAR_COLUMN_MIN_WIDTH,
    holds: (g) => g.mainRight <= g.asideLeft,
    expected: 'the stage ends where the side panel begins',
  },
  {
    name: 'drawer',
    width: SIDEBAR_COLUMN_MIN_WIDTH - 1,
    holds: (g) => g.mainLeft === 0 && g.mainRight === g.width && g.asideLeft < g.width,
    expected: 'the stage keeps the full width and the side panel slides over it',
  },
]

// A pinned tile with thumbnails under it shares the window with the side
// panel: beside it from the md breakpoint up, under it below; the page never
// scrolls sideways.
async function checkSidebarBesidePinned(failures, browser) {
  const { cdp, sessionId } = browser
  try {
    for (const layout of SIDEBAR_LAYOUTS) {
      const label = `sidebar as a ${layout.name} beside a pinned tile`
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: layout.width, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId)
      check(failures, label, await clickButtonByTitle(browser, 'Open chat'), 'no "Open chat" button')
      const fits = await waitFor(
        browser,
        sidebarGeometry,
        (g) => g !== null && g.scrollWidth <= g.width && g.asideRight <= g.width && layout.holds(g),
        CONTROL_WAIT_MS,
      )
      check(failures, label, fits.ok, `in a ${layout.width}px window, expected no sideways scroll and that ${layout.expected}: ${JSON.stringify(fits.value)}`)
      check(failures, label, await clickButtonByTitle(browser, 'Close chat'), 'no "Close chat" button')
    }
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride', {}, sessionId)
  }
}

async function checkPinRoundTrip(failures, label, browser) {
  check(failures, label, await callJs(browser, clickRemotePin, 'Pin to main view'), 'no pin button on the remote tile')
  await sleep(500)
  const pinned = await checkRemoteTilePlays(failures, label, browser, 'pinned')
  check(failures, label, pinned.unpinButtons === 1, `expected the remote tile to be pinned, found ${pinned.unpinButtons} pinned tiles`)

  check(failures, label, await callJs(browser, clickRemotePin, 'Unpin'), 'no unpin button on the pinned remote tile')
  await sleep(500)
  const unpinned = await checkRemoteTilePlays(failures, label, browser, 'unpinned')
  check(failures, label, unpinned.unpinButtons === 0, `expected no pinned tile after unpinning, found ${unpinned.unpinButtons}`)
}

// Real pointer and key input, so the tooltips see the event sequence a
// person produces: boundary events, focus on press, focus handed back.
function pointerAt(browser, type, { x, y }, button = 'none') {
  return browser.cdp.send('Input.dispatchMouseEvent', { type, x, y, button, clickCount: button === 'none' ? 0 : 1 }, browser.sessionId)
}

async function glide(browser, from, to) {
  const steps = 8
  for (let i = 1; i <= steps; i++) {
    await pointerAt(browser, 'mouseMoved', { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps })
  }
}

async function press(browser, at) {
  await pointerAt(browser, 'mousePressed', at, 'left')
  await pointerAt(browser, 'mouseReleased', at, 'left')
}

async function pressKey(browser, key, code, keyCode) {
  for (const type of ['keyDown', 'keyUp']) {
    await browser.cdp.send('Input.dispatchKeyEvent', { type, key, code, windowsVirtualKeyCode: keyCode }, browser.sessionId)
  }
}

// The middle of each call-bar control, left to right, and a point on the
// bar's own padding that nothing reacts to.
function callBarLayout() {
  const bar = document.querySelector('footer').getBoundingClientRect()
  const centre = (el) => {
    const r = el.getBoundingClientRect()
    return { label: el.getAttribute('aria-label'), x: r.x + r.width / 2, y: r.y + r.height / 2 }
  }
  return {
    controls: [...document.querySelectorAll('footer button[aria-label]')].filter((b) => b.getClientRects().length > 0).map(centre),
    idle: { x: bar.x + 4, y: bar.y + 4 },
    below: { x: bar.x + bar.width / 2, y: window.innerHeight + 40 },
  }
}

function menuItemCentre(name) {
  const r = [...document.querySelectorAll('[role="menuitem"]')].find((el) => accessibleName(el) === name)?.getBoundingClientRect()
  return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 }
}

const tooltips = `[...document.querySelectorAll('[data-slot="tooltip-content"]')].map((t) => ({ state: t.dataset.state, text: t.textContent }))`
const TOOLTIP_WAIT_MS = 2000

async function checkTooltips(failures, browser) {
  const label = 'tooltips'
  const { controls, idle, below } = await callJs(browser, callBarLayout)
  const mic = controls.find((c) => c.label === 'Mute microphone')
  check(failures, label, mic, `no microphone toggle among the call bar controls: ${JSON.stringify(controls)}`)
  if (!mic) return
  const shown = async (what) => {
    const open = await waitFor(browser, tooltips, (all) => all.some((t) => t.state !== 'closed'), TOOLTIP_WAIT_MS)
    check(failures, label, open.ok, `${what} showed no tooltip`)
    return open.value.filter((t) => t.state !== 'closed')
  }
  const closed = async (what) => {
    const gone = await waitFor(browser, tooltips, (all) => all.length === 0, TOOLTIP_WAIT_MS)
    check(failures, label, gone.ok, `${what}, tooltips stayed open: ${JSON.stringify(gone.value)}`)
  }

  await pointerAt(browser, 'mouseMoved', idle)
  let from = idle
  for (const control of controls) {
    await glide(browser, from, control)
    from = control
    const open = await shown(`hovering "${control.label}"`)
    check(failures, label, open.length <= 1, `hovering "${control.label}" left ${open.length} tooltips open: ${JSON.stringify(open)}`)
  }
  await glide(browser, from, idle)
  await closed('after hovering along the call bar and moving off it')

  // Twice, so the microphone ends as it started.
  for (let round = 1; round <= 2; round++) {
    await glide(browser, idle, mic)
    await shown(`hovering the microphone toggle (round ${round})`)
    await press(browser, mic)
    await glide(browser, mic, idle)
    await closed(`after clicking the microphone toggle (round ${round}) and moving away`)
  }

  await glide(browser, idle, mic)
  await shown('hovering the microphone toggle before leaving the window')
  // One move straight out, as a quick hand leaves the window: no
  // pointermove follows inside the page.
  await pointerAt(browser, 'mouseMoved', below)
  await closed('after leaving the window from a hovered control')
  await pointerAt(browser, 'mouseMoved', idle)

  // Picking a menu item hands focus back to the menu's trigger. Into full
  // screen and out again, the one item every member always has; the bar
  // moves in full screen, so it is measured again each time.
  for (const item of ['Full screen', 'Exit full screen']) {
    const layout = await callJs(browser, callBarLayout)
    const more = layout.controls.find((c) => c.label === 'More options')
    check(failures, label, more, `no "More options" button among the call bar controls: ${JSON.stringify(layout.controls)}`)
    if (!more) return
    await glide(browser, layout.idle, more)
    await shown(`hovering "More options" before picking "${item}"`)
    await press(browser, more)
    const target = await waitForCall(browser, menuItemCentre, [item], Boolean, TOOLTIP_WAIT_MS)
    check(failures, label, target.ok, `no "${item}" item in the "More options" menu`)
    if (!target.ok) return
    await glide(browser, more, target.value)
    await press(browser, target.value)
    await glide(browser, target.value, layout.idle)
    await closed(`after picking "${item}" from the "More options" menu`)
  }
  const fullscreen = await waitFor(browser, 'document.fullscreenElement === null', Boolean, TOOLTIP_WAIT_MS)
  check(failures, label, fullscreen.ok, 'the page stayed in full screen')

  await pressKey(browser, 'Tab', 'Tab', 9)
  await shown('moving keyboard focus to the next control')
  await press(browser, idle)
  await closed('after clicking away from a keyboard-focused control')
}

const pageTakesPointer = `document.querySelector('[role="menu"]') === null && getComputedStyle(document.body).pointerEvents !== 'none'`

async function pickFromMoreOptions(failures, label, browser, item) {
  const settled = await waitFor(browser, pageTakesPointer, Boolean, CONTROL_WAIT_MS)
  check(failures, label, settled.ok, 'a menu stayed open, or the page kept refusing pointer input')
  if (!settled.ok) return false
  const more = (await callJs(browser, callBarLayout)).controls.find((c) => c.label === 'More options')
  check(failures, label, more, 'no "More options" button on the call bar')
  if (!more) return false
  await press(browser, more)
  const target = await waitForCall(browser, menuItemCentre, [item], Boolean, CONTROL_WAIT_MS)
  check(failures, label, target.ok, `no "${item}" item in the "More options" menu`)
  if (!target.ok) return false
  await press(browser, target.value)
  return true
}

// In full screen the call bar floats over the stage; an open side panel
// keeps it in place below, so the chat's message box stays uncovered.
async function checkSidebarInFullscreen(failures, browser) {
  const label = 'side panel in full screen'
  check(failures, label, await clickButtonByTitle(browser, 'Open chat'), 'no "Open chat" button')
  if (await pickFromMoreOptions(failures, label, browser, 'Full screen')) {
    const clear = await waitFor(
      browser,
      `document.fullscreenElement !== null && ${sidebarGeometry}`,
      (g) => g && g.asideBottom <= g.footerTop,
      CONTROL_WAIT_MS,
    )
    check(failures, label, clear.ok, `expected the side panel to end above the call bar in full screen: ${JSON.stringify(clear.value)}`)
    await pickFromMoreOptions(failures, label, browser, 'Exit full screen')
  }
  const left = await waitFor(browser, 'document.fullscreenElement === null', Boolean, CONTROL_WAIT_MS)
  check(failures, label, left.ok, 'the page stayed in full screen')
  check(failures, label, await clickButtonByTitle(browser, 'Close chat'), 'no "Close chat" button')
}

// A phone-sized window: narrower than Tailwind's sm breakpoint, where the
// stage shows one member edge to edge under controls that hide.
const PHONE_WINDOW = { width: 375, height: 700 }
const SETTINGS_LABEL = 'Settings'
const CONTROLS_HIDE_WAIT_MS = 5000

const settingsPanel = `(() => {
  const panel = document.querySelector('[data-slot="dialog-content"]')
  if (!panel) return null
  const r = panel.getBoundingClientRect()
  return {
    left: Math.round(r.left),
    top: Math.round(r.top),
    right: Math.round(r.right),
    bottom: Math.round(r.bottom),
    microphone: panel.innerText.includes('Microphone'),
    camera: panel.innerText.includes('Camera'),
    width: window.innerWidth,
    height: window.innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
  }
})()`

function phoneStage() {
  const box = (el) => {
    if (!el) return null
    const r = el.getBoundingClientRect()
    return { left: Math.round(r.left), top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) }
  }
  const self = document.querySelector('[data-corner]')
  const footer = document.querySelector('footer')
  return {
    width: window.innerWidth,
    height: window.innerHeight,
    scrollWidth: document.documentElement.scrollWidth,
    main: box(document.querySelector('[data-stage="main"]')),
    self: box(self),
    corner: self?.dataset.corner ?? null,
    strip: [...document.querySelectorAll('[data-stage="strip"] [role="button"]')].map((el) => el.getAttribute('aria-label')),
    unpin: Boolean(document.querySelector('[data-stage="main"] button[aria-label="Unpin"]')),
    controlsShown: Number(getComputedStyle(footer).opacity) === 1 && getComputedStyle(footer).pointerEvents !== 'none',
  }
}

const centreOf = (box) => ({ x: (box.left + box.right) / 2, y: (box.top + box.bottom) / 2 })

async function dragTo(browser, from, to) {
  const move = (type, { x, y }, buttons) =>
    browser.cdp.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons, clickCount: 1 }, browser.sessionId)
  await move('mousePressed', from, 1)
  const steps = 10
  for (let i = 1; i <= steps; i++) {
    await move('mouseMoved', { x: from.x + ((to.x - from.x) * i) / steps, y: from.y + ((to.y - from.y) * i) / steps }, 1)
  }
  await move('mouseReleased', to, 0)
}

// A call of two on a phone: the other member fills the window, the
// viewer's own camera sits in the top-left corner, and the controls hide
// until a tap brings them back.
async function checkPhoneStage(failures, browser) {
  const label = 'phone stage'
  const { cdp, sessionId } = browser
  try {
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...PHONE_WINDOW, deviceScaleFactor: 1, mobile: false }, sessionId)
    const fills = await waitForCall(
      browser,
      phoneStage,
      [],
      (g) =>
        g.main !== null &&
        g.main.left === 0 &&
        g.main.top === 0 &&
        g.main.right === g.width &&
        g.main.bottom === g.height &&
        g.scrollWidth <= g.width &&
        g.corner === 'top-left' &&
        g.self.right < g.width / 2 &&
        g.self.bottom < g.height / 2,
      CONTROL_WAIT_MS,
    )
    check(failures, label, fills.ok, `expected the other member edge to edge and the viewer's camera top left: ${JSON.stringify(fills.value)}`)
    if (!fills.ok) return

    const hidden = await waitForCall(browser, phoneStage, [], (g) => !g.controlsShown, CONTROLS_HIDE_WAIT_MS)
    check(failures, label, hidden.ok, 'the controls never hid over the full-window video')
    await press(browser, centreOf(fills.value.main))
    const shown = await waitForCall(browser, phoneStage, [], (g) => g.controlsShown, CONTROL_WAIT_MS)
    check(failures, label, shown.ok, 'a tap on the video did not bring the controls back')
    if (!shown.ok) return

    await checkSettingsOnPhone(failures, browser)

    const area = fills.value
    await dragTo(browser, centreOf(area.self), { x: area.width - 40, y: area.height - 160 })
    const moved = await waitForCall(browser, phoneStage, [], (g) => g.corner === 'bottom-right' && g.self.left > g.width / 2, CONTROL_WAIT_MS)
    check(failures, label, moved.ok, `dragging the viewer's camera to the bottom right did not leave it there: ${JSON.stringify(moved.value)}`)
    if (!moved.ok) return

    await press(browser, centreOf(moved.value.self))
    const pinned = await waitForCall(browser, phoneStage, [], (g) => g.self === null && g.strip.length === 1 && g.unpin, CONTROL_WAIT_MS)
    check(failures, label, pinned.ok, `a tap on the viewer's camera did not pin it with the other member in the strip: ${JSON.stringify(pinned.value)}`)
    check(failures, label, await clickButtonByTitle(browser, 'Unpin'), 'no "Unpin" button on the pinned camera')
    const back = await waitForCall(browser, phoneStage, [], (g) => g.self !== null && g.strip.length === 0 && !g.unpin, CONTROL_WAIT_MS)
    check(failures, label, back.ok, `unpinning did not bring the other member back to the full window: ${JSON.stringify(back.value)}`)
  } finally {
    await cdp.send('Emulation.clearDeviceMetricsOverride', {}, sessionId)
  }
}

// On a phone the settings button sits on the call bar and opens a sheet
// along the bottom edge that fits the window.
async function checkSettingsOnPhone(failures, browser) {
  const label = 'settings on a phone'
  const layout = await callJs(browser, callBarLayout)
  const settings = layout.controls.find((c) => c.label === SETTINGS_LABEL)
  check(failures, label, settings, `no "${SETTINGS_LABEL}" button in a ${PHONE_WINDOW.width}px window: ${JSON.stringify(layout.controls)}`)
  if (!settings) return
  await press(browser, settings)
  const open = await waitFor(
    browser,
    settingsPanel,
    (p) => p !== null && p.microphone && p.camera && p.left === 0 && p.top >= 0 && p.right === p.width && p.bottom === p.height && p.scrollWidth <= p.width,
    CONTROL_WAIT_MS,
  )
  check(failures, label, open.ok, `expected the microphone and camera settings open in a sheet along the bottom of the window: ${JSON.stringify(open.value)}`)
  await pressKey(browser, 'Escape', 'Escape', 27)
  const closed = await waitFor(browser, settingsPanel, (p) => p === null, CONTROL_WAIT_MS)
  check(failures, label, closed.ok, 'Escape left the settings open')
}

// The buttons, tabs and menu items on the page that a screen reader
// would announce without a name, each as its own markup, and whether
// what was to be looked at is on the page at all.
function unnamedControls(proof) {
  return {
    shown: document.querySelector(proof) !== null,
    unnamed: [...document.querySelectorAll('button, [role="button"], [role="tab"], [role^="menuitem"]')]
      .filter((control) => accessibleName(control) === '')
      .map((control) => control.outerHTML.replace(/\s+/g, ' ').slice(0, 200)),
  }
}

const CONTROL_WAIT_MS = 2000

// proof is a selector only that part of the page matches, so a part that
// never appeared fails instead of passing with nothing to name.
async function checkControlNames(failures, browser, where, proof) {
  const appeared = await waitFor(browser, `document.querySelector(${JSON.stringify(proof)}) !== null`, Boolean, CONTROL_WAIT_MS)
  const { shown, unnamed } = await callJs(browser, unnamedControls, proof)
  check(failures, 'control names', appeared.ok && shown, `the ${where} did not appear (nothing matches ${proof})`)
  check(failures, 'control names', unnamed.length === 0, `${unnamed.length} controls on the ${where} have no accessible name: ${unnamed.join(' | ')}`)
}

function pressMoreOptions() {
  document.querySelector('button[aria-label="More options"]')?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }))
}

function pressEscape() {
  document.activeElement?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
}

// Everything a member can press in a call has a name: the call bar and
// the tiles, the "More options" menu, and both tabs of the side panel.
// The pre-join screen is checked as the member passes it.
async function checkCallControlNames(failures, label, browser) {
  const failed = (step) => check(failures, 'control names', false, `${label}: ${step}`)
  await checkControlNames(failures, browser, `${label}'s call bar and tiles`, 'footer button')

  await callJs(browser, pressMoreOptions)
  await checkControlNames(failures, browser, `${label}'s "More options" menu`, '[role="menuitem"]')
  await callJs(browser, pressEscape)

  if (!(await clickButtonByTitle(browser, 'Participants'))) failed('no "Participants" button to open the side panel with')
  await checkControlNames(failures, browser, `${label}'s people panel`, '[role="tabpanel"]:not(.hidden) [aria-label="People in the call"]')
  if (!(await clickButtonByTitle(browser, 'Open chat'))) failed('no "Open chat" button to show the chat with')
  await checkControlNames(failures, browser, `${label}'s chat panel`, '[role="tabpanel"]:not(.hidden) [aria-label="Message everyone"]')
  if (!(await clickButtonByTitle(browser, 'Close chat'))) failed('no "Close chat" button to close the side panel with')
  const closed = await waitFor(browser, `document.querySelector('[role="tablist"]') === null`, Boolean, CONTROL_WAIT_MS)
  if (!closed.ok) failed('the side panel stayed open')
}

async function checkStillInRoom(failures, label, browsers) {
  for (const [i, browser] of browsers.entries()) {
    const path = await evalJs(browser, 'location.pathname')
    check(failures, `${label} ${i}`, path.startsWith('/r/'), `left the room for ${path}`)
  }
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'conference-smoke-'))
  const procs = []
  const failures = []
  try {
    const bin = args.server ? resolve(args.server) : buildServer(dir, { race: true })
    let server = await startServer(bin, serverEnv(dir))
    procs.push(server.proc)
    const { port } = server

    const room = await createRoom(`http://127.0.0.1:${port}`, 'smoke')
    const { url, privUrl } = room

    const browsers = [await launch(0, dir), await launch(1, dir)]
    for (const b of browsers) procs.push(b.proc)
    console.log(`smoke: ${browsers[0].browser}, room ${room.slug}`)

    // The first browser joins through the privileged link so it can
    // host the recording phase; the second joins like a normal guest.
    await joinRoom(browsers[0], privUrl)
    await sleep(stagger)
    await joinRoom(browsers[1], url, null, (browser) => checkControlNames(failures, browser, 'pre-join screen', 'video'))
    await sleep(stagger)

    await checkCall(failures, browsers, ['browser 0', 'browser 1'], { seconds })
    for (const [i, browser] of browsers.entries()) {
      const worklets = await evalJs(browser, 'window.__worklets')
      check(failures, `browser ${i}`, worklets.includes('noise-gate'), `microphone is not routed through the noise gate (worklets: ${worklets.join(', ') || 'none'})`)
    }

    for (const [i, browser] of browsers.entries()) {
      await checkPinRoundTrip(failures, `pinning browser ${i}`, browser)
    }
    await checkTooltips(failures, browsers[1])
    await checkSidebarInFullscreen(failures, browsers[1])
    await checkPhoneStage(failures, browsers[1])

    await checkSimulcast(failures, browsers[0], browsers[1])
    await checkScreenShare(failures, browsers[0], browsers[1])

    await checkNewMeeting(failures, dir, `http://127.0.0.1:${port}`)
    await checkBackgroundBlur(failures, dir, `http://127.0.0.1:${port}`)
    await checkJoinWithoutMedia(failures, dir, `http://127.0.0.1:${port}`)

    await evalJs(browsers[1], 'window.__sockets.at(-1).close()')
    await checkCall(failures, browsers, ['dropped signaling 0', 'dropped signaling 1'], { seconds })
    await checkStillInRoom(failures, 'dropped signaling', browsers)

    await stopProcess(server.proc, 'SIGTERM')
    server = await startServer(bin, { ...serverEnv(dir), PORT: String(port) })
    procs.push(server.proc)
    await checkCall(failures, browsers, ['server restart 0', 'server restart 1'], { seconds })
    await checkStillInRoom(failures, 'server restart', browsers)

    // No speech engines are configured for this server, so live
    // translation is not offered at all: nobody sees a button to press
    // and no setting that names the variables the operator has to set.
    const translationSurfaced = `(() => {
      const header = document.querySelector('header')
      const text = header ? header.innerText : ''
      return {
        button: Boolean(document.querySelector(${JSON.stringify(`[aria-label="${translateToggleLabel(false)}"]`)})),
        settings: text.includes('Live translation'),
        variables: /[A-Z]+_MODEL/.test(document.body.innerText),
      }
    })()`
    for (const [index, label] of [
      [0, 'host'],
      [1, 'member'],
    ]) {
      const shown = await evalJs(browsers[index], translationSurfaced)
      check(failures, 'translation', !shown.button, `translate button offered on the ${label} browser with no engines configured`)
      check(failures, 'translation', !shown.settings, `translation settings offered on the ${label} browser`)
      check(failures, 'translation', !shown.variables, `server settings leaked to the ${label} browser`)
    }

    for (const [index, label] of [
      [0, 'the host'],
      [1, 'a member'],
    ]) {
      await checkCallControlNames(failures, label, browsers[index])
    }

    // Recording phase. Round one: the host records, a third browser
    // joins late (the badge must be replayed in its welcome), then the
    // host navigates away (the badge must clear everywhere — recording
    // outlives no one). Round two: the second host re-records, stops,
    // and a file must land on its disk.
    const dlDir = join(dir, 'downloads')
    mkdirSync(dlDir)

    const hostRecordButton = await clickButtonByTitle(browsers[0], 'Record the call')
    check(failures, 'recording', hostRecordButton, 'record button missing on the privileged browser')
    check(failures, 'recording', await callJs(browsers[1], controlPresent, 'Record the call'), 'record button missing on the unprivileged browser')

    if (hostRecordButton) {
      check(failures, 'recording', await waitForBadge(browsers[0], true), 'recording badge missing on the recorder page')
      check(failures, 'recording', await waitForBadge(browsers[1], true), 'recording badge missing on the guest page')

      const late = await launch(2, dir)
      procs.push(late.proc)
      await joinRoom(late, privUrl)
      check(failures, 'recording', await waitForBadge(late, true), 'late joiner did not see the recording badge')

      const s = browsers[0].sessionId
      await browsers[0].cdp.send('Page.navigate', { url: 'about:blank' }, s)
      check(failures, 'recording', await waitForBadge(browsers[1], false), 'badge did not clear on the guest after the recorder left')
      check(failures, 'recording', await waitForBadge(late, false), 'badge did not clear on the late joiner after the recorder left')

      // Round two: the late joiner becomes the recorder and must deliver
      // a file when it stops.
      await late.cdp.send('Browser.setDownloadBehavior', {
        behavior: 'allow',
        downloadPath: dlDir,
      })
      // The recorder's own microphone goes silent, so any sound in the file
      // is the guest's voice arriving through the call.
      check(failures, 'recording', await clickButtonByTitle(late, 'Mute microphone'), 'mute button missing on the second host')
      const reRecord = await clickButtonByTitle(late, 'Record the call')
      check(failures, 'recording', reRecord, 'record button missing on the second host')

      if (reRecord) {
        check(failures, 'recording', await waitForBadge(late, true), 'recording badge missing on the second recorder')
        check(failures, 'recording', await waitForBadge(browsers[1], true), 'recording badge missing on the guest for the second recorder')
        await sleep(RECORDING_VISIBLE_S * 1000)
        const hiddenState = await evalJs(late, 'document.visibilityState')
        const show = await hideTab(late)
        const hidden = await evalJs(late, 'document.visibilityState')
        await sleep(RECORDING_HIDDEN_S * 1000)
        await show()
        await sleep(2000)
        check(failures, 'recording', hiddenState === 'visible' && hidden === 'hidden', `the recorder's tab did not go from visible to hidden (${hiddenState} → ${hidden})`)

        const stopped = await clickButtonByTitle(late, 'Stop recording')
        check(failures, 'recording', stopped, 'stop button missing while recording')

        const download = await waitForDownload(dlDir)
        check(failures, 'recording', download !== null, 'no recording file was downloaded')

        check(failures, 'recording', await waitForBadge(late, false), 'badge did not clear on the recorder after stop')
        check(failures, 'recording', await waitForBadge(browsers[1], false), 'badge did not clear on the guest after stop')
        const recorderErrors = await evalJs(late, 'window.__errors')
        const guestErrors = await evalJs(browsers[1], 'window.__errors')
        check(failures, 'recording', recorderErrors.length === 0, `recorder page errors: ${recorderErrors.join(' | ')}`)
        check(failures, 'recording', guestErrors.length === 0, `guest page errors: ${guestErrors.join(' | ')}`)

        const loudest = download ? maxVolume(join(dlDir, download.name)) : null
        check(failures, 'recording', loudest !== null && loudest > REMOTE_VOICE_MIN_DB, `the guest's voice is not in the recording (loudest ${loudest} dB)`)

        const times = download ? frameTimes(join(dlDir, download.name)) : []
        const visibleGap = medianFrameGap(times, 1, RECORDING_VISIBLE_S)
        const hiddenGap = medianFrameGap(times, RECORDING_VISIBLE_S + 1, RECORDING_VISIBLE_S + RECORDING_HIDDEN_S - 1)
        checkKeepsPaceHidden(failures, 'recording', 'the recording', visibleGap, hiddenGap)

        console.log(`recording: late-joiner replay, recorder-leave clearing, file ${download ? `${download.name} ${download.size} bytes, loudest ${loudest} dB` : 'MISSING'}`)

        // Round three: a recording the browser ends on its own (the
        // encoder failed, the way a long recording can die) must still
        // hand over the file and clear the badge everywhere instead of
        // silently recording nothing.
        for (const name of readdirSync(dlDir)) rmSync(join(dlDir, name))

        const again = await clickButtonByTitle(late, 'Record the call')
        check(failures, 'recording', again, 'record button missing for the interrupted round')

        if (again) {
          check(failures, 'recording', await waitForBadge(late, true), 'recording badge missing before the interruption')
          await sleep(5000)

          const failed = await evalJs(
            late,
            `(() => {
              const recorder = window.__mediaRecorders.at(-1)
              if (!recorder) return false
              const event = Object.assign(new Event('error'), { error: new DOMException('encoder failure', 'EncodingError') })
              recorder.dispatchEvent(event)
              return true
            })()`,
          )
          check(failures, 'recording', failed, 'the recording has no MediaRecorder to interrupt')

          const partial = await waitForDownload(dlDir)
          check(failures, 'recording', partial !== null, 'a recording the browser ended was not saved')
          check(failures, 'recording', await waitForBadge(late, false), 'badge stayed up on the recorder after its recording ended')
          check(failures, 'recording', await waitForBadge(browsers[1], false), "badge stayed up on the guest after the recorder's recording ended")
          console.log(`recording: interrupted by the browser, file ${partial ? `${partial.name} ${partial.size} bytes` : 'MISSING'}`)
        }
      }
    }

    const lan = lanAddress()
    const relayRoom = await createRoom(`http://${lan}:${port}`, 'smoke-relay')
    const secureLan = [`--unsafely-treat-insecure-origin-as-secure=http://${lan}:${port}`]
    const relayed = [await launch(3, dir, secureLan), await launch(4, dir, secureLan)]
    for (const b of relayed) procs.push(b.proc)
    await joinRoom(relayed[0], relayRoom.url, 'udp')
    await sleep(stagger)
    await joinRoom(relayed[1], relayRoom.url, 'tcp')
    await checkCall(failures, relayed, ['relay over udp', 'relay over tcp'], { seconds, wantPaths: ['relay/udp', 'relay/tcp'] })

    if (failures.length) {
      console.error('\nSMOKE FAILED')
      for (const f of failures) console.error('  - ' + f)
      console.error('\nserver log tail:\n' + server.log().split('\n').slice(-20).join('\n'))
      process.exitCode = 1
    } else {
      console.log('\nSMOKE OK: media flows both ways through the SFU with E2EE')
    }
  } finally {
    // Wait for the children to be gone before removing their profiles:
    // Chrome keeps writing to its user-data-dir for a moment after
    // SIGKILL is delivered, and a racing rm fails with ENOTEMPTY.
    await Promise.all(procs.map((p) => stopProcess(p, 'SIGKILL')))
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
