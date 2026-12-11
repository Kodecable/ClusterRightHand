// Package daemon implements crha's privileged mode: the unix-socket server that verifies
// authorizations for privileged tasks, executes them as its own Linux user, records the used
// list, keeps the time-limited local approval window and pushes the trust summary
// (doc/design/privilege.md "The privileged mode", doc/design/protocol.md "crh-priv").
package daemon

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net"
	"os"
	"os/signal"
	"os/user"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"golang.org/x/sys/unix"

	"github.com/Kodecable/ClusterRightHand/client/internal/execenv"
	"github.com/Kodecable/ClusterRightHand/client/internal/privileged/audit"
	"github.com/Kodecable/ClusterRightHand/client/internal/privileged/config"
	"github.com/Kodecable/ClusterRightHand/client/internal/privileged/state"
	"github.com/Kodecable/ClusterRightHand/client/internal/privileged/taskrun"
	"github.com/Kodecable/ClusterRightHand/client/internal/privileged/termhost"
	"github.com/Kodecable/ClusterRightHand/client/internal/privileged/wire"
	"github.com/Kodecable/ClusterRightHand/client/internal/protocol"
	"github.com/Kodecable/ClusterRightHand/client/internal/sdnotify"
)

// shutdownTaskWait bounds how long Run waits for aborted tasks during shutdown.
const shutdownTaskWait = 30 * time.Second

// Options configures New.
type Options struct {
	// ConfigPath is the file SIGHUP reloads. It is also the path the initial configuration
	// was read from.
	ConfigPath string
	// Version is this build's crha version; it is reported in the crh-priv handshake.
	Version string
	// Log is the local audit log. It is required.
	Log *audit.Logger
	// Logger receives operational warnings and errors (stale socket, unknown group, reload
	// failure). nil discards them.
	Logger *slog.Logger
	// Now returns the current time; nil means time.Now.
	Now func() time.Time
	// Env is the task environment resolved when `crha privileged run` started
	// (doc/design/execution.md "The exec environment"). nil resolves it per task, which only tests and
	// programmatic callers do.
	Env *execenv.Environment
	// Notify sends service lifecycle updates once the local socket is available.
	Notify func(string)
	// NoPersistUsed keeps the used list in memory only, for embedded devices with limited
	// disk endurance. It lowers security: after the privileged mode restarts, a one-shot
	// authorization can run again until its deadline.
	NoPersistUsed bool
	// WriteTimeout bounds one frame write to a privileged connection. Zero uses
	// writeFrameTimeout (10 s). Tests lower it to exercise the timeout without waiting.
	WriteTimeout time.Duration
}

// termOwner is a terminal the daemon accepted on a connection. started records whether its process
// started; an accepted terminal that never started is only recorded when its connection ends.
type termOwner struct {
	conn    *conn
	started bool
}

// Server is one privileged-mode daemon.
type Server struct {
	opts Options
	cfg  atomic.Pointer[config.Config]
	log  *slog.Logger
	now  func() time.Time
	// writeTimeout bounds one frame write to a privileged connection (writeFrameTimeout when the
	// caller set none).
	writeTimeout time.Duration

	store *state.Store
	// terms runs the terminals the daemon accepted: a local crosspty process per terminal, relayed
	// to the unprivileged mode as crh-priv pty.output/pty.exited events (doc/design/pty.md
	// "Privilege"). The native helper uses the same host for its one terminal.
	terms *termhost.Host

	listener   net.Listener
	socketPath string

	mu       sync.Mutex
	conns    map[*conn]struct{}
	forwards map[*conn]struct{}
	tasks    map[*taskrun.Task]struct{}
	// termConns maps a terminal id to the forward connection that accepted it, filled at
	// acceptance before the pty.open response. A terminal lives only as long as that connection
	// (doc/design/pty.md "Privilege").
	termConns map[string]*termOwner
	// idle is closed while no accepted task is running. registerTask opens a new channel for the
	// next busy period; unregisterTask closes it when the last task finished.
	idle chan struct{}

	// windowMu guards the local approval window and its expiry timer. The window lives in
	// memory only, so a restart closes it.
	windowMu    sync.Mutex
	window      *localWindow
	windowTimer *time.Timer

	connWG sync.WaitGroup
}

// New opens the persistent state and prepares the server. Run owns the socket.
func New(cfg *config.Config, opts Options) (*Server, error) {
	if cfg == nil {
		return nil, errors.New("daemon: nil configuration")
	}
	if opts.Log == nil {
		return nil, errors.New("daemon: no local log")
	}
	if err := validateTrustSummaryFrames(*cfg.Summary()); err != nil {
		return nil, err
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.New(slog.DiscardHandler)
	}
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	store, err := state.Open(cfg.StateDir, state.Options{
		Now:       now,
		Logger:    logger,
		ClockSkew: cfg.ClockSkew,
		NoPersist: opts.NoPersistUsed,
	})
	if err != nil {
		return nil, err
	}
	if opts.NoPersistUsed {
		logger.Warn("the used list is kept in memory only; after the privileged mode restarts, " +
			"a one-shot authorization can run again until its deadline")
	}
	writeTimeout := opts.WriteTimeout
	if writeTimeout <= 0 {
		writeTimeout = writeFrameTimeout
	}
	s := &Server{
		opts:         opts,
		log:          logger,
		now:          now,
		writeTimeout: writeTimeout,
		store:        store,
		conns:        make(map[*conn]struct{}),
		forwards:     make(map[*conn]struct{}),
		tasks:        make(map[*taskrun.Task]struct{}),
		termConns:    make(map[string]*termOwner),
		idle:         make(chan struct{}),
	}
	close(s.idle)
	s.cfg.Store(cfg)
	s.terms = termhost.New(termhost.Options{
		Env:      opts.Env,
		Logger:   logger,
		Recorder: termRecorder{s: s},
		OnDrop:   s.terminalDropped,
	})
	return s, nil
}

// Config returns the current configuration.
func (s *Server) Config() *config.Config { return s.cfg.Load() }

// SocketPath returns the socket path the server listens on.
func (s *Server) SocketPath() string { return s.socketPath }

// Run listens on the configured unix socket and serves until ctx is cancelled. SIGHUP
// reloads the configuration and pushes trust.summary when the digest changed.
func (s *Server) Run(ctx context.Context) error {
	// Install the SIGHUP handler before the socket appears, so a caller that sees the socket
	// can already send a reload.
	hup := make(chan os.Signal, 1)
	signal.Notify(hup, syscall.SIGHUP)
	defer signal.Stop(hup)

	if err := s.listen(); err != nil {
		_ = s.store.Close()
		return err
	}
	defer s.shutdown()

	acceptErr := make(chan error, 1)
	go func() { acceptErr <- s.acceptLoop() }()
	if s.opts.Notify != nil && ctx.Err() == nil {
		s.opts.Notify("READY=1")
		defer s.opts.Notify("STOPPING=1")
	}

	for {
		select {
		case <-ctx.Done():
			return nil
		case err := <-acceptErr:
			if err != nil {
				return err
			}
			return nil
		case <-hup:
			s.reload()
		}
	}
}

// listen creates the socket with mode 0660 and the configured group. A stale socket at the
// path is removed; any other kind of file there is refused rather than deleted.
func (s *Server) listen() error {
	cfg := s.Config()
	path := cfg.Socket
	if path == "" {
		return errors.New("daemon: no socket path")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fmt.Errorf("daemon: create socket directory: %w", err)
	}
	if fi, err := os.Lstat(path); err == nil {
		if fi.Mode()&os.ModeSocket == 0 {
			return fmt.Errorf("daemon: %s exists and is not a socket", path)
		}
		if err := os.Remove(path); err != nil {
			return fmt.Errorf("daemon: remove stale socket %s: %w", path, err)
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("daemon: stat %s: %w", path, err)
	}

	listener, err := net.Listen("unix", path)
	if err != nil {
		return fmt.Errorf("daemon: listen %s: %w", path, err)
	}
	s.listener = listener
	s.socketPath = path
	if err := os.Chmod(path, 0o660); err != nil {
		listener.Close()
		os.Remove(path)
		return fmt.Errorf("daemon: chmod %s: %w", path, err)
	}
	s.setSocketGroup(path, cfg.SocketGroup)
	return nil
}

// setSocketGroup gives the socket its configured group. A group that does not exist is a
// warning, not a failure: the running user's group stays, and the administrator can create
// it and reload or restart. A chown that the running user may not do (the daemon is not
// root) is also a warning; the socket can still be reached by its owner and group.
func (s *Server) setSocketGroup(path, name string) {
	if name == "" {
		return
	}
	group, err := user.LookupGroup(name)
	if err != nil {
		s.log.Warn("socket group does not exist, keeping the running user's group", "group", name, "socket", path)
		return
	}
	gid, err := strconv.ParseUint(group.Gid, 10, 32)
	if err != nil {
		s.log.Warn("socket group has an invalid gid", "group", name, "gid", group.Gid)
		return
	}
	if err := os.Chown(path, -1, int(gid)); err != nil {
		s.log.Warn("cannot give the socket its group", "group", name, "socket", path, "err", err)
	}
}

// acceptLoop accepts connections until the listener is closed.
func (s *Server) acceptLoop() error {
	for {
		conn, err := s.listener.Accept()
		if err != nil {
			if errors.Is(err, net.ErrClosed) {
				return nil
			}
			return fmt.Errorf("daemon: accept: %w", err)
		}
		s.connWG.Add(1)
		go func() {
			defer s.connWG.Done()
			s.serveConn(conn)
		}()
	}
}

// shutdown closes the listener and every connection, then aborts and waits for the tasks.
// Accepted tasks run while their connection closes; the daemon only stops them when the
// daemon itself is stopping.
func (s *Server) shutdown() {
	if s.listener != nil {
		_ = s.listener.Close()
	}
	s.mu.Lock()
	conns := make([]*conn, 0, len(s.conns))
	for c := range s.conns {
		conns = append(conns, c)
	}
	s.mu.Unlock()
	for _, c := range conns {
		c.close()
	}
	s.connWG.Wait()

	s.mu.Lock()
	tasks := make([]*taskrun.Task, 0, len(s.tasks))
	for t := range s.tasks {
		tasks = append(tasks, t)
	}
	s.mu.Unlock()
	for _, t := range tasks {
		t.Abort()
	}
	if !s.waitTasks(shutdownTaskWait) {
		s.log.Warn("tasks did not stop during shutdown", "tasks", len(tasks))
	}
	// Every connection's terminals were closed with it; this frees the exited ones the
	// unprivileged mode never closed, and any process started after its connection was torn down.
	s.terms.Shutdown()
	_ = s.store.Close()
	s.windowMu.Lock()
	s.stopWindowTimerLocked()
	s.windowMu.Unlock()
	if s.socketPath != "" {
		_ = os.Remove(s.socketPath)
	}
}

// waitTasks waits until no accepted task is running. It returns false when timeout expires first.
func (s *Server) waitTasks(timeout time.Duration) bool {
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	for {
		s.mu.Lock()
		idle := s.idle
		done := len(s.tasks) == 0
		s.mu.Unlock()
		if done {
			return true
		}
		select {
		case <-idle:
			// The task set emptied; check again whether another task took its place.
		case <-timer.C:
			return false
		}
	}
}

// registerConn adds a connection to the server's set. addForward adds it to the forward
// set once the handshake established that role.
func (s *Server) registerConn(c *conn) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.conns[c] = struct{}{}
}

// unregisterConn removes a connection from the server's sets.
func (s *Server) unregisterConn(c *conn) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.conns, c)
	delete(s.forwards, c)
}

// registerTask tracks an accepted task until its execution ends.
func (s *Server) registerTask(t *taskrun.Task) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if len(s.tasks) == 0 {
		s.idle = make(chan struct{})
	}
	s.tasks[t] = struct{}{}
}

// unregisterTask removes a finished task and wakes waitTasks once none are left.
func (s *Server) unregisterTask(t *taskrun.Task) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, ok := s.tasks[t]; !ok {
		return
	}
	delete(s.tasks, t)
	if len(s.tasks) == 0 {
		close(s.idle)
	}
}

// forwardConns returns a snapshot of the forward connections.
func (s *Server) forwardConns() []*conn {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]*conn, 0, len(s.forwards))
	for c := range s.forwards {
		out = append(out, c)
	}
	return out
}

// reload re-reads the configuration. A file that does not load keeps the old configuration
// and is recorded in the local log. When the trust digest changed, every forward connection
// receives a fresh trust.summary.
func (s *Server) reload() {
	finishReload := sdnotify.BeginReload(s.opts.Notify, s.log)
	report := s.reloadConfig()
	finishReload()
	if report == nil {
		return
	}
	for _, c := range s.forwardConns() {
		// A timed-out write closes that connection. Queue the push so a slow peer cannot block Run.
		c.enqueue(protocol.EventTrustSummary, *report)
	}
}

func (s *Server) reloadConfig() *protocol.TrustReport {
	if s.opts.ConfigPath == "" {
		s.log.Error("SIGHUP without a configuration path")
		return nil
	}
	next, err := config.Load(s.opts.ConfigPath)
	var summary *protocol.TrustSummary
	if err == nil {
		summary = next.Summary()
		err = validateTrustSummaryFrames(*summary)
	}
	if err != nil {
		s.log.Error("configuration reload failed, keeping the current one", "err", err)
		_ = s.opts.Log.Log(audit.Record{Event: "config.reload_failed", Detail: err.Error()})
		return nil
	}
	old := s.cfg.Load()
	oldSummary := old.Summary()
	oldSummary.LocalWindow = s.windowState()
	oldDigest, err := protocol.TrustDigest(oldSummary)
	if err != nil {
		s.log.Error("cannot digest the current trust summary", "err", err)
		return nil
	}
	// Close a window the new configuration can no longer back before computing its digest.
	s.closeWindowForReload(next)
	summary.LocalWindow = s.windowState()
	digest, err := protocol.TrustDigest(summary)
	if err != nil {
		s.log.Error("cannot digest the new trust summary, keeping the current configuration", "err", err)
		_ = s.opts.Log.Log(audit.Record{Event: "config.reload_failed", Detail: err.Error()})
		return nil
	}
	s.cfg.Store(next)
	detail := "digest unchanged"
	changed := oldDigest != digest
	if changed {
		detail = fmt.Sprintf("digest %x -> %x", oldDigest[:8], digest[:8])
	}
	if next.Socket != old.Socket || next.StateDir != old.StateDir || next.LogPath != old.LogPath {
		detail += "; socket, state_dir and log changes take effect after a restart"
	}
	s.log.Info("configuration reloaded", "digest_changed", changed)
	if err := s.opts.Log.Log(audit.Record{Event: "config.reloaded", Detail: detail}); err != nil {
		s.log.Warn("write local log", "err", err)
	}
	if !changed {
		return nil
	}
	return &protocol.TrustReport{Kind: protocol.TrustReportOK, Summary: summary}
}

// validateTrustSummaryFrames reserves enough space for a future open window and any request ID.
// A reload checks this bound before changing the current approval window or trust configuration.
func validateTrustSummaryFrames(summary protocol.TrustSummary) error {
	summary.LocalWindow = protocol.WindowState{Kind: protocol.WindowStateOpen, Opened: &protocol.OpenWindow{
		OpenedAtMS:  protocol.MaxSafeInteger - 1,
		OpenedByUID: math.MaxUint32,
		UntilMS:     protocol.MaxSafeInteger,
	}}
	body, err := protocol.Marshal(&summary)
	if err != nil {
		return fmt.Errorf("encode trust.query response body: %w", err)
	}
	query := protocol.Frame{Kind: protocol.FrameResponse, Name: wire.CmdTrustQuery, ID: protocol.MaxSafeInteger, OK: true, Body: body}
	if _, err := query.Encode(); err != nil {
		return fmt.Errorf("encode trust.query response: %w", err)
	}
	report := protocol.TrustReport{Kind: protocol.TrustReportOK, Summary: &summary}
	body, err = protocol.Marshal(report)
	if err != nil {
		return fmt.Errorf("encode trust.summary event body: %w", err)
	}
	event := protocol.Frame{Kind: protocol.FrameEvent, Name: protocol.EventTrustSummary, Body: body}
	if _, err := event.Encode(); err != nil {
		return fmt.Errorf("encode trust.summary event: %w", err)
	}
	return nil
}

// peerCredential returns the uid and gid of the peer of a unix connection (SO_PEERCRED).
func peerCredential(conn *net.UnixConn) (uid, gid uint32, err error) {
	raw, err := conn.SyscallConn()
	if err != nil {
		return 0, 0, err
	}
	var cred *unix.Ucred
	var credErr error
	if err := raw.Control(func(fd uintptr) {
		cred, credErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	}); err != nil {
		return 0, 0, err
	}
	if credErr != nil {
		return 0, 0, credErr
	}
	return cred.Uid, cred.Gid, nil
}
