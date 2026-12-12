package sfu

import (
	"sync"
	"testing"

	"github.com/stubbe/conference/internal/relay"
)

func TestLastLeaveRacingAJoinKeepsOneTicker(t *testing.T) {
	t.Parallel()

	creds, err := relay.NewCredentials(relay.Config{Port: 3478, TLSHost: ""})
	if err != nil {
		t.Fatal(err)
	}

	const rounds = 64

	for round := range rounds {
		hub := NewHub(HubConfig{Engine: nil, Relay: creds, MaxMembers: 0, Speech: nil, Translate: false})

		tickers := make(chan chan struct{}, rounds)
		hub.rembTicks = func() rembTicks {
			stopped := make(chan struct{})
			tickers <- stopped

			return rembTicks{measure: nil, repeat: nil, stop: func() { close(stopped) }}
		}

		leaving, err := hub.JoinRoom(testJoin("race", "leaving"), func(Message) {})
		if err != nil {
			t.Fatalf("round %d: join the first member: %v", round, err)
		}

		room := leaving.room

		var (
			joining *Member
			joinErr error
			race    sync.WaitGroup
		)

		race.Go(func() { room.removeMember(leaving) })
		race.Go(func() { joining, joinErr = room.join(testJoin("race", "joining"), func(Message) {}) })
		race.Wait()

		if joinErr != nil {
			t.Fatalf("round %d: join while the last member leaves: %v", round, joinErr)
		}

		room.mu.Lock()
		members := len(room.members)
		joined := room.members[joining.ID] == joining
		stop := room.rembStop
		room.mu.Unlock()

		if members != 1 || !joined {
			t.Fatalf("round %d: room holds %d members, joiner present %t; want only the joiner", round, members, joined)
		}

		if stop == nil {
			t.Fatalf("round %d: the joiner's room has no REMB ticker", round)
		}

		select {
		case <-stop:
			t.Fatalf("round %d: the joiner's room has a stopped REMB ticker", round)
		default:
		}

		leaving.Leave()
		joining.Leave()

		for range len(tickers) {
			stopped := <-tickers
			<-stopped
		}
	}
}
