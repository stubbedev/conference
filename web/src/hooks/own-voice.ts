import { useCallback, useEffect, useState } from 'react'
import { toast } from 'sonner'

import { useLatest } from '@/hooks/latest'
import { usePersistentState } from '@/hooks/persistent'
import { errorMessage } from '@/lib/errors'
import { forgetSample, rememberedSample, rememberSample, type OwnVoiceSample } from '@/lib/translate/own-voice-store'

function storedTrue(stored: unknown): boolean {
  return stored === true
}

// A failed delete must not look like one that worked: the speaker is told
// their recording may still be on this device.
function forgetOnDevice(): void {
  forgetSample().catch((err: unknown) => {
    console.error('own voice: deleting the recording kept on this device', err)
    toast.error(`Could not delete your voice from this device: ${errorMessage(err)}`)
  })
}

function rememberOnDevice(sample: OwnVoiceSample): void {
  rememberSample(sample).catch((err: unknown) => {
    console.error('own voice: keeping the recording on this device', err)
    toast.error(`Could not keep your voice on this device: ${errorMessage(err)}`)
  })
}

/**
 * The speaker's own voice: the recording they make before (or during) the
 * call, kept on this device only when they ask to remember it, and their
 * consent that this meeting's server makes their voice from it. Without
 * that consent the recording never leaves this browser.
 */
export function useOwnVoice() {
  const [sample, setSample] = useState<OwnVoiceSample | null>(null)
  const sampleRef = useLatest(sample)
  const [remember, setRemember] = usePersistentState('conference:own-voice-remember', { parse: storedTrue })
  const [serverConsent, setServerConsent] = usePersistentState('conference:own-voice-server', { parse: storedTrue })

  useEffect(() => {
    // Not remembering: make sure no earlier copy is left on this device.
    if (!remember) {
      forgetOnDevice()
      return
    }
    let cancelled = false
    rememberedSample().then(
      (stored) => {
        if (!cancelled && stored) setSample((current) => current ?? stored)
      },
      (err: unknown) => {
        console.error('own voice: reading the recording kept on this device', err)
        if (!cancelled) toast.error(`Could not read the voice kept on this device: ${errorMessage(err)}`)
      },
    )
    return () => {
      cancelled = true
    }
  }, [remember])

  const changeSample = useCallback(
    (next: OwnVoiceSample | null) => {
      setSample(next)
      if (!next) forgetOnDevice()
      else if (remember) rememberOnDevice(next)
    },
    [remember],
  )

  const changeRemember = useCallback(
    (next: boolean) => {
      setRemember(next)
      if (!next) forgetOnDevice()
      else if (sampleRef.current) rememberOnDevice(sampleRef.current)
    },
    [setRemember, sampleRef],
  )

  return {
    sample,
    remember,
    serverConsent,
    changeSample,
    changeRemember,
    setServerConsent,
    /** What the speech service may have: the recording, only with the speaker's consent. */
    forServer: serverConsent ? sample : null,
  }
}
