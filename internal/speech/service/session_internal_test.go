package service

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stubbe/conference/internal/speech/vad"
	"github.com/stubbe/conference/internal/speech/wire"
)

const sessionTimeout = 10 * time.Second

var errEngineDown = errors.New("engine down")

type stubEngines struct {
	transcribeFn func(ctx context.Context, lang language) (string, error)
	translateFn  func(text string, target language) (string, error)
}

func (s stubEngines) transcribe(ctx context.Context, _ []int16, lang language) (string, error) {
	return s.transcribeFn(ctx, lang)
}

func (s stubEngines) translate(_ context.Context, text string, _, target language, _ []string) (string, error) {
	return s.translateFn(text, target)
}

func (stubEngines) speak(context.Context, string, language, voiceChoice, *reference) (speech, error) {
	return speech{pcm: []byte{0, 0}, rate: vad.Rate, converting: 0}, nil
}

// voicelessEngines transcribe and translate like their stubEngines and
// fail to speak.
type voicelessEngines struct {
	stubEngines
}

func (voicelessEngines) speak(context.Context, string, language, voiceChoice, *reference) (speech, error) {
	return speech{pcm: nil, rate: 0, converting: 0}, errEngineDown
}

func noticed(code, lang string) func(any) bool {
	return func(message any) bool {
		got, ok := message.(wire.Notice)

		return ok && got.Type == wire.TypeNotice && got.Code == code && got.Lang == lang
	}
}

type outbox struct {
	mu       sync.Mutex
	messages []any
	arrived  chan struct{}
}

func newOutbox() *outbox {
	return &outbox{mu: sync.Mutex{}, messages: nil, arrived: make(chan struct{}, 1)}
}

func (o *outbox) send(message any) error {
	o.mu.Lock()
	o.messages = append(o.messages, message)
	o.mu.Unlock()

	select {
	case o.arrived <- struct{}{}:
	default:
	}

	return nil
}

func (o *outbox) snapshot() []any {
	o.mu.Lock()
	defer o.mu.Unlock()

	return append([]any(nil), o.messages...)
}

func (o *outbox) waitFor(t *testing.T, match func(any) bool) {
	t.Helper()

	deadline := time.After(sessionTimeout)

	for {
		if slices.ContainsFunc(o.snapshot(), match) {
			return
		}

		select {
		case <-o.arrived:
		case <-deadline:
			t.Fatalf("no matching message among %+v", o.snapshot())
		}
	}
}

func finalCaption(lang string) func(any) bool {
	return func(message any) bool {
		got, ok := message.(wire.Caption)

		return ok && got.Final && got.Lang == lang
	}
}

func openSession(ctx context.Context, t *testing.T, values map[string]string, engines speechEngines) (*session, *outbox) {
	t.Helper()

	out := newOutbox()

	opened, err := newSession(ctx, load(t, values), engines, anna, out.send)
	if err != nil {
		t.Fatalf("session: %v", err)
	}

	opened.setTargets([]string{"de", "en"})

	return opened, out
}

func speakUntilSpeaking(ctx context.Context, t *testing.T, opened *session, lang string) {
	t.Helper()

	samples, err := fixtureSamples("german.wav")
	if err != nil {
		t.Fatalf("fixture: %v", err)
	}

	header := wire.AudioHeader{Speaker: anna, Lang: lang, Voice: "", Sample: false}

	for offset := 0; offset < len(samples); offset += chunk {
		err = opened.audio(ctx, header, samples[offset:min(offset+chunk, len(samples))])
		if err != nil {
			t.Fatalf("audio: %v", err)
		}

		if opened.speaker.utterances.Samples() >= vad.Rate/2 {
			return
		}
	}

	t.Fatal("the fixture never started an utterance")
}

func echoTranscripts(_ context.Context, lang language) (string, error) {
	return "said in " + lang.Code, nil
}

func echoTranslations(text string, target language) (string, error) {
	return target.Code + ": " + text, nil
}

func TestLanguageSwitchEndsTheSentenceInTheOldLanguage(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(t.Context())
	opened, out := openSession(ctx, t, map[string]string{envEngines: enginesFake, envInterim: "0"},
		stubEngines{transcribeFn: echoTranscripts, translateFn: echoTranslations})

	defer func() { cancel(); opened.close() }()

	speakUntilSpeaking(ctx, t, opened, "de")

	err := opened.audio(ctx, wire.AudioHeader{Speaker: anna, Lang: "en", Voice: "", Sample: false}, make([]int16, chunk))
	if err != nil {
		t.Fatalf("audio: %v", err)
	}

	out.waitFor(t, func(message any) bool {
		got, ok := message.(wire.Caption)

		return ok && got.Final && got.SourceLang == "de" && got.Lang == "de" && got.Text == "said in de"
	})
}

func TestEndSendsTheSentenceSoFar(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(t.Context())
	opened, out := openSession(ctx, t, map[string]string{envEngines: enginesFake, envInterim: "0"},
		stubEngines{transcribeFn: echoTranscripts, translateFn: echoTranslations})

	defer func() { cancel(); opened.close() }()

	speakUntilSpeaking(ctx, t, opened, "de")

	err := opened.end(ctx, anna)
	if err != nil {
		t.Fatalf("end: %v", err)
	}

	out.waitFor(t, finalCaption("en"))

	if opened.speaker.utterances.Active() {
		t.Fatal("the utterance is still open after end")
	}

	err = opened.end(ctx, sam)
	if !errors.Is(err, errForeignSpeaker) {
		t.Fatalf("end for another member: %v, want %v", err, errForeignSpeaker)
	}
}

func TestFailedTranslationSendsTheOriginal(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(t.Context())
	opened, out := openSession(ctx, t, map[string]string{envEngines: enginesFake, envInterim: "0"},
		stubEngines{
			transcribeFn: echoTranscripts,
			translateFn:  func(string, language) (string, error) { return "", errEngineDown },
		})

	speakUntilSpeaking(ctx, t, opened, "de")

	err := opened.end(ctx, anna)
	if err != nil {
		t.Fatalf("end: %v", err)
	}

	out.waitFor(t, finalCaption("en"))
	cancel()
	opened.close()

	for _, message := range out.snapshot() {
		switch got := message.(type) {
		case wire.Caption:
			if got.Lang == "en" && got.Text != "said in de" {
				t.Fatalf("English caption %q, want the untranslated original", got.Text)
			}
		case voiceFrame:
			t.Fatal("a voice was sent for a sentence that was not translated")
		}
	}

	if !slices.ContainsFunc(out.snapshot(), noticed(wire.NoticeTranslateFailed, "en")) {
		t.Fatalf("no translation-failed notice for English among %+v", out.snapshot())
	}
}

func TestSentenceWithoutVoiceIsCaptionedAndSaidToHaveNone(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(t.Context())
	opened, out := openSession(ctx, t, map[string]string{envEngines: enginesFake, envInterim: "0"},
		voicelessEngines{stubEngines{transcribeFn: echoTranscripts, translateFn: echoTranslations}})

	speakUntilSpeaking(ctx, t, opened, "en")

	err := opened.end(ctx, anna)
	if err != nil {
		t.Fatalf("end: %v", err)
	}

	out.waitFor(t, noticed(wire.NoticeVoiceFailed, "de"))
	cancel()
	opened.close()

	if !slices.ContainsFunc(out.snapshot(), finalCaption("de")) {
		t.Fatalf("no German caption for the sentence that could not be spoken among %+v", out.snapshot())
	}

	for _, message := range out.snapshot() {
		if _, voiced := message.(voiceFrame); voiced {
			t.Fatal("a voice was sent although the voice engine failed")
		}
	}
}

func TestInterimForAnEndedSentenceIsDropped(t *testing.T) {
	t.Parallel()

	interimStarted := make(chan struct{})
	releaseInterim := make(chan struct{})

	var calls sync.Mutex

	first := true

	ctx, cancel := context.WithCancel(t.Context())
	opened, out := openSession(ctx, t, map[string]string{envEngines: enginesFake, envInterim: "50"}, stubEngines{
		transcribeFn: func(context.Context, language) (string, error) {
			calls.Lock()
			isFirst := first
			first = false
			calls.Unlock()

			if !isFirst {
				return "final words", nil
			}

			close(interimStarted)
			<-releaseInterim

			return "interim words", nil
		},
		translateFn: echoTranslations,
	})

	speakUntilInterim(ctx, t, opened, interimStarted)

	err := opened.end(ctx, anna)
	if err != nil {
		t.Fatalf("end: %v", err)
	}

	out.waitFor(t, finalCaption("de"))
	close(releaseInterim)
	cancel()
	opened.close()

	for _, message := range out.snapshot() {
		if got, ok := message.(wire.Caption); ok && !got.Final {
			t.Fatalf("interim caption %+v sent after its sentence ended", got)
		}
	}
}

func speakUntilInterim(ctx context.Context, t *testing.T, opened *session, started <-chan struct{}) {
	t.Helper()

	samples, err := fixtureSamples("german.wav")
	if err != nil {
		t.Fatalf("fixture: %v", err)
	}

	header := wire.AudioHeader{Speaker: anna, Lang: "de", Voice: "", Sample: false}

	for offset := 0; offset < len(samples); offset += chunk {
		err = opened.audio(ctx, header, samples[offset:min(offset+chunk, len(samples))])
		if err != nil {
			t.Fatalf("audio: %v", err)
		}

		select {
		case <-started:
			if opened.speaker.utterances.Samples() >= vad.Rate/2 {
				return
			}
		default:
		}
	}

	t.Fatal("no interim transcription started within half a second of speech")
}

func TestFullQueueHoldsBackAudio(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(t.Context())
	opened, _ := openSession(ctx, t, map[string]string{envEngines: enginesFake, envInterim: "0"}, stubEngines{
		transcribeFn: func(ctx context.Context, _ language) (string, error) {
			<-ctx.Done()

			return "", ctx.Err()
		},
		translateFn: echoTranslations,
	})

	defer func() { cancel(); opened.close() }()

	sentence := make([]int16, minUtterance)
	queued := 0

	for range queuedFinals + 2 {
		finishCtx, stop := context.WithTimeout(ctx, 200*time.Millisecond)
		err := opened.finish(finishCtx, opened.speaker, vad.Utterance{Audio: sentence, Cut: vad.Silence})

		stop()

		if err != nil {
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("finish: %v, want it held back until the deadline", err)
			}

			break
		}

		queued++
	}

	if queued < queuedFinals || queued > queuedFinals+1 {
		t.Fatalf("%d sentences accepted before audio was held back, want %d or %d", queued, queuedFinals, queuedFinals+1)
	}
}

func TestSentenceCutAtAPauseIsTranslatedWhole(t *testing.T) {
	t.Parallel()

	var (
		calls sync.Mutex
		said  int
	)

	ctx, cancel := context.WithCancel(t.Context())
	opened, out := openSession(ctx, t, map[string]string{envEngines: enginesFake, envInterim: "0"}, stubEngines{
		transcribeFn: func(context.Context, language) (string, error) {
			calls.Lock()
			defer calls.Unlock()

			said++

			return fmt.Sprintf("teil %d.", said), nil
		},
		translateFn: echoTranslations,
	})

	samples, err := fixtureSamples("german.wav")
	if err != nil {
		t.Fatalf("fixture: %v", err)
	}

	samples = append(samples, make([]int16, vad.Rate)...)
	header := wire.AudioHeader{Speaker: anna, Lang: "de", Voice: "", Sample: false}

	for offset := 0; offset < len(samples); offset += chunk {
		err = opened.audio(ctx, header, samples[offset:min(offset+chunk, len(samples))])
		if err != nil {
			t.Fatalf("audio: %v", err)
		}
	}

	want := []string{"teil 1.", "teil 2 teil 3.", "teil 4.", "teil 5.", "teil 6."}

	out.waitFor(t, func(message any) bool {
		got, ok := message.(wire.Caption)

		return ok && got.Final && got.Lang == "en" && got.Text == "en: "+want[len(want)-1]
	})
	cancel()
	opened.close()

	sentences := finalTexts(out.snapshot(), "de")
	if !slices.Equal(sentences, want) {
		t.Fatalf("sentences %q, want %q", sentences, want)
	}

	translated := finalTexts(out.snapshot(), "en")
	for i, text := range translated {
		translated[i] = strings.TrimPrefix(text, "en: ")
	}

	slices.Sort(translated)

	if !slices.Equal(translated, want) {
		t.Fatalf("translated %q, want %q", translated, want)
	}
}

func finalTexts(messages []any, lang string) []string {
	var texts []string

	for _, message := range messages {
		if got, ok := message.(wire.Caption); ok && got.Final && got.Lang == lang {
			texts = append(texts, got.Text)
		}
	}

	return texts
}

// crowdedVoice is a voice engine that takes a while to speak and records
// how many requests it had at once.
type crowdedVoice struct {
	stubEngines

	active atomic.Int64
	most   atomic.Int64
	spoken atomic.Int64
}

func (c *crowdedVoice) speak(context.Context, string, language, voiceChoice, *reference) (speech, error) {
	now := c.active.Add(1)
	defer c.active.Add(-1)

	for {
		most := c.most.Load()
		if now <= most || c.most.CompareAndSwap(most, now) {
			break
		}
	}

	time.Sleep(20 * time.Millisecond)
	c.spoken.Add(1)

	return speech{pcm: []byte{0, 0}, rate: vad.Rate, converting: 0}, nil
}

func TestASpeakerHasAFewVoiceRequestsOutAtOnce(t *testing.T) {
	t.Parallel()

	const clause = "this clause is long enough to be voiced on its own"

	long := strings.Repeat(clause+", ", 5) + clause + "."
	pieces := len(speechPieces(long))

	engines := &crowdedVoice{
		transcribeFn: echoTranscripts, translateFn: func(string, language) (string, error) { return long, nil },
		active: atomic.Int64{}, most: atomic.Int64{}, spoken: atomic.Int64{},
	}
	opened, out := newOwnVoiceSession(t, "", engines)
	targets := opened.setTargets([]string{"en", "sv", "da", "fr"})

	opened.sentence(t.Context(), opened.speaker, sentence(t, opened, voiceFemale, 1), line{seq: 0, text: heardGerman})

	if most := engines.most.Load(); most > voicesAtOnce {
		t.Errorf("%d voice requests out at once, want at most %d", most, voicesAtOnce)
	}

	want := int64(pieces * len(targets))
	if spoken := engines.spoken.Load(); pieces < 2 || spoken != want {
		t.Fatalf("spoke %d pieces, want all %d (%d pieces in %d languages)", spoken, want, pieces, len(targets))
	}

	frames := 0

	for _, message := range out.snapshot() {
		if _, ok := message.(voiceFrame); ok {
			frames++
		}
	}

	if int64(frames) != want {
		t.Fatalf("sent %d voice frames, want %d", frames, want)
	}
}
