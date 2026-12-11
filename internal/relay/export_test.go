package relay

import "net/netip"

func HostAddrs() ([]netip.Addr, error) {
	return hostAddrs()
}
