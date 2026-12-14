package service

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/stubbe/conference/internal/speech/vad"
	"github.com/stubbe/conference/internal/speech/wav"
	"github.com/stubbe/conference/internal/speech/wire"
)

const (
	envCloning   = "VOICE_CLONING"
	cloningOn    = "true"
	modelConvert = "chatterbox-vc"
	sampleText   = "hej du"
	heardGerman  = "hallo"
)

// recordingVoice is a voice engine that remembers the own-voice reference
// each request carried, nil for the stock voice, and can fail the cloned
// ones.
type recordingVoice struct {
	stubEngines

	failCloned bool
	// unconverted fails own-voice requests the way a failed conversion does.
	unconverted bool
	mu          sync.Mutex
	calls       []*reference
}

func (r *recordingVoice) speak(_ context.Context, _ string, _ language, _ voiceChoice, own *reference) (speech, error) {
	r.mu.Lock()
	r.calls = append(r.calls, own)
	r.mu.Unlock()

	if own != nil && r.failCloned {
		return speech{}, errEngineDown
	}

	if own != nil && r.unconverted {
		return speech{}, &unconvertedError{stock: speech{pcm: []byte{0, 0}, rate: vad.Rate, converting: 0}, err: errEngineDown}
	}

	return speech{pcm: []byte{0, 0}, rate: vad.Rate, converting: 0}, nil
}

// seen tells, for every request so far, whether it carried a recording.
func (r *recordingVoice) seen() []bool {
	r.mu.Lock()
	defer r.mu.Unlock()

	cloned := make([]bool, len(r.calls))
	for i, own := range r.calls {
		cloned[i] = own != nil
	}

	return cloned
}

func recordingEngines(transcribe func(context.Context, language) (string, error)) *recordingVoice {
	return &recordingVoice{
		transcribeFn: transcribe, translateFn: echoTranslations,
		failCloned: false, unconverted: false, mu: sync.Mutex{}, calls: nil,
	}
}

// spokenWith has the speaker, who chose their own voice, say a German
// sentence, and returns the recording each voice request for it carried.
func spokenWith(t *testing.T, opened *session, engines *recordingVoice) []*reference {
	t.Helper()

	engines.mu.Lock()
	before := len(engines.calls)
	engines.mu.Unlock()

	opened.sentence(t.Context(), opened.speaker, sentence(t, opened, voiceOwn, 1), line{seq: 0, text: heardGerman})

	engines.mu.Lock()
	defer engines.mu.Unlock()

	return slices.Clone(engines.calls[before:])
}

// stockOnly reports whether every request was for the stock voice, and
// there was at least one.
func stockOnly(refs []*reference) bool {
	return len(refs) > 0 && !slices.ContainsFunc(refs, func(own *reference) bool { return own != nil })
}

func newOwnVoiceSession(t *testing.T, cloning string, engines speechEngines) (*session, *outbox) {
	t.Helper()

	opened, out := openUnclosed(t, cloning, engines)
	t.Cleanup(opened.close)

	return opened, out
}

// openUnclosed is a session the test closes itself, to wait for every
// sample it began to be prepared.
func openUnclosed(t *testing.T, cloning string, engines speechEngines) (*session, *outbox) {
	t.Helper()

	out := newOutbox()

	opened, err := newSession(t.Context(), load(t, map[string]string{envEngines: enginesFake, envCloning: cloning}), engines, anna, out.send)
	if err != nil {
		t.Fatalf("session: %v", err)
	}

	opened.setTargets([]string{"de", "en"})

	return opened, out
}

// sentence is a finished German sentence of this many seconds.
func sentence(t *testing.T, opened *session, choice voiceChoice, seconds int) final {
	t.Helper()

	return final{
		event: vad.Utterance{Audio: make([]int16, seconds*vad.Rate), Cut: vad.Silence},
		lang:  mustLanguage(t, opened.settings, "de"),
		voice: choice,
		own:   nil,
	}
}

func TestOwnVoiceOnlyWhenChosen(t *testing.T) {
	t.Parallel()

	opened, out := newOwnVoiceSession(t, "true", stubEngines{transcribeFn: echoTranscripts, translateFn: echoTranslations})
	sendSample(t, opened, 8)
	out.waitFor(t, noticeOf(wire.NoticeOwnVoiceReady))

	if own := opened.ownVoice(opened.speaker, sentence(t, opened, voiceMale, 1)); own != nil {
		t.Fatal("spoke in the recorded voice for a speaker who chose a stock voice")
	}

	without, _ := newOwnVoiceSession(t, "", stubEngines{transcribeFn: echoTranscripts, translateFn: echoTranslations})
	if own := without.ownVoice(without.speaker, sentence(t, without, voiceOwn, 1)); own != nil {
		t.Fatal("an own voice without VOICE_CLONING")
	}

	if own := opened.ownVoice(opened.speaker, sentence(t, opened, voiceOwn, 10)); own == nil {
		t.Fatal("no own voice after the sample was ready")
	}
}

func TestOwnVoiceFallsBackToTheStockVoice(t *testing.T) {
	t.Parallel()

	engines := &recordingVoice{
		transcribeFn: echoTranscripts, translateFn: echoTranslations,
		failCloned: true, unconverted: false, mu: sync.Mutex{}, calls: nil,
	}
	opened, out := newOwnVoiceSession(t, "true", engines)

	job := sentence(t, opened, voiceOwn, 1)
	job.own = &reference{wav: []byte("RIFF"), text: heardGerman, stock: voiceFemale}

	opened.translate(t.Context(), opened.speaker, job, mustLanguage(t, opened.settings, "en"), line{seq: 0, text: heardGerman}, nil)

	if got := engines.seen(); !slices.Equal(got, []bool{true, false}) {
		t.Fatalf("voice calls %v, want the cloned one then the stock one", got)
	}

	out.waitFor(t, func(message any) bool {
		frame, ok := message.(voiceFrame)

		return ok && !frame.header.Cloned
	})
}

func TestVoiceOnlyWhereSomeoneListens(t *testing.T) {
	t.Parallel()

	engines := &recordingVoice{
		transcribeFn: echoTranscripts, translateFn: echoTranslations,
		failCloned: false, unconverted: false, mu: sync.Mutex{}, calls: nil,
	}
	opened, out := newOwnVoiceSession(t, "", engines)
	opened.voiceOnly(nil)

	english := mustLanguage(t, opened.settings, "en")
	opened.translate(t.Context(), opened.speaker, sentence(t, opened, voiceFemale, 1), english, line{seq: 0, text: heardGerman}, nil)

	out.waitFor(t, finalCaption("en"))

	if calls := engines.seen(); len(calls) != 0 {
		t.Fatalf("spoke %d times with nobody listening to a voice", len(calls))
	}

	opened.voiceEveryTarget()
	opened.translate(t.Context(), opened.speaker, sentence(t, opened, voiceFemale, 1), english, line{seq: 0, text: heardGerman}, nil)

	if calls := engines.seen(); len(calls) != 1 {
		t.Fatalf("from a page without voice targets every target is spoken; got %d calls", len(calls))
	}
}

func TestOwnVoiceRequest(t *testing.T) {
	t.Parallel()

	api, seen := fakeAPI(t)
	settings := openAISettings(t, api)
	settings.voiceCloning = true
	own := &reference{wav: []byte("RIFFwave"), text: sampleText, stock: voiceFemale}

	_, err := newHTTPEngines(settings).speak(t.Context(), "hallo welt", mustLanguage(t, settings, "de"), voiceOwn, own)
	if err != nil {
		t.Fatalf("speak: %v", err)
	}

	got := seen.speech
	if got.Voice != "" || got.VoiceRef == nil || got.VoiceRef.Type != "base64" ||
		got.VoiceRef.Data != base64.StdEncoding.EncodeToString(own.wav) || got.ReferenceText != sampleText || got.Language != "de" {
		t.Fatalf("own-voice request %+v (ref %+v)", got, got.VoiceRef)
	}
}

func TestACloningEngineIsToldTheLanguageOfAStockVoice(t *testing.T) {
	t.Parallel()

	for _, cloning := range []bool{true, false} {
		api, seen := fakeAPI(t)
		settings := openAISettings(t, api)
		settings.voiceCloning = cloning

		_, err := newHTTPEngines(settings).speak(t.Context(), "hallo welt", mustLanguage(t, settings, "de"), voiceFemale, nil)
		if err != nil {
			t.Fatalf("speak: %v", err)
		}

		want := ""
		if cloning {
			want = "de"
		}

		if got := seen.speech; got.Voice == "" || got.VoiceRef != nil || got.Language != want {
			t.Errorf("cloning=%v: stock voice request %+v, want voice %q with language %q", cloning, got, voiceAlloy, want)
		}
	}
}

func TestOwnVoiceStatus(t *testing.T) {
	t.Parallel()

	if status := load(t, map[string]string{envEngines: enginesFake}).Status(); status.OwnVoice {
		t.Fatalf("without cloning: %+v", status)
	}

	cloning := load(t, map[string]string{envEngines: enginesFake, envCloning: cloningOn})
	if status := cloning.Status(); !status.OwnVoice {
		t.Fatalf("with cloning: %+v", status)
	}

	_, err := FromEnv(func(name string) string { return map[string]string{envCloning: "maybe"}[name] })
	if err == nil {
		t.Fatal("VOICE_CLONING=maybe was accepted")
	}
}

// sendSample sends a recorded Swedish voice sample of this many seconds.
func sendSample(t *testing.T, opened *session, seconds int) {
	t.Helper()

	sendSampleIn(t, opened, "sv", seconds)
}

// sendSampleIn sends a recorded voice sample in lang of this many seconds.
func sendSampleIn(t *testing.T, opened *session, lang string, seconds int) {
	t.Helper()

	header := wire.AudioHeader{Speaker: anna, Lang: lang, Voice: string(voiceOwn), Sample: true}
	audio := make([]int16, seconds*vad.Rate)

	for offset := 0; offset < len(audio); offset += chunk {
		err := opened.sampleAudio(header, audio[offset:min(offset+chunk, len(audio))])
		if err != nil {
			t.Fatalf("sample audio: %v", err)
		}
	}

	err := opened.finishSample(t.Context(), anna, lang)
	if err != nil {
		t.Fatalf("finish the sample: %v", err)
	}
}

func noticeOf(code string) func(any) bool {
	return func(message any) bool {
		notice, ok := message.(wire.Notice)

		return ok && notice.Code == code
	}
}

func TestRecordedVoiceIsUsedFromTheFirstSentence(t *testing.T) {
	t.Parallel()

	engines := recordingEngines(echoTranscripts)
	opened, out := newOwnVoiceSession(t, cloningOn, engines)

	sendSample(t, opened, 8)
	out.waitFor(t, noticeOf(wire.NoticeOwnVoiceReady))

	refs := spokenWith(t, opened, engines)
	if len(refs) != 1 || refs[0] == nil || refs[0].text != "said in sv" {
		t.Fatalf("the voice engine was asked with %+v, want the recorded sample and its transcript", refs)
	}
}

func TestALongRecordingIsKeptShortEnoughForEveryVoiceEngine(t *testing.T) {
	t.Parallel()

	engines := recordingEngines(echoTranscripts)
	opened, out := newOwnVoiceSession(t, cloningOn, engines)

	sendSample(t, opened, 16)
	out.waitFor(t, noticeOf(wire.NoticeOwnVoiceReady))

	refs := spokenWith(t, opened, engines)
	if len(refs) != 1 || refs[0] == nil {
		t.Fatalf("the voice engine was asked with %+v, want the recorded sample", refs)
	}

	samples, rate, err := wav.Decode(refs[0].wav)
	if err != nil {
		t.Fatalf("read the kept recording: %v", err)
	}

	if seconds := float64(len(samples)) / float64(rate); seconds > 14 {
		t.Errorf("a 16 s recording was kept as %.1f s, want at most 14 s", seconds)
	}
}

func TestRecordedVoiceTooShortOrSilent(t *testing.T) {
	t.Parallel()

	shortEngines := recordingEngines(echoTranscripts)
	short, out := newOwnVoiceSession(t, cloningOn, shortEngines)
	sendSample(t, short, 3)
	out.waitFor(t, noticeOf(wire.NoticeOwnVoiceRejected))

	silentEngines := recordingEngines(func(context.Context, language) (string, error) { return "", nil })
	silent, quiet := newOwnVoiceSession(t, cloningOn, silentEngines)
	sendSample(t, silent, 8)
	quiet.waitFor(t, noticeOf(wire.NoticeOwnVoiceRejected))

	if refs := spokenWith(t, short, shortEngines); !stockOnly(refs) {
		t.Fatalf("spoke with a recording that was too short: %+v", refs)
	}

	if refs := spokenWith(t, silent, silentEngines); !stockOnly(refs) {
		t.Fatalf("spoke with a recording that held no speech: %+v", refs)
	}
}

func TestRecordedVoiceInAnUnknownLanguageIsSaidToBeSo(t *testing.T) {
	t.Parallel()

	opened, out := newOwnVoiceSession(t, cloningOn, stubEngines{transcribeFn: echoTranscripts, translateFn: echoTranslations})
	sendSampleIn(t, opened, "xx", 8)
	out.waitFor(t, noticeOf(wire.NoticeOwnVoiceLanguage))

	if slices.ContainsFunc(out.snapshot(), noticeOf(wire.NoticeOwnVoiceRejected)) {
		t.Fatal("told the speaker an 8 s recording was too short or silent, when only its language is unknown")
	}
}

func TestRecordedVoiceNeedsCloningAndItsOwnSpeaker(t *testing.T) {
	t.Parallel()

	engines := recordingEngines(echoTranscripts)
	without, out := newOwnVoiceSession(t, "", engines)
	sendSample(t, without, 8)

	if len(out.snapshot()) != 0 {
		t.Fatalf("answered a sample without VOICE_CLONING: %+v", out.snapshot())
	}

	if refs := spokenWith(t, without, engines); !stockOnly(refs) {
		t.Fatalf("spoke with a recording without VOICE_CLONING: %+v", refs)
	}

	// Not even held while it arrives: the docs promise a server without
	// cloning never keeps a recording.
	if without.speaker.incoming != nil {
		t.Fatal("held a sample's audio without VOICE_CLONING")
	}

	opened, _ := newOwnVoiceSession(t, "true", stubEngines{transcribeFn: echoTranscripts, translateFn: echoTranslations})

	err := opened.sampleAudio(wire.AudioHeader{Speaker: sam, Lang: "sv", Voice: string(voiceOwn), Sample: true}, make([]int16, chunk))
	if err == nil {
		t.Fatal("accepted sample audio for another member")
	}

	err = opened.finishSample(t.Context(), sam, "sv")
	if err == nil {
		t.Fatal("accepted another member's voice sample")
	}
}

func TestForgetVoiceDropsEverything(t *testing.T) {
	t.Parallel()

	engines := recordingEngines(echoTranscripts)
	opened, out := newOwnVoiceSession(t, cloningOn, engines)

	sendSample(t, opened, 8)
	out.waitFor(t, noticeOf(wire.NoticeOwnVoiceReady))

	err := opened.forgetVoice(anna)
	if err != nil {
		t.Fatalf("forget: %v", err)
	}

	if refs := spokenWith(t, opened, engines); !stockOnly(refs) {
		t.Fatalf("still spoke in the forgotten voice: %+v", refs)
	}

	// Dropped from memory, not only unused: the docs promise the service
	// forgets it at once.
	if opened.speaker.prepared.Load() != nil || opened.speaker.incoming != nil {
		t.Fatal("the voice survived forget-voice in memory")
	}

	err = opened.forgetVoice(sam)
	if err == nil {
		t.Fatal("another member made this speaker's voice be forgotten")
	}
}

// heldTranscripts transcribe the first request only once release is
// closed, telling held when it is waiting; later requests are answered
// at once.
func heldTranscripts(held chan<- struct{}, release <-chan struct{}) func(context.Context, language) (string, error) {
	var begun atomic.Bool

	return func(ctx context.Context, lang language) (string, error) {
		if begun.CompareAndSwap(false, true) {
			held <- struct{}{}

			<-release
		}

		return echoTranscripts(ctx, lang)
	}
}

func readyNotices(messages []any) []wire.Notice {
	var ready []wire.Notice

	for _, message := range messages {
		if notice, ok := message.(wire.Notice); ok && notice.Code == wire.NoticeOwnVoiceReady {
			ready = append(ready, notice)
		}
	}

	return ready
}

func TestAVoiceForgottenWhilePreparedIsNeverUsed(t *testing.T) {
	t.Parallel()

	held, release := make(chan struct{}), make(chan struct{})
	engines := &recordingVoice{
		transcribeFn: heldTranscripts(held, release), translateFn: echoTranslations,
		failCloned: false, unconverted: false, mu: sync.Mutex{}, calls: nil,
	}
	opened, out := openUnclosed(t, "true", engines)

	sendSample(t, opened, 8)
	<-held

	err := opened.forgetVoice(anna)
	if err != nil {
		t.Fatalf("forget: %v", err)
	}

	close(release)
	opened.close()

	if ready := readyNotices(out.snapshot()); len(ready) != 0 {
		t.Fatalf("told the speaker a forgotten voice is ready: %+v", ready)
	}

	job := sentence(t, opened, voiceOwn, 1)
	opened.sentence(t.Context(), opened.speaker, job, line{seq: 0, text: heardGerman})

	if got := engines.seen(); len(got) == 0 || slices.Contains(got, true) {
		t.Fatalf("voice calls %v, want only stock-voice requests after the voice was forgotten", got)
	}
}

func TestANewerRecordingIsNotReplacedByAnOlderOne(t *testing.T) {
	t.Parallel()

	held, release := make(chan struct{}), make(chan struct{})
	opened, out := openUnclosed(t, "true", stubEngines{transcribeFn: heldTranscripts(held, release), translateFn: echoTranslations})

	sendSample(t, opened, 8)
	<-held
	sendSample(t, opened, 10)
	out.waitFor(t, noticeOf(wire.NoticeOwnVoiceReady))

	close(release)
	opened.close()

	ready := readyNotices(out.snapshot())
	if len(ready) != 1 || ready[0].Seconds != 10 {
		t.Fatalf("ready notices %+v, want one, for the newer 10 s recording", ready)
	}
}

func convertingSettings(t *testing.T, api *httptest.Server, convertURL string) Settings {
	t.Helper()

	settings := openAISettings(t, api)
	settings.conversion = &engine{
		provider: audioCPP, endpoint: mustURL(t, convertURL), apiKey: "", model: modelConvert, problem: "", external: false,
	}

	return settings
}

func mustURL(t *testing.T, raw string) *url.URL {
	t.Helper()

	parsed, err := url.Parse(raw)
	if err != nil {
		t.Fatalf("parse %q: %v", raw, err)
	}

	return parsed
}

func TestConvertedVoiceRequests(t *testing.T) {
	t.Parallel()

	api, seen := fakeAPI(t)
	settings := convertingSettings(t, api, api.URL+"/v1")
	own := &reference{wav: []byte("RIFFwave"), text: sampleText, stock: voiceFemale}

	spoken, err := newHTTPEngines(settings).speak(t.Context(), helloGerman, mustLanguage(t, settings, "de"), voiceOwn, own)
	if err != nil {
		t.Fatalf("speak: %v", err)
	}

	if spoken.rate != convertTestRate || len(spoken.pcm) != 6 {
		t.Fatalf("spoke %d bytes at %d Hz, want the converted voice", len(spoken.pcm), spoken.rate)
	}

	if got := seen.speech; got.Voice != voiceAlloy || got.VoiceRef != nil || got.ReferenceText != "" {
		t.Fatalf("the stock voice request carried the speaker's voice: %+v", got)
	}

	checkConvertRequest(t, seen.convert, own)
}

// checkConvertRequest checks that the stock voice the fake API spoke and
// the speaker's recording went to the conversion engine.
func checkConvertRequest(t *testing.T, got convertRequest, own *reference) {
	t.Helper()

	stock, err := wav.Encode([]int16{1, 2}, voiceTestRate)
	if err != nil {
		t.Fatalf("encode: %v", err)
	}

	if got.Model != modelConvert || got.Request.Audio != base64.StdEncoding.EncodeToString(stock) ||
		got.Request.VoiceRef != (voiceRef{Type: "base64", Data: base64.StdEncoding.EncodeToString(own.wav)}) {
		t.Fatalf("conversion request %+v", got)
	}
}

func TestFailedConversionKeepsTheStockVoice(t *testing.T) {
	t.Parallel()

	api, _ := fakeAPI(t)
	down := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	t.Cleanup(down.Close)

	settings := convertingSettings(t, api, down.URL)

	_, err := newHTTPEngines(settings).speak(t.Context(), helloGerman, mustLanguage(t, settings, "de"), voiceOwn,
		&reference{wav: []byte("RIFF"), text: "hej", stock: voiceFemale})

	unconverted, ok := errors.AsType[*unconvertedError](err)
	if !ok || unconverted.stock.rate != voiceTestRate {
		t.Fatalf("a failed conversion returned %v, want the stock voice with the error", err)
	}

	engines := &recordingVoice{
		transcribeFn: echoTranscripts, translateFn: echoTranslations,
		failCloned: false, unconverted: true, mu: sync.Mutex{}, calls: nil,
	}
	opened, out := newOwnVoiceSession(t, "true", engines)

	job := sentence(t, opened, voiceOwn, 1)
	job.own = &reference{wav: []byte("RIFF"), text: heardGerman, stock: voiceFemale}

	opened.translate(t.Context(), opened.speaker, job, mustLanguage(t, opened.settings, "en"), line{seq: 0, text: heardGerman}, nil)

	if got := engines.seen(); !slices.Equal(got, []bool{true}) {
		t.Fatalf("voice calls %v, want only the one whose conversion failed", got)
	}

	out.waitFor(t, func(message any) bool {
		frame, ok := message.(voiceFrame)

		return ok && !frame.header.Cloned
	})
}

func TestConversionSettings(t *testing.T) {
	t.Parallel()

	converting := load(t, map[string]string{
		envConvertURL: "http://voice.lan:8099/v1", envConvertModel: modelConvert,
	})
	if !converting.Status().OwnVoice || converting.conversion == nil {
		t.Fatalf("with a conversion engine: %+v", converting.Status())
	}

	external := load(t, map[string]string{
		envConvertURL: "https://voices.example.com/v1", envConvertModel: "vc",
	})
	if !external.Status().External {
		t.Fatal("an external conversion engine was not reported as external")
	}

	for name, values := range map[string]map[string]string{
		"address only": {envConvertURL: "http://voice.lan/v1"},
		"model only":   {envConvertModel: "vc"},
		"and cloning":  {envConvertURL: "http://voice.lan/v1", envConvertModel: "vc", envCloning: cloningOn},
	} {
		_, err := FromEnv(func(key string) string { return values[key] })
		if err == nil {
			t.Errorf("%s was accepted", name)
		}
	}
}

// streamedWAV is a WAV as a streaming voice engine sends it: the RIFF and
// data sizes are unknown when the header goes out, so both are 0xFFFFFFFF.
func streamedWAV(t *testing.T, samples []int16, rate uint32) []byte {
	t.Helper()

	data, err := wav.Encode(samples, rate)
	if err != nil {
		t.Fatalf("encode: %v", err)
	}

	const riffSize, dataSize = 4, 40

	for _, at := range []int{riffSize, dataSize} {
		binary.LittleEndian.PutUint32(data[at:], math.MaxUint32)
	}

	return data
}

func TestConversionGetsAWellFormedWAV(t *testing.T) {
	t.Parallel()

	stock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write(streamedWAV(t, []int16{1, 2, 3}, voiceTestRate))
	}))
	t.Cleanup(stock.Close)

	var sent []byte

	converter := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var request convertRequest

		decodeInto(t, r, &request)

		sent, _ = base64.StdEncoding.DecodeString(request.Request.Audio)

		converted, err := wav.Encode([]int16{4}, convertTestRate)
		if err != nil {
			t.Errorf("encode: %v", err)
		}

		_, _ = io.WriteString(w, `{"audio":"`+base64.StdEncoding.EncodeToString(converted)+`"}`)
	}))
	t.Cleanup(converter.Close)

	settings := convertingSettings(t, stock, converter.URL+"/v1")
	settings.voice.endpoint = mustURL(t, stock.URL)

	_, err := newHTTPEngines(settings).speak(t.Context(), helloGerman, mustLanguage(t, settings, "de"), voiceOwn,
		&reference{wav: []byte("RIFF"), text: sampleText, stock: voiceFemale})
	if err != nil {
		t.Fatalf("speak: %v", err)
	}

	want, err := wav.Encode([]int16{1, 2, 3}, voiceTestRate)
	if err != nil {
		t.Fatalf("encode: %v", err)
	}

	if !bytes.Equal(sent, want) {
		t.Fatalf("the converter got % x, want a WAV with its real sizes % x", sent, want)
	}
}

func TestConversionEngineIsWarmedWhenTheRecordingIsReady(t *testing.T) {
	t.Parallel()

	api, seen := fakeAPI(t)
	settings := convertingSettings(t, api, api.URL+"/v1")
	out := newOutbox()

	opened, err := newSession(t.Context(), settings, newHTTPEngines(settings), anna, out.send)
	if err != nil {
		t.Fatalf("session: %v", err)
	}

	t.Cleanup(opened.close)
	sendSample(t, opened, 8)
	out.waitFor(t, noticeOf(wire.NoticeOwnVoiceReady))

	silence, err := wav.Encode(make([]int16, warmUpSamples), vad.Rate)
	if err != nil {
		t.Fatalf("encode: %v", err)
	}

	recorded := opened.speaker.prepared.Load()

	deadline := time.Now().Add(5 * time.Second)

	for {
		seen.mu.Lock()
		got := seen.convert
		seen.mu.Unlock()

		if got.Request.Audio == base64.StdEncoding.EncodeToString(silence) &&
			got.Request.VoiceRef.Data == base64.StdEncoding.EncodeToString(recorded.wav) {
			return
		}

		if time.Now().After(deadline) {
			t.Fatalf("no warm-up with the recorded voice reached the conversion engine: %+v", got.Request.VoiceRef.Type)
		}

		time.Sleep(10 * time.Millisecond)
	}
}
