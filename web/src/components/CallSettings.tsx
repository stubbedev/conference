import type { ReactNode } from 'react'
import { Settings } from 'lucide-react'

import { Hint } from '@/components/Hint'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useMediaQuery } from '@/hooks/media-query'

const SETTINGS_LABEL = 'Settings'
const SHEET_QUERY = 'not all and (min-width: 40rem)'

interface CallSettingsProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  className: string
  children: ReactNode
}

export function CallSettings({ open, onOpenChange, className, children }: CallSettingsProps) {
  const sheet = useMediaQuery(SHEET_QUERY)
  const trigger = (
    <Button variant="secondary" size="icon" className={className}>
      <Settings />
    </Button>
  )

  if (sheet) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <Hint label={SETTINGS_LABEL}>
          <DialogTrigger asChild>{trigger}</DialogTrigger>
        </Hint>
        <DialogContent
          aria-describedby={undefined}
          className="top-auto bottom-0 left-0 flex max-h-[85dvh] max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-b-none border-x-0 border-b-0 bg-popover p-0 text-popover-foreground data-[state=closed]:slide-out-to-bottom-8 data-[state=open]:slide-in-from-bottom-8"
        >
          <DialogTitle className="shrink-0 px-4 pt-4 pb-1 text-base">{SETTINGS_LABEL}</DialogTitle>
          {children}
        </DialogContent>
      </Dialog>
    )
  }

  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <Hint label={SETTINGS_LABEL}>
        <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      </Hint>
      <PopoverContent
        side="top"
        collisionPadding={8}
        aria-label={SETTINGS_LABEL}
        className="flex max-h-(--radix-popover-content-available-height) w-80 max-w-[calc(100vw-1rem)] flex-col overflow-hidden p-0"
      >
        {children}
      </PopoverContent>
    </Popover>
  )
}
