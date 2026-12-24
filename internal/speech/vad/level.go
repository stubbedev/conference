package vad

import "math"

const (
	silenceDBFS    = -120.0
	levelledDBFS   = -26.0
	maxGainDB      = 40.0
	fallDBPerFrame = 3.0 * frame / Rate
	decade         = 10.0
	powerDB        = decade
	amplitudeDB    = 2 * decade
)

// leveller brings a speaker's audio to the level Silero hears best. Its
// probabilities fall with the level of the speech, and a microphone
// without automatic gain loses the start of its sentences that way.
type leveller struct {
	loudest float64
}

func (l *leveller) level(samples []float32) {
	l.loudest = max(dbfs(samples), l.loudest-fallDBPerFrame)

	gain := float32(math.Pow(decade, min(maxGainDB, max(0, levelledDBFS-l.loudest))/amplitudeDB))
	for i := range samples {
		samples[i] *= gain
	}
}

func dbfs(samples []float32) float64 {
	var sum float64
	for _, sample := range samples {
		sum += float64(sample) * float64(sample)
	}

	return max(silenceDBFS, powerDB*math.Log10(sum/float64(len(samples))))
}
