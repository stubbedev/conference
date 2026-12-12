package sfu

import (
	"errors"
	"fmt"
	"net"
	"os"
	"testing"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

const (
	contactWait       = 3 * time.Second
	hostPriorityRTP   = 2122262783
	maxDatagramLength = 1500

	rtcpComponent uint16 = 2
)

func loopbackPeer(t *testing.T) *webrtc.PeerConnection {
	t.Helper()

	settingEngine := webrtc.SettingEngine{}
	settingEngine.SetIncludeLoopbackCandidate(true)
	settingEngine.SetNetworkTypes([]webrtc.NetworkType{webrtc.NetworkTypeUDP4})
	settingEngine.SetIPFilter(func(ip net.IP) bool { return ip.IsLoopback() })
	settingEngine.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)

	peer, err := webrtc.NewAPI(webrtc.WithSettingEngine(settingEngine)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("new peer connection: %v", err)
	}

	t.Cleanup(func() { _ = peer.Close() })

	return peer
}

func publisherOffer(t *testing.T) webrtc.SessionDescription {
	t.Helper()

	publisher := loopbackPeer(t)

	_, err := publisher.AddTransceiverFromKind(webrtc.RTPCodecTypeVideo)
	if err != nil {
		t.Fatalf("publisher transceiver: %v", err)
	}

	offer, err := publisher.CreateOffer(nil)
	if err != nil {
		t.Fatalf("offer: %v", err)
	}

	err = publisher.SetLocalDescription(offer)
	if err != nil {
		t.Fatalf("publisher local description: %v", err)
	}

	return offer
}

func candidateSocket(t *testing.T) *net.UDPConn {
	t.Helper()

	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 0, Zone: ""})
	if err != nil {
		t.Fatalf("listen: %v", err)
	}

	t.Cleanup(func() { _ = conn.Close() })

	return conn
}

func hostCandidate(t *testing.T, conn *net.UDPConn, component uint16) webrtc.ICECandidateInit {
	t.Helper()

	addr, ok := conn.LocalAddr().(*net.UDPAddr)
	if !ok {
		t.Fatalf("udp socket bound to %v", conn.LocalAddr())
	}

	priority := hostPriorityRTP - int(component-ice.ComponentRTP)

	return webrtc.ICECandidateInit{
		Candidate: fmt.Sprintf("candidate:1 %d udp %d %s %d typ host", component, priority, addr.IP, addr.Port),
	}
}

func contacted(t *testing.T, conn *net.UDPConn) bool {
	t.Helper()

	err := conn.SetReadDeadline(time.Now().Add(contactWait))
	if err != nil {
		t.Fatalf("read deadline: %v", err)
	}

	_, _, err = conn.ReadFromUDP(make([]byte, maxDatagramLength))
	if errors.Is(err, os.ErrDeadlineExceeded) {
		return false
	}

	if err != nil {
		t.Fatalf("read: %v", err)
	}

	return true
}

func trickle(t *testing.T, stash *iceStash, server *webrtc.PeerConnection, candidates []webrtc.ICECandidateInit) {
	t.Helper()

	for _, candidate := range candidates {
		err := stash.add(server, candidate)
		if err != nil {
			t.Fatalf("add %q: %v", candidate.Candidate, err)
		}
	}
}

func answerTrickled(t *testing.T, server *webrtc.PeerConnection, candidates []webrtc.ICECandidateInit, staged bool) {
	t.Helper()

	stash := newICEStash()

	if staged {
		trickle(t, &stash, server, candidates)
	}

	err := server.SetRemoteDescription(publisherOffer(t))
	if err != nil {
		t.Fatalf("server remote description: %v", err)
	}

	err = stash.flush(server)
	if err != nil {
		t.Fatalf("flush: %v", err)
	}

	if !staged {
		trickle(t, &stash, server, candidates)
	}

	answer, err := server.CreateAnswer(nil)
	if err != nil {
		t.Fatalf("answer: %v", err)
	}

	err = server.SetLocalDescription(answer)
	if err != nil {
		t.Fatalf("server local description: %v", err)
	}
}

func TestConnectivityChecksSkipTheRTCPComponent(t *testing.T) {
	t.Parallel()

	for _, staged := range []bool{false, true} {
		t.Run(fmt.Sprintf("staged=%v", staged), func(t *testing.T) {
			t.Parallel()

			rtpSocket, rtcpSocket := candidateSocket(t), candidateSocket(t)

			answerTrickled(t, loopbackPeer(t), []webrtc.ICECandidateInit{
				hostCandidate(t, rtcpSocket, rtcpComponent),
				hostCandidate(t, rtpSocket, ice.ComponentRTP),
			}, staged)

			if !contacted(t, rtpSocket) {
				t.Fatal("the server never contacted the RTP component's candidate")
			}

			if contacted(t, rtcpSocket) {
				t.Error("the server contacted the RTCP component's candidate")
			}
		})
	}
}
