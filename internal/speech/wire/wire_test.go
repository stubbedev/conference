package wire_test

import (
	"bytes"
	"encoding/json"
	"slices"
	"testing"

	"github.com/stubbe/conference/internal/speech/wire"
)

func TestPackUnpack(t *testing.T) {
	t.Parallel()

	sent := wire.VoiceHeader{Speaker: "anna", SegID: "anna-3", Lang: "fr", Rate: 24000, Cloned: false}
	pcm := []byte{1, 0, 2, 0}

	frame, err := wire.Pack(sent, pcm)
	if err != nil {
		t.Fatalf("pack: %v", err)
	}

	var got wire.VoiceHeader

	rest, err := wire.Unpack(frame, &got)
	if err != nil {
		t.Fatalf("unpack: %v", err)
	}

	if got != sent || !bytes.Equal(rest, pcm) {
		t.Fatalf("got %+v with %v, want %+v with %v", got, rest, sent, pcm)
	}
}

func TestUnpackRejectsShortFrames(t *testing.T) {
	t.Parallel()

	var header wire.AudioHeader

	for _, frame := range [][]byte{nil, {0}, {0, 9, '{'}, {0, 1, '{'}} {
		_, err := wire.Unpack(frame, &header)
		if err == nil {
			t.Fatalf("%v unpacked, want an error", frame)
		}
	}
}

func TestHelloTellsNoVoicesFromVoicesNotAskedAbout(t *testing.T) {
	t.Parallel()

	for _, tc := range []struct {
		hello string
		want  *[]string
	}{
		{hello: `{"type":"hello","targets":["en"]}`, want: nil},
		{hello: `{"type":"hello","targets":["en"],"voiceTargets":[]}`, want: &[]string{}},
		{hello: `{"type":"hello","targets":["en"],"voiceTargets":["en"]}`, want: &[]string{"en"}},
	} {
		var got wire.Command

		err := json.Unmarshal([]byte(tc.hello), &got)
		if err != nil {
			t.Fatalf("%s: %v", tc.hello, err)
		}

		if (got.VoiceTargets == nil) != (tc.want == nil) || (tc.want != nil && !slices.Equal(*got.VoiceTargets, *tc.want)) {
			t.Fatalf("%s: voice targets %v, want %v", tc.hello, got.VoiceTargets, tc.want)
		}
	}
}
