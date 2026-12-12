package hostaddr_test

import (
	"fmt"
	"net"
	"net/netip"
	"os"
	"slices"
	"syscall"
	"testing"

	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"

	"github.com/stubbe/conference/internal/hostaddr"
)

type fixedNet struct {
	transport.Net

	ifaces []*transport.Interface
}

func (n fixedNet) Interfaces() ([]*transport.Interface, error) {
	return n.ifaces, nil
}

func newIface(t *testing.T, index int, name string, flags net.Flags, addrs ...net.Addr) *transport.Interface {
	t.Helper()

	iface := transport.NewInterface(net.Interface{Index: index, MTU: 1500, Name: name, HardwareAddr: nil, Flags: flags})
	for _, addr := range addrs {
		iface.AddAddress(addr)
	}

	return iface
}

func ipNet(cidr string) *net.IPNet {
	ip, prefix, err := net.ParseCIDR(cidr)
	if err != nil {
		panic(err)
	}

	prefix.IP = ip

	return prefix
}

func newFixedNet(t *testing.T, ifaces ...*transport.Interface) fixedNet {
	t.Helper()

	system, err := stdnet.NewNet()
	if err != nil {
		t.Fatal(err)
	}

	return fixedNet{Net: system, ifaces: ifaces}
}

func keepAll(*transport.Interface, netip.Addr) bool { return true }

func TestListTakesTheAddressesOfUpInterfaces(t *testing.T) {
	t.Parallel()

	source := newFixedNet(t,
		newIface(t, 1, "lo", net.FlagUp|net.FlagLoopback, ipNet("127.0.0.1/8")),
		newIface(t, 2, "eth0", net.FlagUp,
			ipNet("192.0.2.7/24"), &net.IPAddr{IP: net.ParseIP("::ffff:198.51.100.9"), Zone: ""}, ipNet("fe80::1/64"), ipNet("2001:db8::5/64")),
		newIface(t, 3, "eth1", 0, ipNet("203.0.113.1/24")),
		newIface(t, 4, "veth0", net.FlagUp),
	)

	got, err := hostaddr.List(source, keepAll)
	if err != nil {
		t.Fatal(err)
	}

	want := []netip.Addr{
		netip.MustParseAddr("127.0.0.1"),
		netip.MustParseAddr("192.0.2.7"),
		netip.MustParseAddr("198.51.100.9"),
		netip.MustParseAddr("fe80::1%eth0"),
		netip.MustParseAddr("2001:db8::5"),
	}
	if !slices.Equal(got, want) {
		t.Fatalf("listed %v, want %v", got, want)
	}
}

func TestListAsksKeepAboutEachAddressAndItsInterface(t *testing.T) {
	t.Parallel()

	source := newFixedNet(t,
		newIface(t, 1, "lo", net.FlagUp|net.FlagLoopback, ipNet("127.0.0.1/8")),
		newIface(t, 2, "eth0", net.FlagUp, ipNet("192.0.2.7/24"), ipNet("2001:db8::5/64")),
	)

	got, err := hostaddr.List(source, func(iface *transport.Interface, addr netip.Addr) bool {
		return iface.Flags&net.FlagLoopback == 0 && addr.Is4()
	})
	if err != nil {
		t.Fatal(err)
	}

	if want := []netip.Addr{netip.MustParseAddr("192.0.2.7")}; !slices.Equal(got, want) {
		t.Fatalf("listed %v, want %v", got, want)
	}
}

func TestLeftHostIsOnlyAnAddressThatIsGone(t *testing.T) {
	t.Parallel()

	bindErr := func(errno syscall.Errno) error {
		return fmt.Errorf("listen: %w", &net.OpError{Op: "listen", Net: "udp", Source: nil, Addr: nil, Err: os.NewSyscallError("bind", errno)})
	}

	if !hostaddr.LeftHost(bindErr(syscall.EADDRNOTAVAIL)) {
		t.Error("a bind to an address the host no longer has is not reported as one that left the host")
	}

	if hostaddr.LeftHost(bindErr(syscall.EADDRINUSE)) {
		t.Error("a bind to a port in use is reported as an address that left the host")
	}

	if hostaddr.LeftHost(nil) {
		t.Error("a bind that succeeded is reported as an address that left the host")
	}
}
