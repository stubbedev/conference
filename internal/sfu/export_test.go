package sfu

import (
	"errors"
	"fmt"
	"net"
	"time"

	"github.com/pion/webrtc/v4"

	"github.com/stubbe/conference/internal/recvbuf"
)

// NewLoopbackEngine builds an engine whose peers gather only the IPv4
// loopback candidate. Test peers run on the same host as the SFU, and
// gathering on every interface of a multi-homed machine multiplies the
// candidate pairs until ICE cannot finish its checks in time.
func NewLoopbackEngine() (*Engine, func(), error) {
	sockets, err := newMediaNet(recvbuf.NewSizer())
	if err != nil {
		return nil, nil, err
	}

	settingEngine := webrtc.SettingEngine{}
	settingEngine.SetNet(sockets)
	settingEngine.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	settingEngine.SetIncludeLoopbackCandidate(true)
	settingEngine.SetIPFilter(func(ip net.IP) bool { return ip.IsLoopback() })

	engine, err := newEngine(settingEngine, nil)
	if err != nil {
		return nil, nil, err
	}

	return engine, func() {}, nil
}

// BrowserMaxBitrate is the REMB that limits nothing.
const BrowserMaxBitrate = browserMaxBitrate

type RembTicks struct {
	Measure chan<- time.Time
	Repeat  chan<- time.Time
}

func NewHubWithRembTicks(cfg HubConfig) (*Hub, RembTicks) {
	measure := make(chan time.Time)
	repeat := make(chan time.Time)

	hub := NewHub(cfg)
	hub.rembTicks = func() rembTicks { return rembTicks{measure: measure, repeat: repeat, stop: func() {}} }

	return hub, RembTicks{Measure: measure, Repeat: repeat}
}

const MaxCaptionCiphertext = maxCaptionCiphertext

var errMemberGone = errors.New("member gone")

func (m *Member) DesyncDown(sourceID string, offer webrtc.SessionDescription) error {
	result := make(chan error, 1)

	m.enqueue(func() { result <- m.downs[sourceID].pc.SetRemoteDescription(offer) })

	select {
	case err := <-result:
		return err
	case <-m.done:
		return fmt.Errorf("desync down-%s: %w", sourceID, errMemberGone)
	}
}

const MaxAnswerRefusals = maxAnswerRefusals

const MsgBarrier = "barrier"

func (m *Member) Barrier() {
	m.enqueue(func() { m.send(Message{Type: MsgBarrier}) })
}
