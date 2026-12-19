package service

import (
	"context"
	"errors"
	"fmt"
	"log"
	"math"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"github.com/stubbe/conference/internal/speech/vad"
	"github.com/stubbe/conference/internal/speech/wav"
	"github.com/stubbe/conference/internal/speech/wire"
)

const (
	minUtterance = vad.Rate / 4
	queuedFinals = 8
	contextKept  = 5

	// A speaker's own voice is cloned from a sample they recorded: at
	// least 6 s, at most 14 s is kept. VoxCPM2 refuses a reference over
	// 15 s with its default encoder capacity, and the browser records
	// 15 s; the transcript is made from what is kept, so it still matches.
	ownVoiceMax      = 14 * vad.Rate
	ownVoicePrepared = 6 * vad.Rate

	// A speaker has at most this many voice requests out at once, over
	// all their target languages and the pieces of a long translation,
	// so a few speakers can't flood the voice engine with the backlog
	// that the browser's lag skip would then hide.
	voicesAtOnce = 4
)

type voiceFrame struct {
	header wire.VoiceHeader
	pcm    []byte
}

type sender func(message any) error

type final struct {
	event vad.Event
	lang  language
	voice voiceChoice
	// own is the speaker's recorded voice, when they chose it (see ownVoice).
	own *reference
}

type speaker struct {
	id             string
	lang           language
	voice          voiceChoice
	utterances     *vad.Utterances
	queued         atomic.Int64
	finals         chan final
	lines          lines
	interimBusy    atomic.Bool
	interimSamples int
	context        []string
	// incoming collects a voice sample the speaker recorded while it
	// arrives (read loop only); prepared is that sample once it is ready.
	incoming []int16
	prepared atomic.Pointer[reference]
	// sample counts the samples begun and forgotten, so a sample still
	// being prepared when it is forgotten or replaced is never kept;
	// keeping guards it together with prepared.
	keeping sync.Mutex
	sample  uint64
}

// beginSample starts preparing a new sample, which supersedes any still
// being prepared; it returns the generation keepSample must be given.
func (s *speaker) beginSample() uint64 {
	s.keeping.Lock()
	defer s.keeping.Unlock()

	s.sample++

	return s.sample
}

// keepSample makes prepared the speaker's own voice, unless the sample
// was forgotten or replaced since it began.
func (s *speaker) keepSample(generation uint64, prepared *reference) bool {
	s.keeping.Lock()
	defer s.keeping.Unlock()

	if generation != s.sample {
		return false
	}

	s.prepared.Store(prepared)

	return true
}

// stillKept reports whether the sample of this generation is still the
// speaker's own voice.
func (s *speaker) stillKept(generation uint64) bool {
	s.keeping.Lock()
	defer s.keeping.Unlock()

	return generation == s.sample
}

// forgetSample drops the own voice and any sample still being prepared.
func (s *speaker) forgetSample() {
	s.keeping.Lock()
	defer s.keeping.Unlock()

	s.sample++
	s.prepared.Store(nil)
}

// voiceTargets are the languages someone wants a translated voice in;
// all means every target, for a page from before voice targets.
type voiceTargets struct {
	all   bool
	codes []string
}

func (s *speaker) segID(seg int64) string {
	return fmt.Sprintf("%s-%d", s.id, seg)
}

type session struct {
	settings Settings
	engines  speechEngines
	send     sender
	tasks    sync.WaitGroup
	targets  atomic.Pointer[[]language]
	voices   atomic.Pointer[voiceTargets]
	speaker  *speaker
	pending  atomic.Int64
	// voicing holds a slot for every voice request out (voicesAtOnce).
	voicing chan struct{}
}

var errForeignSpeaker = errors.New("speaker is not the member the token was minted for")

func newSession(ctx context.Context, settings Settings, engines speechEngines, member string, send sender) (*session, error) {
	utterances, err := vad.New()
	if err != nil {
		return nil, fmt.Errorf("speaker %s: %w", member, err)
	}

	created := &session{
		settings: settings,
		engines:  engines,
		send:     send,
		tasks:    sync.WaitGroup{},
		targets:  atomic.Pointer[[]language]{},
		voices:   atomic.Pointer[voiceTargets]{},
		speaker: &speaker{
			id:             member,
			lang:           language{Code: "", Name: "", Whisper: "", Address: "", Voices: nil},
			voice:          defaultVoice,
			utterances:     utterances,
			queued:         atomic.Int64{},
			finals:         make(chan final, queuedFinals),
			lines:          lines{mu: sync.Mutex{}, held: "", seq: 0},
			interimBusy:    atomic.Bool{},
			interimSamples: 0,
			context:        nil,
			incoming:       nil,
			prepared:       atomic.Pointer[reference]{},
			keeping:        sync.Mutex{},
			sample:         0,
		},
		pending: atomic.Int64{},
		voicing: make(chan struct{}, voicesAtOnce),
	}
	created.targets.Store(&[]language{})
	created.voices.Store(&voiceTargets{all: true, codes: nil})
	created.tasks.Go(func() { created.work(ctx, created.speaker) })

	return created, nil
}

func (s *session) setTargets(codes []string) []string {
	targets := make([]language, 0, len(codes))
	accepted := make([]string, 0, len(codes))

	for _, code := range codes {
		lang, ok := s.settings.languages.get(code)
		if !ok || slices.Contains(accepted, code) {
			continue
		}

		targets = append(targets, lang)
		accepted = append(accepted, code)
	}

	s.targets.Store(&targets)

	return accepted
}

// voiceOnly narrows the translated voices to these languages, possibly
// none.
func (s *session) voiceOnly(codes []string) {
	s.voices.Store(&voiceTargets{all: false, codes: slices.Clone(codes)})
}

// voiceEveryTarget gives every target a translated voice, for a page from
// before voice targets, which doesn't say.
func (s *session) voiceEveryTarget() {
	s.voices.Store(&voiceTargets{all: true, codes: nil})
}

func (s *session) wantsVoice(code string) bool {
	targets := s.voices.Load()

	return targets.all || slices.Contains(targets.codes, code)
}

func (s *session) audio(ctx context.Context, header wire.AudioHeader, pcm []int16) error {
	current := s.speaker
	if header.Speaker != current.id {
		return fmt.Errorf("%w: %q", errForeignSpeaker, header.Speaker)
	}

	lang, ok := s.settings.languages.get(header.Lang)
	if !ok {
		return nil
	}

	if current.lang.Code != "" && current.lang.Code != lang.Code {
		err := s.stop(ctx, current)
		if err != nil {
			return err
		}
	}

	current.lang = lang
	current.voice = parseVoiceChoice(header.Voice)

	events, err := current.utterances.Push(pcm)
	if err != nil {
		return fmt.Errorf("speaker %s: %w", current.id, err)
	}

	for _, event := range events {
		err = s.finish(ctx, current, event)
		if err != nil {
			return err
		}
	}

	s.maybeInterim(ctx, current)

	return nil
}

// sampleAudio collects audio of a voice sample the speaker recorded
// before the call, up to the longest sample kept.
func (s *session) sampleAudio(header wire.AudioHeader, pcm []int16) error {
	current := s.speaker
	if header.Speaker != current.id {
		return fmt.Errorf("%w: %q", errForeignSpeaker, header.Speaker)
	}

	if s.settings.ownVoice() {
		current.incoming = append(current.incoming, pcm[:min(len(pcm), ownVoiceMax-len(current.incoming))]...)
	}

	return nil
}

// finishSample turns the collected voice sample into the speaker's own
// voice: transcribed, so the voice engine gets its text too, and used for
// every translated sentence from then on.
func (s *session) finishSample(ctx context.Context, speakerID, code string) error {
	current := s.speaker
	if speakerID != current.id {
		return fmt.Errorf("%w: %q", errForeignSpeaker, speakerID)
	}

	audio := current.incoming
	current.incoming = nil

	if !s.settings.ownVoice() {
		return nil
	}

	lang, ok := s.settings.languages.get(code)
	if !ok {
		s.emit(ctx, wire.Notice{Type: wire.TypeNotice, Code: wire.NoticeOwnVoiceLanguage, Lang: "", Seconds: seconds(len(audio))})

		return nil
	}

	if len(audio) < ownVoicePrepared {
		s.emit(ctx, wire.Notice{Type: wire.TypeNotice, Code: wire.NoticeOwnVoiceRejected, Lang: "", Seconds: seconds(len(audio))})

		return nil
	}

	generation := current.beginSample()

	s.tasks.Go(func() { s.prepare(ctx, current, generation, audio, lang) })

	return nil
}

func (s *session) prepare(ctx context.Context, current *speaker, generation uint64, audio []int16, lang language) {
	text, err := s.engines.transcribe(ctx, audio, lang)
	if err != nil || text == "" {
		if err != nil {
			logFailure(ctx, "own voice sample", err)
		}

		if !current.stillKept(generation) {
			return
		}

		s.emit(ctx, wire.Notice{Type: wire.TypeNotice, Code: wire.NoticeOwnVoiceRejected, Lang: "", Seconds: seconds(len(audio))})

		return
	}

	encoded, err := wav.Encode(audio, vad.Rate)
	if err != nil {
		logFailure(ctx, "own voice sample", err)

		return
	}

	prepared := &reference{wav: encoded, text: text, stock: closestStock(audio)}
	if !current.keepSample(generation, prepared) {
		return
	}

	s.emit(ctx, wire.Notice{Type: wire.TypeNotice, Code: wire.NoticeOwnVoiceReady, Lang: "", Seconds: seconds(len(audio))})

	if warmer, ok := s.engines.(voiceWarmer); ok && current.stillKept(generation) {
		err = warmer.warmVoice(ctx, prepared)
		if err != nil {
			logFailure(ctx, "own voice warm-up", err)
		}
	}
}

// forgetVoice drops the speaker's own voice from this session at once:
// the recorded sample, and one still arriving.
func (s *session) forgetVoice(speakerID string) error {
	current := s.speaker
	if speakerID != current.id {
		return fmt.Errorf("%w: %q", errForeignSpeaker, speakerID)
	}

	current.incoming = nil
	current.forgetSample()

	return nil
}

func (s *session) end(ctx context.Context, speakerID string) error {
	if speakerID != s.speaker.id {
		return fmt.Errorf("%w: %q", errForeignSpeaker, speakerID)
	}

	return s.stop(ctx, s.speaker)
}

func (s *session) stop(ctx context.Context, current *speaker) error {
	return s.finish(ctx, current, vad.Utterance{Audio: current.utterances.Flush(), Cut: vad.Silence})
}

func (s *session) close() {
	close(s.speaker.finals)
	s.tasks.Wait()
}

func (s *session) finish(ctx context.Context, current *speaker, event vad.Event) error {
	if utterance, ok := event.(vad.Utterance); ok && len(utterance.Audio) < minUtterance {
		if utterance.Cut == vad.Pause {
			return nil
		}

		event = vad.Stopped{}
	}

	job := final{event: event, lang: current.lang, voice: current.voice, own: nil}

	s.pending.Add(1)
	current.queued.Add(1)
	current.interimSamples = 0

	select {
	case current.finals <- job:
		return nil
	case <-ctx.Done():
		s.pending.Add(-1)

		return fmt.Errorf("speaker %s: queue a sentence: %w", current.id, ctx.Err())
	}
}

func (s *session) maybeInterim(ctx context.Context, current *speaker) {
	if s.settings.interim == 0 || !current.utterances.Active() || s.pending.Load() > 0 {
		return
	}

	grown := time.Duration(current.utterances.Samples()-current.interimSamples) * time.Second / vad.Rate
	if grown < s.settings.interim || !current.interimBusy.CompareAndSwap(false, true) {
		return
	}

	current.interimSamples = current.utterances.Samples()
	queued, lang, audio := current.queued.Load(), current.lang, current.utterances.Audio()

	s.tasks.Go(func() {
		defer current.interimBusy.Store(false)

		text, err := s.engines.transcribe(ctx, audio, lang)
		if err != nil {
			logFailure(ctx, "interim", err)

			return
		}

		if text == "" || current.queued.Load() != queued {
			return
		}

		interim := current.lines.partial(text)
		s.caption(ctx, current, interim.seq, lang, lang, interim.text, false)
	})
}

func (s *session) work(ctx context.Context, current *speaker) {
	for job := range current.finals {
		s.final(ctx, current, job)
		s.pending.Add(-1)
	}
}

func (s *session) final(ctx context.Context, current *speaker, job final) {
	switch event := job.event.(type) {
	case vad.Utterance:
		s.heard(ctx, current, job, event)
	case vad.Stopped:
		s.sentence(ctx, current, job, current.lines.stopped())
	}
}

func (s *session) heard(ctx context.Context, current *speaker, job final, utterance vad.Utterance) {
	started := time.Now()

	text, err := s.engines.transcribe(ctx, utterance.Audio, job.lang)
	if err != nil {
		logFailure(ctx, "final", err)

		return
	}

	transcribed := time.Since(started)

	said, done := current.lines.utterance(text, utterance.Cut)

	switch {
	case done:
		s.sentence(ctx, current, job, said)
	case said.text != "":
		s.caption(ctx, current, said.seq, job.lang, job.lang, said.text, false)
	}

	log.Printf("segment audio_s=%.1f asr_ms=%d total_ms=%d",
		float64(len(utterance.Audio))/vad.Rate, transcribed.Milliseconds(), time.Since(started).Milliseconds())
}

func (s *session) sentence(ctx context.Context, current *speaker, job final, said line) {
	if said.text == "" {
		return
	}

	s.caption(ctx, current, said.seq, job.lang, job.lang, said.text, true)

	job.own = s.ownVoice(current, job)

	earlier := slices.Clone(current.context)
	current.context = append(current.context, said.text)
	current.context = current.context[max(0, len(current.context)-contextKept):]

	var targets sync.WaitGroup

	for _, target := range *s.targets.Load() {
		if target.Code == job.lang.Code {
			continue
		}

		targets.Go(func() { s.translate(ctx, current, job, target, said, earlier) })
	}

	targets.Wait()
}

// ownVoice is the speaker's recorded voice while they have chosen it,
// or nil for the stock voice.
func (s *session) ownVoice(current *speaker, job final) *reference {
	if !s.settings.ownVoice() || job.voice != voiceOwn {
		return nil
	}

	return current.prepared.Load()
}

func seconds(samples int) float64 {
	return math.Round(float64(samples)/vad.Rate*10) / 10 //nolint:mnd // one decimal
}

func (s *session) translate(ctx context.Context, current *speaker, job final, target language, said line, earlier []string) {
	started := time.Now()

	translated, err := s.engines.translate(ctx, said.text, job.lang, target, earlier)
	if err != nil {
		logFailure(ctx, "translation, sent the original", err)
		s.emit(ctx, wire.Notice{Type: wire.TypeNotice, Code: wire.NoticeTranslateFailed, Lang: target.Code, Seconds: 0})
		s.caption(ctx, current, said.seq, job.lang, target, said.text, true)

		return
	}

	s.caption(ctx, current, said.seq, job.lang, target, translated, true)

	if !s.wantsVoice(target.Code) {
		return
	}

	translating := time.Since(started)

	// A long translation is voiced in pieces, asked for in order as
	// voice slots free up and sent in order, so the listener hears its
	// start while the rest is still being made.
	pieces := speechPieces(translated)
	voiced := make([]chan *voiceFrame, len(pieces))

	var voicing sync.WaitGroup

	for index, piece := range pieces {
		voiced[index] = make(chan *voiceFrame, 1)

		if !s.takeVoiceSlot(ctx) {
			voiced[index] <- nil

			continue
		}

		voicing.Go(func() {
			defer s.releaseVoiceSlot()

			voiced[index] <- s.voice(ctx, current, job, target, said.seq, piece, index, translating)
		})
	}

	failed := false

	for _, frame := range voiced {
		sent := <-frame
		if sent == nil {
			failed = true

			continue
		}

		s.emit(ctx, *sent)
	}

	voicing.Wait()

	// The speaker's browser publishes the voices: tell it this sentence
	// lacks some of its voice, so its listeners aren't left with silence.
	if failed {
		s.emit(ctx, wire.Notice{Type: wire.TypeNotice, Code: wire.NoticeVoiceFailed, Lang: target.Code, Seconds: 0})
	}
}

// takeVoiceSlot waits for one of the speaker's voice slots, or reports
// that the session ended first.
func (s *session) takeVoiceSlot(ctx context.Context) bool {
	select {
	case s.voicing <- struct{}{}:
		return true
	case <-ctx.Done():
		return false
	}
}

func (s *session) releaseVoiceSlot() {
	<-s.voicing
}

// voice speaks one piece of a translation, in the speaker's own voice
// when they have one, falling back to the stock voice; nil when no voice
// could speak it.
func (s *session) voice(
	ctx context.Context, current *speaker, job final, target language, seq int64, text string, piece int,
	translating time.Duration,
) *voiceFrame {
	voicing := time.Now()

	spoken, err := s.engines.speak(ctx, text, target, job.voice, job.own)
	cloned := job.own != nil

	if err != nil && cloned {
		logFailure(ctx, "own voice, spoke in the stock voice", err)

		cloned = false

		if unconverted, ok := errors.AsType[*unconvertedError](err); ok {
			spoken, err = unconverted.stock, nil
		} else {
			spoken, err = s.engines.speak(ctx, text, target, job.own.stock, nil)
		}
	}

	if err != nil {
		logFailure(ctx, "voice", err)

		return nil
	}

	log.Printf("voice lang=%s piece=%d translate_ms=%d voice_ms=%d convert_ms=%d own=%t",
		target.Code, piece, translating.Milliseconds(), time.Since(voicing).Milliseconds(), spoken.converting.Milliseconds(), cloned)

	return &voiceFrame{
		header: wire.VoiceHeader{
			Speaker: current.id, SegID: current.segID(seq), Lang: target.Code, Rate: spoken.rate, Cloned: cloned,
		},
		pcm: spoken.pcm,
	}
}

func (s *session) caption(ctx context.Context, current *speaker, seg int64, source, lang language, text string, isFinal bool) {
	s.emit(ctx, wire.Caption{
		Type:       wire.TypeCaption,
		Speaker:    current.id,
		SegID:      current.segID(seg),
		SourceLang: source.Code,
		Lang:       lang.Code,
		Text:       text,
		Final:      isFinal,
	})
}

func (s *session) emit(ctx context.Context, message any) {
	err := s.send(message)
	if err != nil {
		logFailure(ctx, "send", err)
	}
}

func logFailure(ctx context.Context, stage string, err error) {
	if ctx.Err() != nil {
		return
	}

	log.Printf("%s failed: %v", stage, err)
}
