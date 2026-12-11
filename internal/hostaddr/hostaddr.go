// Package hostaddr lists the host's own addresses for sockets that bind
// each of them, and tells a bind that failed because its address left
// the host between listing and binding.
package hostaddr

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"syscall"

	"github.com/pion/transport/v5"
)

// List returns the addresses of source's up interfaces that keep
// accepts, an IPv6 link-local one zoned by its interface's name.
func List(source transport.Net, keep func(iface *transport.Interface, addr netip.Addr) bool) ([]netip.Addr, error) {
	ifaces, err := source.Interfaces()
	if err != nil {
		return nil, fmt.Errorf("hostaddr: network interfaces: %w", err)
	}

	var addrs []netip.Addr

	for _, iface := range ifaces {
		if iface.Flags&net.FlagUp == 0 {
			continue
		}

		ifaceAddrs, addrsErr := iface.Addrs()
		if errors.Is(addrsErr, transport.ErrNoAddressAssigned) {
			continue
		}

		if addrsErr != nil {
			return nil, fmt.Errorf("hostaddr: addresses of %s: %w", iface.Name, addrsErr)
		}

		for _, ifaceAddr := range ifaceAddrs {
			addr, isIP := ifaceIP(ifaceAddr, iface.Name)
			if isIP && keep(iface, addr) {
				addrs = append(addrs, addr)
			}
		}
	}

	return addrs, nil
}

// LeftHost reports whether a bind failed because its address is no
// longer on the host.
func LeftHost(err error) bool {
	return errors.Is(err, syscall.EADDRNOTAVAIL)
}

func ifaceIP(ifaceAddr net.Addr, ifaceName string) (netip.Addr, bool) {
	var raw net.IP

	switch typed := ifaceAddr.(type) {
	case *net.IPNet:
		raw = typed.IP
	case *net.IPAddr:
		raw = typed.IP
	default:
		return netip.Addr{}, false
	}

	addr, isIP := netip.AddrFromSlice(raw)
	if !isIP {
		return netip.Addr{}, false
	}

	addr = addr.Unmap()
	if addr.Is6() && (addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast()) {
		return addr.WithZone(ifaceName), true
	}

	return addr, true
}
