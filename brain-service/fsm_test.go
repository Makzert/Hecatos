package brainservice

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"reflect"
	"strings"
	"testing"

	"github.com/hashicorp/raft"
)

func raw(v any) json.RawMessage { b, _ := marshalJSON(v); return b }
func makeStage(t *testing.T, id, kind string, payload any, history any) Stage {
	t.Helper()
	s := Stage{SchemaVersion: 1, StageID: id, SessionID: "s", BranchID: "main", Kind: kind, Payload: raw(payload)}
	if history != nil {
		s.HistoryDelta = raw(history)
	}
	h, err := StageHash(s)
	if err != nil {
		t.Fatal(err)
	}
	s.ContentHash = h
	return s
}

type fsmHarness struct {
	t     *testing.T
	f     *FSM
	index uint64
	term  uint64
	token string
}

func newHarness(t *testing.T) *fsmHarness {
	h := &fsmHarness{t: t, f: NewFSM("test"), term: 1}
	h.begin("n1")
	return h
}
func (h *fsmHarness) apply(c command) *applyResult {
	h.t.Helper()
	h.index++
	b, err := marshalJSON(c)
	if err != nil {
		h.t.Fatal(err)
	}
	return h.f.Apply(&raft.Log{Index: h.index, Term: h.term, Data: b}).(*applyResult)
}
func (h *fsmHarness) begin(replica string) {
	h.t.Helper()
	r := h.apply(command{Type: "begin_leadership", ClusterID: "test", ReplicaID: replica, ExpectedTerm: h.term})
	if r.Err != nil {
		h.t.Fatal(r.Err)
	}
	a := h.apply(command{Type: "bind_host", Activation: &ActivationRequest{ClusterID: "test", ReplicaID: replica, HostInstanceID: fmt.Sprintf("instance-%d", h.index), LeadershipIndex: r.Leadership.Index, Term: h.term, BindNonceHash: strings.Repeat("h", 64), Credential: strings.Repeat("x", 32) + fmt.Sprint(h.index)}})
	if a.Err != nil {
		h.t.Fatal(a.Err)
	}
	h.token = a.Activation.OwnerToken
}
func (h *fsmHarness) commit(s Stage, head uint64) *applyResult {
	return h.apply(command{Type: "append_stage", Stage: &s, ExpectedHead: head, OwnerToken: h.token})
}
func TestCanonicalTSGolden(t *testing.T) {
	b, err := os.ReadFile("testdata/canonical-golden.json")
	if err != nil {
		t.Fatal(err)
	}
	var fixtures []struct {
		Stage Stage  `json:"stage"`
		Hash  string `json:"hash"`
	}
	if err = json.Unmarshal(b, &fixtures); err != nil {
		t.Fatal(err)
	}
	for _, fixture := range fixtures {
		t.Run(fixture.Stage.StageID, func(t *testing.T) {
			hash, err := StageHash(fixture.Stage)
			if err != nil || hash != fixture.Hash {
				b, _ := marshalJSON(fixture.Stage)
				canon, _ := canonicalJSON(b, true)
				t.Fatalf("TS hash %s, Go hash %s (%v) canonical=%s", fixture.Hash, hash, err, canon)
			}
			normalized, err := normalizeStage(fixture.Stage)
			if err != nil {
				t.Fatal(err)
			}
			again, _ := StageHash(normalized)
			if again != hash {
				t.Fatal("normalization changed stage hash")
			}
		})
	}
	for _, bad := range []string{`{"payload":-0}`, `{"payload":1e400}`} {
		if _, err := canonicalJSON([]byte(bad), false); err == nil {
			t.Fatalf("accepted %s", bad)
		}
	}
}
func TestDedupBeforeHeadAndCurrentTermFence(t *testing.T) {
	h := newHarness(t)
	s := makeStage(t, "one", "user_message", map[string]any{"text": "hello"}, map[string]any{"role": "user", "content": "hello"})
	first := h.commit(s, 0)
	if first.Err != nil {
		t.Fatal(first.Err)
	}
	if got := h.commit(s, 0); got.Err != nil || !reflect.DeepEqual(got.Receipt, first.Receipt) {
		t.Fatal("same-ID receipt must be retained", got.Err)
	}
	oldToken := h.token
	h.term = 2
	h.begin("n2")
	if got := h.apply(command{Type: "append_stage", Stage: &s, OwnerToken: oldToken}); got.Err == nil {
		t.Fatal("stale host replay accepted")
	}
	if got := h.commit(s, 0); got.Err != nil || !reflect.DeepEqual(got.Receipt, first.Receipt) {
		t.Fatal("new leadership must recover original receipt")
	}
	changed := makeStage(t, "one", "user_message", map[string]any{"text": "changed"}, nil)
	if h.commit(changed, first.Receipt.Head).Err == nil {
		t.Fatal("ID content conflict accepted")
	}
	if len(h.f.data.Branches[branchKey("s", "main")].History) != 1 {
		t.Fatal("duplicate history")
	}
}
func TestQueueTransactions(t *testing.T) {
	h := newHarness(t)
	head := uint64(0)
	put := func(id, kind string, p any) *Receipt {
		t.Helper()
		r := h.commit(makeStage(t, id, kind, p, nil), head)
		if r.Err != nil {
			t.Fatal(r.Err)
		}
		head = r.Receipt.Head
		return r.Receipt
	}
	user := func(text string) any {
		return map[string]any{"role": "user", "content": []any{map[string]any{"type": "text", "text": text}}}
	}
	event := func(text string) any {
		return map[string]any{"role": "custom", "customType": "node-bg-result", "content": text}
	}
	put("f", "queued_input", map[string]any{"lane": "followUp", "message": user("follow")})
	put("e", "queued_input", map[string]any{"lane": "followUp", "message": event("event")})
	put("s1", "queued_input", map[string]any{"lane": "steer", "message": user("first")})
	put("s2", "queued_input", map[string]any{"lane": "steer", "message": user("second")})
	before := cloneJSON(*h.f.data.Branches[branchKey("s", "main")])
	bad := h.commit(makeStage(t, "blocked", "queue_take", map[string]any{"lane": "followUp", "itemIds": []string{"f"}}, nil), head)
	if bad.Err == nil || !reflect.DeepEqual(*h.f.data.Branches[branchKey("s", "main")], before) {
		t.Fatalf("failed transaction %v, before=%s after=%s", bad.Err, raw(before), raw(*h.f.data.Branches[branchKey("s", "main")]))
	}
	put("mode", "queue_mode", map[string]any{"lane": "steer", "mode": "all"})
	r := put("take", "queue_take", map[string]any{"lane": "steer", "itemIds": []string{"s1", "s2"}})
	if len(r.QueueEffect.Items) != 2 {
		t.Fatal("all mode did not take prefix")
	}
	put("migrate", "queue_migrate_events", map[string]any{"itemIds": []string{"e"}})
	r = put("clear", "queue_clear", map[string]any{"scope": "pending_user"})
	if string(raw(r.QueueEffect.FollowUp)) != `["follow"]` {
		t.Fatal("wrong recall result")
	}
	b := h.f.data.Branches[branchKey("s", "main")]
	if len(b.Queue.Events) != 1 || len(b.Queue.FollowUp) != 0 || len(b.History) != 2 {
		t.Fatal("clear/migration changed accepted history/events")
	}
	put("events", "queue_take", map[string]any{"lane": "events", "itemIds": []string{"e"}})
	if len(b.History) != 2 {
		t.Fatal("old immutable branch unexpectedly mutated")
	}
	if len(h.f.data.Branches[branchKey("s", "main")].History) != 3 {
		t.Fatal("event not accepted")
	}
}
func TestEventBudgetsAndNextTurn(t *testing.T) {
	h := newHarness(t)
	head := uint64(0)
	for i := 0; i < 18; i++ {
		id := string(rune('a' + i))
		r := h.commit(makeStage(t, id, "queued_input", map[string]any{"lane": "events", "message": map[string]any{"role": "custom", "content": "hi"}}, nil), head)
		if r.Err != nil {
			t.Fatal(r.Err)
		}
		head = r.Receipt.Head
	}
	q := h.f.data.Branches[branchKey("s", "main")].Queue
	if eventBatchSize(q.Events) != 16 {
		t.Fatal("count budget")
	}
	if eventBatchSize([]QueueEntry{{Message: raw(map[string]any{"role": "custom", "content": string(bytes.Repeat([]byte("a"), 40000))})}, {Message: raw(map[string]any{"role": "custom", "content": "small"})}}) != 1 {
		t.Fatal("byte budget must permit one oversized event only")
	}
	ids := []string{}
	for _, item := range q.Events[:16] {
		ids = append(ids, item.ItemID)
	}
	r := h.commit(makeStage(t, "batch", "queue_take", map[string]any{"lane": "events", "itemIds": ids}, nil), head)
	if r.Err != nil || len(r.Receipt.QueueEffect.Items) != 16 {
		t.Fatal("bounded batch", r.Err)
	}
}

type memorySink struct {
	bytes.Buffer
	closed, canceled bool
}

func (s *memorySink) ID() string    { return "snapshot" }
func (s *memorySink) Close() error  { s.closed = true; return nil }
func (s *memorySink) Cancel() error { s.canceled = true; return nil }
func TestSnapshotRetainsReceiptsConfigAndQueue(t *testing.T) {
	h := newHarness(t)
	if r := h.apply(command{Type: "create_session", OwnerToken: h.token, Session: &Session{"s", "main", raw(map[string]any{"model": "initial"})}}); r.Err != nil {
		t.Fatal(r.Err)
	}
	stage := makeStage(t, "queued", "queued_input", map[string]any{"lane": "steer", "message": map[string]any{"role": "user", "content": "survives"}}, nil)
	r := h.commit(stage, 0)
	if r.Err != nil {
		t.Fatal(r.Err)
	}
	snap, err := h.f.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	sink := &memorySink{}
	if err = snap.Persist(sink); err != nil || !sink.closed || sink.canceled {
		t.Fatal("snapshot publish", err)
	}
	restored := NewFSM("test")
	if err = restored.Restore(io.NopCloser(bytes.NewReader(sink.Bytes()))); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(h.f.data, restored.data) {
		t.Fatal("snapshot lost application state")
	}
	h.f = restored
	if again := h.commit(stage, 0); again.Err != nil || !reflect.DeepEqual(again.Receipt, r.Receipt) {
		t.Fatal("dedup after restore")
	}
}
func TestRestoreRejectsNonV2Snapshots(t *testing.T) {
	h := newHarness(t)
	snap, err := h.f.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	sink := &memorySink{}
	if err := snap.Persist(sink); err != nil {
		t.Fatal(err)
	}
	snap.Release()

	for _, version := range []int{0, 1, 3} {
		t.Run(fmt.Sprintf("version_%d", version), func(t *testing.T) {
			var doc map[string]json.RawMessage
			if err := json.Unmarshal(sink.Bytes(), &doc); err != nil {
				t.Fatal(err)
			}
			doc["version"] = raw(version)
			encoded, err := marshalJSON(doc)
			if err != nil {
				t.Fatal(err)
			}
			target := NewFSM("test")
			if err := target.Restore(io.NopCloser(bytes.NewReader(encoded))); err == nil {
				t.Fatalf("Restore unexpectedly accepted snapshot version %d", version)
			}
		})
	}
}
func TestQueueClearNormalizesLoneSurrogatesAndSkipsInvalidTextParts(t *testing.T) {
	h := newHarness(t)
	var message json.RawMessage = json.RawMessage(`{"role":"user","content":[{"type":"text","text":42},{"type":"text","text":"\ud800"},{"type":"text","text":"ok"}]}`)
	stage := makeStage(t, "unusual", "queued_input", map[string]any{"lane": "steer", "message": message}, nil)
	first := h.commit(stage, 0)
	if first.Err != nil {
		t.Fatal(first.Err)
	}
	cleared := h.commit(makeStage(t, "clear-unusual", "queue_clear", map[string]any{"scope": "pending_user"}, nil), first.Receipt.Head)
	if cleared.Err != nil {
		t.Fatal(cleared.Err)
	}
	if string(raw(cleared.Receipt.QueueEffect.Steering)) != "[\"\ufffd\\nok\"]" {
		t.Fatalf("unexpected cleared text: %s", raw(cleared.Receipt.QueueEffect.Steering))
	}
}
func TestConfigChangeIsAtomicAndCreationRetryUsesInitialConfig(t *testing.T) {
	h := newHarness(t)
	initial := Session{"s", "main", raw(map[string]any{"tools": []string{"read"}})}
	create := command{Type: "create_session", Session: &initial, OwnerToken: h.token}
	if r := h.apply(create); r.Err != nil {
		t.Fatal(r.Err)
	}
	r := h.commit(makeStage(t, "cfg", "context_change", map[string]any{"action": "set_config", "config": map[string]any{"tools": []string{"write"}}}, nil), 0)
	if r.Err != nil {
		t.Fatal(r.Err)
	}
	retry := h.apply(create)
	if retry.Err != nil || !bytes.Contains(retry.Session.Config, []byte("write")) {
		t.Fatal("create retry lost original identity/current config", retry.Err)
	}
	bad := h.commit(makeStage(t, "badcfg", "context_change", map[string]any{"action": "set_config", "config": nil}, nil), r.Receipt.Head)
	if bad.Err == nil || h.f.data.Branches[branchKey("s", "main")].Head != r.Receipt.Head {
		t.Fatal("invalid config partially applied")
	}
}

func TestUpdateSessionConfigValidationAndNonConfigPassthrough(t *testing.T) {
	s := Session{SessionID: "s", BranchID: "main", Config: json.RawMessage(`{"tools":["read"]}`)}

	// Non-config context_change payloads must remain untouched.
	for _, payload := range []string{
		`{"action":"watcher_tracking","target":{"kind":"bg","bgId":"b1"},"stopped":true}`,
		`{"action":"transfer_plan","files":[{"sourcePath":"/a"}]}`,
		`["non-object-json"]`,
	} {
		before := string(s.Config)
		if err := updateSessionConfig(&s, json.RawMessage(payload)); err != nil {
			t.Fatalf("non-config payload %s rejected: %v", payload, err)
		}
		if string(s.Config) != before {
			t.Fatalf("non-config payload mutated config: %s -> %s", before, s.Config)
		}
	}

	// set_config stores canonical JSON and rejects invalid JSON / non-object values.
	if err := updateSessionConfig(&s, json.RawMessage(`{"action":"set_config","config":{"b":1,"a":2}}`)); err != nil {
		t.Fatal(err)
	}
	if string(s.Config) != `{"a":2,"b":1}` {
		t.Fatalf("expected canonical JSON, got %s", s.Config)
	}
	for _, bad := range []string{
		`{not-json`,
		`{"action":"set_config","config":[1,2]}`,
		`{"action":"set_config","config":null}`,
		`{"action":"set_config","config":{"x":-0}}`,
	} {
		if err := updateSessionConfig(&s, json.RawMessage(bad)); err == nil {
			t.Fatalf("expected error for invalid payload %s", bad)
		}
	}

	// set_model & cycle_model canonicalize and validate existing/new config without swallowing errors.
	if err := updateSessionConfig(&s, json.RawMessage(`{"action":"set_model","model":{"id":"m1","provider":"p1"},"thinkingLevel":"high"}`)); err != nil {
		t.Fatal(err)
	}
	if string(s.Config) != `{"a":2,"b":1,"model":{"id":"m1","provider":"p1"},"thinkingLevel":"high"}` {
		t.Fatalf("unexpected set_model config: %s", s.Config)
	}
	if err := updateSessionConfig(&s, json.RawMessage(`{"action":"cycle_model","model":{"id":"m2","provider":"p2"}}`)); err != nil {
		t.Fatal(err)
	}
	if string(s.Config) != `{"a":2,"b":1,"model":{"id":"m2","provider":"p2"},"thinkingLevel":"high"}` {
		t.Fatalf("unexpected cycle_model config: %s", s.Config)
	}
	// Missing model in set_model stores null cleanly instead of corrupting s.Config to nil.
	if err := updateSessionConfig(&s, json.RawMessage(`{"action":"set_model"}`)); err != nil {
		t.Fatal(err)
	}
	if string(s.Config) != `{"a":2,"b":1,"model":null,"thinkingLevel":"high"}` {
		t.Fatalf("unexpected set_model without model config: %s", s.Config)
	}
	// Corrupted existing session config must return an error on set_model.
	corrupt := Session{SessionID: "s", BranchID: "main", Config: json.RawMessage(`{broken`)}
	if err := updateSessionConfig(&corrupt, json.RawMessage(`{"action":"set_model","model":"m1"}`)); err == nil {
		t.Fatal("expected error when existing session config is invalid JSON")
	}
}
func BenchmarkLargeStageHash(b *testing.B) {
	s := Stage{SchemaVersion: 1, StageID: "large", SessionID: "s", BranchID: "main", Kind: "node_request", Payload: raw(map[string]any{"serializedBody": string(raw(map[string]any{"data": strings.Repeat("a", 2800000)}))})}
	b.SetBytes(2800000)
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		if _, err := StageHash(s); err != nil {
			b.Fatal(err)
		}
	}
}
