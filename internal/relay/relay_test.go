package relay_test

import (
	"bytes"
	"errors"
	"net"
	"net/netip"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/pion/turn/v5"

	"github.com/stubbe/conference/internal/recvbuf"
	"github.com/stubbe/conference/internal/relay"
)

const (
	member      = "alice"
	stranger    = "mallory"
	readTimeout = 2 * time.Second
	quietPeriod = 300 * time.Millisecond
)

var errUDPOnly = errors.New("not a UDP address")

func listenUDP(t *testing.T, addr string) net.PacketConn {
	t.Helper()

	var listenConfig net.ListenConfig

	conn, err := listenConfig.ListenPacket(t.Context(), "udp4", addr)
	if err != nil {
		t.Fatalf("listen %s: %v", addr, err)
	}

	t.Cleanup(func() { _ = conn.Close() })

	return conn
}

func addrPort(t *testing.T, addr net.Addr) netip.AddrPort {
	t.Helper()

	udp, ok := addr.(*net.UDPAddr)
	if !ok {
		t.Fatalf("%v: %v", errUDPOnly, addr)
	}

	return udp.AddrPort()
}

func listen(t *testing.T) *relay.Listener {
	t.Helper()

	listener, err := relay.Listen(t.Context(), relay.Config{Port: 0, TLSHost: ""}, recvbuf.NewSizer())
	if err != nil {
		t.Fatal(err)
	}

	return listener
}

// startRelay runs a TURN server for media and returns credentials for
// the always-live member.
func startRelay(t *testing.T, media []relay.MediaAddr) (int, relay.ICEServer) {
	t.Helper()

	return startRelayFor(t, media, func(id string) bool { return id == member })
}

// startRelayFor runs a TURN server for media and the members live
// reports, and returns credentials for member.
func startRelayFor(t *testing.T, media []relay.MediaAddr, live func(id string) bool) (int, relay.ICEServer) {
	t.Helper()

	listener := listen(t)

	server, err := listener.Serve(media, live)
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = server.Close() })

	return listener.Port(), listener.Credentials().ICEServers("127.0.0.1", member)[0]
}

// turnClient is a TURN client of the relay on port, listening for its
// answers.
func turnClient(t *testing.T, port int, username, password string) *turn.Client {
	t.Helper()

	return turnClientOn(t, listenUDP(t, "127.0.0.1:0"), port, username, password)
}

// turnClientOn is a TURN client of the relay on 127.0.0.1:port that
// sends and listens on conn.
func turnClientOn(t *testing.T, conn net.PacketConn, port int, username, password string) *turn.Client {
	t.Helper()

	server := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), uint16(port)).String() //nolint:gosec // a bound port.

	client, err := turn.NewClient(&turn.ClientConfig{
		STUNServerAddr: server,
		TURNServerAddr: server,
		Username:       username,
		Password:       password,
		Conn:           conn,
	})
	if err != nil {
		t.Fatalf("turn client: %v", err)
	}

	t.Cleanup(client.Close)

	err = client.Listen()
	if err != nil {
		t.Fatalf("turn client listen: %v", err)
	}

	return client
}

func allocate(t *testing.T, port int, username, password string) (net.PacketConn, error) {
	t.Helper()

	conn, err := turnClient(t, port, username, password).Allocate()
	if err != nil {
		return nil, err //nolint:wrapcheck // the caller asserts on the TURN error itself.
	}

	t.Cleanup(func() { _ = conn.Close() })

	return conn, nil
}

func read(t *testing.T, conn net.PacketConn) ([]byte, net.Addr) {
	t.Helper()

	err := conn.SetReadDeadline(time.Now().Add(readTimeout))
	if err != nil {
		t.Fatal(err)
	}

	buf := make([]byte, 1500)

	n, from, err := conn.ReadFrom(buf)
	if err != nil {
		t.Fatalf("read on %s: %v", conn.LocalAddr(), err)
	}

	return buf[:n], from
}

func assertSilent(t *testing.T, conn net.PacketConn) {
	t.Helper()

	err := conn.SetReadDeadline(time.Now().Add(quietPeriod))
	if err != nil {
		t.Fatal(err)
	}

	buf := make([]byte, 1500)

	n, from, err := conn.ReadFrom(buf)
	if err == nil {
		t.Fatalf("%s received %q from %s through the relay", conn.LocalAddr(), buf[:n], from)
	}
}

func TestICEServers(t *testing.T) {
	t.Parallel()

	plain, err := relay.NewCredentials(relay.Config{Port: 3478, TLSHost: ""})
	if err != nil {
		t.Fatal(err)
	}

	withTLS, err := relay.NewCredentials(relay.Config{Port: 3478, TLSHost: "turn.example.com"})
	if err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name  string
		creds *relay.Credentials
		host  string
		want  []string
	}{
		{
			name: "hostname", creds: plain, host: "meet.example.com",
			want: []string{"turn:meet.example.com:3478?transport=udp", "turn:meet.example.com:3478?transport=tcp"},
		},
		{
			name: "ipv6 literal", creds: plain, host: "2001:db8::1",
			want: []string{"turn:[2001:db8::1]:3478?transport=udp", "turn:[2001:db8::1]:3478?transport=tcp"},
		},
		{
			name: "tls host", creds: withTLS, host: "meet.example.com",
			want: []string{
				"turn:meet.example.com:3478?transport=udp",
				"turn:meet.example.com:3478?transport=tcp",
				"turns:turn.example.com:443?transport=tcp",
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			servers := tc.creds.ICEServers(tc.host, member)
			if len(servers) != 1 {
				t.Fatalf("got %d servers", len(servers))
			}

			if strings.Join(servers[0].URLs, " ") != strings.Join(tc.want, " ") {
				t.Fatalf("URLs %v, want %v", servers[0].URLs, tc.want)
			}

			if servers[0].Username != member || servers[0].Credential == "" {
				t.Fatalf("credentials %q/%q", servers[0].Username, servers[0].Credential)
			}
		})
	}

	if plain.ICEServers("h", member)[0].Credential == withTLS.ICEServers("h", member)[0].Credential {
		t.Fatal("two credential sets share a secret")
	}

	if plain.ICEServers("h", member)[0].Credential == plain.ICEServers("h", stranger)[0].Credential {
		t.Fatal("two members share a password")
	}
}

// TestRelayReachesSFU allocates as a member and exchanges packets with
// the SFU's announced address, which the relay delivers to the local
// socket behind it.
func TestRelayReachesSFU(t *testing.T) {
	t.Parallel()

	sfu := listenUDP(t, "127.0.0.1:0")
	announced := netip.MustParseAddrPort("203.0.113.10:5000")
	port, server := startRelay(t, []relay.MediaAddr{{Announced: announced, Local: addrPort(t, sfu.LocalAddr())}})

	conn, err := allocate(t, port, server.Username, server.Credential)
	if err != nil {
		t.Fatalf("allocate: %v", err)
	}

	_, err = conn.WriteTo([]byte("ping"), net.UDPAddrFromAddrPort(announced))
	if err != nil {
		t.Fatalf("write to SFU: %v", err)
	}

	payload, relayAddr := read(t, sfu)
	if !bytes.Equal(payload, []byte("ping")) {
		t.Fatalf("SFU got %q", payload)
	}

	_, err = sfu.WriteTo([]byte("pong"), relayAddr)
	if err != nil {
		t.Fatalf("SFU reply: %v", err)
	}

	payload, from := read(t, conn)
	if !bytes.Equal(payload, []byte("pong")) || addrPort(t, from) != announced {
		t.Fatalf("client got %q from %s, want pong from %s", payload, from, announced)
	}
}

// TestRelayOnlyReachesSFU checks that the relay is no open proxy: a
// different port on the SFU's own IP and any other IP get nothing.
func TestRelayOnlyReachesSFU(t *testing.T) {
	t.Parallel()

	sfu := listenUDP(t, "127.0.0.1:0")
	sameIP := listenUDP(t, "127.0.0.1:0")
	otherIP := listenUDP(t, "127.0.0.2:0")
	local := addrPort(t, sfu.LocalAddr())
	port, server := startRelay(t, []relay.MediaAddr{{Announced: local, Local: local}})

	conn, err := allocate(t, port, server.Username, server.Credential)
	if err != nil {
		t.Fatalf("allocate: %v", err)
	}

	for _, target := range []net.PacketConn{sameIP, otherIP} {
		_, _ = conn.WriteTo([]byte("probe"), target.LocalAddr())
	}

	assertSilent(t, sameIP)
	assertSilent(t, otherIP)

	_, err = conn.WriteTo([]byte("ping"), sfu.LocalAddr())
	if err != nil {
		t.Fatalf("write to SFU: %v", err)
	}

	payload, _ := read(t, sfu)
	if !bytes.Equal(payload, []byte("ping")) {
		t.Fatalf("SFU got %q", payload)
	}
}

func TestRelayRejectsNonMembers(t *testing.T) {
	t.Parallel()

	sfu := listenUDP(t, "127.0.0.1:0")
	local := addrPort(t, sfu.LocalAddr())
	port, server := startRelay(t, []relay.MediaAddr{{Announced: local, Local: local}})

	_, err := allocate(t, port, stranger, server.Credential)
	if err == nil {
		t.Fatal("a non-member allocated a relay")
	}

	_, err = allocate(t, port, member, server.Credential+"x")
	if err == nil {
		t.Fatal("a wrong password allocated a relay")
	}
}

func TestServeRequiresMediaAddrs(t *testing.T) {
	t.Parallel()

	_, err := listen(t).Serve(nil, func(string) bool { return true })
	if err == nil {
		t.Fatal("started a relay with nothing to relay to")
	}
}

func TestPickedPortIsAdvertised(t *testing.T) {
	t.Parallel()

	listener := listen(t)
	port := listener.Port()

	media := netip.MustParseAddrPort("127.0.0.1:5000")

	server, err := listener.Serve([]relay.MediaAddr{{Announced: media, Local: media}}, func(string) bool { return true })
	if err != nil {
		t.Fatal(err)
	}

	t.Cleanup(func() { _ = server.Close() })

	if port == 0 {
		t.Fatal("the listener reports port 0")
	}

	want := []string{
		"turn:127.0.0.1:" + strconv.Itoa(port) + "?transport=udp",
		"turn:127.0.0.1:" + strconv.Itoa(port) + "?transport=tcp",
	}

	urls := listener.Credentials().ICEServers("127.0.0.1", member)[0].URLs
	if !slices.Equal(urls, want) {
		t.Fatalf("URLs %v, want %v", urls, want)
	}

	var dialer net.Dialer

	conn, err := dialer.DialContext(t.Context(), "tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		t.Fatalf("TURN over TCP on the advertised port: %v", err)
	}

	_ = conn.Close()

	_, err = allocate(t, port, member, listener.Credentials().ICEServers("127.0.0.1", member)[0].Credential)
	if err != nil {
		t.Fatalf("TURN over UDP on the advertised port: %v", err)
	}
}

type sourceRecorder struct {
	net.PacketConn

	mu      sync.Mutex
	sources []net.Addr
}

func (r *sourceRecorder) ReadFrom(payload []byte) (int, net.Addr, error) {
	read, from, err := r.PacketConn.ReadFrom(payload)
	if err == nil {
		r.mu.Lock()
		r.sources = append(r.sources, from)
		r.mu.Unlock()
	}

	return read, from, err //nolint:wrapcheck // a pass-through, the error is the socket's own
}

func (r *sourceRecorder) recorded() []net.Addr {
	r.mu.Lock()
	defer r.mu.Unlock()

	return slices.Clone(r.sources)
}

func otherHostAddr(t *testing.T) netip.Addr {
	t.Helper()

	addrs, err := relay.HostAddrs()
	if err != nil {
		t.Fatal(err)
	}

	for _, addr := range addrs {
		if addr.Is4() && !addr.IsLoopback() && !addr.IsLinkLocalUnicast() {
			return addr
		}
	}

	t.Skip("the host has no IPv4 address besides loopback to ask the relay from")

	return netip.Addr{}
}

// TestRelayAnswersFromTheAddressItWasAsked allocates on 127.0.0.1 from
// another of the host's addresses, which the kernel would pick as the
// source of an answer from a wildcard socket, and checks that every
// answer comes from 127.0.0.1: a browser drops any other.
func TestRelayAnswersFromTheAddressItWasAsked(t *testing.T) {
	t.Parallel()

	from := otherHostAddr(t)
	sfu := listenUDP(t, "127.0.0.1:0")
	local := addrPort(t, sfu.LocalAddr())
	port, server := startRelay(t, []relay.MediaAddr{{Announced: local, Local: local}})
	client := &sourceRecorder{PacketConn: listenUDP(t, netip.AddrPortFrom(from, 0).String()), mu: sync.Mutex{}, sources: nil}

	conn, err := turnClientOn(t, client, port, server.Username, server.Credential).Allocate()
	if err != nil {
		t.Fatalf("allocate on 127.0.0.1:%d from %s: %v", port, from, err)
	}

	t.Cleanup(func() { _ = conn.Close() })

	asked := netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), uint16(port)) //nolint:gosec // a bound port.

	sources := client.recorded()
	if len(sources) == 0 {
		t.Fatal("the allocation succeeded without an answer read")
	}

	for _, source := range sources {
		if got := addrPort(t, source); netip.AddrPortFrom(got.Addr().Unmap(), got.Port()) != asked {
			t.Fatalf("the relay answered a request to %s from %s", asked, got)
		}
	}
}
