// Package sfu implements the transport-agnostic video core: a hub of live
// rooms where each member publishes on an upstream peer connection (and
// a second one while sharing its screen) and subscribes to every other
// member through per-source downstream peer connections. RTP packets are
// forwarded opaquely, which is what makes client-side end-to-end
// encryption possible: the server never holds media keys and only ever
// relays ciphertext.
//
// The forwarding design follows Galène (https://github.com/jech/galene):
// publishers offer upstream, the server offers downstream, ICE is
// trickled over the signaling channel, and keyframe requests travel as
// signaling messages that the server translates into upstream RTCP PLIs.
package sfu

import (
	"fmt"
	"log"
	"net"
	"net/netip"

	"github.com/pion/ice/v4"
	"github.com/pion/interceptor"
	"github.com/pion/interceptor/pkg/nack"
	"github.com/pion/interceptor/pkg/report"
	"github.com/pion/transport/v5"
	"github.com/pion/webrtc/v4"

	"github.com/stubbe/conference/internal/hostaddr"
	"github.com/stubbe/conference/internal/recvbuf"
	"github.com/stubbe/conference/internal/relay"
)

// Engine owns the pion API factories: one per kind of connection members
// publish on, one for the connections they watch others on.
type Engine struct {
	upstream   [upstreamCount]*webrtc.API
	downstream *webrtc.API

	mediaAddrs []relay.MediaAddr
}

// NewEngine builds the engine. All ICE traffic shares the UDP mux on
// udpPort (easy to publish through Docker or a firewall), or on ports the
// kernel picks when it is 0; externalIPs, when set, replace host candidates for NAT 1:1 setups.
// Every UDP socket the engine opens is sized by sockets. The returned
// cleanup closes the UDP mux.
func NewEngine(udpPort int, externalIPs []netip.Addr, sockets *recvbuf.Sizer) (*Engine, func(), error) {
	media, err := newMediaNet(sockets)
	if err != nil {
		return nil, nil, err
	}

	settingEngine, mediaAddrs, closeMux, err := newSettingEngine(media, udpPort, externalIPs)
	if err != nil {
		return nil, nil, err
	}

	engine, err := newEngine(settingEngine, mediaAddrs)
	if err != nil {
		closeMux()

		return nil, nil, err
	}

	return engine, closeMux, nil
}

// newEngine builds the engine on settingEngine with the SFU's codecs
// and interceptors.
func newEngine(settingEngine webrtc.SettingEngine, mediaAddrs []relay.MediaAddr) (*Engine, error) {
	var upstream [upstreamCount]*webrtc.API

	for which := range upstreamCount {
		api, err := newAPI(settingEngine, which.feedback())
		if err != nil {
			return nil, fmt.Errorf("sfu: %s api: %w", which, err)
		}

		upstream[which] = api
	}

	downstream, err := newAPI(settingEngine, feedbackReceiverEstimate)
	if err != nil {
		return nil, err
	}

	return &Engine{upstream: upstream, downstream: downstream, mediaAddrs: mediaAddrs}, nil
}

// congestionFeedback is what the server reports back for the browser's
// send-side bandwidth estimate.
type congestionFeedback int

const (
	// feedbackReceiverEstimate is REMB alone, without receiver reports.
	feedbackReceiverEstimate congestionFeedback = iota
	// feedbackTransportWide is REMB, receiver reports and transport-wide
	// congestion control feedback.
	feedbackTransportWide
)

func newAPI(settingEngine webrtc.SettingEngine, feedback congestionFeedback) (*webrtc.API, error) {
	mediaEngine, err := newMediaEngine()
	if err != nil {
		return nil, err
	}

	registry, err := newInterceptors()
	if err != nil {
		return nil, err
	}

	if feedback == feedbackTransportWide {
		err = configureTransportWideFeedback(mediaEngine, registry)
		if err != nil {
			return nil, err
		}
	}

	return webrtc.NewAPI(
		webrtc.WithSettingEngine(settingEngine),
		webrtc.WithMediaEngine(mediaEngine),
		webrtc.WithInterceptorRegistry(registry),
	), nil
}

// MediaAddrs lists the addresses the SFU announces on its UDP mux and
// the local sockets behind them, with the ports they are bound to.
func (e *Engine) MediaAddrs() []relay.MediaAddr {
	return e.mediaAddrs
}

// newSettingEngine opens every socket on sockets, binds the shared UDP
// mux and applies NAT rewrite rules. The returned cleanup releases the
// mux.
func newSettingEngine(
	sockets transport.Net,
	udpPort int,
	externalIPs []netip.Addr,
) (webrtc.SettingEngine, []relay.MediaAddr, func(), error) {
	settingEngine := webrtc.SettingEngine{}
	settingEngine.SetNet(sockets)

	noop := func() {}

	rules := make([]webrtc.ICEAddressRewriteRule, 0, len(externalIPs))
	for _, addr := range externalIPs {
		rules = append(rules, webrtc.ICEAddressRewriteRule{
			External:        []string{addr.String()},
			AsCandidateType: webrtc.ICECandidateTypeHost,
			Mode:            webrtc.ICEAddressRewriteReplace,
		})
	}

	if len(rules) > 0 {
		err := settingEngine.SetICEAddressRewriteRules(rules...)
		if err != nil {
			return settingEngine, nil, noop, fmt.Errorf("sfu: address rewrite %v: %w", externalIPs, err)
		}
	}

	mux, err := listenMux(sockets, udpPort)
	if err != nil {
		return settingEngine, nil, noop, err
	}

	settingEngine.SetICEUDPMux(mux)

	return settingEngine, mediaAddrs(mux.GetListenAddresses(), externalIPs), func() { _ = mux.Close() }, nil
}

func listenMux(sockets transport.Net, udpPort int) (*ice.MultiUDPMuxDefault, error) {
	addrs, err := hostaddr.List(sockets, muxCandidate)
	if err != nil {
		return nil, fmt.Errorf("sfu: ice mux addresses: %w", err)
	}

	muxes := make([]ice.UDPMux, 0, len(addrs))

	for _, addr := range addrs {
		local := &net.UDPAddr{IP: addr.AsSlice(), Port: udpPort, Zone: addr.Zone()}

		conn, listenErr := sockets.ListenUDP("udp", local)
		if hostaddr.LeftHost(listenErr) {
			log.Printf("sfu: ice mux: %s left the host between listing and binding it, not listening on it", addr)

			continue
		}

		if listenErr != nil {
			for _, mux := range muxes {
				_ = mux.Close()
			}

			return nil, fmt.Errorf("sfu: ice mux on %s: %w", local, listenErr)
		}

		muxes = append(muxes, ice.NewUDPMuxDefault(ice.UDPMuxParams{UDPConn: conn, Net: sockets}))
	}

	return ice.NewMultiUDPMuxDefault(muxes...), nil
}

func muxCandidate(iface *transport.Interface, addr netip.Addr) bool {
	switch {
	case iface.Flags&net.FlagLoopback != 0 || addr.IsLoopback():
		return false
	case addr.Is4():
		return true
	default:
		return !netip.MustParsePrefix("::/96").Contains(addr) && !netip.MustParsePrefix("fec0::/10").Contains(addr)
	}
}

// mediaAddrs pairs what the SFU announces with where it listens. With
// external IPs, each one is announced for the first local socket of
// its family (pion replaces every host candidate of that family with
// it); without, every local socket announces itself.
func mediaAddrs(listen []net.Addr, externalIPs []netip.Addr) []relay.MediaAddr {
	locals := make([]netip.AddrPort, 0, len(listen))

	for _, addr := range listen {
		udp, ok := addr.(*net.UDPAddr)
		if !ok {
			continue
		}

		local := udp.AddrPort()
		locals = append(locals, netip.AddrPortFrom(local.Addr().Unmap(), local.Port()))
	}

	out := make([]relay.MediaAddr, 0, len(locals))

	if len(externalIPs) == 0 {
		for _, local := range locals {
			out = append(out, relay.MediaAddr{Announced: local, Local: local})
		}

		return out
	}

	for _, external := range externalIPs {
		for _, local := range locals {
			if local.Addr().Is4() != external.Is4() {
				continue
			}

			out = append(out, relay.MediaAddr{Announced: netip.AddrPortFrom(external, local.Port()), Local: local})

			break
		}
	}

	return out
}

const (
	opusFmtp        = "minptime=10;useinbandfec=1;maxaveragebitrate=64000"
	opusClockRate   = 48_000
	opusChannels    = 2
	opusPayloadType = 111
	vp8PayloadType  = 96
	rtxPayloadType  = 97
	vp9PayloadType  = 98
	vp9RTXType      = 99
	vp9Fmtp         = "profile-id=0"
)

// registerCodecs offers exactly what end-to-end encryption can carry and
// the layer switch can read. The encryption worker leaves the first bytes
// of a VP8 frame and the Opus TOC byte in the clear; VP9's payload
// descriptor is written by the packetizer from the encoder's metadata, so
// it survives encryption whole. H.264 and AV1 packetizers parse the frame
// itself and would choke on ciphertext.
func registerCodecs(mediaEngine *webrtc.MediaEngine) error {
	videoFeedback := []webrtc.RTCPFeedback{
		{Type: "goog-remb", Parameter: ""},
		{Type: "ccm", Parameter: "fir"},
		{Type: "nack", Parameter: ""},
		{Type: "nack", Parameter: "pli"},
	}
	codecs := []struct {
		params webrtc.RTPCodecParameters
		kind   webrtc.RTPCodecType
	}{
		{codec(webrtc.MimeTypeOpus, opusClockRate, opusChannels, opusFmtp, nil, opusPayloadType), webrtc.RTPCodecTypeAudio},
		{codec(webrtc.MimeTypeVP8, videoClockRate, 0, "", videoFeedback, vp8PayloadType), webrtc.RTPCodecTypeVideo},
		{codec(webrtc.MimeTypeRTX, videoClockRate, 0, fmt.Sprintf("apt=%d", vp8PayloadType), nil, rtxPayloadType), webrtc.RTPCodecTypeVideo},
		{codec(webrtc.MimeTypeVP9, videoClockRate, 0, vp9Fmtp, videoFeedback, vp9PayloadType), webrtc.RTPCodecTypeVideo},
		{codec(webrtc.MimeTypeRTX, videoClockRate, 0, fmt.Sprintf("apt=%d", vp9PayloadType), nil, vp9RTXType), webrtc.RTPCodecTypeVideo},
	}

	for _, each := range codecs {
		err := mediaEngine.RegisterCodec(each.params, each.kind)
		if err != nil {
			return fmt.Errorf("sfu: register codec %s: %w", each.params.MimeType, err)
		}
	}

	return nil
}

func codec(
	mime string,
	clockRate uint32,
	channels uint16,
	fmtp string,
	feedback []webrtc.RTCPFeedback,
	payloadType webrtc.PayloadType,
) webrtc.RTPCodecParameters {
	return webrtc.RTPCodecParameters{
		MimeType:     mime,
		ClockRate:    clockRate,
		Channels:     channels,
		SDPFmtpLine:  fmtp,
		RTCPFeedback: feedback,
		PayloadType:  payloadType,
	}
}

// newMediaEngine registers the codecs and header extensions negotiated
// on every peer connection.
func newMediaEngine() (*webrtc.MediaEngine, error) {
	mediaEngine := &webrtc.MediaEngine{}

	err := registerCodecs(mediaEngine)
	if err != nil {
		return nil, err
	}

	extensions := []struct {
		uri   string
		types []webrtc.RTPCodecType
	}{
		{
			midExtensionURI,
			[]webrtc.RTPCodecType{webrtc.RTPCodecTypeAudio, webrtc.RTPCodecTypeVideo},
		},
		{
			"urn:ietf:params:rtp-hdrext:ssrc-audio-level",
			[]webrtc.RTPCodecType{webrtc.RTPCodecTypeAudio},
		},
		{
			"urn:ietf:params:rtp-hdrext:video-orientation",
			[]webrtc.RTPCodecType{webrtc.RTPCodecTypeVideo},
		},
		{rtpStreamIDURI, []webrtc.RTPCodecType{webrtc.RTPCodecTypeVideo}},
		{repairedRTPStreamIDURI, []webrtc.RTPCodecType{webrtc.RTPCodecTypeVideo}},
	}

	for _, ext := range extensions {
		for _, typ := range ext.types {
			capability := webrtc.RTPHeaderExtensionCapability{URI: ext.uri}

			err := mediaEngine.RegisterHeaderExtension(capability, typ)
			if err != nil {
				return nil, fmt.Errorf("sfu: register extension %s: %w", ext.uri, err)
			}
		}
	}

	return mediaEngine, nil
}

// newInterceptors builds the RTCP pipeline: NACK responses for viewers,
// NACK generation toward publishers, and sender reports.
func newInterceptors() (*interceptor.Registry, error) {
	registry := &interceptor.Registry{}

	responder, err := nack.NewResponderInterceptor()
	if err != nil {
		return nil, fmt.Errorf("sfu: nack responder: %w", err)
	}

	registry.Add(responder)

	generator, err := nack.NewGeneratorInterceptor()
	if err != nil {
		return nil, fmt.Errorf("sfu: nack generator: %w", err)
	}

	registry.Add(generator)

	senderReports, err := report.NewSenderInterceptor()
	if err != nil {
		return nil, fmt.Errorf("sfu: sender reports: %w", err)
	}

	registry.Add(senderReports)

	return registry, nil
}

func configureTransportWideFeedback(mediaEngine *webrtc.MediaEngine, registry *interceptor.Registry) error {
	receiverReports, err := report.NewReceiverInterceptor()
	if err != nil {
		return fmt.Errorf("sfu: receiver reports: %w", err)
	}

	registry.Add(receiverReports)

	err = webrtc.ConfigureTWCCSender(mediaEngine, registry)
	if err != nil {
		return fmt.Errorf("sfu: transport-wide congestion control feedback: %w", err)
	}

	return nil
}

// NewUpstreamPeerConnection creates the connection a member publishes up on.
func (e *Engine) NewUpstreamPeerConnection(up Upstream) (*webrtc.PeerConnection, error) {
	pc, err := e.upstream[up].NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return nil, fmt.Errorf("sfu: new %s peer connection: %w", up, err)
	}

	return pc, nil
}

// NewDownstreamPeerConnection creates a connection a member watches one source on.
func (e *Engine) NewDownstreamPeerConnection() (*webrtc.PeerConnection, error) {
	pc, err := e.downstream.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		return nil, fmt.Errorf("sfu: new downstream peer connection: %w", err)
	}

	return pc, nil
}

// newDownstreamSender creates a sender of track for a media section an
// existing downstream connection already has; transport is that
// connection's.
func (e *Engine) newDownstreamSender(track webrtc.TrackLocal, transport *webrtc.DTLSTransport) (*webrtc.RTPSender, error) {
	sender, err := e.downstream.NewRTPSender(track, transport)
	if err != nil {
		return nil, fmt.Errorf("sfu: new downstream sender: %w", err)
	}

	return sender, nil
}
