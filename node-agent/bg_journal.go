package main

import (
	"sync"
	"time"
)

var (
	bgRetryMu             sync.Mutex
	bgRetryInitialBackoff = 250 * time.Millisecond
	bgRetryMaxBackoff     = 5 * time.Second
	bgRetryStopCh         chan struct{}
	bgRetryDoneCh         chan struct{}
)

func hasPendingBgJournals() bool {
	bgMu.Lock()
	defer bgMu.Unlock()
	for _, job := range bgJobs {
		if job.pendingFinish != nil {
			return true
		}
	}
	return false
}

func ensureBgJournalRetryLoop() {
	bgRetryMu.Lock()
	if bgRetryDoneCh != nil {
		bgRetryMu.Unlock()
		return
	}
	stopCh := make(chan struct{})
	doneCh := make(chan struct{})
	bgRetryStopCh = stopCh
	bgRetryDoneCh = doneCh
	backoff := bgRetryInitialBackoff
	if backoff <= 0 {
		backoff = 250 * time.Millisecond
	}
	maxBackoff := bgRetryMaxBackoff
	if maxBackoff < backoff {
		maxBackoff = backoff
	}
	bgRetryMu.Unlock()

	go func() {
		defer close(doneCh)
		exitIfIdle := func() bool {
			bgRetryMu.Lock()
			defer bgRetryMu.Unlock()
			if hasPendingBgJournals() {
				return false
			}
			if bgRetryDoneCh == doneCh {
				bgRetryStopCh = nil
				bgRetryDoneCh = nil
			}
			return true
		}
		clearOnStop := func() {
			bgRetryMu.Lock()
			if bgRetryDoneCh == doneCh {
				bgRetryStopCh = nil
				bgRetryDoneCh = nil
			}
			bgRetryMu.Unlock()
		}
		delay := backoff
		for {
			if exitIfIdle() {
				return
			}
			timer := time.NewTimer(delay)
			select {
			case <-stopCh:
				timer.Stop()
				clearOnStop()
				return
			case <-timer.C:
			}
			if exitIfIdle() {
				return
			}
			if err := retryPendingBgJournals(); err == nil {
				if exitIfIdle() {
					return
				}
				delay = backoff
			} else {
				delay *= 2
				if delay > maxBackoff {
					delay = maxBackoff
				}
			}
		}
	}()
}

func stopBgJournalRetryLoop() {
	bgRetryMu.Lock()
	stopCh := bgRetryStopCh
	doneCh := bgRetryDoneCh
	bgRetryStopCh = nil
	bgRetryDoneCh = nil
	bgRetryMu.Unlock()
	if stopCh != nil {
		close(stopCh)
	}
	if doneCh != nil {
		<-doneCh
	}
}

// Failed terminal writes retain their exact result in memory. New mutations
// (/bg/start and journaled HTTP endpoints) retry synchronously, while read-only
// /bg/status and /bg/list non-blockingly wake the deduplicated background retry
// loop. New BG admission stops while storage is failing, so a persistent
// failure cannot accumulate an unbounded stream of retained jobs.
func completeBgJournal(job *bgJob, finish func() error) {
	bgMu.Lock()
	job.pendingFinish = finish
	bgMu.Unlock()
	if err := retryBgJournal(job); err != nil {
		ensureBgJournalRetryLoop()
	}
}

func retryBgJournal(job *bgJob) error {
	job.persistMu.Lock()
	defer job.persistMu.Unlock()
	bgMu.Lock()
	finish := job.pendingFinish
	bgMu.Unlock()
	if finish == nil {
		return nil
	}
	err := finish()
	if err == nil && job.mutationLease != nil {
		// Release the exclusive mutation lease after journal durability succeeds
		// and BEFORE exposing job.done = true (finalizing = false) via /bg/status,
		// so a caller that immediately sends queueWaitMs=0 never sees a transient 409.
		job.mutationLease.Release()
	}
	bgMu.Lock()
	if err != nil {
		job.journalError = err.Error()
	} else {
		job.pendingFinish = nil
		job.journalError = ""
		job.done = true
	}
	bgMu.Unlock()
	if err == nil {
		finishBgJob(job.id)
	}
	return err
}

func retryPendingBgJournals() error {
	bgMu.Lock()
	var pending []*bgJob
	for _, job := range bgJobs {
		if job.pendingFinish != nil {
			pending = append(pending, job)
		}
	}
	bgMu.Unlock()
	var first error
	for _, job := range pending {
		if err := retryBgJournal(job); err != nil && first == nil {
			first = err
		}
	}
	return first
}
