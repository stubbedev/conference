// What members exchange about live translation. Both travel sealed with
// the room's chat key, so the SFU only relays ciphertext.

import type { Refused } from '../sealed.ts'

/** 'own' is the speaker's own voice, made from a recording they make. */
export type VoiceChoice = 'female' | 'male' | 'own'

export const VOICE_CHOICES: readonly VoiceChoice[] = ['female', 'male', 'own']

/** A member's language settings, announced to the room. */
export interface LangPrefs {
  /** The language this member speaks and wants to hear and read. */
  lang: string
  voice: boolean
  subtitles: boolean
  /** The voice others hear this member's speech translated in. */
  voiceChoice: VoiceChoice
}

export function isVoiceChoice(value: unknown): value is VoiceChoice {
  return VOICE_CHOICES.includes(value as VoiceChoice)
}

/**
 * A subtitle line: interim lines are replaced in place by segId, which
 * names the sentence in whatever language a line gives it.
 */
export interface CaptionLine {
  k: 'caption'
  speaker: string
  segId: string
  sourceLang: string
  lang: string
  text: string
  final: boolean
}

export interface TranslationLine {
  k: 'translation'
  by: string
  speaker: string
  segId: string
  sourceLang: string
  lang: string
  text: string
  final: boolean
}

export type RoomMessage = CaptionLine | TranslationLine

/** Who a line is shown and spoken to: a member of the call, in their language. */
export interface Listener {
  id: string
  lang: string
}

/**
 * isFor tells whether a line in another member's words is for listener:
 * in the listener's language, and never the listener's own speech, which
 * a translation can come back in once the listener changes language.
 */
export function isFor(line: Pick<RoomMessage, 'speaker' | 'lang'>, listener: Listener): boolean {
  return line.speaker !== listener.id && line.lang === listener.lang
}

export const TRANSLATION_LEVELS = ['none', 'plain', 'prompted'] as const

export type TranslationLevel = (typeof TRANSLATION_LEVELS)[number]

function isTranslationLevel(value: unknown): value is TranslationLevel {
  return TRANSLATION_LEVELS.includes(value as TranslationLevel)
}

/**
 * What a member's translator does for the room at this moment. It is
 * announced with the member's settings and withdrawn the moment it
 * stops, so who is captioned, who translates and which translated
 * voices are alive are facts every member holds, not guesses.
 */
export interface Provides {
  /** This member's speech is being captioned. */
  captions: boolean
  /** How well this member translates what others say. */
  translates: TranslationLevel
  /** The languages this member's last sentence went out in as a voice published to the room. */
  voices: readonly string[]
  /** Those voices are made from this member's own recording, so listeners can say so. */
  ownVoice: boolean
}

export const PROVIDES_NOTHING: Provides = { captions: false, translates: 'none', voices: [], ownVoice: false }

export function sameProvides(a: Provides, b: Provides): boolean {
  return (
    a.captions === b.captions &&
    a.translates === b.translates &&
    a.ownVoice === b.ownVoice &&
    a.voices.length === b.voices.length &&
    a.voices.every((lang, i) => lang === b.voices[i])
  )
}

export interface LangAnnouncement extends LangPrefs, Provides {}

export const LOADING_PARTS = ['runtime', 'transcription', 'translation', 'voice'] as const

export type LoadingPart = (typeof LOADING_PARTS)[number]

export interface LoadingRetry {
  attempt: number
  attempts: number
  reason: string
}

export interface PartLoading {
  part: LoadingPart
  loaded: number
  total: number
  retry: LoadingRetry | null
}

export type Loading =
  | { state: 'loading'; parts: readonly PartLoading[] }
  | { state: 'failed'; reason: string; retry: () => void }

/** What a member sees about its own bridge, for spotting problems. */
export interface TranslatorStatus {
  state: 'claiming' | 'connecting' | 'live' | 'retrying' | 'failed'
  /** Why it is retrying or failed. */
  detail: string
  /** Everyone else announced this member's language: nothing to translate into. */
  sameLanguage: boolean
  /** Sentences the speech service could not translate and sent as said. */
  failedTranslations: number
  loading: Loading | null
  /** This member's recorded own voice: in use, or turned down as too short or silent, or in a language the service doesn't speak. */
  ownVoice: 'off' | 'ready' | 'rejected' | 'unknown-language'
  /** Translated voices skipped because they would have played too late. */
  droppedVoices: number
}

/** Where every translator starts: claiming, with nothing counted yet. */
export const CLAIMING: Readonly<TranslatorStatus> = {
  state: 'claiming',
  detail: '',
  sameLanguage: false,
  failedTranslations: 0,
  loading: null,
  ownVoice: 'off',
  droppedVoices: 0,
}

/** A member id, a segment id or a language code: a name, never prose. */
export const LABEL_MAX = 128

/** More languages than a call has members to speak them. */
export const VOICES_MAX = 64

/**
 * The longest text a line carries, in UTF-16 units. A tile shows three
 * lines of it and an utterance is cut after twelve seconds, so nothing
 * said comes near, and anything longer would only be work for the
 * translator and the voice.
 */
export const LINE_TEXT_MAX = 1000

export function isLabel(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && value.length <= LABEL_MAX
}

export function noLabel(field: string): Refused {
  return { refused: `its ${field} is not a name of 1 to ${LABEL_MAX} characters` }
}

function parseLine(fields: Record<string, unknown>): Omit<CaptionLine, 'k'> | Refused {
  const { speaker, segId, sourceLang, lang, text, final } = fields
  if (!isLabel(speaker)) return noLabel('speaker')
  if (!isLabel(segId)) return noLabel('segId')
  if (!isLabel(sourceLang)) return noLabel('sourceLang')
  if (!isLabel(lang)) return noLabel('lang')
  if (typeof text !== 'string') return { refused: 'its text is not a string' }
  if (text.length > LINE_TEXT_MAX) return { refused: `its text is longer than ${LINE_TEXT_MAX} characters` }
  if (typeof final !== 'boolean') return { refused: 'its final is not a boolean' }

  return { speaker, segId, sourceLang, lang, text, final }
}

/** parseCaption reads the fields of a caption, which only its speaker sends. */
export function parseCaption(fields: Record<string, unknown>, sender: string): CaptionLine | Refused {
  const line = parseLine(fields)
  if ('refused' in line) return line
  if (line.speaker !== sender) return { refused: 'it captions someone other than its sender' }

  return { k: 'caption', ...line }
}

/** What a line is judged against: the room it arrived in. */
export interface Room {
  inCall(member: string): boolean
  /**
   * Whether member is the room's translator into lang, or was while the
   * speaker's sentence segId was being translated.
   */
  translated(member: string, lang: string, speaker: string, segId: string): boolean
}

/**
 * parseRoomMessage reads what another member sealed for the room: every
 * field checked and nothing else kept, or the reason it is refused.
 * Everyone captions their own speech and a translation names its
 * translator, so a line claiming to come from anyone but its sender is
 * refused, and so is a translation of someone who is not in the call.
 * A speaker's words are put into another language by the speaker or by
 * the translator the room holds for that language, and by nobody else:
 * what is shown under a member's name is not for any member to write.
 */
export function parseRoomMessage(value: unknown, sender: string, room: Room): RoomMessage | Refused {
  if (typeof value !== 'object' || value === null) return { refused: 'it is not an object' }

  const fields = value as Record<string, unknown>
  if (fields.k === 'caption') return parseCaption(fields, sender)
  if (fields.k !== 'translation') return { refused: 'it is neither a caption nor a translation' }

  const line = parseLine(fields)
  if ('refused' in line) return line

  if (fields.by !== sender) return { refused: 'it names someone other than its sender as its translator' }
  if (!room.inCall(line.speaker)) return { refused: 'it translates someone who is not in the call' }
  if (sender !== line.speaker && !room.translated(sender, line.lang, line.speaker, line.segId)) {
    return { refused: 'its sender is not the translator into its language' }
  }
  return { k: 'translation', by: sender, ...line }
}

/** parseAnnouncement reads the language settings another member sealed for the room. */
export function parseAnnouncement(value: unknown): LangAnnouncement | Refused {
  if (typeof value !== 'object' || value === null) return { refused: 'it is not an object' }

  const { lang, voice, subtitles, voiceChoice, captions, translates, voices, ownVoice } = value as Record<string, unknown>
  if (!isLabel(lang)) return noLabel('lang')
  if (typeof voice !== 'boolean') return { refused: 'its voice is not a boolean' }
  if (typeof subtitles !== 'boolean') return { refused: 'its subtitles is not a boolean' }
  if (!isVoiceChoice(voiceChoice)) return { refused: 'its voiceChoice is not a voice this build knows' }
  if (typeof captions !== 'boolean') return { refused: 'its captions is not a boolean' }
  if (!isTranslationLevel(translates)) return { refused: 'its translates is not a level this build knows' }
  if (!Array.isArray(voices) || voices.length > VOICES_MAX || !voices.every(isLabel)) {
    return { refused: `its voices is not a list of at most ${VOICES_MAX} names` }
  }

  // Members on a build without own voice send none: theirs is never their own.
  if (ownVoice !== undefined && typeof ownVoice !== 'boolean') return { refused: 'its ownVoice is not a boolean' }

  return { lang, voice, subtitles, voiceChoice, captions, translates, voices, ownVoice: ownVoice === true }
}

/** The language a host sets for another member. */
export interface LanguageSet {
  lang: string
}

/** parseLanguageSet reads what a host sealed to set this member's language. */
export function parseLanguageSet(value: unknown): LanguageSet | Refused {
  if (typeof value !== 'object' || value === null) return { refused: 'it is not an object' }

  const { lang } = value as Record<string, unknown>
  if (!isLabel(lang)) return noLabel('lang')

  return { lang }
}
