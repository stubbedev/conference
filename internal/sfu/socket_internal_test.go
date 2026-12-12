package sfu

import (
	"net"
	"net/netip"
	"slices"
	"sync/atomic"
	"testing"

	"github.com/pion/transport/v5"

	"github.com/stubbe/conference/internal/recvbuf"
)

// countingNet counts the UDP sockets opened on it.
type countingNet struct {
	transport.Net

	opened atomic.Int32
}

//nolint:ireturn // the signature transport.Net sets
func (n *countingNet) ListenUDP(network string, local *net.UDPAddr) (transport.UDPConn, error) {
	n.opened.Add(1)

	//nolint:wrapcheck // a pass-through, the error is the media net's own
	return n.Net.ListenUDP(network, local)
}

func newCountingNet(t *testing.T) *countingNet {
	t.Helper()

	sockets, err := newMediaNet(recvbuf.NewSizer())
	if err != nil {
		t.Fatal(err)
	}

	return &countingNet{Net: sockets, opened: atomic.Int32{}}
}

// TestMuxSocketsAreMediaSockets: the sockets of the shared UDP port are
// the ones every publisher's packets arrive on, so they are opened on the
// media net and get its receive buffer.
func TestMuxSocketsAreMediaSockets(t *testing.T) {
	t.Parallel()

	sockets := newCountingNet(t)

	_, _, closeMux, err := newSettingEngine(sockets, 0, nil)
	if err != nil {
		t.Fatal(err)
	}

	closeMux()

	if sockets.opened.Load() == 0 {
		t.Fatal("the mux opened its sockets beside the media net, so they keep the kernel's default receive buffer")
	}
}

type vanishedNet struct {
	transport.Net

	gone *transport.Interface
}

func (n vanishedNet) Interfaces() ([]*transport.Interface, error) {
	present, err := n.Net.Interfaces()

	return append(slices.Clone(present), n.gone), err
}

func TestMuxSkipsAnAddressThatLeftTheHost(t *testing.T) {
	t.Parallel()

	sockets, err := newMediaNet(recvbuf.NewSizer())
	if err != nil {
		t.Fatal(err)
	}

	goneAddr := netip.MustParseAddr("203.0.113.77")
	gone := transport.NewInterface(net.Interface{Index: 1 << 20, MTU: 1500, Name: "veth-gone", HardwareAddr: nil, Flags: net.FlagUp})
	gone.AddAddress(&net.IPNet{IP: goneAddr.AsSlice(), Mask: net.CIDRMask(24, 32)})

	_, addrs, closeMux, err := newSettingEngine(vanishedNet{Net: sockets, gone: gone}, 0, nil)
	if err != nil {
		t.Fatalf("an interface that left the host between listing and binding failed the mux: %v", err)
	}

	t.Cleanup(closeMux)

	if len(addrs) == 0 {
		t.Fatal("the mux listens on none of the host's addresses")
	}

	for _, addr := range addrs {
		if addr.Local.Addr() == goneAddr {
			t.Fatalf("the mux claims %s, which is not on the host", addr.Local)
		}
	}
}
