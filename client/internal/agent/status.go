package agent

import (
	"context"
	"fmt"
)

// reportStatus publishes connection changes immediately. An empty state refreshes the task counts
// for the current connection state. It never holds the task mutex during socket I/O.
func (a *Agent) reportStatus(state string, ready bool) {
	if a.opts.Notify == nil {
		return
	}
	a.statusMu.Lock()
	defer a.statusMu.Unlock()
	if state != "" {
		a.connectionState = state
	}
	received, running := a.taskCounts()
	ptys := a.ptyRunningCount()
	status := fmt.Sprintf("STATUS=%s, %d task(s) received, %d task(s) running, %d pty(s) running.", a.connectionState, received, running, ptys)
	if ready {
		a.opts.Notify("READY=1\n" + status)
	} else if status != a.reportedStatus {
		a.opts.Notify(status)
	}
	a.reportedStatus = status
}

func (a *Agent) taskCounts() (received uint64, running int) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, task := range a.tasks {
		if task.started && !task.done {
			running++
		}
	}
	return a.received, running
}

func (a *Agent) ptyRunningCount() int {
	if a.pty.mgr == nil {
		return 0
	}
	return a.pty.mgr.RunningCount()
}

// wakeStatus asks the watcher to read the current counts. One pending wake is enough to cover
// multiple task changes, including changes while a previous notification is being sent.
func (a *Agent) wakeStatus() {
	select {
	case a.statusChanges <- struct{}{}:
	default:
	}
}

// watchStatus refreshes task counts on demand, including while disconnected. Its stop function
// waits for any notification in flight so STOPPING can be sent last.
func (a *Agent) watchStatus(ctx context.Context) func() {
	ctx, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-ctx.Done():
				return
			case <-a.statusChanges:
				a.reportStatus("", false)
			}
		}
	}()
	return func() {
		cancel()
		<-done
	}
}
