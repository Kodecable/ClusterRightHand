// Package config loads and validates the crha configuration file.
package config

import (
	"bytes"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/pelletier/go-toml/v2"
)

// Privileged modes.
const (
	ModeForward = "forward"
	ModeNative  = "native"
	ModeIgnore  = "ignore"
	ModeReject  = "reject"
)

// Escalation tools of privileged.mode = "native" (doc/design/privilege.md "Native mode").
const (
	NativeSudo = "sudo"
	NativeDoas = "doas"
	NativeRun0 = "run0"
)

// TLS verification modes.
const (
	TLSVerifySystem = "system"
	TLSVerifyNone   = "none"
)

const (
	defaultMaxAge   = 168 * time.Hour
	defaultMaxTotal = int64(1) << 30
)

// DefaultClockWarn is the threshold of the clock offset warning: the offset a crhs handshake
// measures is compared against it (doc/design/privilege.md "Clock").
const DefaultClockWarn = 60 * time.Second

// Config is the validated crha configuration.
type Config struct {
	Server    string
	TLSVerify string
	StateDir  string
	Notes     string
	Privilege Privileged
	Output    Output
	Metrics   Metrics
	// ClockWarn is the threshold above which the clock offset measured in a crhs handshake
	// is logged as a warning. 0 disables the warning.
	ClockWarn time.Duration
}

// Privileged configures handling of privileged tasks.
type Privileged struct {
	Mode   string
	Socket string
	Native string
}

// Output configures retention of task output.
type Output struct {
	Dir      string
	MaxAge   time.Duration
	MaxTotal int64
}

// Metrics configures the filesystems and interfaces crha reports to metrics.collect
// (doc/design/metrics.md "crha nodes").
type Metrics struct {
	// Disks are the configured filesystems. It is never nil: absent means the root filesystem, and
	// an explicit empty list means no filesystem.
	Disks []MetricsDisk
	// Interfaces are the selected interface names. Empty selects the default set.
	Interfaces []string
}

// MetricsDisk is one configured filesystem: Name is the series identity and Path the mount point.
type MetricsDisk struct {
	Name string
	Path string
}

type rawConfig struct {
	Server     string `toml:"server"`
	TLSVerify  string `toml:"tls_verify"`
	StateDir   string `toml:"state_dir"`
	Notes      string `toml:"notes"`
	ClockWarn  string `toml:"clock_warn"`
	Privileged struct {
		Mode   string `toml:"mode"`
		Socket string `toml:"socket"`
		Native string `toml:"native"`
	} `toml:"privileged"`
	Output struct {
		Dir      string `toml:"dir"`
		MaxAge   string `toml:"max_age"`
		MaxTotal string `toml:"max_total"`
	} `toml:"output"`
	Metrics rawMetrics `toml:"metrics"`
}

// rawMetrics is the [metrics] section. Disks is a pointer so an absent key (default root
// filesystem) differs from an explicit empty list (no filesystem).
type rawMetrics struct {
	Disks      *[]rawMetricsDisk `toml:"disks"`
	Interfaces []string          `toml:"interfaces"`
}

type rawMetricsDisk struct {
	Name string `toml:"name"`
	Path string `toml:"path"`
}

// Load reads and parses the configuration file at path.
func Load(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("config: read %s: %w", path, err)
	}
	return Parse(data)
}

// Parse parses and validates TOML configuration data.
func Parse(data []byte) (*Config, error) {
	var raw rawConfig
	dec := toml.NewDecoder(bytes.NewReader(data))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&raw); err != nil {
		var sm *toml.StrictMissingError
		if errors.As(err, &sm) {
			return nil, fmt.Errorf("config: unknown key: %s", unknownKeys(sm))
		}
		return nil, fmt.Errorf("config: parse: %w", err)
	}
	return build(&raw)
}

func unknownKeys(sm *toml.StrictMissingError) string {
	keys := make([]string, 0, len(sm.Errors))
	for _, e := range sm.Errors {
		keys = append(keys, strings.Join(e.Key(), "."))
	}
	return strings.Join(keys, ", ")
}

func build(raw *rawConfig) (*Config, error) {
	c := &Config{
		Server:    raw.Server,
		TLSVerify: orDefault(raw.TLSVerify, TLSVerifySystem),
		StateDir:  raw.StateDir,
		Notes:     raw.Notes,
		Privilege: Privileged{
			Mode:   orDefault(raw.Privileged.Mode, ModeReject),
			Socket: raw.Privileged.Socket,
			Native: orDefault(raw.Privileged.Native, NativeSudo),
		},
		Output:    Output{Dir: raw.Output.Dir, MaxAge: defaultMaxAge, MaxTotal: defaultMaxTotal},
		ClockWarn: DefaultClockWarn,
	}
	if err := validateServer(c.Server); err != nil {
		return nil, err
	}
	if c.TLSVerify != TLSVerifySystem && c.TLSVerify != TLSVerifyNone {
		return nil, fmt.Errorf("config: tls_verify: invalid value %q (want system or none)", c.TLSVerify)
	}
	if err := requireAbs("state_dir", c.StateDir, true); err != nil {
		return nil, err
	}
	if c.Notes == "" {
		c.Notes = filepath.Join(c.StateDir, "NOTES.md")
	}
	if c.Output.Dir == "" {
		c.Output.Dir = filepath.Join(c.StateDir, "output")
	}
	for name, p := range map[string]string{"notes": c.Notes, "output.dir": c.Output.Dir} {
		if err := requireAbs(name, p, false); err != nil {
			return nil, err
		}
	}
	if err := c.validatePrivileged(); err != nil {
		return nil, err
	}
	if err := c.parseClockWarn(raw.ClockWarn); err != nil {
		return nil, err
	}
	if err := c.parseOutput(&raw.Output.MaxAge, &raw.Output.MaxTotal); err != nil {
		return nil, err
	}
	if err := c.parseMetrics(&raw.Metrics); err != nil {
		return nil, err
	}
	return c, nil
}

// Metrics limits (doc/design/metrics.md "Limits").
const (
	MaxMetricsDisks      = 64
	MaxMetricsInterfaces = 256
)

// metricsDiskName matches a filesystem's configured name: 1-64 characters of [A-Za-z0-9_-]. The name
// is a series identity, so it has no dot and no space.
var metricsDiskName = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)

// parseMetrics validates and defaults the [metrics] section. Absent disks mean the root filesystem;
// an explicit empty list means none. Interfaces that are absent or empty select the default set.
func (c *Config) parseMetrics(raw *rawMetrics) error {
	if raw.Disks == nil {
		c.Metrics.Disks = []MetricsDisk{{Name: "root", Path: "/"}}
	} else {
		if len(*raw.Disks) > MaxMetricsDisks {
			return fmt.Errorf("config: metrics.disks: %d entries, at most %d allowed", len(*raw.Disks), MaxMetricsDisks)
		}
		c.Metrics.Disks = make([]MetricsDisk, 0, len(*raw.Disks))
		seen := make(map[string]bool, len(*raw.Disks))
		for i, disk := range *raw.Disks {
			if !metricsDiskName.MatchString(disk.Name) {
				return fmt.Errorf(
					"config: metrics.disks[%d].name: %q is not 1-64 characters of [A-Za-z0-9_-]", i, disk.Name)
			}
			if seen[disk.Name] {
				return fmt.Errorf("config: metrics.disks[%d].name: duplicate name %q", i, disk.Name)
			}
			seen[disk.Name] = true
			if !filepath.IsAbs(disk.Path) {
				return fmt.Errorf("config: metrics.disks[%d].path: path %q must be absolute", i, disk.Path)
			}
			c.Metrics.Disks = append(c.Metrics.Disks, MetricsDisk{Name: disk.Name, Path: disk.Path})
		}
	}
	if len(raw.Interfaces) > MaxMetricsInterfaces {
		return fmt.Errorf(
			"config: metrics.interfaces: %d entries, at most %d allowed", len(raw.Interfaces), MaxMetricsInterfaces)
	}
	c.Metrics.Interfaces = nil
	seen := make(map[string]bool, len(raw.Interfaces))
	for i, name := range raw.Interfaces {
		if name == "" {
			return fmt.Errorf("config: metrics.interfaces[%d]: name must not be empty", i)
		}
		if seen[name] {
			return fmt.Errorf("config: metrics.interfaces[%d]: duplicate interface %q", i, name)
		}
		seen[name] = true
		c.Metrics.Interfaces = append(c.Metrics.Interfaces, name)
	}
	return nil
}

func orDefault(v, def string) string {
	if v == "" {
		return def
	}
	return v
}

func requireAbs(name, p string, required bool) error {
	if p == "" && required {
		return fmt.Errorf("config: %s: required", name)
	}
	if !filepath.IsAbs(p) {
		return fmt.Errorf("config: %s: path %q must be absolute", name, p)
	}
	return nil
}

func validateServer(s string) error {
	if s == "" {
		return errors.New("config: server: required")
	}
	u, err := url.Parse(s)
	if err != nil {
		return fmt.Errorf("config: server: %w", err)
	}
	if u.Hostname() == "" {
		return fmt.Errorf("config: server: %q has no host", s)
	}
	switch u.Scheme {
	case "https":
	case "http":
		if !isLoopback(u.Hostname()) {
			return fmt.Errorf("config: server: http is only allowed for loopback hosts, got %q", u.Hostname())
		}
	default:
		return fmt.Errorf("config: server: unsupported scheme %q (want https)", u.Scheme)
	}
	return nil
}

func isLoopback(host string) bool {
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func (c *Config) validatePrivileged() error {
	p := &c.Privilege
	switch p.Mode {
	case ModeForward, ModeNative, ModeIgnore, ModeReject:
	default:
		return fmt.Errorf("config: privileged.mode: invalid value %q", p.Mode)
	}
	if p.Mode == ModeForward && p.Socket == "" {
		return fmt.Errorf("config: privileged.socket: required when privileged.mode = %q", ModeForward)
	}
	if p.Socket != "" && !filepath.IsAbs(p.Socket) {
		return fmt.Errorf("config: privileged.socket: path %q must be absolute", p.Socket)
	}
	switch p.Native {
	case NativeSudo, NativeDoas, NativeRun0:
	default:
		return fmt.Errorf("config: privileged.native: invalid value %q (want sudo, doas or run0)", p.Native)
	}
	return nil
}

// parseClockWarn parses clock_warn. "0s" (or any other zero duration) disables the warning.
func (c *Config) parseClockWarn(value string) error {
	if value == "" {
		return nil
	}
	d, err := time.ParseDuration(value)
	if err != nil {
		return fmt.Errorf("config: clock_warn: %w", err)
	}
	if d < 0 {
		return fmt.Errorf("config: clock_warn: must not be negative")
	}
	c.ClockWarn = d
	return nil
}

func (c *Config) parseOutput(maxAge, maxTotal *string) error {
	if *maxAge != "" {
		d, err := time.ParseDuration(*maxAge)
		if err != nil {
			return fmt.Errorf("config: output.max_age: %w", err)
		}
		if d <= 0 {
			return fmt.Errorf("config: output.max_age: must be positive")
		}
		c.Output.MaxAge = d
	}
	if *maxTotal != "" {
		n, err := parseSize(*maxTotal)
		if err != nil {
			return fmt.Errorf("config: output.max_total: %w", err)
		}
		c.Output.MaxTotal = n
	}
	return nil
}

var sizeUnits = []struct {
	suffix string
	mult   int64
}{{"KiB", 1 << 10}, {"MiB", 1 << 20}, {"GiB", 1 << 30}}

func parseSize(s string) (int64, error) {
	num, mult := strings.TrimSpace(s), int64(1)
	for _, u := range sizeUnits {
		if t, ok := strings.CutSuffix(num, u.suffix); ok {
			num, mult = strings.TrimSpace(t), u.mult
			break
		}
	}
	n, err := strconv.ParseInt(num, 10, 64)
	if err != nil {
		return 0, fmt.Errorf("invalid size %q", s)
	}
	if n <= 0 {
		return 0, fmt.Errorf("size %q must be positive", s)
	}
	if n > (1<<63-1)/mult {
		return 0, fmt.Errorf("size %q overflows", s)
	}
	return n * mult, nil
}

// IdentityKeyPath returns the path of the node identity key.
func (c *Config) IdentityKeyPath() string { return filepath.Join(c.StateDir, "identity.key") }

// NodeIDPath returns the path of the node id the last enrollment returned
// (doc/design/distribution.md "Setup and managed files").
func (c *Config) NodeIDPath() string { return filepath.Join(c.StateDir, "node_id") }

// ServerKeyPath returns the path of the pinned server public key.
func (c *Config) ServerKeyPath() string { return filepath.Join(c.StateDir, "server.pub") }

// DataURL returns the websocket URL of the server's data endpoint: the agent endpoint's path plus
// "/data" (doc/design/protocol.md "Data connections").
func (c *Config) DataURL() string { return c.AgentURL() + "/data" }

// PTYURL returns the websocket URL of a terminal's data endpoint: the agent endpoint's path plus
// "/pty" (doc/design/protocol.md "Data connections").
func (c *Config) PTYURL() string { return c.AgentURL() + "/pty" }

// AgentURL returns the websocket URL of the server's agent endpoint.
func (c *Config) AgentURL() string {
	u, err := url.Parse(c.Server)
	if err != nil {
		return ""
	}
	if u.Scheme == "https" {
		u.Scheme = "wss"
	} else {
		u.Scheme = "ws"
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/agent"
	u.RawPath = ""
	u.RawQuery, u.Fragment = "", ""
	return u.String()
}
