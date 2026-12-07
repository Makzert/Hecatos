package brainservice

// publishAppliedLocked is shared by ordinary commands and ConfigurationStore.
// A configuration callback has an exact index but does not supply a log term;
// such an event deliberately uses term=0 rather than inventing a leadership term.
func (f *FSM) publishAppliedLocked(event AppliedEvent) {
	// Restoring compacted legacy metadata must not publish a backwards cursor.
	if event.Index < f.data.Index || (len(f.data.Events) > 0 && event.Index <= f.data.Events[len(f.data.Events)-1].Index) {
		return
	}
	// Strip OwnerToken BEFORE publishing to f.data.Events so lock-free /v1/applied
	// readers and FSM.Snapshot() never mutate or race on event.Leadership.OwnerToken (P0-6).
	if event.Leadership != nil && event.Leadership.OwnerToken != "" {
		l := *event.Leadership
		l.OwnerToken = ""
		event.Leadership = &l
	}
	for i := range event.Sessions {
		event.Sessions[i].Leadership.OwnerToken = ""
	}
	f.data.Events = append(f.data.Events, event)
	if event.Index > f.data.LastEventIndex {
		f.data.LastEventIndex = event.Index
	}
	if len(f.data.Events) > f.eventLimit {
		trimmed := make([]AppliedEvent, f.eventLimit)
		copy(trimmed, f.data.Events[len(f.data.Events)-f.eventLimit:])
		f.data.Events = trimmed
	}
	close(f.notify)
	f.notify = make(chan struct{})
}
