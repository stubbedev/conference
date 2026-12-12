package sfu

import (
	"crypto/rand"
	"crypto/subtle"
	"errors"
	"fmt"
	"io"
	"log"
	"maps"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
	"github.com/pion/ice/v4"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"

	"github.com/stubbe/conference/internal/relay"
)

// Kind labels what a published track carries, as the client announces
// it in offer metadata: one of the constants below, or a translated voice
// (KindTranslationPrefix and a language).
type Kind string

// The kinds of a member's own microphone, camera and shared screen.
const (
	KindAudio       Kind = "audio"
	KindCamera      Kind = "camera"
	KindScreen      Kind = "screen"
	KindScreenAudio Kind = "screen-audio"
)

// known reports whether the client may announce a track as kind.
func (k Kind) known() bool {
	if k == KindAudio || k == KindCamera || k == KindScreen || k == KindScreenAudio {
		return true
	}

	lang, translation := strings.CutPrefix(string(k), KindTranslationPrefix)

	return translation && lang != ""
}

// layered reports whether a track of this kind is published as simulcast
// layers a viewer can choose between.
func (k Kind) layered() bool {
	return k == KindCamera || k == KindScreen
}

// Moderation actions a privileged member can request for another member.
const (
	ActionMute   = "mute"
	ActionCam    = "cam"
	ActionScreen = "screen"
	ActionKick   = "kick"
	// ActionLang sets the target's live-translation language, sealed with
	// the room's chat key like their own lang message; they can change it back.
	ActionLang = "lang"
)

// Internal tuning knobs.
const (
	taskQueueDepth = 64

	maxAnswerRefusals = 3

	// Minimum spacing between keyframe requests forwarded for one
	// viewer, so a PLI burst cannot thrash the publisher's encoder.
	keyframeRequestInterval = 200 * time.Millisecond

	// Downlink rate control, following Galène's rtpconn: a per-viewer
	// loss-driven estimate clamped by the viewer's REMB, aggregated as
	// the minimum across viewers and fed back to the publisher. Sending
	// whatever the publisher can floods constrained mobile downlinks into
	// a frozen picture no keyframe relay can recover.
	minViewerBitrate    = 9_600
	minPublisherBitrate = 100_000
	rembInterval        = time.Second
	rembRepeatInterval  = 100 * time.Millisecond

	// The SSRC the server names itself by in the feedback it sends a
	// publisher, on a connection where it sends no media of its own.
	feedbackSenderSSRC = 1

	// A simulcast layer without packets for this long counts as paused.
	// A camera sends at a steady rate, so a second of silence means its
	// encoder stopped the layer. A shared screen that does not change is
	// sent as one repeated frame a second, so its layers are only paused
	// after several seconds without any.
	cameraLayerIdleAfter = time.Second
	screenLayerIdleAfter = 4 * time.Second
)

// Sentinel errors surfaced to signaling clients and the API layer.
var (
	ErrRoomFull   = errors.New("sfu: room full")
	errRoomClosed = errors.New("sfu: room closed")
	ErrBadRequest = errors.New("sfu: bad request")
	ErrForbidden  = errors.New("sfu: moderator access required")

	errAnswersRefused = errors.New("sfu: every answer was refused")

	// ErrRecordingActive rejects a second recorder while one is announced.
	ErrRecordingActive = errors.New("sfu: the call is already being recorded")
)

// TrackInfo maps an SDP media section to a logical stream kind so the
// client can label incoming transceivers without parsing the SDP.
type TrackInfo struct {
	Mid  string `json:"mid"`
	Kind Kind   `json:"kind"`
}

// MemberInfo is a member as seen by signaling peers.
type MemberInfo struct {
	ID      string `json:"id"`
	Short   uint32 `json:"short"`
	Name    string `json:"name"`
	Mic     bool   `json:"mic"`
	Cam     bool   `json:"cam"`
	Sharing bool   `json:"sharing"`
}

// JoinRequest carries the persisted room attributes the hub needs to
// spawn a live room.
type JoinRequest struct {
	Slug       string
	RoomName   string
	MemberName string
	MaxMembers int
	Priv       bool

	// Host is the hostname the member reached signaling on; its TURN
	// URLs point there.
	Host string

	// Resume is the token from an earlier welcome. A member still in
	// the room under that token is a stale connection of the same
	// client and is replaced by the new one.
	Resume string
}

// Message is a frame exchanged over the signaling WebSocket. Only the
// fields relevant to Type are meaningful, and a frame to a member is
// written in its type's shape (see MarshalJSON).
type Message struct {
	Type MessageType `json:"type"`

	// join
	Room    string `json:"room"`
	Session string `json:"session"`
	Name    string `json:"name"`

	// join (the token to resume with) and welcome (the token to resume
	// this membership later)
	Resume string `json:"resume"`

	// member-joined: the stale member this one replaces
	Replaces string `json:"replaces"`

	// member events
	ID    string `json:"id"`
	Short uint32 `json:"short"`

	// welcome
	Self    *MemberInfo  `json:"self"`
	Members []MemberInfo `json:"members"`

	ICEServers []relay.ICEServer `json:"iceServers"`

	// media (PC names the peer connection: an upstream such as "up" or
	// "up-screen", or "down-<source>"; close names an upstream to drop)
	PC        string                   `json:"pc"`
	SDP       string                   `json:"sdp"`
	Tracks    []TrackInfo              `json:"tracks"`
	Candidate *webrtc.ICECandidateInit `json:"candidate"`

	// pli / state / chat
	Member  string `json:"member"`
	Mic     bool   `json:"mic"`
	Cam     bool   `json:"cam"`
	Sharing bool   `json:"sharing"`
	From    string `json:"from"`
	IV      string `json:"iv"`
	CT      string `json:"ct"`
	TS      int64  `json:"ts"`

	// recording announce and state (Recorder in welcome replays the
	// flag to late joiners)
	On       bool   `json:"on"`
	Recorder string `json:"recorder"`

	// live translation: TranslatingBy in welcome replays the room mode (the
	// member who switched it on; empty when off); translate-token carries
	// this member's token for the speech stream
	TranslatingBy string `json:"translatingBy"`
	Token         string `json:"token"`

	// layer (Member names the source, Kind its camera or screen, Layer
	// is a simulcast rid)
	Kind  Kind   `json:"kind"`
	Layer string `json:"layer"`

	// layers: which encodings of the publisher's track (Mid on the
	// upstream named by PC) any viewer wants, indexed low to high
	Mid    string `json:"mid"`
	Active []bool `json:"active"`

	// moderate
	Target string `json:"target"`
	Action string `json:"action"`

	// error (PC, when set, names the connection whose negotiation the
	// error ended)
	Code string `json:"code"`
	Text string `json:"text"`
}

// Hub holds all live rooms.
type Hub struct {
	cfg       HubConfig
	rembTicks func() rembTicks

	mu    sync.Mutex
	rooms map[string]*Room
}

// HubConfig wires the hub to an engine and applies limits.
type HubConfig struct {
	Engine     *Engine
	Relay      *relay.Credentials
	MaxMembers int

	// Speech streams a member's speech to the speech service; nil means
	// no server-side streams, as when every browser translates on its
	// own machine.
	Speech SpeechTokens

	// Translate lets a room switch live translation on. It is about the
	// room mode, not about which machine runs the engines.
	Translate bool
}

// NewHub creates an empty hub.
func NewHub(cfg HubConfig) *Hub {
	return &Hub{cfg: cfg, rembTicks: wallRembTicks, rooms: map[string]*Room{}, mu: sync.Mutex{}}
}

// JoinRoom joins the live room, creating it if necessary.
func (h *Hub) JoinRoom(req JoinRequest, send func(Message)) (*Member, error) {
	room := h.liveRoom(req)

	member, err := room.join(req, send)
	if !errors.Is(err, errRoomClosed) {
		return member, err
	}

	h.drop(room)

	return h.liveRoom(req).join(req, send)
}

// MemberLive reports whether id is a member currently in a call.
func (h *Hub) MemberLive(id string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()

	for _, room := range h.rooms {
		if room.member(id) != nil {
			return true
		}
	}

	return false
}

// LiveCount returns the number of connected members in a live room.
func (h *Hub) LiveCount(slug string) int {
	h.mu.Lock()
	defer h.mu.Unlock()

	if room := h.rooms[slug]; room != nil {
		room.mu.Lock()
		defer room.mu.Unlock()

		return len(room.members)
	}

	return 0
}

// CloseRoom disconnects every member of a live room and forgets it.
func (h *Hub) CloseRoom(slug string) bool {
	h.mu.Lock()

	room := h.rooms[slug]

	delete(h.rooms, slug)
	h.mu.Unlock()

	if room == nil {
		return false
	}

	for _, member := range room.shut() {
		member.send(Message{Type: msgError, Code: "room-closed", Text: "This room was closed by the operator."})

		member.Leave()
	}

	return true
}

// CloseAll disconnects every live room (server shutdown).
func (h *Hub) CloseAll() {
	h.mu.Lock()

	rooms := slices.Collect(maps.Values(h.rooms))

	h.rooms = map[string]*Room{}
	h.mu.Unlock()

	for _, room := range rooms {
		for _, member := range room.shut() {
			member.Leave()
		}
	}
}

func (h *Hub) liveRoom(req JoinRequest) *Room {
	h.mu.Lock()
	defer h.mu.Unlock()

	if room := h.rooms[req.Slug]; room != nil {
		return room
	}

	limit := req.MaxMembers
	if limit <= 0 {
		limit = h.cfg.MaxMembers
	}

	room := &Room{
		slug: req.Slug, name: req.RoomName,
		limit: limit, cfg: &h.cfg,
		members: map[string]*Member{}, hub: h,
		mu: sync.Mutex{}, nextShort: 0, recorder: "", translatingBy: "", rembStop: nil, closed: false,
	}
	h.rooms[req.Slug] = room

	return room
}

func (h *Hub) drop(room *Room) {
	h.mu.Lock()
	defer h.mu.Unlock()

	if h.rooms[room.slug] == room {
		delete(h.rooms, room.slug)
	}
}

// Room is a live conference. It exists only while members are present.
type Room struct {
	slug  string
	name  string
	limit int
	cfg   *HubConfig
	hub   *Hub

	mu            sync.Mutex
	members       map[string]*Member
	nextShort     uint32
	recorder      string
	translatingBy string

	rembStop chan struct{}
	closed   bool
}

func (r *Room) snapshot() []*Member {
	r.mu.Lock()
	defer r.mu.Unlock()

	return slices.Collect(maps.Values(r.members))
}

func (r *Room) shut() []*Member {
	r.mu.Lock()
	defer r.mu.Unlock()

	r.closed = true

	return slices.Collect(maps.Values(r.members))
}

func (r *Room) member(id string) *Member {
	r.mu.Lock()
	defer r.mu.Unlock()

	return r.members[id]
}

func newMember(room *Room, short uint32, req JoinRequest, send func(Message)) *Member {
	return &Member{
		ID:     uuid.NewString(),
		Short:  short,
		Name:   req.MemberName,
		room:   room,
		priv:   req.Priv,
		send:   send,
		resume: rand.Text(),
		tasks:  make(chan func(), taskQueueDepth),
		done:   make(chan struct{}),
		once:   sync.Once{},
		mu:     sync.RWMutex{},
		ups:    [upstreamCount]*UpPeer{},
		downs:  map[string]*DownPeer{},
		state:  State{Mic: false, Cam: false, Sharing: false},

		layerPrefs:     map[layeredStream]int{},
		answerRefusals: map[string]int{},
	}
}

// takeResumable removes and returns the member holding token, the
// stale connection of a client that is rejoining. Called with r.mu held.
func (r *Room) takeResumable(token string) *Member {
	if token == "" {
		return nil
	}

	for id, member := range r.members {
		if subtle.ConstantTimeCompare([]byte(member.resume), []byte(token)) == 1 {
			delete(r.members, id)

			return member
		}
	}

	return nil
}

// admission is the room state a join captured under the room lock.
type admission struct {
	member        *Member
	stale         *Member
	peers         []*Member
	translatingBy string
	rembStop      <-chan struct{}
}

type departure struct {
	member       *Member
	remaining    []*Member
	recorderLeft bool
	rembStop     chan struct{}
	emptied      bool
}

// handOverRoles gives the member that replaces stale the recording and
// translating roles stale held.
func (r *Room) handOverRoles(stale, member *Member) {
	if r.recorder == stale.ID {
		r.recorder = member.ID
	}

	if r.translatingBy == stale.ID {
		r.translatingBy = member.ID
	}
}

// admit adds a new member, replacing the stale member that holds the
// request's resume token (a rejoining client) and handing it any
// recording that member was announcing.
func (r *Room) admit(req JoinRequest, send func(Message)) (admission, error) {
	r.mu.Lock()
	defer r.mu.Unlock()

	if r.closed {
		return admission{}, errRoomClosed
	}

	stale := r.takeResumable(req.Resume)

	if r.limit > 0 && len(r.members) >= r.limit {
		if stale != nil {
			r.members[stale.ID] = stale
		}

		return admission{}, ErrRoomFull
	}

	r.nextShort++

	member := newMember(r, r.nextShort, req, send)

	if stale != nil {
		r.handOverRoles(stale, member)
	}

	peers := slices.Collect(maps.Values(r.members))

	others := make([]MemberInfo, 0, len(peers))
	for _, peer := range peers {
		others = append(others, peer.Info())
	}

	r.members[member.ID] = member

	var rembStop chan struct{}
	if r.rembStop == nil {
		rembStop = make(chan struct{})
		r.rembStop = rembStop
	}

	self := member.Info()

	member.send(Message{
		Type: msgWelcome, Self: &self, Members: others, Recorder: r.recorder, TranslatingBy: r.translatingBy,
		ICEServers: r.cfg.Relay.ICEServers(req.Host, member.ID), Resume: member.resume,
	})

	return admission{
		member: member, stale: stale, peers: peers,
		translatingBy: r.translatingBy, rembStop: rembStop,
	}, nil
}

func (r *Room) join(req JoinRequest, send func(Message)) (*Member, error) {
	adm, err := r.admit(req, send)
	if err != nil {
		return nil, err
	}

	member := adm.member

	go member.run()

	replaces := ""
	if adm.stale != nil {
		replaces = adm.stale.ID
	}

	r.broadcastExcept(member.ID, Message{
		Type: msgMemberJoined, ID: member.ID, Short: member.Short, Name: member.Name, Replaces: replaces,
	})

	// While live translation is on, a joiner translates its own speech too.
	if adm.translatingBy != "" {
		member.sendSpeechToken()
	}

	if adm.stale != nil {
		r.depart(departure{member: adm.stale, remaining: adm.peers, recorderLeft: false, rembStop: nil, emptied: false})
		adm.stale.Leave()
	}

	if adm.rembStop != nil {
		r.startRembTicker(adm.rembStop)
	}

	// Subscribe to every existing publisher.
	for _, peer := range adm.peers {
		sourceID := peer.ID

		member.enqueue(func() { member.ensureDownPeer(sourceID) })
	}

	return member, nil
}

func (r *Room) removeMember(member *Member) {
	left, removed := r.remove(member)
	if removed {
		r.depart(left)
	}
}

func (r *Room) remove(member *Member) (departure, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()

	if r.members[member.ID] != member {
		return departure{member: nil, remaining: nil, recorderLeft: false, rembStop: nil, emptied: false}, false
	}

	delete(r.members, member.ID)

	left := departure{
		member: member, remaining: slices.Collect(maps.Values(r.members)),
		recorderLeft: r.recorder == member.ID, rembStop: nil, emptied: len(r.members) == 0,
	}

	if left.recorderLeft {
		r.recorder = ""
	}

	if left.emptied {
		left.rembStop = r.rembStop
		r.rembStop = nil
		r.closed = true
	}

	return left, true
}

func (r *Room) depart(left departure) {
	leftID := left.member.ID

	for _, peer := range left.remaining {
		peer.enqueue(func() { peer.onPeerLeft(leftID) })
	}

	if left.rembStop != nil {
		close(left.rembStop)
	}

	if left.emptied {
		r.hub.drop(r)
	}

	if left.recorderLeft {
		r.broadcast(Message{Type: msgRecording, From: leftID, On: false})
	}

	r.broadcast(Message{Type: msgMemberLeft, ID: leftID})
}

// claimRecording makes id the room's single announced recorder and
// reports whether the announce was allowed at all and whether it
// changed the state: the recorder re-announcing is a no-op, so no
// duplicate event reaches the room.
func (r *Room) claimRecording(id string) (bool, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()

	if r.recorder != "" && r.recorder != id {
		return false, false
	}

	changed := r.recorder != id
	r.recorder = id

	return changed, true
}

// releaseRecording clears the announced recorder and reports whether id
// actually held it.
func (r *Room) releaseRecording(id string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()

	if r.recorder != id {
		return false
	}

	r.recorder = ""

	return true
}

// broadcast sends msg to every member.
func (r *Room) broadcast(msg Message) {
	for _, m := range r.snapshot() {
		m.send(msg)
	}
}

// broadcastExcept sends msg to every member except exceptID.
func (r *Room) broadcastExcept(exceptID string, msg Message) {
	for _, m := range r.snapshot() {
		if m.ID != exceptID {
			m.send(msg)
		}
	}
}

// startRembTicker periodically measures every publisher connection and
// feeds each the bandwidth it may use via REMB, and repeats the REMB in
// between on the connections whose estimate it is, which a network route
// change resets until the next REMB arrives.
func (r *Room) startRembTicker(stop <-chan struct{}) {
	ticks := r.hub.rembTicks()

	go func() {
		defer ticks.stop()

		for {
			select {
			case <-stop:
				return
			case <-ticks.measure:
				r.sendRemb(time.Now())
				r.adaptLayers()
			case <-ticks.repeat:
				r.repeatRemb()
			}
		}
	}()
}

type rembTicks struct {
	measure <-chan time.Time
	repeat  <-chan time.Time
	stop    func()
}

func wallRembTicks() rembTicks {
	measure := time.NewTicker(rembInterval)
	repeat := time.NewTicker(rembRepeatInterval)

	return rembTicks{measure: measure.C, repeat: repeat.C, stop: func() {
		measure.Stop()
		repeat.Stop()
	}}
}

func (r *Room) sendRemb(now time.Time) {
	for _, peer := range r.snapshot() {
		for _, upPeer := range peer.upstreamPeers() {
			upPeer.sendRemb(now)
		}
	}
}

func (r *Room) repeatRemb() {
	for _, peer := range r.snapshot() {
		for _, upPeer := range peer.upstreamPeers() {
			upPeer.repeatRemb()
		}
	}
}

// sendRemb closes one measurement period of this connection and feeds it
// the bandwidth it may use, so each upstream's estimate follows only the
// tracks it carries and the link they share.
func (up *UpPeer) sendRemb(now time.Time) {
	sample := up.measure(now)

	if up.which.feedback() == feedbackReceiverEstimate {
		up.uplink = up.uplink.next(sample)
	}

	up.feedLimit()
}

func (up *UpPeer) repeatRemb() {
	if up.which.feedback() == feedbackReceiverEstimate {
		up.feedLimit()
	}
}

func (up *UpPeer) feedLimit() {
	limit := up.viewerLimit()
	if up.which.feedback() == feedbackReceiverEstimate {
		limit = limit.tighter(up.uplink.limit)
	}

	ssrcs := up.videoSSRCs()
	if len(ssrcs) == 0 {
		return
	}

	bitrate, send := rembFor(up.which.feedback(), limit, up.rembCapped)
	if !send {
		return
	}

	up.rembCapped = limit.bound

	up.writeRemb(bitrate, ssrcs)
}

func (up *UpPeer) writeRemb(bitrate uint64, ssrcs []uint32) {
	packet := &rtcp.ReceiverEstimatedMaximumBitrate{
		SenderSSRC: feedbackSenderSSRC,
		Bitrate:    float32(bitrate),
		SSRCs:      ssrcs,
	}

	err := up.pc.WriteRTCP([]rtcp.Packet{packet})
	if err != nil {
		log.Printf("room %s member %.6s %s: remb: %v", up.member.room.slug, up.member.ID, up.which, err)
	}
}

// measure closes the period since the previous one: every track learns
// the rate it delivered, and the connection gets what all of them
// delivered together. The connection's first period only counts from its
// first packet: spread over the whole period, the burst a share starts
// with reads as a fraction of its rate, and loss in it would cut the
// estimate down to that fraction.
func (up *UpPeer) measure(now time.Time) linkSample {
	elapsed := measuredSince(up.sampledAt, up.flowing.Load(), now)
	up.sampledAt = now

	var link receiveTotals

	for _, track := range up.trackSnapshot() {
		arrived := track.measure()
		track.delivered.Store(linkSample{arrived: arrived, elapsed: elapsed}.bitrate())
		link = link.plus(arrived)
	}

	return linkSample{arrived: link, elapsed: elapsed}
}

// adaptLayers closes one adaptation period for every simulcast track:
// viewers move between layers as the publisher pauses or resumes
// encodings and as their own loss changes, and the layers someone is
// waiting to switch to get a keyframe request.
func (r *Room) adaptLayers() {
	now := time.Now()

	for _, source := range r.snapshot() {
		for _, track := range source.publishedTracks() {
			if !track.simulcast {
				continue
			}

			r.requestLayerKeyframes(source, track, track.retarget(now, true))

			if wanted, changed := track.updateDemand(now); changed {
				source.send(Message{Type: msgLayers, PC: track.key.up.PCID(), Mid: track.key.mid, Active: wanted[:]})
			}
		}
	}
}

// requestLayerKeyframes asks the publisher for keyframes on the given
// layers of one track.
func (r *Room) requestLayerKeyframes(source *Member, track *UpTrack, layers []int) {
	if len(layers) == 0 {
		return
	}

	source.requestPLI(track.key.up, track.layerSSRCs(layers))
}

// requestViewerKeyframe asks a publisher for a keyframe on the layer of
// one track a viewer lost packets of.
func (r *Room) requestViewerKeyframe(sourceID string, track *UpTrack, layer int) {
	source := r.member(sourceID)
	if source == nil {
		return
	}

	r.requestLayerKeyframes(source, track, []int{layer})
}

// notifyTracksAdded tells every other member to subscribe to any new
// tracks of source. Called after an upstream renegotiation.
func (r *Room) notifyTracksAdded(source *Member) {
	for _, member := range r.snapshot() {
		if member.ID == source.ID {
			continue
		}

		member.enqueue(func() { member.ensureDownPeer(source.ID) })
	}
}

// notifyTracksRemoved tells every other member to drop tracks of sourceID.
func (r *Room) notifyTracksRemoved(sourceID string, keys []trackKey) {
	if len(keys) == 0 {
		return
	}

	for _, member := range r.snapshot() {
		if member.ID == sourceID {
			continue
		}

		member.enqueue(func() { member.removeDownTracks(sourceID, keys) })
	}
}

// requestKeyframe asks a publisher to produce fresh keyframes on every
// upstream. Safe from any goroutine; the write happens on the
// publisher's task loop so it cannot race an upstream renegotiation.
func (r *Room) requestKeyframe(sourceID string) {
	source := r.member(sourceID)
	if source == nil {
		return
	}

	source.enqueue(func() {
		for _, up := range source.upstreamPeers() {
			up.requestKeyframe()
		}
	})
}

// Member is one connected participant: the upstream peer connections
// that publish their media and one downstream peer connection per source
// they subscribe to.
type Member struct {
	ID    string
	Short uint32
	Name  string

	room   *Room
	priv   bool
	send   func(Message)
	resume string

	tasks chan func()
	done  chan struct{}
	once  sync.Once

	// mu guards ups and state for readers on other goroutines (members
	// subscribing to this one, the REMB ticker, room joins); both are
	// mutated only on this member's own task loop.
	mu sync.RWMutex

	ups   [upstreamCount]*UpPeer
	downs map[string]*DownPeer
	state State

	// layerPrefs maps a source's simulcast streams to the highest layer
	// this member's layout can use; guarded by mu.
	layerPrefs map[layeredStream]int

	answerRefusals map[string]int
}

// layeredStream names one simulcast stream of a source: its camera or
// its shared screen, which a layout sizes independently.
type layeredStream struct {
	source string
	kind   Kind
}

// State mirrors a member's UI toggles for remote indicators.
type State struct {
	Mic     bool
	Cam     bool
	Sharing bool
}

// Info returns the wire representation of the member.
func (m *Member) Info() MemberInfo {
	m.mu.RLock()

	state := m.state

	m.mu.RUnlock()

	return MemberInfo{ID: m.ID, Short: m.Short, Name: m.Name, Mic: state.Mic, Cam: state.Cam, Sharing: state.Sharing}
}

// Handle queues a signaling message for processing on the member's own
// goroutine, serializing every peer connection mutation.
func (m *Member) Handle(msg Message) {
	m.enqueue(func() { m.apply(msg) })
}

// Leave tears the member down: peer connections close, forwarding stops,
// peers are notified. The member's own goroutine runs the teardown
// exactly once, after which queued tasks are dropped.
func (m *Member) Leave() {
	m.once.Do(func() { close(m.done) })
}

// upstream returns one of the member's publisher connections, if open.
// Safe from any goroutine; the fields are swapped only on the member's
// own task loop.
func (m *Member) upstream(which Upstream) *UpPeer {
	m.mu.RLock()
	defer m.mu.RUnlock()

	return m.ups[which]
}

// upstreamPeers returns the member's open publisher connections in a
// fixed order. Safe from any goroutine.
func (m *Member) upstreamPeers() []*UpPeer {
	m.mu.RLock()
	defer m.mu.RUnlock()

	peers := make([]*UpPeer, 0, upstreamCount)

	for _, up := range m.ups {
		if up != nil {
			peers = append(peers, up)
		}
	}

	return peers
}

// publishedTracks returns every track the member publishes, across its
// upstream connections. Safe from any goroutine.
func (m *Member) publishedTracks() []*UpTrack {
	var tracks []*UpTrack

	for _, up := range m.upstreamPeers() {
		tracks = append(tracks, up.trackSnapshot()...)
	}

	return tracks
}

// requestPLI asks one upstream for keyframes on ssrcs. Safe from any
// goroutine; the write happens on the member's task loop.
func (m *Member) requestPLI(which Upstream, ssrcs []uint32) {
	m.enqueue(func() {
		if up := m.upstream(which); up != nil {
			up.sendPLI(ssrcs)
		}
	})
}

// setUpstream installs or clears one publisher connection. Only called on
// the member's own task loop; the lock publishes the write to upstream()
// readers everywhere.
func (m *Member) setUpstream(which Upstream, up *UpPeer) {
	m.mu.Lock()
	defer m.mu.Unlock()

	m.ups[which] = up
}

// setStateIfChanged records the member's UI state and reports whether it
// changed.
func (m *Member) setStateIfChanged(next State) bool {
	m.mu.Lock()
	defer m.mu.Unlock()

	if m.state == next {
		return false
	}

	m.state = next

	return true
}

func (m *Member) run() {
	for {
		select {
		case <-m.done:
			m.teardown()

			return
		case task := <-m.tasks:
			task()
		}
	}
}

func (m *Member) enqueue(task func()) {
	select {
	case m.tasks <- task:
	case <-m.done:
	}
}

func (m *Member) logError(code string, err error) {
	log.Printf("room %s member %s: %s: %v", m.room.slug, m.ID, code, err)
}

func (m *Member) fail(code string, err error) {
	m.logError(code, err)
	m.send(Message{Type: msgError, Code: code, Text: err.Error()})
}

func (m *Member) failNegotiation(pcID string, code string, err error) {
	log.Printf("room %s member %s: %s on %s: %v", m.room.slug, m.ID, code, pcID, err)
	m.send(Message{Type: msgError, PC: pcID, Code: code, Text: err.Error()})
}

func (m *Member) apply(msg Message) { //nolint:cyclop // one flat case per signaling message type.
	switch msg.Type {
	case msgOffer:
		m.handleUpOffer(msg)
	case msgClose:
		m.handleUpClose(msg)
	case msgAnswer:
		m.handleDownAnswer(msg)
	case msgIce:
		m.handleICE(msg)
	case msgPli:
		m.handlePLI(msg)
	case msgState:
		m.handleState(msg)
	case msgChat:
		m.handleChat(msg)
	case msgRecord:
		m.handleRecord(msg)
	case msgModerate:
		m.handleModerate(msg)
	case msgLayer:
		m.handleLayer(msg)
	case msgLang:
		m.handleLang(msg)
	case msgCaption:
		m.handleCaption(msg)
	case msgTranslate:
		m.handleTranslate(msg)
	case msgTranslateTokenRequest:
		m.handleTokenRequest()
	case msgJoin:
		m.fail("bad-type", fmt.Errorf("%w: %s after the member joined", ErrBadRequest, msg.Type))
	case msgWelcome, msgMemberJoined, msgMemberLeft, msgMemberState, msgError, msgRecording, msgTranslating,
		msgLayers, msgForced, msgKicked, msgTranslateToken:
		m.fail("bad-type", fmt.Errorf("%w: %s is a message the server sends", ErrBadRequest, msg.Type))
	}
}

// handleLayer records the highest simulcast layer this member's layout
// can use for one stream of a source (a filmstrip thumbnail needs far
// less than a pinned tile) and retargets that stream at once.
func (m *Member) handleLayer(msg Message) {
	layer, ok := layerOf(msg.Layer)
	if msg.Layer == "" || !ok || msg.Member == "" || !msg.Kind.layered() {
		m.fail("bad-layer", fmt.Errorf("%w: layer %q of %q for source %q", ErrBadRequest, msg.Layer, msg.Kind, msg.Member))

		return
	}

	m.mu.Lock()
	m.layerPrefs[layeredStream{source: msg.Member, kind: msg.Kind}] = layer
	m.mu.Unlock()

	source := m.room.member(msg.Member)
	if source == nil {
		return
	}

	for _, track := range source.publishedTracks() {
		if !track.simulcast || track.kind != msg.Kind {
			continue
		}

		track.setViewerPreference(m.ID, layer)
		m.room.requestLayerKeyframes(source, track, track.retarget(time.Now(), false))
	}
}

// layerPreference is the layout preference for one stream of a source,
// defaulting to the highest layer.
func (m *Member) layerPreference(sourceID string, kind Kind) int {
	m.mu.RLock()
	defer m.mu.RUnlock()

	if layer, ok := m.layerPrefs[layeredStream{source: sourceID, kind: kind}]; ok {
		return layer
	}

	return layerHigh
}

func (m *Member) handleDownAnswer(msg Message) {
	down := m.downs[strings.TrimPrefix(msg.PC, "down-")]
	if down == nil {
		return
	}

	down.applyAnswer(msg.SDP, m)
}

func (m *Member) handlePLI(msg Message) {
	m.room.requestKeyframe(msg.Member)
}

func (m *Member) handleState(msg Message) {
	next := State{Mic: msg.Mic, Cam: msg.Cam, Sharing: msg.Sharing}
	if !m.setStateIfChanged(next) {
		return
	}

	m.room.broadcastExcept(m.ID, Message{
		Type: msgMemberState, ID: m.ID,
		Mic: next.Mic, Cam: next.Cam, Sharing: next.Sharing,
	})
}

func (m *Member) handleChat(msg Message) {
	if msg.IV == "" || msg.CT == "" || len(msg.CT) > 16<<10 {
		m.fail("bad-chat", ErrBadRequest)

		return
	}

	m.room.broadcastExcept(m.ID, Message{
		Type: msgChat, From: m.ID, IV: msg.IV, CT: msg.CT, TS: time.Now().UnixMilli(),
	})
}

// handleRecord toggles this member's local-recording announcement.
// Recording itself happens entirely in the announcing browser — the SFU
// never sees plaintext media — so the flag exists only to drive the
// consent badge every participant must see. It is therefore tracked
// like any other room state: one recorder at a time, open to every
// member, replayed to late joiners and cleared when the recorder leaves.
func (m *Member) handleRecord(msg Message) {
	if msg.On {
		changed, allowed := m.room.claimRecording(m.ID)
		if !allowed {
			m.fail("record-busy", ErrRecordingActive)

			return
		}

		if !changed {
			return
		}
	} else if !m.room.releaseRecording(m.ID) {
		return
	}

	m.room.broadcast(Message{Type: msgRecording, From: m.ID, On: msg.On})
}

// handleModerate applies a privileged member's action against another
// member: media actions instruct the target's client to disable the
// track, kick also removes the target from the room.
func (m *Member) handleModerate(msg Message) {
	if !m.priv {
		m.fail("not-allowed", ErrForbidden)

		return
	}

	target := m.room.member(msg.Target)
	if target == nil || target.ID == m.ID {
		m.fail("bad-target", ErrBadRequest)

		return
	}

	switch msg.Action {
	case ActionMute, ActionCam, ActionScreen:
		target.send(Message{Type: msgForced, Action: msg.Action})
	case ActionKick:
		target.send(Message{Type: msgKicked})
		target.Leave()
	case ActionLang:
		if !sealed(msg, maxLangCiphertext) {
			m.fail("bad-lang", ErrBadRequest)

			return
		}

		target.send(Message{Type: msgForced, Action: ActionLang, From: m.ID, IV: msg.IV, CT: msg.CT})
	default:
		m.fail("bad-action", ErrBadRequest)
	}
}

// handleUpOffer applies a (re)negotiation of the member's upstream peer
// connection and fans any new tracks out to subscribers.
func (m *Member) handleUpOffer(msg Message) {
	which, err := parseUpstream(msg.PC)
	if err != nil {
		m.fail("bad-offer", err)

		return
	}

	for _, info := range msg.Tracks {
		if !info.Kind.known() {
			m.failNegotiation(which.PCID(), "bad-offer", fmt.Errorf("%w: a track of unknown kind %q offered on %s", ErrBadRequest, info.Kind, which))

			return
		}

		if !which.carries(info.Kind) {
			m.failNegotiation(which.PCID(), "bad-offer", fmt.Errorf("%w: a %q track offered on %s", ErrBadRequest, info.Kind, which))

			return
		}
	}

	upPeer := m.ensureUpPeer(which)
	if upPeer == nil {
		return
	}

	m.answerUp(upPeer, msg)
}

// handleUpClose drops one upstream connection the publisher closed, as
// when a screen share ends: its tracks leave every viewer and the
// connection is released. The member's other upstreams are untouched.
func (m *Member) handleUpClose(msg Message) {
	which, err := parseUpstream(msg.PC)
	if err != nil {
		m.fail("bad-close", err)

		return
	}

	m.closeUpstream(which)
}

// closeUpstream releases one upstream connection and removes its tracks
// from every viewer.
func (m *Member) closeUpstream(which Upstream) {
	upPeer := m.upstream(which)
	if upPeer == nil {
		return
	}

	m.setUpstream(which, nil)

	tracks := upPeer.trackSnapshot()

	keys := make([]trackKey, 0, len(tracks))
	for _, track := range tracks {
		keys = append(keys, track.key)
	}

	err := upPeer.close("after its publisher closed it")
	if err != nil {
		m.fail(codePCClose, err)
	}

	m.room.notifyTracksRemoved(m.ID, keys)
}

// ensureUpPeer lazily creates one upstream peer connection. It returns
// nil when creation failed; the error has already been reported.
func (m *Member) ensureUpPeer(which Upstream) *UpPeer {
	if existing := m.upstream(which); existing != nil {
		return existing
	}

	connection, err := m.room.cfg.Engine.NewUpstreamPeerConnection(which)
	if err != nil {
		m.failNegotiation(which.PCID(), "pc-create", err)

		return nil
	}

	upPeer := &UpPeer{
		which:      which,
		pc:         connection,
		member:     m,
		mu:         sync.RWMutex{},
		tracks:     map[string]*UpTrack{},
		labels:     map[string]Kind{},
		ice:        newICEStash(),
		sampledAt:  time.Now(),
		uplink:     uplinkEstimate{limit: unlimited, peak: 0},
		rembCapped: false,
		flowing:    atomic.Pointer[time.Time]{},
	}

	m.setUpstream(which, upPeer)

	connection.OnICECandidate(m.iceSender(which.PCID()))
	connection.OnTrack(func(track *webrtc.TrackRemote, receiver *webrtc.RTPReceiver) {
		// Fires on the pion goroutine when the first packet of a track
		// arrives; registration is idempotent per mid. Late-arriving
		// tracks must reach members that joined before the publisher
		// sent media.
		now := time.Now()
		upPeer.flowing.CompareAndSwap(nil, &now)

		m.enqueue(func() {
			if m.upstream(which) != upPeer {
				return
			}

			upPeer.register(receiver, track, "ontrack")
			m.room.notifyTracksAdded(m)
		})
	})

	return upPeer
}

// answerUp applies the publisher's offer, answers it, and fans track
// changes out to subscribers.
func (m *Member) answerUp(upPeer *UpPeer, msg Message) {
	for _, info := range msg.Tracks {
		upPeer.labels[info.Mid] = info.Kind
	}

	offer := webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: msg.SDP}

	err := upPeer.pc.SetRemoteDescription(offer)
	if err != nil {
		m.failNegotiation(upPeer.which.PCID(), "srd", err)

		return
	}

	flushErr := upPeer.ice.flush(upPeer.pc)
	if flushErr != nil {
		m.fail("ice-up", flushErr)
	}

	upPeer.syncTracks()

	answer, err := upPeer.pc.CreateAnswer(nil)
	if err != nil {
		m.failNegotiation(upPeer.which.PCID(), "answer", err)

		return
	}

	err = upPeer.pc.SetLocalDescription(answer)
	if err != nil {
		m.failNegotiation(upPeer.which.PCID(), "sld", err)

		return
	}

	m.send(Message{Type: msgAnswer, PC: upPeer.which.PCID(), SDP: upPeer.pc.LocalDescription().SDP})

	// Also rescan after the answer: renegotiated-away tracks (a
	// translated voice stopped) must be torn down and fanned out.
	m.room.notifyTracksRemoved(m.ID, upPeer.pruneInactive())

	if len(upPeer.trackSnapshot()) > 0 {
		m.room.notifyTracksAdded(m)
	}
}

func (m *Member) iceSender(pcID string) func(*webrtc.ICECandidate) {
	return func(c *webrtc.ICECandidate) {
		if c == nil {
			return
		}

		init := c.ToJSON()

		m.send(Message{Type: msgIce, PC: pcID, Candidate: &init})
	}
}

func (m *Member) handleICE(msg Message) {
	if msg.Candidate == nil {
		return
	}

	if sourceID, ok := strings.CutPrefix(msg.PC, "down-"); ok {
		down := m.downs[sourceID]
		if down == nil {
			return
		}

		down.addICECandidate(*msg.Candidate, m)

		return
	}

	which, err := parseUpstream(msg.PC)
	if err != nil {
		m.fail("bad-ice", err)

		return
	}

	up := m.upstream(which)
	if up == nil {
		return
	}

	candErr := up.ice.add(up.pc, *msg.Candidate)
	if candErr != nil {
		m.fail("ice-up", candErr)
	}
}

// ensureDownPeer creates (if needed) the downstream peer connection that
// carries source's tracks to this member, adds any tracks not yet
// forwarded, and renegotiates once.
func (m *Member) ensureDownPeer(sourceID string) {
	source := m.room.member(sourceID)
	if source == nil || m.abandoned(sourceID) {
		return
	}

	tracks := source.publishedTracks()
	if len(tracks) == 0 {
		log.Printf("sfu: down %s viewer=%.6s source=%.6s skipped (no tracks)", m.room.slug, m.ID, sourceID)

		return
	}

	down := m.ensureDownConnection(sourceID)
	if down == nil {
		return
	}

	beforeSends := len(down.sends)

	for _, track := range tracks {
		if _, ok := down.sends[track.key]; ok {
			continue
		}

		local := newForwardTrack(
			track.codec, track.first.ID(), track.first.StreamID())

		sender, trackErr := down.addSender(m.room.cfg.Engine, local)
		if trackErr != nil {
			m.fail("track-add", trackErr)

			continue
		}

		down.sends[track.key] = &downSend{local: local, kind: track.kind}
		track.addViewer(m.ID, local, m.layerPreference(sourceID, track.kind))
		down.watchFeedback(sender, local, m, track)
	}

	added := len(down.sends) - beforeSends

	if added > 0 {
		log.Printf("sfu: down %s viewer=%.6s source=%.6s added=%d negotiating", m.room.slug, m.ID, sourceID, added)

		down.negotiate(m)
	}

	m.room.requestKeyframe(sourceID)
}

// ensureDownConnection lazily creates the downstream peer connection
// carrying source's media. It returns nil when creation failed; the
// error has already been reported to the member.
func (m *Member) ensureDownConnection(sourceID string) *DownPeer {
	if down := m.downs[sourceID]; down != nil {
		return down
	}

	connection, err := m.room.cfg.Engine.NewDownstreamPeerConnection()
	if err != nil {
		m.fail("pc-create", err)

		return nil
	}

	down := newDownPeer(sourceID, connection)

	connection.OnICECandidate(m.iceSender(down.pcID()))
	m.downs[sourceID] = down

	return down
}

func (m *Member) replaceDownPeer(down *DownPeer) {
	m.discardDownPeer(down)
	m.ensureDownPeer(down.sourceID)
}

func (m *Member) closeDownPeer(down *DownPeer, purpose string) {
	delete(m.downs, down.sourceID)

	err := closePeerConnection(down.pc, down.pcID(), purpose)
	if err != nil {
		m.fail(codePCClose, err)
	}
}

const codePCClose = "pc-close"

func closePeerConnection(pc io.Closer, pcID, purpose string) error {
	err := pc.Close()
	if err != nil {
		return fmt.Errorf("sfu: close %s %s: %w", pcID, purpose, err)
	}

	return nil
}

func (m *Member) discardDownPeer(down *DownPeer) {
	m.closeDownPeer(down, "to discard it")

	if source := m.room.member(down.sourceID); source != nil {
		for _, up := range source.upstreamPeers() {
			up.dropViewer(m.ID)
		}
	}

	m.send(Message{Type: msgClose, PC: down.pcID()})
}

// removeDownTracks stops forwarding upstream tracks of sourceID to this
// member and renegotiates once.
func (m *Member) removeDownTracks(sourceID string, keys []trackKey) {
	down := m.downs[sourceID]
	if down == nil {
		return
	}

	removed := false

	for _, key := range keys {
		send := down.sends[key]
		if send == nil {
			continue
		}

		delete(down.sends, key)

		removed = true

		down.removeSender(send.local, m)
	}

	if removed {
		down.negotiate(m)
	}
}

// onPeerLeft runs on every remaining member when a peer disconnects.
func (m *Member) onPeerLeft(leftID string) {
	delete(m.answerRefusals, leftID)

	if down := m.downs[leftID]; down != nil {
		m.closeDownPeer(down, "after its source left")
	}

	for _, up := range m.upstreamPeers() {
		up.dropViewer(leftID)
	}
}

func (m *Member) teardown() {
	const purpose = "as its member left"

	for which := range upstreamCount {
		if up := m.upstream(which); up != nil {
			err := up.close(purpose)
			if err != nil {
				m.logError(codePCClose, err)
			}

			m.setUpstream(which, nil)
		}
	}

	for id, down := range m.downs {
		err := closePeerConnection(down.pc, down.pcID(), purpose)
		if err != nil {
			m.logError(codePCClose, err)
		}

		delete(m.downs, id)
	}

	m.room.removeMember(m)
}

// iceStash buffers ICE candidates that arrive before a peer connection's
// remote description exists, keyed by candidate string so retries are
// idempotent. Upstream and downstream connections stage and flush
// through this one implementation.
type iceStash struct {
	pending map[string]webrtc.ICECandidateInit
}

func newICEStash() iceStash {
	return iceStash{pending: map[string]webrtc.ICECandidateInit{}}
}

// add applies the candidate right away, or stages it for flush.
func (s *iceStash) add(peer *webrtc.PeerConnection, candidate webrtc.ICECandidateInit) error {
	if outsideRTPComponent(candidate) {
		return nil
	}

	if peer.RemoteDescription() != nil {
		err := peer.AddICECandidate(candidate)
		if err != nil {
			return fmt.Errorf("sfu: apply ice candidate: %w", err)
		}

		return nil
	}

	s.pending[candidate.Candidate] = candidate

	return nil
}

func outsideRTPComponent(candidate webrtc.ICECandidateInit) bool {
	parsed, err := ice.UnmarshalCandidate(strings.TrimPrefix(candidate.Candidate, "candidate:"))

	return err == nil && parsed.Component() != ice.ComponentRTP
}

// flush applies everything staged so far and empties the stash.
func (s *iceStash) flush(peer *webrtc.PeerConnection) error {
	var err error

	for _, candidate := range s.pending {
		err = errors.Join(err, peer.AddICECandidate(candidate))
	}

	s.pending = map[string]webrtc.ICECandidateInit{}

	return err
}

// UpPeer is one of a publisher's peer connections; the client offers,
// the server answers, media flows client-to-server.
type UpPeer struct {
	which  Upstream
	pc     *webrtc.PeerConnection
	member *Member

	// mu guards tracks: the map is mutated on the publisher's task loop
	// but read from subscribers' loops and the REMB ticker. labels and
	// ice stay on the owning loop.
	mu     sync.RWMutex
	tracks map[string]*UpTrack

	labels map[string]Kind
	ice    iceStash

	// The REMB ticker's own state: when it last measured, the estimate of
	// the uplink it keeps, and whether the browser holds a limit from it.
	sampledAt  time.Time
	uplink     uplinkEstimate
	rembCapped bool

	// flowing is when the connection's first packet arrived, nil before.
	flowing atomic.Pointer[time.Time]
}

// UpTrack is one forwarded upstream track, keyed by its connection and
// SDP mid. A simulcast camera has one layer per encoding; everything
// else has a single layer.
type UpTrack struct {
	key  trackKey
	kind Kind

	// first is the first layer to arrive; its stream IDs, shared by all
	// layers, describe the track to viewers.
	first *webrtc.TrackRemote

	// codec is the track's payload format, known even before the first
	// packet (see trackCodec).
	codec webrtc.RTPCodecCapability

	simulcast bool             // published as rid-named encodings
	parse     descriptorParser // reads the payload descriptor; nil when the layer switch cannot

	// extURIs maps the publisher's negotiated RTP header-extension IDs
	// to their URIs, so forwarded packets can be re-numbered per viewer.
	extURIs map[uint8]string

	mu      sync.RWMutex
	layers  [layerCount]*upLayer
	viewers map[string]*upViewer
	demand  layerDemand
	stop    chan struct{}

	// delivered is the rate the track arrived at over the last REMB
	// period, in bits per second: what each of its viewers is sent.
	delivered atomic.Uint64
}

// upLayer is one encoding of an upstream track.
type upLayer struct {
	remote    *webrtc.TrackRemote
	lastMedia atomic.Int64 // unix nanoseconds, 0 before the first media packet
	arrived   arrivals

	// sampled is arrived as the REMB ticker last read it.
	sampled receiveTotals
}

// newUpLayer starts an encoding that has carried no media yet.
func newUpLayer(remote *webrtc.TrackRemote) *upLayer {
	return &upLayer{
		remote:    remote,
		lastMedia: atomic.Int64{},
		arrived:   arrivals{bytes: atomic.Uint64{}, expected: atomic.Uint64{}, received: atomic.Uint64{}},
		sampled:   receiveTotals{bytes: 0, expected: 0, received: 0},
	}
}

func (l *upLayer) carried(now time.Time) bool {
	return l.lastMedia.Swap(now.UnixNano()) == 0
}

func (l *upLayer) flowing(now time.Time, idleAfter time.Duration) bool {
	last := l.lastMedia.Load()

	return last != 0 && now.UnixNano()-last < int64(idleAfter)
}

func carriesMedia(packet *rtp.Packet, rtx bool) bool {
	return !rtx && len(packet.Payload) > 0
}

// upViewer is one viewer of one forwarded track: the downlink rate
// state derived from that viewer's RTCP feedback and, for simulcast,
// which layer it receives and wants.
type upViewer struct {
	local *forwardTrack
	rate  viewerRate

	mu        sync.Mutex
	current   int // layer being forwarded, -1 before the first
	target    int // layer to switch to at its next keyframe, -1 for none
	preferred int // highest layer the viewer's layout can use
	steps     ladder
	mung      munger
	buf       []byte
	received  receivedUpTo
}

// receivedUpTo is the highest sequence number a viewer reported
// receiving on a track, once it has reported one.
type receivedUpTo struct {
	seq   uint16
	known bool
}

// unreported is where a viewer starts, before its first receiver report.
//
//nolint:gochecknoglobals // an immutable value, the zero report spelled out
var unreported = receivedUpTo{seq: 0, known: false}

// idleDecoderQuiet is how long a viewer must have been forwarded nothing
// before its keyframe request can only be its decoder timing out. A
// libwebrtc receiver asks for a keyframe once no frame has been decodable
// for three seconds while packets arrived in the last five, and a still
// screen that Chrome stops encoding trips exactly that. A viewer that
// lost packets asks while the stream flows or moments after.
const idleDecoderQuiet = 2 * time.Second

// resumeGrace is how long after a paused stream flows again a keyframe
// request is still taken for the timeout the pause set off. The request
// leaves the viewer three seconds after its last decodable frame
// (kMaxWaitForFrame in libwebrtc's video_receive_stream2), and a screen
// read for three seconds and then scrolled puts that at the moment the
// first packets of the scroll are on their way: the viewer has to receive
// a whole frame of them, decrypt it and hand it to its decoder before the
// timer is disarmed. A second is room for that on a slow viewer and a slow
// path, and short of what the viewer does next when it does need a
// keyframe: a decoder that cannot go on asks every 200 ms
// (kMaxWaitForKeyFrame), a receiver whose frames stay undecodable asks
// again after another three seconds. Either request falls outside the
// grace and is relayed, at most one second or one timeout of the viewer
// later than it would have been.
const resumeGrace = time.Second

// idleKeyframeRequest reports whether a viewer's keyframe request is its
// decoder timing out on a stream the publisher stopped sending. Either
// the stream is still paused: the viewer reported holding the last packet
// it was forwarded, and nothing newer followed for idleDecoderQuiet. Or
// the stream was paused that long until resumeGrace ago at most, and the
// viewer reported holding everything forwarded before the pause: the
// request and the first frames after the pause crossed. Its picture is
// intact; relayed, the request would make the publisher's encoder open
// the next change of the screen with a keyframe, the largest frame exactly
// when the bitrate is needed most.
func idleKeyframeRequest(sent munger, received receivedUpTo, now time.Time) bool {
	if !sent.started || !received.known {
		return false
	}

	if now.Sub(sent.lastAt) >= idleDecoderQuiet {
		return !seqNewer(sent.lastSeq, received.seq)
	}

	return now.Sub(sent.resumedAt) < resumeGrace && !seqNewer(sent.pausedSeq, received.seq)
}

// isVideo reports whether the track carries video: a camera or a screen.
func (ut *UpTrack) isVideo() bool {
	return !ut.kind.audio()
}

// addLayer stores a newly arrived encoding and starts forwarding it;
// it reports false when the layer is already known.
func (ut *UpTrack) addLayer(index int, remote *webrtc.TrackRemote) bool {
	layer := newUpLayer(remote)
	if !ut.installLayer(index, layer) {
		return false
	}

	go ut.forwardLayer(index, layer)

	return true
}

// installLayer adds a layer that has just arrived.
func (ut *UpTrack) installLayer(index int, layer *upLayer) bool {
	ut.mu.Lock()
	defer ut.mu.Unlock()

	if ut.layers[index] != nil {
		return false
	}

	ut.layers[index] = layer

	return true
}

func (ut *UpTrack) forwardLayer(index int, layer *upLayer) {
	first := true

	var count sequenceCount

	for {
		select {
		case <-ut.stop:
			return
		default:
		}

		packet, attributes, err := layer.remote.ReadRTP()
		if err != nil {
			log.Printf("sfu: forward loop track=%s rid=%q kind=%s ended: %v", ut.key, layer.remote.RID(), ut.kind, err)

			return // peer connection closed
		}

		now := time.Now()
		rtx := attributes.Get(webrtc.AttributeRtxPayloadType) != nil

		if !rtx {
			count = count.observe(packet.SequenceNumber)
		}

		layer.arrived.record(packet.MarshalSize(), count)

		if first {
			first = false

			log.Printf("sfu: first packet track=%s rid=%q kind=%s ssrc=%d pt=%d",
				ut.key, layer.remote.RID(), ut.kind, packet.SSRC, packet.PayloadType)
		}

		ut.relay(index, layer, packet, rtx, now)
	}
}

// relay forwards one packet of a layer to the viewers. The layer's first
// media packet moves the viewers that want the layer onto it before it is
// forwarded: that packet opens the layer with a keyframe, which a viewer
// only aimed at the layer at the next adaptation tick would miss, and a
// share that then sits still sends no other until the screen moves.
func (ut *UpTrack) relay(index int, layer *upLayer, packet *rtp.Packet, rtx bool, now time.Time) {
	if carriesMedia(packet, rtx) && layer.carried(now) && ut.simulcast {
		ut.retarget(now, false)
	}

	desc := emptyDescriptor()
	if ut.parse != nil {
		desc, _ = ut.parse(packet.Payload)
	}

	ut.mu.RLock()

	viewers := slices.Collect(maps.Values(ut.viewers))

	ut.mu.RUnlock()

	for _, viewer := range viewers {
		err := viewer.forward(index, packet, desc, ut.extURIs, now)
		if err != nil {
			log.Printf("forward: %v", err)
		}
	}
}

// forward relays one packet of one layer if it is the layer this
// viewer receives, switching layers at a keyframe of the target.
func (v *upViewer) forward(layer int, packet *rtp.Packet, desc payloadDescriptor, extURIs map[uint8]string, now time.Time) error {
	v.mu.Lock()
	defer v.mu.Unlock()

	if layer != v.current {
		if layer != v.target || !desc.keyframe {
			return nil
		}

		v.mung.rebase(&packet.Header, packet.Payload, desc, now)
		v.current = layer
	}

	header, payload := v.mung.apply(packet.Header, packet.Payload, desc, v.buf, now)
	if len(payload) > 0 && &payload[0] != &packet.Payload[0] {
		v.buf = payload[:0]
	}

	return v.local.WriteRTP(&rtp.Packet{Header: header, Payload: payload}, extURIs)
}

func (ut *UpTrack) layerIdleAfter() time.Duration {
	if ut.kind == KindScreen {
		return screenLayerIdleAfter
	}

	return cameraLayerIdleAfter
}

// activeLayers reports which layers the publisher is currently sending:
// browsers pause the upper encodings when their uplink shrinks.
func (ut *UpTrack) activeLayers(now time.Time) [layerCount]bool {
	ut.mu.RLock()
	defer ut.mu.RUnlock()

	var active [layerCount]bool

	for index, layer := range ut.layers {
		active[index] = layer != nil && layer.flowing(now, ut.layerIdleAfter())
	}

	return active
}

// retarget re-evaluates every viewer's layer and returns the layers
// that need a keyframe because a viewer is waiting to switch to them.
func (ut *UpTrack) retarget(now time.Time, tick bool) []int {
	active := ut.activeLayers(now)

	ut.mu.RLock()
	viewers := slices.Collect(maps.Values(ut.viewers))
	ut.mu.RUnlock()

	var wanted [layerCount]bool

	for _, viewer := range viewers {
		if layer, waiting := viewer.retarget(active, tick); waiting {
			wanted[layer] = true
		}
	}

	var layers []int

	for layer, want := range wanted {
		if want {
			layers = append(layers, layer)
		}
	}

	return layers
}

// retarget picks the viewer's target layer and reports whether the
// viewer is waiting for a keyframe of it.
func (v *upViewer) retarget(active [layerCount]bool, tick bool) (int, bool) {
	v.mu.Lock()
	defer v.mu.Unlock()

	if tick {
		v.steps.tick()
	}

	v.target = chooseLayer(active, v.preferred, v.steps.ceiling)

	return v.target, v.target >= 0 && v.target != v.current
}

func (ut *UpTrack) updateDemand(now time.Time) ([layerCount]bool, bool) {
	ut.mu.Lock()
	defer ut.mu.Unlock()

	desired := make([]int, 0, len(ut.viewers)+1)
	for _, viewer := range ut.viewers {
		viewer.mu.Lock()
		desired = append(desired, min(viewer.preferred, viewer.steps.ceiling))
		viewer.mu.Unlock()
	}

	if ut.kind == KindScreen {
		desired = append(desired, layerHigh)
	}

	return ut.demand.update(desired, now)
}

// viewer is one viewer of the track, nil when it does not watch it.
func (ut *UpTrack) viewer(viewerID string) *upViewer {
	ut.mu.RLock()
	defer ut.mu.RUnlock()

	return ut.viewers[viewerID]
}

func (ut *UpTrack) setViewerPreference(viewerID string, layer int) {
	viewer := ut.viewer(viewerID)

	if viewer == nil {
		return
	}

	viewer.mu.Lock()
	viewer.preferred = layer
	viewer.mu.Unlock()
}

// newUpViewer is a viewer starting at layer current, -1 for none yet.
func newUpViewer(local *forwardTrack, current, preferred int) *upViewer {
	return &upViewer{
		local: local, rate: newViewerRate(),
		mu: sync.Mutex{}, current: current, target: current, preferred: preferred,
		steps: newLadder(), mung: newMunger(), buf: nil, received: unreported,
	}
}

// addViewer starts forwarding to a viewer. A single-layer track flows
// at once; a simulcast viewer starts at its first target keyframe.
func (ut *UpTrack) addViewer(viewerID string, local *forwardTrack, preferred int) {
	ut.mu.Lock()

	if viewer := ut.viewers[viewerID]; viewer != nil {
		ut.mu.Unlock()

		viewer.mu.Lock()
		viewer.local = local
		viewer.mu.Unlock()

		return
	}

	current := layerLow
	if ut.simulcast {
		current = -1
	}

	viewer := newUpViewer(local, current, preferred)
	ut.viewers[viewerID] = viewer

	ut.mu.Unlock()

	if ut.simulcast {
		viewer.retarget(ut.activeLayers(time.Now()), false)
	}
}

// viewerLimit is the smallest sustainable bitrate across this track's
// viewers, none when nobody watching is limited.
func (ut *UpTrack) viewerLimit() bitrateLimit {
	ut.mu.RLock()
	defer ut.mu.RUnlock()

	limit := unlimited

	for _, viewer := range ut.viewers {
		limit = limit.tighter(viewer.rate.limit())
	}

	return limit
}

// measure closes one REMB period of the track: what its layers delivered
// since the previous one. Only the REMB ticker calls it.
func (ut *UpTrack) measure() receiveTotals {
	ut.mu.RLock()
	defer ut.mu.RUnlock()

	var total receiveTotals

	for _, layer := range ut.layers {
		if layer == nil {
			continue
		}

		now := layer.arrived.load()
		total = total.plus(now.since(layer.sampled))
		layer.sampled = now
	}

	return total
}

func (ut *UpTrack) setViewerREMB(viewerID string, bitrate float64) {
	viewer := ut.viewer(viewerID)

	if viewer != nil {
		viewer.rate.setREMB(bitrate)
	}
}

// updateViewerReport applies one receiver report block a viewer sent
// about this track.
func (ut *UpTrack) updateViewerReport(viewerID string, report rtcp.ReceptionReport, elapsed time.Duration) {
	viewer := ut.viewer(viewerID)

	if viewer == nil {
		return
	}

	viewer.rate.updateLoss(reportedBy(report), elapsed, ut.delivered.Load())

	viewer.mu.Lock()
	viewer.steps.observeLoss(report.FractionLost, viewer.current)
	//nolint:gosec // the low 16 bits of the extended sequence number are the sequence number itself
	viewer.received = receivedUpTo{seq: uint16(report.LastSequenceNumber), known: true}
	viewer.mu.Unlock()
}

// keyframeLayer is the layer a viewer's keyframe request is for: the one
// it is switching to or else the one it is forwarded, -1 when it has
// none. idle reports that the request is its decoder timing out on a
// still stream rather than one the publisher must answer.
func (ut *UpTrack) keyframeLayer(viewerID string, now time.Time) (int, bool) {
	viewer := ut.viewer(viewerID)

	if viewer == nil {
		return -1, false
	}

	viewer.mu.Lock()
	defer viewer.mu.Unlock()

	layer := viewer.target
	if layer < 0 {
		layer = viewer.current
	}

	return layer, idleKeyframeRequest(viewer.mung, viewer.received, now)
}

func (ut *UpTrack) dropViewer(viewerID string) {
	ut.mu.Lock()
	delete(ut.viewers, viewerID)
	ut.mu.Unlock()
}

func (ut *UpTrack) close() {
	close(ut.stop)
}

// trackSnapshot returns the registered tracks as a slice ordered by mid.
// Callers on other goroutines must iterate the snapshot, never the live map.
func (up *UpPeer) trackSnapshot() []*UpTrack {
	up.mu.RLock()
	defer up.mu.RUnlock()

	return slices.SortedFunc(maps.Values(up.tracks), func(a, b *UpTrack) int { return strings.Compare(a.key.mid, b.key.mid) })
}

// layerSSRCs lists the SSRCs of the given layers of a track; nil
// layers selects all of them.
func (ut *UpTrack) layerSSRCs(layers []int) []uint32 {
	ut.mu.RLock()
	defer ut.mu.RUnlock()

	var ssrcs []uint32

	for index, layer := range ut.layers {
		if layer == nil || (layers != nil && !slices.Contains(layers, index)) {
			continue
		}

		ssrcs = append(ssrcs, uint32(layer.remote.SSRC()))
	}

	return ssrcs
}

func (up *UpPeer) videoSSRCs() []uint32 {
	var ssrcs []uint32

	for _, track := range up.trackSnapshot() {
		if track.isVideo() {
			ssrcs = append(ssrcs, track.layerSSRCs(nil)...)
		}
	}

	return ssrcs
}

// viewerLimit is what the publisher's viewers can take on this
// connection: the minimum across viewers, Galène-style. Tracks nobody
// watches do not constrain the publisher.
func (up *UpPeer) viewerLimit() bitrateLimit {
	limit := unlimited

	for _, track := range up.trackSnapshot() {
		// Simulcast viewers adapt by layer, so they never hold the
		// publisher back.
		if !track.isVideo() || track.simulcast {
			continue
		}

		limit = limit.tighter(track.viewerLimit())
	}

	return limit
}

// requestKeyframe sends PLIs for every layer of every video track of
// this publisher.
func (up *UpPeer) requestKeyframe() {
	for _, track := range up.trackSnapshot() {
		if track.isVideo() {
			up.sendPLI(track.layerSSRCs(nil))
		}
	}
}

func (up *UpPeer) sendPLI(ssrcs []uint32) {
	for _, ssrc := range ssrcs {
		pli := &rtcp.PictureLossIndication{SenderSSRC: feedbackSenderSSRC, MediaSSRC: ssrc}

		err := up.pc.WriteRTCP([]rtcp.Packet{pli})
		if err != nil {
			log.Printf("room %s member %.6s %s: pli ssrc=%d: %v", up.member.room.slug, up.member.ID, up.which, ssrc, err)
		}
	}
}

// register records a discovered upstream track or simulcast layer.
// Idempotent per mid and layer; called both from the post-SRD scan and
// from OnTrack.
func (up *UpPeer) register(receiver *webrtc.RTPReceiver, track *webrtc.TrackRemote, via string) {
	mid := up.midOf(receiver)
	if mid == "" {
		log.Printf("sfu: register member %.6s %s via=%s ssrc=%d: no mid, dropped", up.member.ID, up.which, via, track.SSRC())

		return
	}

	key := trackKey{up: up.which, mid: mid}

	layer, known := layerOf(track.RID())
	if !known {
		log.Printf("sfu: register member %.6s track=%s: unknown rid %q, dropped", up.member.ID, key, track.RID())

		return
	}

	upTrack, created := up.trackFor(key, receiver, track)

	if !upTrack.addLayer(layer, track) {
		return
	}

	if created {
		log.Printf("sfu: register %s member %s via=%s track=%s kind=%s simulcast=%v",
			up.member.room.slug, up.member.ID, via, key, upTrack.kind, upTrack.simulcast)
	}

	log.Printf("sfu: layer %s member %.6s track=%s rid=%q ssrc=%d", up.member.room.slug, up.member.ID, key, track.RID(), track.SSRC())
}

// trackFor returns the upstream track for key, creating it from its
// first arriving layer.
func (up *UpPeer) trackFor(key trackKey, receiver *webrtc.RTPReceiver, track *webrtc.TrackRemote) (*UpTrack, bool) {
	up.mu.Lock()
	defer up.mu.Unlock()

	if existing := up.tracks[key.mid]; existing != nil {
		return existing, false
	}

	codec := trackCodec(receiver, track)

	kind := up.labels[key.mid]
	if kind == "" {
		kind = up.which.defaultKind(track.Kind())
	}

	upTrack := &UpTrack{
		key:       key,
		kind:      kind,
		first:     track,
		codec:     codec,
		simulcast: track.RID() != "",
		parse:     parserFor(codec.MimeType),
		extURIs:   extensionURIs(receiver),
		mu:        sync.RWMutex{},
		layers:    [layerCount]*upLayer{},
		viewers:   map[string]*upViewer{},
		demand:    layerDemand{lastWanted: [layerCount]time.Time{}, sent: [layerCount]bool{}, announced: false},
		stop:      make(chan struct{}),
		delivered: atomic.Uint64{},
	}
	up.tracks[key.mid] = upTrack

	return upTrack, true
}

// midOf finds the SDP mid of the media section belonging to receiver.
func (up *UpPeer) midOf(receiver *webrtc.RTPReceiver) string {
	for _, transceiver := range up.pc.GetTransceivers() {
		if transceiver.Receiver() == receiver {
			return transceiver.Mid()
		}
	}

	return ""
}

// trackCodec is the payload format of an upstream track. A track only
// learns its codec from its first packet, but one registered by
// syncTracks has none yet; the media section's negotiated codecs, the
// preferred one first, stand in, so a late audio track is not offered to
// viewers as video.
func trackCodec(receiver *webrtc.RTPReceiver, track *webrtc.TrackRemote) webrtc.RTPCodecCapability {
	if codec := track.Codec(); codec.MimeType != "" {
		return codec.RTPCodecCapability
	}

	for _, codec := range receiver.GetParameters().Codecs {
		if codec.MimeType != "" {
			return codec.RTPCodecCapability
		}
	}

	return webrtc.RTPCodecCapability{}
}

// syncTracks registers any recvonly transceivers whose track is already
// available after SetRemoteDescription.
func (up *UpPeer) syncTracks() {
	for _, transceiver := range up.pc.GetTransceivers() {
		if transceiver.Direction() != webrtc.RTPTransceiverDirectionRecvonly {
			continue
		}

		receiver := transceiver.Receiver()
		if receiver == nil || transceiver.Mid() == "" {
			continue
		}

		// Simulcast layers have no SSRC before their first packet;
		// OnTrack registers them once they arrive.
		for _, track := range receiver.Tracks() {
			if track.RID() == "" {
				up.register(receiver, track, "sync")
			}
		}
	}
}

// pruneInactive tears down upstream tracks whose media section the
// publisher deactivated (a translated voice stopped). Returns their keys.
func (up *UpPeer) pruneInactive() []trackKey {
	var removed []trackKey

	for _, transceiver := range up.pc.GetTransceivers() {
		mid := transceiver.Mid()
		if !up.trackKnown(mid) {
			continue
		}

		if transceiver.Direction() == webrtc.RTPTransceiverDirectionInactive {
			up.removeTrack(mid)

			removed = append(removed, trackKey{up: up.which, mid: mid})
		}
	}

	return removed
}

func (up *UpPeer) trackKnown(mid string) bool {
	up.mu.RLock()
	defer up.mu.RUnlock()

	_, ok := up.tracks[mid]

	return ok
}

// removeTrack forgets an upstream track and stops its forwarding loop.
func (up *UpPeer) removeTrack(mid string) {
	up.mu.Lock()

	track, found := up.tracks[mid]
	if found {
		delete(up.tracks, mid)
	}

	up.mu.Unlock()

	if found {
		track.close()
	}
}

// dropViewer removes one viewer from every forwarded track.
func (up *UpPeer) dropViewer(viewerID string) {
	for _, track := range up.trackSnapshot() {
		track.dropViewer(viewerID)
	}
}

func (up *UpPeer) close(purpose string) error {
	for _, track := range up.trackSnapshot() {
		track.close()
	}

	return closePeerConnection(up.pc, up.which.PCID(), purpose)
}

// downSend pairs a forwarded local track with its logical kind.
type downSend struct {
	local *forwardTrack
	kind  Kind
}

// DownPeer carries one source member's tracks to one viewer. The server
// offers, the viewer answers.
type DownPeer struct {
	sourceID string
	pc       *webrtc.PeerConnection
	sends    map[trackKey]*downSend
	ice      iceStash

	// offerDirty records that tracks changed while an offer was out
	// awaiting the viewer's answer. pion forbids a second
	// SetLocalDescription(offer) before the pending one is answered, and
	// dropping the later offer would strand the new tracks forever, so
	// renegotiation is deferred to applyAnswer.
	offerDirty bool

	// transport is the connection's one media transport, known from its
	// first sender on.
	transport *webrtc.DTLSTransport

	// A media section whose track was removed stays in every later
	// description, inactive. It carries the next track of its kind once
	// the viewer has answered an offer that left it without one: before
	// that the viewer still takes it for the track that was removed, and
	// would be shown the new one in its place without ever being told the
	// old one ended. offeredIdle are the sections the offer that is out
	// leaves idle, idle the ones the viewer has answered that way.
	offeredIdle []*webrtc.RTPTransceiver
	idle        []*webrtc.RTPTransceiver
}

func newDownPeer(sourceID string, connection *webrtc.PeerConnection) *DownPeer {
	return &DownPeer{
		sourceID:    sourceID,
		pc:          connection,
		sends:       map[trackKey]*downSend{},
		ice:         newICEStash(),
		offerDirty:  false,
		transport:   nil,
		offeredIdle: nil,
		idle:        nil,
	}
}

func (dp *DownPeer) pcID() string { return "down-" + dp.sourceID }

// carriesNothing reports whether a media section has no track to send.
func carriesNothing(transceiver *webrtc.RTPTransceiver) bool {
	return transceiver.Sender() == nil && transceiver.Direction() == webrtc.RTPTransceiverDirectionInactive
}

// addSender starts sending local to the viewer: on an idle media section
// of its kind when there is one, so a call's description stays as long as
// what it carries at once, on a new section otherwise. pion's own AddTrack
// would not reuse these: it takes the inactive in the viewer's answer for
// a viewer that refuses the section.
func (dp *DownPeer) addSender(engine *Engine, local *forwardTrack) (*webrtc.RTPSender, error) {
	index := slices.IndexFunc(dp.idle, func(transceiver *webrtc.RTPTransceiver) bool {
		return transceiver.Kind() == local.Kind()
	})
	if index < 0 {
		sendOnly := webrtc.RTPTransceiverInit{
			Direction: webrtc.RTPTransceiverDirectionSendonly,
		}

		transceiver, err := dp.pc.AddTransceiverFromTrack(local, sendOnly)
		if err != nil {
			return nil, fmt.Errorf("sfu: add a media section for track %s: %w", local.ID(), err)
		}

		dp.transport = transceiver.Sender().Transport()

		return transceiver.Sender(), nil
	}

	transceiver := dp.idle[index]

	sender, err := engine.newDownstreamSender(local, dp.transport)
	if err != nil {
		return nil, err
	}

	err = transceiver.SetSender(sender, local)
	if err != nil {
		return nil, fmt.Errorf("sfu: send track %s on media section %s: %w", local.ID(), transceiver.Mid(), errors.Join(err, sender.Stop()))
	}

	dp.idle = slices.Delete(dp.idle, index, index+1)

	return sender, nil
}

// idleSections lists the media sections that have no track to send.
func (dp *DownPeer) idleSections() []*webrtc.RTPTransceiver {
	var idle []*webrtc.RTPTransceiver

	for _, transceiver := range dp.pc.GetTransceivers() {
		if carriesNothing(transceiver) {
			idle = append(idle, transceiver)
		}
	}

	return idle
}

// removeSender stops sending local to the viewer.
func (dp *DownPeer) removeSender(local *forwardTrack, viewer *Member) {
	for _, transceiver := range dp.pc.GetTransceivers() {
		sender := transceiver.Sender()
		if sender == nil || sender.Track() != local {
			continue
		}

		err := dp.pc.RemoveTrack(sender)
		if err != nil {
			viewer.fail("track-remove", err)
		}

		return
	}
}

// watchFeedback relays a viewer's RTCP feedback on one forwarded track
// to the publisher: keyframe requests (PLI or FIR, what a browser sends
// after losing video packets mid-call) trigger upstream keyframes, while
// REMB and receiver-report loss feed the per-viewer rate that caps the
// publisher's bitrate. Without the relay a constrained downlink floods
// into a frozen picture no keyframe can recover. The loop ends when the
// peer connection closes and ReadRTCP fails.
func (dp *DownPeer) watchFeedback(sender *webrtc.RTPSender, local *forwardTrack, viewer *Member, track *UpTrack) {
	if sender == nil {
		return
	}

	go func() {
		var relay feedbackRelay

		for {
			packets, _, err := sender.ReadRTCP()
			if err != nil {
				return
			}

			ssrc, bound := local.boundSSRC()
			if !bound {
				continue
			}

			for _, packet := range packets {
				dp.relayFeedback(&relay, packet, viewer, track, ssrc)
			}
		}
	}()
}

// feedbackRelay is the state one viewer's feedback loop keeps between
// packets: when it last asked for a keyframe and when it last reported
// loss, which together pace the requests and the rate controller.
type feedbackRelay struct {
	keyframe time.Time
	loss     time.Time
}

// relayFeedback hands one RTCP packet from a viewer to the publisher.
// pion hands every sender of the connection each packet that names its
// SSRC, so a receiver report arrives with the blocks of the viewer's
// other tracks too; only the block about ssrc, the SSRC this track is
// sent on, describes it.
func (dp *DownPeer) relayFeedback(relay *feedbackRelay, packet rtcp.Packet, viewer *Member, track *UpTrack, ssrc uint32) {
	now := time.Now()

	switch feedback := packet.(type) {
	case *rtcp.PictureLossIndication, *rtcp.FullIntraRequest:
		if now.Sub(relay.keyframe) < keyframeRequestInterval {
			return
		}

		layer, idle := track.keyframeLayer(viewer.ID, now)
		if idle {
			log.Printf("sfu: viewer %.6s timed out on still track=%s, keyframe request not relayed", viewer.ID, track.key)

			return
		}

		if layer < 0 {
			return
		}

		relay.keyframe = now

		viewer.room.requestViewerKeyframe(dp.sourceID, track, layer)
	case *rtcp.ReceiverEstimatedMaximumBitrate:
		track.setViewerREMB(viewer.ID, float64(feedback.Bitrate))
	case *rtcp.ReceiverReport:
		elapsed := rateGainPeriod
		if !relay.loss.IsZero() {
			elapsed = now.Sub(relay.loss)
		}

		relay.loss = now

		for _, report := range feedback.Reports {
			if report.SSRC == ssrc {
				track.updateViewerReport(viewer.ID, report, elapsed)
			}
		}
	}
}

// sdpSection accumulates the fingerprint fields of one media section.
type sdpSection struct {
	label   string
	hasSSRC bool
}

func (s *sdpSection) apply(line string) {
	switch {
	case strings.HasPrefix(line, "m="):
		*s = sdpSection{label: strings.TrimPrefix(line, "m="), hasSSRC: false}
	case strings.HasPrefix(line, "a=mid:"):
		s.label += " mid=" + strings.TrimPrefix(line, "a=mid:")
	case isDirection(line):
		s.label += " " + strings.TrimPrefix(line, "a=")
	case strings.HasPrefix(line, "a=ssrc:") && !s.hasSSRC:
		fields := strings.SplitN(strings.TrimPrefix(line, "a=ssrc:"), " ", 2)
		s.label += " ssrc=" + fields[0]
		s.hasSSRC = true
	}
}

func isDirection(line string) bool {
	return line == "a=sendonly" || line == "a=recvonly" || line == "a=sendrecv" || line == "a=inactive"
}

// sdpFingerprint renders the m-line layout of an SDP compactly for
// logging: media kind, mid, direction and declared SSRCs per section.
func sdpFingerprint(sdp string) string {
	var sections []string

	current := sdpSection{label: "", hasSSRC: false}

	for line := range strings.SplitSeq(sdp, "\r\n") {
		line = strings.TrimSpace(line)

		if strings.HasPrefix(line, "m=") && current.label != "" {
			sections = append(sections, current.label)
		}

		current.apply(line)
	}

	if current.label != "" {
		sections = append(sections, current.label)
	}

	return strings.Join(sections, "; ")
}

// negotiate sends a fresh offer describing everything currently in sends.
func (dp *DownPeer) negotiate(viewer *Member) {
	if dp.offerOut() {
		dp.offerDirty = true

		return
	}

	offer, err := dp.pc.CreateOffer(nil)
	if err != nil {
		dp.offerFailed("offer", err, viewer)

		return
	}

	err = dp.pc.SetLocalDescription(offer)
	if err != nil {
		dp.offerFailed("sld", err, viewer)

		return
	}

	tracks := []TrackInfo{}

	for _, transceiver := range dp.pc.GetTransceivers() {
		sender := transceiver.Sender()
		if sender == nil || sender.Track() == nil {
			continue
		}

		for _, send := range dp.sends {
			if send.local == sender.Track() {
				tracks = append(tracks, TrackInfo{Mid: transceiver.Mid(), Kind: send.kind})
			}
		}
	}

	dp.offeredIdle = dp.idleSections()

	sdp := dp.pc.LocalDescription().SDP

	log.Printf("sfu: offer %s viewer=%.6s source=%.6s [%s]", viewer.room.slug, viewer.ID, dp.sourceID, sdpFingerprint(sdp))

	viewer.send(Message{Type: msgOffer, PC: dp.pcID(), SDP: sdp, Tracks: tracks})
}

func (dp *DownPeer) offerFailed(code string, err error, viewer *Member) {
	viewer.failNegotiation(dp.pcID(), code, err)

	if dp.pc.CurrentRemoteDescription() == nil {
		viewer.discardDownPeer(dp)

		return
	}

	viewer.replaceDownPeer(dp)
}

func (dp *DownPeer) applyAnswer(sdp string, viewer *Member) {
	answer := webrtc.SessionDescription{Type: webrtc.SDPTypeAnswer, SDP: sdp}
	first := dp.pc.CurrentRemoteDescription() == nil

	err := dp.pc.SetRemoteDescription(answer)
	if err != nil {
		viewer.failNegotiation(dp.pcID(), "srd", err)
		dp.answerRefused(first, viewer)

		return
	}

	flushErr := dp.ice.flush(dp.pc)
	if flushErr != nil {
		viewer.fail("ice-down", flushErr)
	}

	// A section the answered offer left idle may have been given a track
	// since, if it was idle before that offer too.
	dp.idle = slices.DeleteFunc(dp.offeredIdle, func(transceiver *webrtc.RTPTransceiver) bool {
		return !carriesNothing(transceiver)
	})

	delete(viewer.answerRefusals, dp.sourceID)
	dp.settleOffer(viewer)
}

func (dp *DownPeer) answerRefused(first bool, viewer *Member) {
	viewer.answerRefusals[dp.sourceID]++

	if viewer.abandoned(dp.sourceID) {
		viewer.discardDownPeer(dp)
		viewer.failNegotiation(dp.pcID(), "negotiation-abandoned",
			fmt.Errorf("%w %d times in a row on %s; it is no longer offered", errAnswersRefused, maxAnswerRefusals, dp.pcID()))

		return
	}

	if first || dp.offerOut() {
		viewer.replaceDownPeer(dp)

		return
	}

	dp.offerDirty = true
	dp.settleOffer(viewer)
}

func (m *Member) abandoned(sourceID string) bool {
	return m.answerRefusals[sourceID] >= maxAnswerRefusals
}

func (dp *DownPeer) offerOut() bool {
	return dp.pc.SignalingState() == webrtc.SignalingStateHaveLocalOffer
}

func (dp *DownPeer) settleOffer(viewer *Member) {
	dp.offeredIdle = nil

	if dp.offerDirty {
		dp.offerDirty = false
		dp.negotiate(viewer)
	}
}

func (dp *DownPeer) addICECandidate(candidate webrtc.ICECandidateInit, viewer *Member) {
	candErr := dp.ice.add(dp.pc, candidate)
	if candErr != nil {
		viewer.fail("ice-down", candErr)
	}
}
