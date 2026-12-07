package daemon

import (
	"crypto/mldsa"
	"encoding/base64"
	"fmt"
	"math"
	"os"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/fxamacker/cbor/v2"

	"github.com/Kodecable/ClusterRightHand/client/internal/privileged/config"
	"github.com/Kodecable/ClusterRightHand/client/internal/privileged/wire"
	"github.com/Kodecable/ClusterRightHand/client/internal/protocol"
)

func TestReloadPushesTrustSummary(t *testing.T) {
	keys := newTestKeys(t)
	env := crhsOnlyEnv(t, keys)
	forward := dialForward(t, env.paths.Socket)
	ctx := requestContext(t)

	var before protocol.TrustSummary
	if err := forward.peer.Request(ctx, wire.CmdTrustQuery, protocol.Empty{}, &before); err != nil {
		t.Fatalf("trust.query: %v", err)
	}
	if len(before.Trust) != 1 {
		t.Fatalf("initial trust = %+v", before.Trust)
	}
	beforeDigest, err := protocol.TrustDigest(&before)
	if err != nil {
		t.Fatal(err)
	}

	// The new configuration trusts a user as well, so the digest changes.
	env.writeConfig(func(p envPaths) string {
		return baseConfig(p, os.Getuid()) +
			sshTrust("crhs", "crhs", keys.crhsLine, `["execute", "cosign"]`, "") +
			sshTrust("alice", "user", keys.userLine, `["execute"]`, "")
	})
	if err := syscall.Kill(os.Getpid(), syscall.SIGHUP); err != nil {
		t.Fatalf("SIGHUP: %v", err)
	}
	report := forward.waitSummary(10 * time.Second)
	if report.Kind != protocol.TrustReportOK || report.Summary == nil {
		t.Fatalf("trust.summary = %+v", report)
	}
	if len(report.Summary.Trust) != 2 {
		t.Fatalf("reloaded trust = %+v", report.Summary.Trust)
	}
	digest, err := protocol.TrustDigest(report.Summary)
	if err != nil {
		t.Fatal(err)
	}
	if digest == beforeDigest {
		t.Fatal("trust.summary digest did not change")
	}
	// trust.query sees the new summary as well.
	var after protocol.TrustSummary
	if err := forward.peer.Request(ctx, wire.CmdTrustQuery, protocol.Empty{}, &after); err != nil {
		t.Fatalf("trust.query after reload: %v", err)
	}
	if got, err := protocol.TrustDigest(&after); err != nil || got != digest {
		t.Fatalf("trust.query digest = %x, %v; summary event %x", got, err, digest)
	}
	// The reload is in the local log.
	waitLogRecord(t, env.paths.Log, "config.reloaded", "", 5*time.Second)
}

func TestReloadFailureKeepsConfiguration(t *testing.T) {
	keys := newTestKeys(t)
	env := crhsOnlyEnv(t, keys)
	forward := dialForward(t, env.paths.Socket)
	ctx := requestContext(t)

	var before protocol.TrustSummary
	if err := forward.peer.Request(ctx, wire.CmdTrustQuery, protocol.Empty{}, &before); err != nil {
		t.Fatal(err)
	}
	env.writeConfig(func(p envPaths) string { return "node_id = \n" })
	if err := syscall.Kill(os.Getpid(), syscall.SIGHUP); err != nil {
		t.Fatalf("SIGHUP: %v", err)
	}
	waitLogRecord(t, env.paths.Log, "config.reload_failed", "", 5*time.Second)
	// No trust.summary event is pushed, and trust.query still returns the old summary.
	var after protocol.TrustSummary
	if err := forward.peer.Request(ctx, wire.CmdTrustQuery, protocol.Empty{}, &after); err != nil {
		t.Fatal(err)
	}
	if len(after.Trust) != len(before.Trust) {
		t.Fatalf("trust changed after a failed reload: %+v", after.Trust)
	}
	select {
	case report := <-forward.summaries:
		t.Fatalf("unexpected trust.summary after a failed reload: %+v", report)
	case <-time.After(200 * time.Millisecond):
	}
}

func TestOversizedTrustSummaryRejectedAtStartupAndReload(t *testing.T) {
	keys := newTestKeys(t)
	env := localEnv(t, keys)
	forward := dialForward(t, env.paths.Socket)
	local := dialLocal(t, env.paths.Socket)
	ctx := requestContext(t)
	window, err := local.Open(ctx, 30*time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	before := forward.waitSummary(10 * time.Second)
	if before.Summary == nil || before.Summary.LocalWindow.Kind != protocol.WindowStateOpen {
		t.Fatalf("initial trust report = %+v", before)
	}
	beforeDigest, err := protocol.TrustDigest(before.Summary)
	if err != nil {
		t.Fatal(err)
	}

	env.writeConfig(func(p envPaths) string {
		var cfg strings.Builder
		cfg.WriteString(baseConfig(p, os.Getuid()))
		// Omit the local entry, so applying this configuration would also close the window.
		cfg.WriteString(sshTrust("crhs", "crhs", keys.crhsLine, `["execute"]`, ""))
		for i := range 24 {
			key, err := mldsa.GenerateKey(mldsa.MLDSA87())
			if err != nil {
				t.Fatal(err)
			}
			coseKey, err := cbor.Marshal(map[int]any{1: 7, 3: -50, -1: key.PublicKey().Bytes()})
			if err != nil {
				t.Fatal(err)
			}
			fmt.Fprintf(&cfg, `
[[trust]]
name = "passkey-%d"
role = "user"
format = "webauthn"
key = "cose:%s"
credential_id = %q
rp_id = "crh.example.com"
origins = ["https://crh.example.com"]
kinds = ["execute"]
`, i, base64.RawURLEncoding.EncodeToString(coseKey), base64.RawURLEncoding.EncodeToString([]byte{byte(i)}))
		}
		return cfg.String()
	})
	cfg, err := config.Load(env.paths.Config)
	if err != nil {
		t.Fatalf("load oversized configuration: %v", err)
	}
	if _, err := New(cfg, Options{Log: env.log}); err == nil || !strings.Contains(err.Error(), "frame of") {
		t.Fatalf("New with oversized configuration: %v", err)
	}
	env.server.reload()
	record := waitLogRecord(t, env.paths.Log, "config.reload_failed", "", 5*time.Second)
	if !strings.Contains(fmt.Sprint(record["detail"]), "frame of") {
		t.Fatalf("reload failure = %v", record)
	}
	if got, err := local.Window(ctx); err != nil || got.Opened == nil || got.Opened.UntilMS != window.Opened.UntilMS {
		t.Fatalf("approval window after failed reload = %+v, %v", got, err)
	}
	var after protocol.TrustSummary
	if err := forward.peer.Request(ctx, wire.CmdTrustQuery, protocol.Empty{}, &after); err != nil {
		t.Fatalf("trust.query after failed reload: %v", err)
	}
	if got, err := protocol.TrustDigest(&after); err != nil || got != beforeDigest {
		t.Fatalf("trust summary digest after failed reload = %x, %v; want %x", got, err, beforeDigest)
	}
}

func TestTrustSummaryFrameSizeBoundary(t *testing.T) {
	summary := protocol.TrustSummary{
		Aliases: []string{strings.Repeat("a", 1024)},
		LocalWindow: protocol.WindowState{Kind: protocol.WindowStateOpen, Opened: &protocol.OpenWindow{
			OpenedAtMS:  protocol.MaxSafeInteger - 1,
			OpenedByUID: math.MaxUint32,
			UntilMS:     protocol.MaxSafeInteger,
		}},
	}
	body, err := protocol.Marshal(&summary)
	if err != nil {
		t.Fatal(err)
	}
	query := protocol.Frame{Kind: protocol.FrameResponse, Name: wire.CmdTrustQuery, ID: protocol.MaxSafeInteger, OK: true, Body: body}
	frame, err := query.Encode()
	if err != nil {
		t.Fatal(err)
	}
	// Both alias lengths use a three-byte CBOR header, so only the text size changes.
	summary.Aliases[0] += strings.Repeat("a", protocol.MaxFrameBytes-len(frame))
	summary.LocalWindow = protocol.ClosedWindow()
	if err := validateTrustSummaryFrames(summary); err != nil {
		t.Fatalf("summary at the frame size limit: %v", err)
	}
	summary.Aliases[0] += "a"
	if err := validateTrustSummaryFrames(summary); err == nil || !strings.Contains(err.Error(), "trust.query response") {
		t.Fatalf("summary one byte over the frame size limit: %v", err)
	}
}

func TestDisconnectTaskFinishes(t *testing.T) {
	keys := newTestKeys(t)
	env := crhsOnlyEnv(t, keys)
	forward := dialForward(t, env.paths.Socket)

	ts := execTask("disconnect-1", 1, "/bin/sh", "-c", "sleep 0.2; printf done")
	payload := payloadFor("disconnect-1", 1, specCommand(t, &ts.Spec), nil)
	ts.Authorizations = [][]byte{authorize(t, payload, keys.crhs)}
	if err := forward.start(requestContext(t), ts); err != nil {
		t.Fatalf("task.start: %v", err)
	}
	// The task was accepted; the connection disappears while it runs.
	forward.close()

	accepted := waitLogRecord(t, env.paths.Log, "task.accepted", "disconnect-1", 5*time.Second)
	if accepted["entry"] != "crhs" {
		t.Fatalf("task.accepted = %v", accepted)
	}
	finished := waitLogRecord(t, env.paths.Log, "task.finished", "disconnect-1", 15*time.Second)
	if finished["outcome"] != "exit 0" {
		t.Fatalf("task.finished = %v", finished)
	}
}

func TestForcedCwdUnlessExact(t *testing.T) {
	keys := newTestKeys(t)
	env := crhsOnlyEnv(t, keys)
	forward := dialForward(t, env.paths.Socket)
	ctx := requestContext(t)

	// A prefix authorization leaves cwd free in the spec, but privileged execution fixes it
	// to "/".
	ts := execTask("cwd-1", 1, "/bin/pwd")
	ts.Spec.Exec.Cwd = env.paths.Dir
	payload := payloadFor("cwd-1", 1, prefixCommand(protocol.MethodExec, "/bin/pwd"), nil)
	ts.Authorizations = [][]byte{authorize(t, payload, keys.crhs)}
	if err := forward.start(ctx, ts); err != nil {
		t.Fatalf("task.start: %v", err)
	}
	if exit := forward.waitExit(15 * time.Second); exit.Outcome.Code != 0 {
		t.Fatalf("task.exit = %+v", exit)
	}
	if got := forward.output(); got != "/\n" {
		t.Fatalf("prefix task cwd output = %q, want %q", got, "/\n")
	}

	// A spec authorization pins the whole spec, including cwd.
	ts = execTask("cwd-2", 1, "/bin/pwd")
	ts.Spec.Exec.Cwd = env.paths.Dir
	payload = payloadFor("cwd-2", 1, specCommand(t, &ts.Spec), nil)
	ts.Authorizations = [][]byte{authorize(t, payload, keys.crhs)}
	if err := forward.start(ctx, ts); err != nil {
		t.Fatalf("spec task.start: %v", err)
	}
	if exit := forward.waitExit(15 * time.Second); exit.Outcome.Code != 0 {
		t.Fatalf("spec task.exit = %+v", exit)
	}
	if got := forward.output(); got != env.paths.Dir+"\n" {
		t.Fatalf("spec task cwd output = %q, want %q", got, env.paths.Dir+"\n")
	}
}

func TestEnvAllowRefused(t *testing.T) {
	keys := newTestKeys(t)
	env := newTestEnv(t, keys, func(p envPaths) string {
		return baseConfig(p, os.Getuid()) +
			sshTrust("crhs", "crhs", keys.crhsLine, `["execute"]`, `env_allow = ["FOO"]`)
	})
	forward := dialForward(t, env.paths.Socket)
	ctx := requestContext(t)

	ts := execTask("env-1", 1, "/bin/sh", "-c", "printf \"$BAR\"")
	ts.Spec.Exec.Env = map[string]string{"BAR": "secret"}
	payload := payloadFor("env-1", 1, prefixCommand(protocol.MethodExec, "/bin/sh -c"), nil)
	ts.Authorizations = [][]byte{authorize(t, payload, keys.crhs)}
	expectRemoteCode(t, forward.start(ctx, ts), "authorization_rejected")

	ts = execTask("env-2", 1, "/bin/sh", "-c", `printf "$FOO"`)
	ts.Spec.Exec.Env = map[string]string{"FOO": "visible"}
	payload = payloadFor("env-2", 1, specCommand(t, &ts.Spec), nil)
	ts.Authorizations = [][]byte{authorize(t, payload, keys.crhs)}
	if err := forward.start(ctx, ts); err != nil {
		t.Fatalf("allowed env task.start: %v", err)
	}
	if exit := forward.waitExit(15 * time.Second); exit.Outcome.Code != 0 {
		t.Fatalf("task.exit = %+v", exit)
	}
	if got := forward.output(); got != "visible" {
		t.Fatalf("stdout = %q", got)
	}
}
