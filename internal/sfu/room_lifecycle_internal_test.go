package sfu

import (
	"errors"
	"sync"
	"testing"

	"github.com/stubbe/conference/internal/relay"
)

func idleRembHub(t *testing.T) *Hub {
	t.Helper()

	creds, err := relay.NewCredentials(relay.Config{Port: 3478, TLSHost: ""})
	if err != nil {
		t.Fatalf("relay credentials: %v", err)
	}

	hub := NewHub(HubConfig{Engine: nil, Relay: creds, MaxMembers: 0, Speech: nil, Translate: false})
	hub.rembTicks = func() rembTicks { return rembTicks{measure: nil, repeat: nil, stop: func() {}} }

	return hub
}

func discard(Message) {}

func mustJoin(t *testing.T, hub *Hub, req JoinRequest, send func(Message)) *Member {
	t.Helper()

	member, err := hub.JoinRoom(req, send)
	if err != nil {
		t.Fatalf("join %s as %s: %v", req.Slug, req.MemberName, err)
	}

	t.Cleanup(member.Leave)

	return member
}

func expectCurrentRoom(t *testing.T, hub *Hub, slug string, want *Room) {
	t.Helper()

	hub.mu.Lock()
	current := hub.rooms[slug]
	hub.mu.Unlock()

	if current != want {
		t.Fatalf("hub holds room %p for %s, want %p", current, slug, want)
	}

	if live := hub.LiveCount(slug); live != 1 {
		t.Fatalf("%d live members in %s, want 1", live, slug)
	}
}

func TestLateDropOfAClosedRoomKeepsItsSuccessor(t *testing.T) {
	t.Parallel()

	hub := idleRembHub(t)

	first := mustJoin(t, hub, testJoin("succession", "first"), discard)
	closed := first.room

	left, removed := closed.remove(first)
	if !removed {
		t.Fatal("the room's only member was not removed")
	}

	joiner := mustJoin(t, hub, testJoin("succession", "joiner"), discard)
	if joiner.room == closed {
		t.Fatal("the joiner was admitted to a room its last member had left")
	}

	closed.depart(left)

	expectCurrentRoom(t, hub, "succession", joiner.room)
}

func TestJoinFetchedBeforeTheLastLeaveIsRefused(t *testing.T) {
	t.Parallel()

	hub := idleRembHub(t)

	first := mustJoin(t, hub, testJoin("fetched", "first"), discard)
	fetched := hub.liveRoom(testJoin("fetched", "late"))

	first.room.removeMember(first)

	_, err := fetched.join(testJoin("fetched", "late"), discard)
	if !errors.Is(err, errRoomClosed) {
		t.Fatalf("join into the dropped room returned %v, want %v", err, errRoomClosed)
	}

	late := mustJoin(t, hub, testJoin("fetched", "late"), discard)
	if late.room == fetched {
		t.Fatal("the hub handed out the dropped room again")
	}

	expectCurrentRoom(t, hub, "fetched", late.room)
}

func TestJoinFetchedBeforeCloseRoomIsRefused(t *testing.T) {
	t.Parallel()

	hub := idleRembHub(t)

	mustJoin(t, hub, testJoin("operator", "first"), discard)
	fetched := hub.liveRoom(testJoin("operator", "late"))

	if !hub.CloseRoom("operator") {
		t.Fatal("the live room was not closed")
	}

	_, err := fetched.join(testJoin("operator", "late"), discard)
	if !errors.Is(err, errRoomClosed) {
		t.Fatalf("join into the operator-closed room returned %v, want %v", err, errRoomClosed)
	}
}

type inbox struct {
	mu       sync.Mutex
	messages []Message
}

func (i *inbox) send(msg Message) {
	i.mu.Lock()
	defer i.mu.Unlock()

	i.messages = append(i.messages, msg)
}

func (i *inbox) departures(id string) int {
	i.mu.Lock()
	defer i.mu.Unlock()

	count := 0

	for _, msg := range i.messages {
		if msg.Type == msgMemberLeft && msg.ID == id {
			count++
		}
	}

	return count
}

func TestStaleMembersLateTeardownIsANoOp(t *testing.T) {
	t.Parallel()

	hub := idleRembHub(t)
	guestInbox := &inbox{mu: sync.Mutex{}, messages: nil}

	stale := mustJoin(t, hub, testJoin("resume", "host"), discard)
	guest := mustJoin(t, hub, testJoin("resume", "guest"), guestInbox.send)
	room := stale.room

	resume := testJoin("resume", "host")
	resume.Resume = stale.resume
	rejoined := mustJoin(t, hub, resume, discard)

	if left := guestInbox.departures(stale.ID); left != 1 {
		t.Fatalf("guest saw %d member-left for the replaced member after the rejoin, want 1", left)
	}

	room.removeMember(stale)

	if left := guestInbox.departures(stale.ID); left != 1 {
		t.Fatalf("guest saw %d member-left for the replaced member after its late teardown, want 1", left)
	}

	room.removeMember(rejoined)
	room.removeMember(guest)

	next := mustJoin(t, hub, testJoin("resume", "next"), discard)
	if next.room == room {
		t.Fatal("the next joiner was admitted to the emptied room")
	}

	room.removeMember(stale)

	expectCurrentRoom(t, hub, "resume", next.room)
}
