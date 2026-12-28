# Live translation

Live translation runs on one of two runtimes. By default it runs inside
the conference server, at `/ws/speech` on the server's own address and
TLS: each speaking member's browser streams its own microphone there
while live translation is switched on, and for every finished
sentence it sends back subtitles in the speaker's language and every
listener's language, and a translated voice per listener language.

```
browser ──16 kHz audio──► voice detection ─► transcription ─► translation ─► voice
        ◄── subtitles, translated voice ──────────────────────────────────────┘
```

With `SPEECH_RUNTIME=browser` the same three engines run in every
member's own browser instead, on WebGPU, and no GPU server is needed at
all. See [In the browser](#in-the-browser).

- **No extra service.** Voice detection runs in the server itself: the
  Silero VAD model in pure Go
  ([go-silerovad](https://github.com/vithnilica/go-silerovad), MIT), so
  the binary still needs no cgo, Python or model download. Transcription,
  translation and the voice are HTTP engines you choose; they can stay on
  plain HTTP on the same machine or network, since only the server talks
  to them.
- **Nothing kept.** No audio or text is logged or written to disk: it
  lives in memory for as long as it takes to translate a sentence.
- **One stream per member.** See [Streams](#streams).
- **35 languages**, each translated with the form of address a business
  call uses. See [Languages](#languages).

## Set it up

Set the engines on the conference server, e.g. with Ollama on the Docker
host (`docker-compose.yml` maps `host.docker.internal` to it):

```bash
TRANSLATE_URL=http://host.docker.internal:11434 TRANSLATE_MODEL=… \
TRANSCRIBE_URL=… TRANSCRIBE_MODEL=… VOICE_URL=… VOICE_MODEL=… VOICE_NAME=… docker compose up -d
```

The app offers live translation only once all three engines are set up.
Until then the button and the language settings are not shown at all,
because what the server is missing is the operator's business: `/api/config`
names the variables that are still unset. The server logs, at start, every
engine that is not set up or that leaves the network, and whether interim
subtitles are on. Engine URLs are checked at start (http or https, with a
host) and only ever logged with any password hidden.

## Settings

The [`.env.example`](../.env.example) in the repository root lists them
with the rest of the server's settings. No engine has a vendor's model as
its default.

| Setting | Default | |
|---|---|---|
| `SPEECH_RUNTIME` | `server` | `server` runs the engines on this server, `browser` runs them in every member's browser |
| `SPEECH_MODEL_DIR`, `SPEECH_MODELS_FILE` | none | The writable cache of the models the browsers load, and the JSON that names them and lists their files; both are required in browser mode |
| `SPEECH_MODEL_CACHE_MAX` | `15GB` | How much of the model files the cache keeps (`kB`, `MB`, `GB`, `TB`, `KiB`, `MiB`, `GiB`, `TiB`, or bytes) |
| `TRANSCRIBE_URL`, `TRANSCRIBE_API_KEY`, `TRANSCRIBE_MODEL` | OpenAI, `OPENAI_API_KEY`, none | Transcription: an OpenAI-compatible `/audio/transcriptions` |
| `TRANSCRIBE_RESPONSE_FORMAT` | `json` | `verbose_json` drops what Whisper marks as non-speech (below) |
| `INTERIM_MS` | 600, or 0 for an external transcription engine | How often to subtitle a sentence still being spoken; 0 turns it off |
| `TRANSLATE_PROVIDER` | `ollama` | `ollama` (`/api/chat`) or `openai-compatible` (`/chat/completions`) |
| `TRANSLATE_URL`, `TRANSLATE_API_KEY`, `TRANSLATE_MODEL` | `http://localhost:11434` (Ollama) or OpenAI, `OPENAI_API_KEY` (OpenAI-compatible only), none | The translation engine |
| `VOICE_URL`, `VOICE_API_KEY`, `VOICE_MODEL` | OpenAI, `OPENAI_API_KEY`, none | The voice: an OpenAI-compatible `/audio/speech` that returns WAV |
| `VOICE_NAME` | none | The voice for languages without their own `voices` |
| `VOICE_CLONING` | `false` | `true` if the voice engine clones voices from a recording; speakers can then choose their own voice (below) |
| `VOICE_CONVERT_URL`, `VOICE_CONVERT_API_KEY`, `VOICE_CONVERT_MODEL` | none | A voice conversion engine (audio.cpp's `/tasks/run`) that turns the stock voice into the speaker's own; the other way to offer own voice (below). Not together with `VOICE_CLONING` |
| `OPENAI_API_KEY` | none | The key for every OpenAI-compatible engine without its own |
| `INTERNAL_DOMAINS` | none | Domains on your network, e.g. `corp.example.com`, so their engines don't count as external |
| `GLOSSARY` | none | Term translations the translator must use, e.g. `Kontainer = Kontainer` |
| `LANGUAGES_FILE` | built in | Your own language list (below) |
| `SPEECH_ENGINES` | `real` | `fake` swaps all three engines for stand-ins, for tests, in either runtime |

OpenAI-compatible means OpenAI itself, Azure OpenAI, Mistral, Groq or
OpenRouter, or a server of your own:

- **Transcription on your own machine:** whisper.cpp's `whisper-server`
  (C++), started with `--inference-path /v1/audio/transcriptions`.
- **Translation on your own machine:** any model Ollama serves. The
  service asks Ollama not to think before it answers, so a reasoning
  model doesn't delay the subtitles.
- **Voice on your own machine:** any server that speaks OpenAI's
  `/audio/speech` and can return `wav`. The sample rate comes from the
  WAV header, so there is nothing to set.

**Where data goes.** An engine counts as external, and the app says so,
unless its host is loopback, a private or link-local address, a bare host
name, a `.local`, `.internal` or `.lan` name, or under one of
`INTERNAL_DOMAINS`.

**Interim subtitles**, shown while someone is still talking, transcribe
the growing sentence every `INTERIM_MS`. Each is a call that resends the
whole sentence so far, so they are on when transcription runs on your
network and off when it goes to an external service, where every call is
billed.

**Invented sentences.** Whisper sometimes invents one ("Thank you for
watching.") for noise it mistakes for speech. With
`TRANSCRIBE_RESPONSE_FORMAT=verbose_json` the service drops every segment
Whisper itself marks as non-speech (no-speech probability above 0.6 and
average log-probability below −1, Whisper's own rule). whisper.cpp's
`whisper-server` and OpenAI's `whisper-1` support it; OpenAI's gpt-4o
transcription models accept only `json`, the default.

**Sentences** end after 400 ms of silence. Once someone has spoken for
3 s, voice detection cuts at a 160 ms pause, and at 12 s at the latest, so
a fast talker's speech is transcribed in pieces; a piece cut that way is
subtitled as it comes and held until its speaker has been silent for
400 ms (or the line reaches 160 characters), and only then translated and
spoken, whole. When the next piece carries on in lower case, the full stop
Whisper put before it is dropped. Voice detection, here and in the browser
runtime, hears a quiet microphone brought up to a normal level, so one
without automatic gain does not lose the start of what is said.

## Own voice

On the server runtime, with `VOICE_CLONING=true` or a conversion engine
(`VOICE_CONVERT_*`), a speaker can choose **My own voice** instead of the
female or male one; without either, and in the browser runtime, the app
doesn't offer the option. A listener hearing someone through a translated
voice sees "AI voice" on their tile, and "AI voice (cloned)" once that
speaker's own voice is in use (the speaker's browser announces it to the
room, sealed like the language settings), so nobody mistakes it for the
person speaking that language.

**Recorded by the speaker.** With My own voice chosen, the join screen
(and the settings during the call) offers **Record my voice**: the
speaker reads a short, meeting-like text in their speaking language (15 s,
with a question and a livelier sentence for intonation). Every language
the service ships has one, shown before recording so it can be read
through first; a language added in a languages file gets a prompt to talk
freely instead. On computers the recording skips the call's echo
cancellation, noise suppression and gain control, which flatten a voice;
on phones, where a second capture of the microphone can silence the call's,
it uses the call's microphone as it is. When live translation starts, their browser sends the recording
to the speech service, which transcribes it and uses it from their first
sentence. Without a recording, or with one under 6 s or without speech,
they are heard in the female voice and asked to record. The voice is
never cloned from what they say in the call, only from a recording they
made on purpose; it is the speaker's own action that turns it on.

**The speaker allows the server.** Making the voice happens on this
meeting's server and its speech engines, so the recording leaves the
end-to-end encryption the call itself has. It goes to the transcription
engine, and to the voice engine (cloning) or the conversion engine, never
to the translation engine. Recording therefore stays off until the speaker
switches on **Make my voice on this meeting's server**, which says exactly
that. When one of those engines is outside this network (see
`INTERNAL_DOMAINS`), the switch reads **Make my voice with an outside
service** instead, and the text under it says that how long that service
keeps the recording is up to it; the server itself forgets the recording
when the speaker leaves the call or deletes it.
The choice is the speaker's, per device; the host can't make it for
them, and listeners are never asked to record. Switching it off later
stops the recording being sent (and makes the service forget it), and
the speaker is heard in the female voice again.

**Where the voice is, and when it's gone.** It comes only from the
speaker's own microphone.

- *Their browser:* in memory while the page is open; cleared when they
  leave the call or delete it. Only if they switch on **Remember my voice
  on this device** is it also kept in this browser's IndexedDB, for later
  calls, until they delete it or switch that off. Every page load deletes
  any stored copy while that switch is off.
- *The speech service:* in memory for that member's stream only. It is
  dropped when the stream ends, and at once when the speaker deletes it
  or picks a stock voice (the browser sends `forget-voice`). Never logged
  or written to disk.
- *The voice or conversion engine:* gets it inline with each request and
  stores nothing on disk. A cloning engine does keep prepared voices in
  memory, so that it doesn't prepare a voice again for every sentence
  (measured on an M1 Max: 2.2 s per sentence with the cache, 6.5 s
  without). Chatterbox up to audio.cpp 0.9.5 rebuilds its model for each
  language and empties this cache when it does, so in a room whose
  listeners use more than one language every switch prepares the voice
  again: 3–5 s per sentence, with spikes of 13–19 s, measured on an RTX
  3060 Ti, whatever the number of slots. From 0.9.6 it
  rebuilds only between English and the other languages, which share one
  model, and keeps the prepared voices; on an M1 Max a switch between
  German, Danish and Swedish then took 2.5 s instead of 4.6 s with enough
  slots. VoxCPM2 and conversion keep their prepared voices across
  languages. Recommended:
  - `conditionals_cache_slots` (Chatterbox) or `prompt_cache_slots`
    (VoxCPM2) in the model's `session_options`, set to about the number
    of speakers using their own voice at the same time, times the
    languages other than English they are heard in for Chatterbox
    (default 1: two would keep evicting each other);
  - `--idle-unload-ms 600000`, so after 10 minutes without a request the
    models, and the prepared voices with them, leave memory;
  - `log_request_body` off, so request bodies aren't logged.

  Set the slots to 0 if no voice may outlive its request at all, at about
  three times the time per sentence.

**Two ways to make it.** Operators pick one:

- *Cloning* (`VOICE_CLONING=true`): the voice engine speaks the
  translation in the speaker's voice directly. The voice engine must
  accept audio.cpp's request fields:

```json
{
  "model": "…", "input": "Guten Morgen …", "response_format": "wav",
  "voice_ref": { "type": "base64", "data": "<WAV, 16 kHz mono>" },
  "reference_text": "what the recording says",
  "language": "de"
}
```

[audio.cpp](https://github.com/0xShug0/audio.cpp)'s `audiocpp_server`
(C++, Apache-2.0) serves voice-cloning models such as VoxCPM2 (Apache-2.0)
and Chatterbox Multilingual (MIT), both covering, among others, Danish,
German, English and Swedish. Cloning is heavier than a stock voice: it
needs a GPU to keep up with a live call. On an RTX 3060 Ti, VoxCPM2 took
0.4–0.5 s for a short sentence and 1.6–1.7 s for a long one, Chatterbox
1.0–1.3 s and 2.1–3.0 s, and Chatterbox more whenever the language
changes (above), so for rooms with several languages VoxCPM2 or
conversion fit a live call better.

- Chatterbox needs `language`, also for a stock voice: a German sentence
  without it comes back garbled or with wrong words. With
  `VOICE_CLONING` set, the service sends it with every voice request.
- Chatterbox has no built-in voices: the stock voice names (each
  language's `voices` in the language list, or `VOICE_NAME`) must be
  voices in audio.cpp's `voice_dir`, a `<name>.wav` each plus a
  `prompt_text` file with one `<name>|<what it says>` line per voice.
- Chatterbox prepares a voice with an encoder on the CPU that forks
  OpenMP threads for every frame: run `audiocpp_server` with
  `OMP_NUM_THREADS=4`. On a busy host, preparing a voice took 25–80 s
  without it and 0.9 s with it.
- VoxCPM2 refuses a recording over 15 s with its default
  `audiovae_encoder_sample_capacity`; the service keeps at most 14 s of
  each recording, so the default is enough.

- *Conversion* (`VOICE_CONVERT_URL`, `VOICE_CONVERT_MODEL`): the stock
  voice speaks the translation as usual, and a voice conversion model
  then makes it sound like the speaker. The stock voice can be any
  engine, the conversion doesn't depend on the language, and it is much
  lighter: on an M1 Max, Chatterbox's conversion with 3 flow steps took
  about 0.9 s per sentence, against about 6 s for cloning the same
  sentence, and listeners couldn't tell the two apart; on an RTX 3060 Ti
  it took 0.34–0.40 s for a short sentence and 0.58–0.63 s for a long
  one. The converted voice is brought to the loudness of the stock voice
  it was made from, since the recording skips the call's gain control.
  The service sends:

```json
{
  "model": "…",
  "request": {
    "audio_base64": "<the stock voice, WAV>",
    "voice_ref": { "type": "base64", "data": "<the recording, WAV 16 kHz mono>" }
  }
}
```

  to `/tasks/run` and reads the converted WAV from `audio` (base64) in the
  reply. Set the model's speed in the engine, e.g. audio.cpp's
  `"default_request_options": {"num_inference_steps": "3"}` for
  `chatterbox` with `"task": "vc"`. This needs audio.cpp 0.9.6 or
  later: it takes `voice_ref` inline as
  above, computes each speaker's voice correctly and not only the first
  one a server prepares (0.9.5 and earlier reuse stale memory in the
  speaker encoder after the first voice), and keeps a cache of prepared voices
  (`vc_reference_cache_slots` in the model's `session_options`, default
  1; set it to about the number of speakers using their own voice at the
  same time; 0 turns it off). A cached voice is prepared once instead of
  for every sentence, which saved 0.2–0.3 s per sentence on an M1 Max and
  brought a conversion to about 0.7–1.2 s. Like the cloning cache, it lives
  only in memory and goes with `--idle-unload-ms`. If a conversion fails,
  the listener hears the stock voice already made for it. As soon as a
  recording is accepted, the service has the conversion engine load its
  model and prepare that voice (with half a second of silence), so the
  speaker's first sentence doesn't wait for either.

**Voices only where someone listens.** Each speaker's browser tells the
service which languages someone wants a translated voice in; others get
subtitles only, so no voice is synthesized for nobody. A voice queued more
than 10 s behind is skipped (its subtitle still shows), so a voice engine
that can't keep up doesn't build an ever growing delay. A recorder counts
as listening in their language, since the recording mixes the voices in.

## In the browser

Set `SPEECH_RUNTIME=browser` and every member's browser runs the engines
itself, on WebGPU and WebAssembly, so no GPU server is needed. The server
no longer uses `TRANSCRIBE_*`, `TRANSLATE_*` or `VOICE_*`, and nothing
leaves the member's machine.

The operator gives two settings: `SPEECH_MODEL_DIR`, the directory the
server caches the model files in, and `SPEECH_MODELS_FILE`, a JSON file
naming the exports and the voice for each language, with a manifest of
their files under `files` (left out below):

```json
{
  "asr": {
    "model": "onnx-community/whisper-large-v3-turbo", "dtype": "q4f16",
    "languages": { "sv": "onnx-community/kb-whisper-small-ONNX" },
    "fallback": {
      "model": "onnx-community/whisper-base", "dtype": "q4",
      "languages": {
        "en": "onnx-community/moonshine-base-ONNX",
        "de": "istupakov/parakeet-tdt-0.6b-v3-onnx"
      }
    }
  },
  "mt": {
    "kind": "seq2seq", "model": "Xenova/m2m100_418M", "dtype": "q8",
    "pairs": { "en-de": { "model": "Xenova/opus-mt-en-de", "dtype": "q4f16" } },
    "builtin": false
  },
  "tts": { "en": "en_US-joe-medium", "de": "de_DE-thorsten-medium" }
}
```

- **Transcription** (`asr`) is a Whisper model such as
  whisper-large-v3-turbo through transformers.js. `asr.languages` names a
  model a language loads instead of the default one, which is how a room
  with a Danish fine-tune gets one without moving every other language off
  the shared model. `asr.fallback` is the model a browser steps down to
  when it cannot keep up, and the one it runs on the CPU, with its own
  `languages`. A language's own model is loaded in the export of the rest
  where it has it, and in whichever it has otherwise.
- **Transcription without a GPU** is why most languages have a fallback of
  their own: whisper-base gets nearly every second word of read Swedish
  wrong. The fetch script gives English Moonshine, Swedish and Norwegian
  the Whisper of their national libraries, and the 23 other languages it
  knows NVIDIA's Parakeet TDT 0.6B v3 (CC BY 4.0, 660 MB). Moonshine and
  Parakeet cost what was said lasts, where Whisper always costs 30 seconds.
  Parakeet runs on the CPU only, and hears by itself which of its languages
  is spoken. The languages left (Albanian, Belarusian, Bosnian, Catalan,
  Icelandic, Luxembourgish, Macedonian, Serbian and Turkish) keep
  whisper-base.
- **Translation** (`mt`) is a translator (`"kind": "translator"`), a
  language model trained only to translate and prompted with nothing but
  the two languages, such as TranslateGemma; an encoder-decoder model
  (`"kind": "seq2seq"`) such as m2m100; or a general language model
  (`"kind": "llm"`) such as Qwen2.5. Only a general language model follows the translation prompt the
  server runtime uses: the form of address of each language, `GLOSSARY`,
  and the sentences before the one it translates. `mt.pairs` gives a
  language pair, source-target, a smaller model of its own (OPUS-MT), and
  `mt.builtin` lets a browser with a built-in translator (Chrome's
  `Translator`) translate first. A pair with no model of its own whose
  two legs through English are both in `mt.pairs`, such as de-da with
  de-en and en-da, is translated through English with those two models
  wherever the shared model that runs would be an encoder-decoder model:
  an encoder-decoder `mt.model`, or `mt.fallback` on a browser that cannot
  run the translator or language model. A translator or language model
  that runs translates such a pair itself. A browser whose GPU might run
  it loads it first to find out; one without a GPU it can use knows it
  will not without loading anything. With pairs, a
  translator or encoder-decoder `mt.model` is only downloaded by a member
  who needs a pair the pairs do not cover. An encoder-decoder model
  translates a line one sentence at a time, because it was trained on
  single sentences and drops others from a longer text.
  The pairs and the built-in translator follow no prompt, so a room that
  needs the glossary or the form of address leaves both out. `mt.fallback`
  names the encoder-decoder model a browser translates with when it cannot
  run the translator or language model on any GPU export, so every member
  translates as well as their machine allows; the fetch script gives both
  m2m100 unless `--mt-fallback` says otherwise.
- **The voice** (`tts`) is a Piper voice per language: the one voice that
  language is spoken in, so the choice between a male and a female voice
  is the operator's, not the speaker's. A language without a voice gets
  subtitles and no voice, and the other engines carry on.

The directory holds each model in the layout transformers.js loads it
from, `<model dir>/<owner>/<model>/config.json` with the export's ONNX
files in `onnx/` beside it, and each voice as `<model dir>/piper/<voice>.onnx`
with `<model dir>/piper/<voice>.onnx.json` beside it. A model a browser
without a usable GPU runs also needs its 8-bit export (`q8`, the
`_quantized` files): every encoder-decoder translation model, the
transcription fallback, and the transcription model itself when there is
no fallback. No single file may be larger than a browser can load, 2 GiB;
a large model splits its weights into `_data`, `_data_1` and onwards.
The server checks at start that the manifest lists every file the
choices need, names the one that is missing or too large, and tells the
browsers what each listed export weighs.

The manifest gives each file the path it is served at, its repository,
the commit to fetch it at, its size and, where the Hub gives one, its
SHA-256 (or a Piper voice's MD5). The model directory is a cache of those
files, not a copy of all of them: the first time a browser asks for a
file, the server fetches it from `huggingface.co` at that commit,
streams it to the browser while it writes it to a temporary file, and
keeps it only once its size and digest match the manifest, so a file that
broke off is never served. Browsers that ask for the same file meanwhile
share that one download. A participant's browser only ever talks to this
server, so no participant's address reaches Hugging Face. A path the
manifest does not list is a 404; the server is no open proxy. A download
that fails, stalls for 30 seconds or cannot connect within 10 seconds
fails the browser's request, which reports it, and nothing is kept; a
rate-limited Hub is waited for as long as its `Retry-After` asks, at
most 330 seconds, four attempts in all.

`SPEECH_MODEL_CACHE_MAX` (15 GB by default) bounds the files the cache
keeps: when a new one does not fit, the one used longest ago that no
browser is reading is deleted. A limit smaller than the largest file in
the manifest stops the server at start, as does a model directory it
cannot write. At start the server takes over the files already in the
directory, so a directory filled by an earlier version is not fetched
again: a file of the size the manifest gives is kept, one of another size
is deleted, and anything the manifest does not list, `models.json`
among it, is left alone and never evicted.

A browser uses the GPU whenever it can. It tries each model on the GPU in
the export `models.json` names, then in every other export of the ladder
in `web/src/lib/speech/runtime.ts` that the manifest lists, skipping those that
need 16-bit floats on a GPU without `shader-f16`. The 8-bit export is the
CPU's and never runs on the GPU, and m2m100 only runs in it: at
half precision on a GPU it answers in repetition loops or not at all, and
its 4-bit exports drop parts of most sentences. An export counts as
working only once it has run a real inference, and each one that fails is
shown to the member. A translation model's first inference must also give
a real answer: one that is empty, repeats itself or runs into its token
limit, a small one for the short warm-up sentence, is refused like an
export that failed. Transcription walks the ladder for its larger model
and then its smaller one, still on the GPU. The CPU is the last rung, and
a failed download never moves down the ladder, because another export
would fail the same way. A GPU can also hang without failing, as forced
WebGPU does in Firefox on Linux, and a hung worker cannot rescue itself.
So the page watches each GPU attempt and times its longest stretch
without activity. A model the GPU has not run before gets 60 seconds of
quiet; one it has gets four times its longest earlier stretch, at least
10 seconds. A worker that runs past its budget
is terminated and a new one starts on the CPU. A worker whose GPU refused
every export also starts over on the CPU in a new worker, because a
failed WebGPU run can leave the runtime unable to run even the CPU
export, as WebGPU in Firefox on Linux does. The browser remembers either
in local storage, so later visits start on the CPU at once until the
browser version or the model setup changes.

The models are large: whisper-large-v3-turbo at q4f16 is about 570 MB,
Parakeet about 660 MB,
TranslateGemma 4B at q4f16 about 2.7 GB (3.1 GB at q4),
m2m100_418M at q8 about 630 MB, Qwen2.5-1.5B-Instruct at q4f16 about 1.2 GB, a
pair about 150 MB, and a Piper medium voice about 60 MB per language. A
browser downloads what it uses once and caches it from then on.

`node web/scripts/fetch-speech-models.mjs` sets that directory up without
the operator looking up a file name: it reads each model's file list from
the Hugging Face API, lists the exports a browser loads, picks a Piper
voice for every language it is given, and writes `models.json`, with the
manifest, for `SPEECH_MODELS_FILE`. It downloads no model; files already
in the directory stay and are used. Mount the directory into the
container writable, since the server caches the files in it (the image
runs as uid 65532, so `chown -R 65532` the host directory), and point
both settings at it.

```sh
node web/scripts/fetch-speech-models.mjs /srv/speech-models --languages=en,de,da
# every language the server speaks (LANGUAGES_FILE, or the built-in list)
node web/scripts/fetch-speech-models.mjs /srv/speech-models --languages=all
# every language, pair models only between English, German and Danish,
# and Chrome's translator first
node web/scripts/fetch-speech-models.mjs /srv/speech-models --languages=all --pair-languages=en,de,da --builtin
# a language model, for the glossary and the form of address
node web/scripts/fetch-speech-models.mjs /srv/speech-models --languages=en,de,da --mt-kind=llm
```

`--asr`, `--asr-dtype`, `--asr-fallback` (or `none`), `--asr-fallback-dtype`,
`--mt`, `--mt-dtype` and `--pair-dtype` choose other models and exports.
The default models are pinned to a commit, so each run lists the same
bytes. The models single languages have for transcription come with the
default models only: one named with `--asr` or `--asr-fallback` transcribes
every language itself. A model the script does not pin, such as a pair, is listed at the
commit its repository is on, which the script names, and the server
fetches it at that commit until the script is run again.

OPUS-MT pairs are the default: a pair model in both directions between
each two of `--languages`. `--pair-languages` narrows them to a subset, or
`none` turns them off, while transcription, the voices and the
multilingual model still cover every language in `--languages`. The
multilingual model is TranslateGemma 4B, which translates between any two
of the 35 languages directly, with m2m100 as its fallback; on an RTX 3060
Ti without `shader-f16` its q4 export translated a sentence in about
0.9 s, where m2m100 at q4 dropped clauses. A language model only runs on
the GPU, so a browser without one translates the pairs and m2m100 on the
CPU. Every model also comes with whichever exports of the GPU ladder its
repository has and a browser can hold (4 GiB in all), which is most of
the manifest; with every language and pairs between ten of them it lists
about 52 GB, of which the cache only holds what browsers ask for. A pair is the transformers.js export of
Helsinki-NLP's OPUS-MT model, `Xenova/opus-mt-<source>-<target>` or
else `onnx-community/opus-mt-<source>-<target>`. A pair with neither, or
whose repository lacks the `--pair-dtype` or 8-bit export, is left out of
`models.json` and named on stderr with the route it takes instead: the
multilingual model, or English in between, with both of its legs from
`models.json`, where the encoder-decoder model would translate it. That
needs `en` among `--pair-languages`, and the script warns when it is
left out.

Voices are chosen by quality first, medium before high, low and x_low,
and a voice with one speaker before one with several. A voice with
several speakers speaks with the member's choice where they are named
female and male, and with its first one otherwise, as Estonian's and
Serbian's do. Piper has no voice for Belarusian, Bosnian, Croatian,
Macedonian or Maltese, so those get subtitles only; the script says so
and carries on.

A pair with no model of its own is translated by the multilingual model,
or through English where both legs have one and the multilingual model
that runs is an encoder-decoder model such as m2m100.
Portuguese, Catalan and Romanian reach English through the shared
`Xenova/opus-mt-ROMANCE-en`. The group models that need a target-language
token, such as `gem-gem` and `en-ROMANCE`, are not used: through
transformers.js the token ends up in the translation.

Between English, German and Danish, OPUS-MT has a pair model for every
direction but German to Danish, which TranslateGemma translates, or
English in between where m2m100 would:

| Pair | Model |
|---|---|
| en-de | `Xenova/opus-mt-en-de` |
| de-en | `Xenova/opus-mt-de-en` |
| en-da | `Xenova/opus-mt-en-da` |
| da-en | `Xenova/opus-mt-da-en` |
| da-de | `Xenova/opus-mt-da-de` |
| de-da | none: the multilingual model, or `Xenova/opus-mt-de-en` then `Xenova/opus-mt-en-da` instead of m2m100 |

Every model and voice file is served from the server's own origin under
`/speech/`, with immutable caching, so nothing comes from a model hub or
CDN at call time. `SPEECH_ENGINES=fake` gives stand-in engines with no
files at all, which the browser tests use.

What moves between browsers is the text of what each member said, sealed
with the room's chat key, exactly as the server runtime's subtitles are.
A room of ten languages therefore costs the speaker nothing extra, and
the translated voice never travels: each listener speaks it on their own
machine.

- **Interim subtitles.** The speaker's browser transcribes a sentence
  again every 600 ms while it is still being said, and shares each
  version; the final one replaces it. A pause that cuts a sentence short
  does not end it: the fragment is shown and held until the sentence
  ends with its full stop, question or exclamation mark, or until 1.5 s
  pass with nothing more said, so it is translated whole. Whisper closes
  every fragment it hears with a full stop, so a sentence cut at a short
  pause (160 ms, once it has run 3 s) is held whatever its punctuation,
  until its speaker has been silent for 400 ms; the next fragment joins
  it, and when that one carries on in lower case the full stop Whisper
  put before it is dropped.
- **The languages are shared out.** Each browser says how well it can
  translate: with the language model, with an encoder-decoder model, or
  not at all. The room's languages are handed out one at a time, in the
  same order in every browser, each to the member at the best level
  there is who has the fewest languages so far - a member who speaks it
  before one who does not, then the lowest member id. That member
  translates every sentence into it and shares the translation, sealed
  like everything else. So two members with good GPUs split a room of
  six languages between them, one member with the language model serves
  a room of phones on its own, and a listener whose browser cannot
  translate at all still gets every sentence; a member with the language
  model is never passed over for one without it. A translation of what
  a member said is taken from that member or from the translator the
  room holds for its language, and from nobody else: what is shown under
  a member's name is not for any member to write. A caption another
  member translated says so, "Translated by" and their name. While an
  announcement is on its way the browsers can briefly disagree on who
  the translator is, so a translation is also taken from a member who
  was the translator at some time since its sentence was first heard. A
  browser that has had a sentence, interim or final, for 5 s without any
  translation of it takes that sentence over and translates every
  version of it itself as well as it can, and one that cannot shows it
  as it was said; a translator that goes quiet before a sentence's final
  version is covered the same way, and one that stops translating, is
  replaced or leaves is not waited for at all. A sentence held for its
  full stop is also let go once it reaches 160 characters, so someone
  who never pauses still gets their sentences finished, translated and
  spoken.
- **What a member provides is announced.** With its language, each
  browser tells the room whether its speech is captioned right now, how
  well it translates, and which languages its speech is published in as
  a voice, and takes each of these back the moment it stops. A listener
  hears a translated voice in place of a speaker's own only while the
  speaker stands behind it that way, so a transcription that breaks, a
  speech connection that drops or a sentence that gets a caption and no
  voice leaves the speaker's own voice to be heard, from the moment it
  is known until a sentence is spoken again.
- **Keeping up.** A browser loads its models when live translation
  starts, not when the first sentence arrives, asks for persistent
  storage, refuses with the size when the models will not fit, and shows
  the download as it goes. Transcription that falls behind, three
  sentences in a row taking longer than they lasted, steps down to
  `asr.fallback` once and says so; a browser without a usable GPU runs
  the fallback on the CPU from the start, so only a server without a
  fallback needs its members to have WebGPU. Whisper's invented
  sentences ("Thank you for watching", subtitle credits, a line repeated
  over and over) are dropped before anyone sees them.
- **The voice** speaks a long translation a clause at a time, starting
  on the first while the rest is still being made. A browser's echo
  cancellation does not count a voice the page makes itself as its own
  output, so the microphone picks it up: a sentence a member's browser
  transcribes while it plays a voice, or within 1.5 s after, is dropped
  when most of its words are the voice's words in the same order. An echo
  can be too garbled for that, so the sound is compared as well: what the
  microphone heard is dropped before it is transcribed when all of it rises
  and falls with the voice that played and none of it is louder than the
  voice explains. The first
  words of a sentence are too few to tell by, so what is said while a voice
  plays gets no interim subtitles, only its final one. So a
  translated voice is never taken for its listener's speech and
  translated back to the member who said it.

The web UI carries the pieces every install needs rather than asking for
them: ONNX Runtime's WebAssembly builds, the Silero voice detection
model, and Piper's phonemizer, which together add about 65 MB to the
server binary. `just speech-files` fills `web/public` with them at build
time.

`just e2e-speech` checks the voice detection model in a real browser
against a recording, and `just e2e-translate-browser` runs the whole
pipeline in three browsers on the stand-in engines. `just
e2e-speech-engines <model dir>` runs the built workers on the real
models in a model directory: it transcribes the fixtures, translates
through a pair and the multilingual model, and speaks with every voice.
`just e2e-speech-fidelity <model dir>` measures how well they do it:
the recordings in `fixtures/` go through voice detection,
transcription and the sentence assembly a meeting uses, and every
sentence is translated with the sentences before it. It prints how long
transcription took for each second spoken, which has to stay under one
for a browser to keep up. Three are
synthetic meeting talk; three are people reading six sentences each in
English, German and Swedish, taken from Google's FLEURS (CC BY 4.0),
whose reference translations are FLoRes's human translations of the
same sentences. The subtitles must
come within a 10% word error rate of the text the recordings speak, and
every translated sentence within reach of a reference translation
(chrF 40, 50 over a whole recording), both kept in
`fixtures/speech-oracle.json` with where each recording comes from; a
translation that drifts into nonsense after a sentence or two fails on
the sentence where it does. `npm test` checks the oracle and the
scoring without the models: every recording's format, every reference
lined up with its sentence, and that a translation drifting into
nonsense fails.

## Streams

The server hands each member a token over the call's signaling
connection while live translation is on, signed with a key it makes
fresh at every start; it admits that member of that room for an hour.
A stream carries only that
member's speech: audio for any other speaker ends the stream with a
policy-violation status. A member has one stream at a time: a new
connection replaces the old one, which is closed the same way, so a lost
connection's replacement takes over at once and a leaked token cannot
open more streams, each spending on paid engines.

A stream translates into the languages its `hello` names, and into
nothing before it. A sentence that cannot be translated into a language,
or cannot be spoken in it, is still captioned, with a notice that names
the language, so the browser can tell its listeners that the sentence
has no voice there. If the browser goes away, the stream ends at once,
and any sentence still being translated for it is dropped. A browser
whose stream is turned away, or drops within half a minute of opening,
three times in a row gives up and tells its member; every attempt has
ten seconds to be given its token and ten to open.

A translation of 80 characters or more is voiced in pieces, split where
a speaker would pause (punctuation followed by a space, at least 30
characters a piece): the pieces are asked for in order and sent in order,
so listeners hear the start of a long sentence while the rest is still
being made. A speaker has at most four voice requests out at once, over
all their listeners' languages, so a few speakers with long sentences
can't flood the voice engine. With OpenAI's voice and a local conversion on an M1 Max the
first sound came 0.3–1.3 s sooner for a two-sentence translation. A
piece that is slow to come leaves a pause in the middle rather than
before the sentence.

With `SPEECH_RUNTIME=browser` there are no tokens and no streams: the
server never sees a member's speech to translate.

## Languages

35 languages are included: English and the national languages of Europe
that Whisper transcribes (Irish is not among them). The list is
[`internal/speech/service/languages.json`](../internal/speech/service/languages.json),
built into the binary; the conference app takes its language list from
the server. Each entry has a Whisper language code and, where the
language has a formal and an informal "you", the form of address the
translation uses (formal for most; "du" in the Scandinavian languages
and "sinä" in Finnish, as is usual at work there).

To change the list, or to give each language its own voices, point
`LANGUAGES_FILE` at a file of the same shape. `voices` maps the speaker's
voice choice to the voice engine's voice name:

```json
[
  { "code": "en", "name": "English", "whisper": "en", "voices": { "female": "nova", "male": "onyx" } },
  { "code": "de", "name": "German", "whisper": "de", "address": "Always address people formally with \"Sie\", never \"du\"" }
]
```

A language without `voices` uses `VOICE_NAME`.

## Tests

`go test ./internal/speech/...` covers:

- the settings, the status the app shows, and the tokens that admit a member;
- voice detection on the fixtures, and WAV files including streamed ones;
- the engines' requests against a stand-in API, the non-speech filter,
  and passwords kept out of errors;
- a session's edge cases: a speaker switching language, `end`, a failed
  translation (the listener gets the original and a notice), a failed
  voice (a caption and a notice), an interim
  for a sentence that has ended, a full queue holding back audio;
- whole streams: a German and an English member at once through the real
  voice detection and protocol with stand-in engines (`SPEECH_ENGINES=fake`:
  numbered transcripts, `[lang] …` translations, a tone for a voice),
  which the browser tests use too, a foreign speaker, and a member's
  second connection, refused tokens and origins, and shutdown.

With real engines:

```bash
TRANSCRIBE_MODEL=… TRANSLATE_MODEL=… VOICE_MODEL=… VOICE_NAME=… just speech-test
```

`speech-test` (`cmd/speechcheck`) runs the speech service on those
engines, streams `fixtures/german.wav` and `fixtures/english.wav` through
it in real time as two members at once, each on its own connection, and
checks that each comes back as subtitles and voice in the other language.
