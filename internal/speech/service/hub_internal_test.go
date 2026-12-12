package service

import (
	"net/url"
	"testing"
)

func TestHubAddressEscapesEverySegment(t *testing.T) {
	t.Parallel()

	base, err := url.Parse("https://hub.example/mirror")
	if err != nil {
		t.Fatalf("hub address: %v", err)
	}

	cases := map[string]struct {
		file string
		want string
	}{
		"nested file": {
			file: "onnx/model_quantized.onnx",
			want: "https://hub.example/mirror/" + cacheRepo + "/resolve/" + testRevision + "/onnx/model_quantized.onnx",
		},
		"reserved characters": {
			file: "onnx/model?v=1#x%2F..%2F.onnx",
			want: "https://hub.example/mirror/" + cacheRepo + "/resolve/" + testRevision + "/onnx/model%3Fv=1%23x%252F..%252F.onnx",
		},
	}

	for label, tc := range cases {
		entry := manifestEntry{Repo: cacheRepo, Revision: testRevision, File: tc.file, Size: 1, SHA256: "", MD5: ""}

		file, err := parseManifestEntry(cacheRepo+"/"+tc.file, entry)
		if err != nil {
			t.Fatalf("%s: manifest entry: %v", label, err)
		}

		got := newHub(base).url(file)
		if got != tc.want {
			t.Errorf("%s: address %q, want %q", label, got, tc.want)
		}
	}
}
