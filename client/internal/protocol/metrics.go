package protocol

import (
	"errors"
	"fmt"
	"regexp"
	"slices"
	"unicode"
	"unicode/utf8"

	"github.com/fxamacker/cbor/v2"
)

// The limits of one metrics sample (doc/design/metrics.md "Limits"): crha truncates before sending,
// and the decoder rejects a body beyond them.
const (
	MaxMetricsCores      = 1024
	MaxMetricsDisks      = 64
	MaxMetricsInterfaces = 256
)

// The forms of a metrics disk name and an interface name (doc/design/metrics.md "Limits"). A filesystem
// name is a series identity, so it has no dot and no space; an interface name is at most IFNAMSIZ-1
// bytes and is never a series name, since crhs sums every interface's counters into the net.* series.
const maxMetricsInterfaceNameBytes = 15

var metricsDiskNamePattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// ValidMetricsDiskName reports whether name is 1-64 characters of [A-Za-z0-9_-].
func ValidMetricsDiskName(name string) bool { return metricsDiskNamePattern.MatchString(name) }

// ValidMetricsInterfaceName reports whether name is the protocol's interface-name form
// (doc/design/metrics.md "Limits"): 1-maxMetricsInterfaceNameBytes bytes of valid UTF-8, not "." or
// "..", and containing no '/', ':', Unicode white space or control character. That keeps real names
// such as "eth0", "wg+0", "br-1a2b", "wlan0.100" and "网卡0".
func ValidMetricsInterfaceName(name string) bool {
	if len(name) < 1 || len(name) > maxMetricsInterfaceNameBytes {
		return false
	}
	if name == "." || name == ".." {
		return false
	}
	if !utf8.ValidString(name) {
		return false
	}
	for _, r := range name {
		if r == '/' || r == ':' || unicode.IsSpace(r) || unicode.IsControl(r) {
			return false
		}
	}
	return true
}

// ValidMetricsCoreIndex reports whether a core index is below MaxMetricsCores.
func ValidMetricsCoreIndex(index Uint) bool { return index < Uint(MaxMetricsCores) }

// MetricsSnapshot is the metrics.collect response body (doc/design/metrics.md "crha nodes"). It is
// the protocol's second text-keyed map: every field is optional, and a field crha could not read is
// absent rather than zero. Unknown text keys are ignored, like Facts, so a field added later does
// not break an older crhs.
type MetricsSnapshot struct {
	BootID     *string
	UptimeSec  *Uint
	CPU        *MetricsCPU
	Loads      *MetricsLoads
	Memory     *MetricsMemory
	Swap       *MetricsSwap
	Disks      []MetricsDisk
	Interfaces []MetricsInterface
}

// isProfileValue marks MetricsSnapshot as a map body: its schema decode drops unknown keys, so the
// strict decode compares the generic value instead of re-encoding the struct (doc/design/protocol.md
// "Events", cbor.go profileValue).
func (*MetricsSnapshot) isProfileValue() {}

// MarshalCBOR encodes a MetricsSnapshot as the optional-field map. An absent pointer or a nil list
// is omitted; a present empty list is encoded as an empty array.
func (m MetricsSnapshot) MarshalCBOR() ([]byte, error) {
	entries := profileMap{}
	if m.BootID != nil {
		entries = append(entries, profileMapEntry{key: "boot_id", value: *m.BootID})
	}
	if m.UptimeSec != nil {
		entries = append(entries, profileMapEntry{key: "uptime_sec", value: *m.UptimeSec})
	}
	if m.CPU != nil {
		entries = append(entries, profileMapEntry{key: "cpu", value: *m.CPU})
	}
	if m.Loads != nil {
		entries = append(entries, profileMapEntry{key: "loads", value: *m.Loads})
	}
	if m.Memory != nil {
		entries = append(entries, profileMapEntry{key: "memory", value: *m.Memory})
	}
	if m.Swap != nil {
		entries = append(entries, profileMapEntry{key: "swap", value: *m.Swap})
	}
	if m.Disks != nil {
		if len(m.Disks) > MaxMetricsDisks {
			return nil, fmt.Errorf("protocol: %d metrics disks exceeds %d", len(m.Disks), MaxMetricsDisks)
		}
		for _, disk := range m.Disks {
			if !ValidMetricsDiskName(disk.Name) {
				return nil, fmt.Errorf("protocol: metrics filesystem name %q is not 1-64 characters of [A-Za-z0-9_-]", disk.Name)
			}
		}
		entries = append(entries, profileMapEntry{key: "disks", value: m.Disks})
	}
	if m.Interfaces != nil {
		if len(m.Interfaces) > MaxMetricsInterfaces {
			return nil, fmt.Errorf("protocol: %d metrics interfaces exceeds %d", len(m.Interfaces), MaxMetricsInterfaces)
		}
		for _, iface := range m.Interfaces {
			if !ValidMetricsInterfaceName(iface.Name) {
				return nil, fmt.Errorf(
					"protocol: metrics interface name %q is not 1-15 UTF-8 bytes without '/', ':', "+
						"white space or a control character", iface.Name)
			}
		}
		entries = append(entries, profileMapEntry{key: "interfaces", value: m.Interfaces})
	}
	return entries.MarshalCBOR()
}

// UnmarshalCBOR decodes the optional-field map strictly: a non-text key, a null or mistyped known
// value, or a list beyond a limit fails the whole body, while unknown text keys are ignored.
func (m *MetricsSnapshot) UnmarshalCBOR(data []byte) error {
	// A null would decode into a nil map without an error; the body must be a map.
	if len(data) == 0 || data[0]>>5 != 5 {
		return errors.New("protocol: metrics is not a map")
	}
	var entries map[string]cbor.RawMessage
	if err := decMode.Unmarshal(data, &entries); err != nil {
		return err
	}
	var out MetricsSnapshot
	for key, raw := range entries {
		switch key {
		case "boot_id":
			if err := rejectNull(raw, key); err != nil {
				return err
			}
			var v string
			if err := decMode.Unmarshal(raw, &v); err != nil {
				return err
			}
			out.BootID = &v
		case "uptime_sec":
			if err := rejectNull(raw, key); err != nil {
				return err
			}
			var v Uint
			if err := decMode.Unmarshal(raw, &v); err != nil {
				return err
			}
			out.UptimeSec = &v
		case "cpu":
			if err := rejectNull(raw, key); err != nil {
				return err
			}
			var v MetricsCPU
			if err := decMode.Unmarshal(raw, &v); err != nil {
				return err
			}
			out.CPU = &v
		case "loads":
			if err := rejectNull(raw, key); err != nil {
				return err
			}
			var v MetricsLoads
			if err := decMode.Unmarshal(raw, &v); err != nil {
				return err
			}
			out.Loads = &v
		case "memory":
			if err := rejectNull(raw, key); err != nil {
				return err
			}
			var v MetricsMemory
			if err := decMode.Unmarshal(raw, &v); err != nil {
				return err
			}
			out.Memory = &v
		case "swap":
			if err := rejectNull(raw, key); err != nil {
				return err
			}
			var v MetricsSwap
			if err := decMode.Unmarshal(raw, &v); err != nil {
				return err
			}
			out.Swap = &v
		case "disks":
			if err := rejectNull(raw, key); err != nil {
				return err
			}
			var v []MetricsDisk
			if err := decMode.Unmarshal(raw, &v); err != nil {
				return err
			}
			if v == nil {
				v = []MetricsDisk{}
			}
			if len(v) > MaxMetricsDisks {
				return fmt.Errorf("protocol: %d metrics disks exceeds %d", len(v), MaxMetricsDisks)
			}
			// Drop only the offending entry: one bad name must not lose the sample (doc/design/metrics.md
			// "Limits"). A structurally malformed entry still fails the decode above.
			v = slices.DeleteFunc(v, func(d MetricsDisk) bool { return !ValidMetricsDiskName(d.Name) })
			out.Disks = v
		case "interfaces":
			if err := rejectNull(raw, key); err != nil {
				return err
			}
			var v []MetricsInterface
			if err := decMode.Unmarshal(raw, &v); err != nil {
				return err
			}
			if v == nil {
				v = []MetricsInterface{}
			}
			if len(v) > MaxMetricsInterfaces {
				return fmt.Errorf("protocol: %d metrics interfaces exceeds %d", len(v), MaxMetricsInterfaces)
			}
			v = slices.DeleteFunc(v, func(i MetricsInterface) bool { return !ValidMetricsInterfaceName(i.Name) })
			out.Interfaces = v
		}
	}
	*m = out
	return nil
}

// rejectNull refuses a null value of a known optional key: absent and null are different, and the
// TypeScript codec rejects null too.
func rejectNull(raw cbor.RawMessage, key string) error {
	if len(raw) == 1 && raw[0] == 0xf6 {
		return fmt.Errorf("protocol: metrics %s is null", key)
	}
	return nil
}

// MetricsCPU is the cpu field: the cpu line's counters and every online core's. Offline cores are
// absent.
type MetricsCPU struct {
	Total MetricsCPUTotal
	Cores []MetricsCore
}

// metricsCPUWire is the [total, cores] array MetricsCPU encodes.
type metricsCPUWire struct {
	_     struct{} `cbor:",toarray"`
	Total MetricsCPUTotal
	Cores []MetricsCore
}

// MarshalCBOR encodes the cpu field as [total, cores], refusing more than MaxMetricsCores.
func (c MetricsCPU) MarshalCBOR() ([]byte, error) {
	if len(c.Cores) > MaxMetricsCores {
		return nil, fmt.Errorf("protocol: %d cpu cores exceeds %d", len(c.Cores), MaxMetricsCores)
	}
	for _, core := range c.Cores {
		if !ValidMetricsCoreIndex(core.Index) {
			return nil, fmt.Errorf("protocol: metrics core index %d is not below %d", core.Index, MaxMetricsCores)
		}
	}
	return encMode.Marshal(metricsCPUWire{Total: c.Total, Cores: c.Cores})
}

// UnmarshalCBOR decodes [total, cores] and refuses more than MaxMetricsCores.
func (c *MetricsCPU) UnmarshalCBOR(data []byte) error {
	var wire metricsCPUWire
	if err := decMode.Unmarshal(data, &wire); err != nil {
		return err
	}
	if len(wire.Cores) > MaxMetricsCores {
		return fmt.Errorf("protocol: %d cpu cores exceeds %d", len(wire.Cores), MaxMetricsCores)
	}
	if wire.Cores == nil {
		wire.Cores = []MetricsCore{}
	}
	// A core index outside the protocol's indexes is dropped, like the TypeScript codec does.
	wire.Cores = slices.DeleteFunc(wire.Cores, func(core MetricsCore) bool { return !ValidMetricsCoreIndex(core.Index) })
	*c = MetricsCPU{Total: wire.Total, Cores: wire.Cores}
	return nil
}

// MetricsCPUTotal is the busy and total jiffy counters of one cpu line.
type MetricsCPUTotal struct {
	_     struct{} `cbor:",toarray"`
	Busy  Uint64
	Total Uint64
}

// MetricsCore is one online core's cpu<n> line: its index and the same two counters.
type MetricsCore struct {
	_     struct{} `cbor:",toarray"`
	Index Uint
	Busy  Uint64
	Total Uint64
}

// MetricsLoads is the three load averages in thousandths (1.23 is 1230); the CBOR profile has no
// floats and /proc/loadavg prints two decimals, so the integer is exact.
type MetricsLoads struct {
	_   struct{} `cbor:",toarray"`
	L1  Uint
	L5  Uint
	L15 Uint
}

// MetricsMemory is /proc/meminfo's MemTotal, MemAvailable, Cached and MemFree in bytes.
type MetricsMemory struct {
	_              struct{} `cbor:",toarray"`
	TotalBytes     Uint64
	AvailableBytes Uint64
	CachedBytes    Uint64
	FreeBytes      Uint64
}

// MetricsSwap is /proc/meminfo's SwapTotal and SwapFree in bytes.
type MetricsSwap struct {
	_          struct{} `cbor:",toarray"`
	TotalBytes Uint64
	FreeBytes  Uint64
}

// MetricsDisk is one configured filesystem. Error is nil for a successful statfs and holds the
// reason otherwise; the wire encodes ["ok", [name, path, total_bytes, used_bytes]] or
// ["error", [name, path, error]] (doc/design/metrics.md "crha nodes").
type MetricsDisk struct {
	Name       string
	Path       string
	TotalBytes Uint64
	UsedBytes  Uint64
	Error      *string
}

// metricsDiskOK is the success body of a MetricsDisk.
type metricsDiskOK struct {
	_          struct{} `cbor:",toarray"`
	Name       string
	Path       string
	TotalBytes Uint64
	UsedBytes  Uint64
}

// metricsDiskError is the error body of a MetricsDisk.
type metricsDiskError struct {
	_     struct{} `cbor:",toarray"`
	Name  string
	Path  string
	Error string
}

// metricsDiskUnion is the MetricsDisk union: a successful statfs or the reason it failed.
var metricsDiskUnion = newUnion("metrics disk",
	unionBranch[MetricsDisk]{
		tag: "ok",
		body: func(d MetricsDisk) (any, bool) {
			if d.Error != nil {
				return nil, false
			}
			return metricsDiskOK{
				Name: d.Name, Path: d.Path, TotalBytes: d.TotalBytes, UsedBytes: d.UsedBytes,
			}, true
		},
		decode: func(d *MetricsDisk, body cbor.RawMessage) error {
			var ok metricsDiskOK
			if err := decMode.Unmarshal(body, &ok); err != nil {
				return err
			}
			*d = MetricsDisk{Name: ok.Name, Path: ok.Path, TotalBytes: ok.TotalBytes, UsedBytes: ok.UsedBytes}
			return nil
		},
	},
	unionBranch[MetricsDisk]{
		tag: "error",
		body: func(d MetricsDisk) (any, bool) {
			if d.Error == nil {
				return nil, false
			}
			return metricsDiskError{Name: d.Name, Path: d.Path, Error: *d.Error}, true
		},
		decode: func(d *MetricsDisk, body cbor.RawMessage) error {
			var failure metricsDiskError
			if err := decMode.Unmarshal(body, &failure); err != nil {
				return err
			}
			message := failure.Error
			*d = MetricsDisk{Name: failure.Name, Path: failure.Path, Error: &message}
			return nil
		},
	},
)

// MarshalCBOR encodes a MetricsDisk as [tag, body].
func (d MetricsDisk) MarshalCBOR() ([]byte, error) {
	if d.Error != nil {
		return metricsDiskUnion.marshal(d, "error")
	}
	return metricsDiskUnion.marshal(d, "ok")
}

// UnmarshalCBOR decodes [tag, body] into the matching MetricsDisk branch.
func (d *MetricsDisk) UnmarshalCBOR(data []byte) error {
	_, err := metricsDiskUnion.unmarshal(data, d)
	return err
}

// MetricsInterface is one selected interface's /proc/net/dev counters.
type MetricsInterface struct {
	_         struct{} `cbor:",toarray"`
	Name      string
	RXBytes   Uint64
	TXBytes   Uint64
	RXPackets Uint64
	TXPackets Uint64
}
