import { memo, useEffect, useRef, useState } from 'react'
import { MicOff, MonitorUp, Pin, PinOff, VideoOff, VolumeX } from 'lucide-react'

import { useAudioSink } from '@/hooks/audio-output'
import { useLatest } from '@/hooks/latest'
import { useIsSpeaking } from '@/hooks/speaking'
import { useTileDebug } from '@/hooks/tileDebug'
import { Hint } from '@/components/Hint'
import {
  aspectRatioChanged,
  clampVolume,
  playMediaElement,
  resumeAudio,
  useSplitStreams,
} from '@/hooks/media'
import { avatarColor, initials } from '@/lib/names'
import { cn } from '@/lib/utils'

interface VideoTileProps {
  tileKey: string
  stream: MediaStream | null
  /**
   * The stream this member is heard through, measured for the speaking
   * ring: their own, or their translation while it replaces their voice.
   */
  heard: MediaStream | null
  name: string
  /** Local tile: no audio sink is rendered (video is always element-muted). */
  muted?: boolean
  mirrored?: boolean
  sharing?: boolean
  micOff?: boolean
  camOff?: boolean
  sinkId?: string
  volume?: number
  pinned?: boolean
  onTogglePin?: (tileKey: string) => void
  compact?: boolean
  fill?: boolean
  bleed?: { covered: number }
  onAspectRatio?: (tileKey: string, ratio: number) => void
  /** Live-translation subtitle for what this member is saying. */
  caption?: string
  /** A translated voice is playing for this member: a stock one or their own, cloned one. */
  aiVoice?: 'stock' | 'cloned'
  /** Who put the subtitle into the viewer's language, when another member than the speaker did. */
  captionBy?: string
}

// Mobile browsers suspend decoding in ways that leave elements paused
// while the tab is hidden, so visibility changes re-check playback.
// Track-list changes never touch a bound element: useSplitStreams hands
// the tile a fresh MediaStream instead, which goes through the element's
// normal load path (Android Chrome renders one frame and stops when a
// track is added to a stream it is already playing).
function watchVisibility(element: HTMLMediaElement, start: () => void): () => void {
  const onVisible = () => {
    if (document.visibilityState === 'visible' && element.paused) start()
  }
  document.addEventListener('visibilitychange', onVisible)
  return () => document.removeEventListener('visibilitychange', onVisible)
}

// The rounded frame is a dedicated div whose only job is clipping:
// overflow-hidden + border-radius is not reliable for composited video
// layers, so the same radius is enforced again with clip-path, which the
// compositor cannot skip. Overlays live outside the clip.
//
// Mobile autoplay policy (iOS Safari, Chrome Android) blocks playback of
// any element carrying sound, which shows up as a frozen first frame and
// no audio. The video element therefore never carries sound: it stays
// muted (muted playback is always allowed) and remote audio plays through
// a dedicated <audio> element that retries on the next user gesture if
// the initial play is refused.
const CAPTION_GAP = 8

export const VideoTile = memo(function VideoTile({
  tileKey,
  stream,
  heard,
  name,
  muted,
  mirrored,
  sharing,
  micOff,
  camOff,
  sinkId,
  volume,
  pinned,
  onTogglePin,
  compact,
  fill = false,
  bleed,
  onAspectRatio,
  caption,
  aiVoice,
  captionBy,
}: VideoTileProps) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const audioRef = useRef<HTMLAudioElement>(null)
  const ratioRef = useRef(0)
  const onAspectRatioRef = useLatest(onAspectRatio)
  const [audioBlocked, setAudioBlocked] = useState(false)
  const [debugStats, setDebugStats] = useState('')
  const debugOn = useTileDebug()
  const speaking = useIsSpeaking(sharing ? null : heard)
  const { video: videoStream, audio: audioStream } = useSplitStreams(stream)

  useEffect(() => {
    const video = videoRef.current
    if (!video || !videoStream) return

    const start = () => {
      video.muted = true
      playMediaElement(video)
    }
    const reportRatio = () => {
      const ratio =
        video.videoWidth > 0 && video.videoHeight > 0 ? video.videoWidth / video.videoHeight : 0
      if (aspectRatioChanged(ratioRef.current, ratio)) {
        ratioRef.current = ratio
        onAspectRatioRef.current?.(tileKey, ratio)
      }
    }
    const onLoadedMetadata = () => {
      reportRatio()
      if (video.paused) start()
    }

    if (video.srcObject !== videoStream) {
      video.srcObject = videoStream
      start()
    }

    video.addEventListener('loadedmetadata', onLoadedMetadata)
    video.addEventListener('resize', reportRatio)
    const unwatch = watchVisibility(video, start)

    return () => {
      video.removeEventListener('loadedmetadata', onLoadedMetadata)
      video.removeEventListener('resize', reportRatio)
      unwatch()
      // Release the sink: a detached element still holding a live
      // camera track keeps consuming frames on some mobile browsers.
      video.srcObject = null
    }
  }, [videoStream, onAspectRatioRef, tileKey])

  useEffect(() => {
    if (muted) return
    const audio = audioRef.current
    if (!audio || !audioStream) return

    const start = () => playMediaElement(audio, setAudioBlocked)
    if (audio.srcObject !== audioStream) {
      audio.srcObject = audioStream
      start()
    }

    const unwatch = watchVisibility(audio, start)
    return () => {
      unwatch()
      audio.srcObject = null
    }
  }, [muted, audioStream])

  useAudioSink(audioRef, sinkId)

  useEffect(() => {
    const audio = audioRef.current
    if (!audio || volume === undefined) return
    audio.volume = clampVolume(volume)
  }, [volume])

  const enableSound = () => {
    resumeAudio()
    const audio = audioRef.current
    if (audio) playMediaElement(audio, setAudioBlocked)
  }

  const hideVideo = Boolean(camOff && !sharing)
  const speakingNow = speaking && !micOff

  useEffect(() => {
    if (!debugOn) return
    const video = videoRef.current
    if (!video) return

    const sample = () => {
      const quality = video.getVideoPlaybackQuality()
      setDebugStats(
        `v:${videoStream?.getVideoTracks().length ?? 0} f:${quality.totalVideoFrames} d:${quality.droppedVideoFrames} rs:${video.readyState} t:${video.currentTime.toFixed(1)}`,
      )
    }
    const timer = window.setInterval(sample, 1000)
    return () => window.clearInterval(timer)
  }, [videoStream, debugOn])

  return (
    <div className="group hud-tile relative isolate h-full w-full">
      <div
        className={cn(
          'absolute inset-0 overflow-hidden bg-black',
          !bleed && 'rounded-xl [clip-path:inset(0_round_0.75rem)]',
        )}
      >
        <video
          ref={videoRef}
          autoPlay
          playsInline
          muted
          disablePictureInPicture
          disableRemotePlayback
          className={cn(
            'h-full w-full',
            fill && !sharing ? 'object-cover' : 'object-contain',
            mirrored && !sharing && '-scale-x-100',
            hideVideo && 'opacity-0',
          )}
        />
        {!muted && <audio ref={audioRef} autoPlay playsInline className="hidden" />}
        {hideVideo && (
          <div className="absolute inset-0 grid place-items-center bg-gradient-to-b from-muted/40 to-muted">
            <div className={cn('flex flex-col items-center', compact ? 'gap-1' : 'gap-2')}>
              <div
                className={cn(
                  'grid place-items-center rounded-full font-semibold text-white',
                  avatarColor(name),
                  compact ? 'size-10 text-sm' : 'size-24 text-3xl',
                )}
              >
                {initials(name)}
              </div>
            </div>
          </div>
        )}
      </div>
      {speakingNow && (
        <span className={cn('pointer-events-none absolute inset-0 ring-2 ring-emerald-400 ring-inset', !bleed && 'rounded-xl')} />
      )}
      {!muted && audioBlocked && (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation()
            enableSound()
          }}
          className="absolute top-1/2 left-1/2 flex -translate-x-1/2 -translate-y-1/2 cursor-pointer items-center gap-1.5 rounded-full bg-black/70 px-3 py-1.5 text-xs font-medium text-white backdrop-blur-sm"
        >
          <VolumeX className="size-3.5 shrink-0" />
          Tap for sound
        </button>
      )}
      {!bleed && (
        <div className="hud-label absolute bottom-2 left-2 flex max-w-[calc(100%-1rem)] items-center gap-1.5 rounded-full bg-black/60 py-1 pr-2.5 pl-2 text-xs font-medium text-white backdrop-blur-sm">
          {sharing && <MonitorUp className="size-3.5 shrink-0" />}
          {!sharing && micOff && <MicOff className="size-3.5 shrink-0 text-red-400" />}
          <span className={cn('truncate', compact ? 'max-w-24' : 'max-w-48')}>{name}</span>
          {aiVoice && (
            <span className="shrink-0 text-white/60">{aiVoice === 'cloned' ? 'AI voice (cloned)' : 'AI voice'}</span>
          )}
          {sharing && <span className="shrink-0 text-white/60">screen</span>}
        </div>
      )}
      {caption && (
        <div
          className={cn(
            'hud-caption pointer-events-none absolute left-1/2 w-max max-w-[90%] -translate-x-1/2 rounded-lg bg-black/75 px-3 py-1.5 text-center font-medium text-white',
            compact ? 'bottom-8 text-xs' : 'bottom-10 text-sm sm:text-base',
          )}
          style={bleed && { bottom: bleed.covered + CAPTION_GAP }}
        >
          <p className="line-clamp-3">{caption}</p>
          {captionBy && <p className="truncate text-[0.7em] font-normal opacity-70">Translated by {captionBy}</p>}
        </div>
      )}
      {debugOn && debugStats && (
        <span className="absolute right-2 bottom-9 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[10px] text-emerald-300">
          {debugStats}
        </span>
      )}
      <div className="absolute top-2 right-2 flex gap-1 text-white">
        {micOff && <MicOff className="size-4" />}
        {camOff && !sharing && <VideoOff className="size-4" />}
      </div>
      {onTogglePin && (
        <Hint label={pinned ? 'Unpin' : 'Pin to main view'} side="left">
          <button
            type="button"
            onClick={() => onTogglePin(tileKey)}
            className={cn(
              'absolute top-2 right-2 grid size-7 cursor-pointer place-items-center rounded-full bg-black/60 text-white backdrop-blur-sm transition-opacity hover:bg-black/80',
              pinned ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100',
            )}
          >
            {pinned ? <PinOff className="size-3.5" /> : <Pin className="size-3.5" />}
          </button>
        </Hint>
      )}
    </div>
  )
})
