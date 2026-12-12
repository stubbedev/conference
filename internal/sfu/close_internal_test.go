package sfu

import (
	"errors"
	"strings"
	"testing"
)

var errStuckTransport = errors.New("dtls transport stuck")

type failingCloser struct{ err error }

func (c failingCloser) Close() error { return c.err }

func TestClosePeerConnectionNamesTheConnectionAndPurpose(t *testing.T) {
	t.Parallel()

	cause := errStuckTransport

	err := closePeerConnection(failingCloser{err: cause}, "down-abc", "as its member left")
	if !errors.Is(err, cause) {
		t.Fatalf("close error %v does not wrap the cause %v", err, cause)
	}

	for _, want := range []string{"down-abc", "as its member left"} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("close error %q does not name %q", err, want)
		}
	}

	err = closePeerConnection(failingCloser{err: nil}, "up-cam", "as its member left")
	if err != nil {
		t.Errorf("a clean close reported %v", err)
	}
}
