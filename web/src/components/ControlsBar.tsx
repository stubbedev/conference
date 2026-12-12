import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Circle,
  Contrast,
  Languages,
  Loader2,
  Maximize2,
  MessageSquare,
  Minimize2,
  MonitorUp,
  MonitorX,
  MoreVertical,
  PhoneOff,
  Settings2,
  Users,
} from 'lucide-react'

import { Button } from '@/components/ui/button'
import { DeviceToggle } from '@/components/DeviceToggle'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { Hint } from '@/components/Hint'
import { MeetingClock } from '@/components/MeetingClock'
import { Popover, PopoverAnchor, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import type { ShareState } from '@/hooks/screen-share'
import { shortcutKey } from '@/hooks/shortcuts'
import { unreadBadge } from '@/hooks/side-panel'
import { blurToggleLabel, type BlurState } from '@/lib/blur-state'
import { cn } from '@/lib/utils'

interface ControlsBarProps {
  roomName: string
  mic: boolean
  cam: boolean
  micAvailable: boolean
  camAvailable: boolean
  share: ShareState
  blur: BlurState
  canBlur: boolean
  onBlur: () => void
  peopleCount: number
  peopleOpen: boolean
  onTogglePeople: () => void
  chatOpen: boolean
  unread: number
  fullscreen: boolean
  overlay: boolean
  canShare: boolean
  canRecord: boolean
  recording: boolean
  canTranslate: boolean
  translating: boolean
  onTranslate: () => void
  onMic: () => void
  onCam: () => void
  onShare: () => void
  onRecord: () => void
  onLeave: () => void
  onToggleChat: () => void
  /** Null where the page cannot go full screen; the menu then leaves it out. */
  onToggleFullscreen: (() => void) | null
  settings: ReactNode
}

const AUTO_HIDE_MS = 3000
const ROUND = 'size-11 rounded-full [&_svg:not([class*="size-"])]:size-5'
const SIDE = 'size-10 rounded-full [&_svg:not([class*="size-"])]:size-5'
const SETTINGS_LABEL = 'Audio and video settings'

const SHARE_LABELS: Record<ShareState, string> = {
  off: 'Share your screen',
  starting: 'Starting your screen share…',
  on: 'Stop sharing',
}

const SHARE_ICONS: Record<ShareState, ReactNode> = {
  off: <MonitorUp />,
  starting: <Loader2 className="animate-spin" />,
  on: <MonitorX />,
}

export const ControlsBar = memo(function ControlsBar({
  roomName,
  mic,
  cam,
  micAvailable,
  camAvailable,
  share,
  blur,
  canBlur,
  onBlur,
  peopleCount,
  peopleOpen,
  onTogglePeople,
  chatOpen,
  unread,
  fullscreen,
  overlay,
  canShare,
  canRecord,
  recording,
  canTranslate,
  translating,
  onTranslate,
  onMic,
  onCam,
  onShare,
  onRecord,
  onLeave,
  onToggleChat,
  onToggleFullscreen,
  settings,
}: ControlsBarProps) {
  const translateLabel = translating ? 'Stop live translation' : 'Start live translation'
  const shareLabel = SHARE_LABELS[share]
  const shareIcon = SHARE_ICONS[share]
  const recordLabel = recording ? 'Stop recording' : 'Record the call'
  const blurLabel = blurToggleLabel(blur)
  const chatKey = shortcutKey('toggleChat')
  const fullscreenKey = shortcutKey('toggleFullscreen')
  const [revealed, setRevealed] = useState(true)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const settingsFromMenu = useRef(false)
  const visible = !overlay || revealed || settingsOpen || menuOpen
  const hideTimer = useRef<number | undefined>(undefined)

  const armHide = useCallback(() => {
    window.clearTimeout(hideTimer.current)
    hideTimer.current = window.setTimeout(() => setRevealed(false), AUTO_HIDE_MS)
  }, [])

  const show = useCallback(() => {
    setRevealed(true)
    armHide()
  }, [armHide])

  useEffect(() => {
    if (!overlay) return
    armHide()
    window.addEventListener('pointermove', show)
    window.addEventListener('pointerdown', show)
    return () => {
      window.clearTimeout(hideTimer.current)
      window.removeEventListener('pointermove', show)
      window.removeEventListener('pointerdown', show)
      setRevealed(true)
    }
  }, [overlay, armHide, show])

  return (
    <Popover open={settingsOpen} onOpenChange={setSettingsOpen}>
      <PopoverAnchor asChild>
        <footer
          onPointerEnter={() => window.clearTimeout(hideTimer.current)}
          onPointerLeave={overlay ? show : undefined}
          className={cn(
            'grid grid-cols-[1fr_auto_1fr] items-center gap-2 px-3 py-3 sm:px-5',
            overlay &&
              cn(
                'fixed inset-x-0 bottom-0 z-50 bg-gradient-to-t from-black/60 to-transparent transition-all duration-200',
                visible ? 'opacity-100' : 'pointer-events-none translate-y-3 opacity-0',
              ),
          )}
        >
          <div className="flex min-w-0 items-center gap-3 text-sm">
            <span className="hidden shrink-0 tabular-nums sm:inline">
              <MeetingClock />
            </span>
            <span className="hidden h-4 w-px shrink-0 bg-border sm:inline" />
            <span className="hidden min-w-0 truncate font-medium md:inline">{roomName}</span>
            {canRecord && (
              <Hint label={recordLabel}>
                <Button
                  variant={recording ? 'destructive' : 'ghost'}
                  className={cn(
                    'h-9 shrink-0 rounded-full px-3 pointer-coarse:h-11',
                    recording ? 'gap-1.5 text-xs font-semibold' : 'gap-2',
                  )}
                  onClick={onRecord}
                >
                  {recording ? (
                    <>
                      <span className="size-2 animate-pulse rounded-full bg-white" />
                      REC
                    </>
                  ) : (
                    <>
                      <Circle className="fill-destructive text-destructive" />
                      <span className="hidden lg:inline">Record</span>
                    </>
                  )}
                </Button>
              </Hint>
            )}
          </div>

          <div className="flex items-center gap-2 sm:gap-3">
            <DeviceToggle kind="mic" on={mic} available={micAvailable} onToggle={onMic} withShortcut className={ROUND} />
            <DeviceToggle kind="cam" on={cam} available={camAvailable} onToggle={onCam} withShortcut className={ROUND} />
            {canShare && (
              <Hint label={shareLabel}>
                <Button
                  variant={share === 'on' ? 'default' : 'secondary'}
                  size="icon"
                  className={cn(ROUND, 'hidden sm:inline-flex')}
                  onClick={onShare}
                  disabled={share === 'starting'}
                  aria-busy={share === 'starting'}
                >
                  {shareIcon}
                </Button>
              </Hint>
            )}
            {canTranslate && (
              <Hint label={translateLabel}>
                <Button
                  variant={translating ? 'default' : 'secondary'}
                  size="icon"
                  className={ROUND}
                  onClick={onTranslate}
                  aria-pressed={translating}
                >
                  <Languages />
                </Button>
              </Hint>
            )}
            <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
              <Hint label="More options">
                <DropdownMenuTrigger asChild>
                  <Button variant="secondary" size="icon" className={ROUND}>
                    <MoreVertical />
                  </Button>
                </DropdownMenuTrigger>
              </Hint>
              <DropdownMenuContent
                side="top"
                align="center"
                onCloseAutoFocus={(event) => {
                  if (!settingsFromMenu.current) return
                  settingsFromMenu.current = false
                  event.preventDefault()
                  setSettingsOpen(true)
                }}
              >
                {canShare && (
                  <DropdownMenuItem className="sm:hidden" onSelect={onShare} disabled={share === 'starting'}>
                    {shareIcon}
                    {shareLabel}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem
                  className="sm:hidden"
                  onSelect={() => {
                    settingsFromMenu.current = true
                  }}
                >
                  <Settings2 />
                  {SETTINGS_LABEL}
                </DropdownMenuItem>
                {canBlur && (
                  <DropdownMenuItem onSelect={onBlur} disabled={!cam} aria-busy={blur === 'starting'}>
                    {blur === 'starting' ? <Loader2 className="animate-spin" /> : <Contrast />}
                    {blurLabel}
                  </DropdownMenuItem>
                )}
                {onToggleFullscreen && (
                  <DropdownMenuItem onSelect={onToggleFullscreen} aria-keyshortcuts={fullscreenKey}>
                    {fullscreen ? <Minimize2 /> : <Maximize2 />}
                    <span>
                      {fullscreen ? 'Exit full screen' : 'Full screen'} <span aria-hidden>({fullscreenKey})</span>
                    </span>
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator className="sm:hidden" />
                <DropdownMenuItem className="sm:hidden" onSelect={onTogglePeople}>
                  <Users />
                  People ({peopleCount})
                </DropdownMenuItem>
                <DropdownMenuItem className="sm:hidden" onSelect={onToggleChat} aria-keyshortcuts={chatKey}>
                  <MessageSquare />
                  Chat{unread > 0 ? ` (${unreadBadge(unread)} new)` : ''}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Hint label="Leave call" name="Leave">
              <Button variant="destructive" className="h-11 w-16 rounded-full [&_svg]:size-5" onClick={onLeave}>
                <PhoneOff />
              </Button>
            </Hint>
          </div>

          <div className="flex items-center justify-end gap-1">
            <Hint label={SETTINGS_LABEL}>
              <PopoverTrigger asChild>
                <Button variant="ghost" size="icon" className="hidden sm:inline-flex">
                  <Settings2 />
                </Button>
              </PopoverTrigger>
            </Hint>
            <Hint label={peopleOpen ? 'Hide people' : 'Show everyone'} name="Participants">
              <Button
                variant={peopleOpen ? 'secondary' : 'ghost'}
                size="icon"
                className={cn(SIDE, 'relative hidden sm:inline-flex')}
                onClick={onTogglePeople}
                aria-pressed={peopleOpen}
              >
                <Users />
                <span className="absolute -top-0.5 -right-0.5 grid min-w-4 place-items-center rounded-full bg-muted px-1 text-[10px] font-semibold leading-4 text-foreground">
                  {peopleCount}
                </span>
              </Button>
            </Hint>
            <Hint label={`${chatOpen ? 'Close chat' : 'Chat with everyone'} (${chatKey})`} name={chatOpen ? 'Close chat' : 'Open chat'}>
              <Button
                variant={chatOpen ? 'secondary' : 'ghost'}
                size="icon"
                className={cn(SIDE, 'relative hidden sm:inline-flex')}
                onClick={onToggleChat}
                aria-keyshortcuts={chatKey}
              >
                <MessageSquare />
                {unread > 0 && (
                  <span className="absolute -top-0.5 -right-0.5 grid min-w-4 place-items-center rounded-full bg-primary px-1 text-[10px] font-semibold leading-4 text-primary-foreground">
                    {unreadBadge(unread)}
                  </span>
                )}
              </Button>
            </Hint>
          </div>
        </footer>
      </PopoverAnchor>
      <PopoverContent
        side="top"
        align="end"
        collisionPadding={8}
        className="flex max-h-(--radix-popover-content-available-height) w-80 max-w-[calc(100vw-1rem)] flex-col p-0"
      >
        {settings}
      </PopoverContent>
    </Popover>
  )
})
