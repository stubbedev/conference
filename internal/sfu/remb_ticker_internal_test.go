package sfu

import (
	"sync"
	"testing"
)

func TestLastLeaveRacingAJoinKeepsOneTicker(t *testing.T) {
	t.Parallel()

	const rounds = 64

	for round := range rounds {
		hub := idleRembHub(t)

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
		race.Go(func() { joining, joinErr = hub.JoinRoom(testJoin("race", "joining"), func(Message) {}) })
		race.Wait()

		if joinErr != nil {
			t.Fatalf("round %d: join while the last member leaves: %v", round, joinErr)
		}

		if joining.room != room {
			expectNoTicker(t, round, room)
		}

		expectOnlyMemberWithLiveTicker(t, round, joining)

		leaving.Leave()
		joining.Leave()

		for range len(tickers) {
			stopped := <-tickers
			<-stopped
		}
	}
}

func expectNoTicker(t *testing.T, round int, room *Room) {
	t.Helper()

	room.mu.Lock()
	stop := room.rembStop
	room.mu.Unlock()

	if stop != nil {
		t.Fatalf("round %d: the emptied room kept its REMB ticker", round)
	}
}

func expectOnlyMemberWithLiveTicker(t *testing.T, round int, member *Member) {
	t.Helper()

	room := member.room
	room.mu.Lock()
	members := len(room.members)
	present := room.members[member.ID] == member
	stop := room.rembStop
	room.mu.Unlock()

	if members != 1 || !present {
		t.Fatalf("round %d: room holds %d members, joiner present %t; want only the joiner", round, members, present)
	}

	if stop == nil {
		t.Fatalf("round %d: the joiner's room has no REMB ticker", round)
	}

	select {
	case <-stop:
		t.Fatalf("round %d: the joiner's room has a stopped REMB ticker", round)
	default:
	}
}
