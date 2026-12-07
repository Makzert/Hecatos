package brainservice

import "encoding/json"

func cloneRaw(r json.RawMessage) json.RawMessage {
	if r == nil {
		return nil
	}
	out := make(json.RawMessage, len(r))
	copy(out, r)
	return out
}

func cloneRawSlice(in []json.RawMessage) []json.RawMessage {
	if in == nil {
		return nil
	}
	out := make([]json.RawMessage, len(in))
	for i, r := range in {
		out[i] = cloneRaw(r)
	}
	return out
}

func cloneStrings(in []string) []string {
	if in == nil {
		return nil
	}
	out := make([]string, len(in))
	copy(out, in)
	return out
}

func cloneStage(s Stage) Stage {
	s.Raw = cloneRaw(s.Raw)
	s.Payload = cloneRaw(s.Payload)
	s.HistoryDelta = cloneRaw(s.HistoryDelta)
	return s
}

func cloneQueueEntry(e QueueEntry) QueueEntry {
	e.Message = cloneRaw(e.Message)
	return e
}

func cloneQueueEntries(in []QueueEntry) []QueueEntry {
	if in == nil {
		return nil
	}
	out := make([]QueueEntry, len(in))
	for i, e := range in {
		out[i] = cloneQueueEntry(e)
	}
	return out
}

func cloneQueueView(q QueueView) QueueView {
	q.Steer = cloneQueueEntries(q.Steer)
	q.FollowUp = cloneQueueEntries(q.FollowUp)
	q.NextTurn = cloneQueueEntries(q.NextTurn)
	q.Events = cloneQueueEntries(q.Events)
	if q.Modes != nil {
		modes := make(map[string]string, len(q.Modes))
		for k, v := range q.Modes {
			modes[k] = v
		}
		q.Modes = modes
	}
	if q.ModesInitialized != nil {
		init := make(map[string]bool, len(q.ModesInitialized))
		for k, v := range q.ModesInitialized {
			init[k] = v
		}
		q.ModesInitialized = init
	}
	return q
}

func cloneQueueEffect(q *QueueEffect) *QueueEffect {
	if q == nil {
		return nil
	}
	out := *q
	out.Items = cloneQueueEntries(q.Items)
	out.Steering = cloneRawSlice(q.Steering)
	out.FollowUp = cloneRawSlice(q.FollowUp)
	return &out
}

func cloneReceipt(r Receipt) Receipt {
	r.QueueEffect = cloneQueueEffect(r.QueueEffect)
	return r
}

func cloneCommittedStage(cs CommittedStage) CommittedStage {
	cs.Stage = cloneStage(cs.Stage)
	cs.Receipt = cloneReceipt(cs.Receipt)
	return cs
}

func cloneCommittedStages(in []CommittedStage) []CommittedStage {
	if in == nil {
		return nil
	}
	out := make([]CommittedStage, len(in))
	for i, cs := range in {
		out[i] = cloneCommittedStage(cs)
	}
	return out
}

func shallowSlice[T any](in []T) []T {
	if in == nil {
		return nil
	}
	out := make([]T, len(in))
	copy(out, in)
	return out
}

// cloneBranch copies only slice headers and mutable queue maps; individual
// json.RawMessage payloads are immutable once stored in the FSM, eliminating
// O(total history bytes) write amplification on append_stage.
func cloneBranch(b branch) branch {
	b.History = shallowSlice(b.History)
	b.StageIDs = shallowSlice(b.StageIDs)
	b.Queue.Steer = shallowSlice(b.Queue.Steer)
	b.Queue.FollowUp = shallowSlice(b.Queue.FollowUp)
	b.Queue.NextTurn = shallowSlice(b.Queue.NextTurn)
	b.Queue.Events = shallowSlice(b.Queue.Events)
	if b.Queue.Modes != nil {
		modes := make(map[string]string, len(b.Queue.Modes))
		for k, v := range b.Queue.Modes {
			modes[k] = v
		}
		b.Queue.Modes = modes
	}
	if b.Queue.ModesInitialized != nil {
		init := make(map[string]bool, len(b.Queue.ModesInitialized))
		for k, v := range b.Queue.ModesInitialized {
			init[k] = v
		}
		b.Queue.ModesInitialized = init
	}
	if b.RetentionHolds != nil {
		holds := make(map[string]uint64, len(b.RetentionHolds))
		for k, v := range b.RetentionHolds {
			holds[k] = v
		}
		b.RetentionHolds = holds
	}
	return b
}

func cloneSession(s Session) Session {
	s.Config = cloneRaw(s.Config)
	return s
}

func cloneHistoryView(h HistoryView) HistoryView {
	h.Entries = cloneRawSlice(h.Entries)
	return h
}

func cloneRecoveryView(v RecoveryView) RecoveryView {
	v.Config = cloneRaw(v.Config)
	v.CompactedBaseConfig = cloneRaw(v.CompactedBaseConfig)
	v.History = cloneHistoryView(v.History)
	v.Stages = cloneCommittedStages(v.Stages)
	v.Queue = cloneQueueView(v.Queue)
	return v
}

func cloneClusterMembers(in []ClusterMember) []ClusterMember {
	if in == nil {
		return nil
	}
	out := make([]ClusterMember, len(in))
	copy(out, in)
	return out
}

func cloneDirectory(in map[string]Peer) map[string]Peer {
	if in == nil {
		return nil
	}
	out := make(map[string]Peer, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func cloneClusterState(c ClusterState) ClusterState {
	c.Members = cloneClusterMembers(c.Members)
	c.Directory = cloneDirectory(c.Directory)
	return c
}

func cloneInviteExpiries(in map[string]int64) map[string]int64 {
	if len(in) == 0 {
		return nil
	}
	var out map[string]int64
	for k, v := range in {
		if v <= 0 {
			continue
		}
		if out == nil {
			out = make(map[string]int64, len(in))
		}
		out[k] = v
	}
	return out
}
