package agent

import (
	"context"
	"errors"
	"slices"
	"testing"
	"testing/synctest"

	"github.com/Kodecable/ClusterRightHand/client/internal/transport"
)

func TestStatusWhileDisconnected(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var messages []string
		running := &task{started: true, doneCh: make(chan struct{})}
		a := New(Options{
			Dial: func(context.Context) (*transport.Conn, error) {
				return nil, errors.New("offline")
			},
			Notify: func(message string) { messages = append(messages, message) },
		})
		a.tasks["running"] = running
		a.tasks["exited-awaiting-ack"] = &task{started: true, done: true}
		a.tasks["accepted-not-started"] = &task{}
		a.received = 4 // includes an acknowledged task that has already been removed
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		done := make(chan error, 1)
		go func() { done <- a.Run(ctx) }()
		synctest.Wait()
		want := []string{
			"READY=1\nSTATUS=Connecting, 4 task(s) received, 1 task(s) running.",
			"STATUS=Disconnected, 4 task(s) received, 1 task(s) running.",
		}
		if !slices.Equal(messages, want) {
			t.Fatalf("messages = %q, want %q", messages, want)
		}

		// Completion wakes the watcher during reconnect backoff, before exit ack or another dial.
		a.mu.Lock()
		a.finishTaskLocked(running, nil)
		a.mu.Unlock()
		synctest.Wait()
		want = append(want, "STATUS=Disconnected, 4 task(s) received, 0 task(s) running.")
		if !slices.Equal(messages, want) {
			t.Fatalf("messages = %q, want %q", messages, want)
		}
		cancel()
		if err := <-done; !errors.Is(err, context.Canceled) {
			t.Fatalf("Run = %v, want context.Canceled", err)
		}
		want = append(want, "STOPPING=1")
		if !slices.Equal(messages, want) {
			t.Fatalf("messages = %q, want %q", messages, want)
		}
	})
}

func TestStatusCoalescesTaskChangesDuringNotification(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var messages []string
		sending := make(chan struct{})
		resume := make(chan struct{})
		a := New(Options{
			Notify: func(message string) {
				messages = append(messages, message)
				if len(messages) == 2 {
					close(sending)
					<-resume
				}
			},
		})
		a.reportStatus("Connected", false)
		stop := a.watchStatus(context.Background())
		defer stop()
		a.mu.Lock()
		a.received++
		a.wakeStatus()
		a.mu.Unlock()
		<-sending

		// These changes can take the task mutex even though the previous notification is blocked.
		// They need just one pending wake, and the next snapshot sees all of them.
		a.mu.Lock()
		for range 2 {
			a.received++
			a.wakeStatus()
		}
		a.mu.Unlock()
		close(resume)
		synctest.Wait()
		want := []string{
			"STATUS=Connected, 0 task(s) received, 0 task(s) running.",
			"STATUS=Connected, 1 task(s) received, 0 task(s) running.",
			"STATUS=Connected, 3 task(s) received, 0 task(s) running.",
		}
		if !slices.Equal(messages, want) {
			t.Fatalf("messages = %q, want %q", messages, want)
		}
	})
}
