package main

// contract_fixtures_test.go — 两端互认契约 fixture 机制的 Go（生产者）半边，
// 规范见 ../../contracts/README.md。producer = go 单向权威：payload 形状由
// 真实构造函数生成，探针命中 assert.goProbe 时用同一构造函数现场生成并与
// fixture 比对，producer 契约漂移（如 retry note 文案、冲突体字段）即刻变红。
//
//   - TestContractFixtureManifestMatchesDisk: index.json ↔ 磁盘双向比对（防僵尸/防悬空）；
//   - TestContractFixtureShapes: 遍历清单做 checkDotPath 薄断言 + 具名探针注册表分发。
//
// 普通 go test 只读盘；再生命令刻意不实现（手工流程写在 contracts/README.md）。

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

const contractFixturesRelDir = "../contracts/fixtures"

type contractFixtureMeta struct {
	SchemaVersion int             `json:"schemaVersion"`
	Kind          string          `json:"kind"`
	Endpoint      string          `json:"endpoint"`
	HTTPStatus    int             `json:"httpStatus"`
	ID            string          `json:"id"`
	Description   string          `json:"description"`
	Producer      string          `json:"producer"`
	Consumers     []string        `json:"consumers"`
	GeneratedFrom contractGenFrom `json:"generatedFrom"`
	VolatileNote  string          `json:"volatileNote"`
}

type contractGenFrom struct {
	File   string `json:"file"`
	Symbol string `json:"symbol"`
	Commit string `json:"commit"`
}

type contractFixture struct {
	Meta               contractFixtureMeta `json:"meta"`
	Request            json.RawMessage     `json:"request"`
	ExpectedParsedKeys map[string]string   `json:"expectedParsedKeys"`
	Assert             struct {
		GoProbe  string `json:"goProbe"`
		TSAssert string `json:"tsAssert"`
	} `json:"assert"`
	Payload map[string]any `json:"payload"`
}

type contractFixtureIndex struct {
	SchemaVersion int    `json:"schemaVersion"`
	Producer      string `json:"producer"`
	Cases         []struct {
		ID         string `json:"id"`
		File       string `json:"file"`
		Kind       string `json:"kind"`
		Endpoint   string `json:"endpoint"`
		HTTPStatus int    `json:"httpStatus"`
	} `json:"cases"`
}

func loadContractIndex(t *testing.T) contractFixtureIndex {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(contractFixturesRelDir, "index.json"))
	if err != nil {
		t.Fatalf("read fixture index: %v", err)
	}
	var index contractFixtureIndex
	if err := json.Unmarshal(raw, &index); err != nil {
		t.Fatalf("parse fixture index: %v", err)
	}
	if len(index.Cases) == 0 {
		t.Fatalf("fixture index has no cases")
	}
	return index
}

func loadContractFixture(t *testing.T, relPath string) contractFixture {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(contractFixturesRelDir, filepath.FromSlash(relPath)))
	if err != nil {
		t.Fatalf("read fixture %s: %v", relPath, err)
	}
	var fixture contractFixture
	if err := json.Unmarshal(raw, &fixture); err != nil {
		t.Fatalf("parse fixture %s: %v", relPath, err)
	}
	return fixture
}

// contractFixturesOnDisk walks the fixtures directory and returns the slash-
// separated relative *.json paths (excluding index.json itself).
func contractFixturesOnDisk(t *testing.T) map[string]bool {
	t.Helper()
	found := map[string]bool{}
	err := filepath.Walk(contractFixturesRelDir, func(path string, info os.FileInfo, err error) error {
		if err != nil {
			return err
		}
		if info.IsDir() || !strings.HasSuffix(path, ".json") {
			return nil
		}
		rel, err := filepath.Rel(contractFixturesRelDir, path)
		if err != nil {
			return err
		}
		if rel == "index.json" {
			return nil
		}
		found[filepath.ToSlash(rel)] = true
		return nil
	})
	if err != nil {
		t.Fatalf("walk fixtures dir: %v", err)
	}
	return found
}

func TestContractFixtureManifestMatchesDisk(t *testing.T) {
	index := loadContractIndex(t)
	if index.SchemaVersion != 1 {
		t.Errorf("index schemaVersion = %d, want 1", index.SchemaVersion)
	}
	if index.Producer != "go" {
		t.Errorf("index producer = %q, want go", index.Producer)
	}

	// index ↔ disk, both directions: no zombie entries, no dangling files.
	listed := map[string]bool{}
	for _, c := range index.Cases {
		if c.File == "" {
			t.Errorf("index case %q has empty file", c.ID)
			continue
		}
		if listed[c.File] {
			t.Errorf("index lists %s twice", c.File)
		}
		listed[c.File] = true
	}
	onDisk := contractFixturesOnDisk(t)
	for file := range listed {
		if !onDisk[file] {
			t.Errorf("index lists %s but the file does not exist", file)
		}
	}
	for file := range onDisk {
		if !listed[file] {
			t.Errorf("orphan fixture on disk: %s (missing from index.json)", file)
		}
	}

	// Per-case cross-checks between index and the fixture's own meta.
	commitRe := regexp.MustCompile(`^[0-9a-f]{7,40}$`)
	for _, c := range index.Cases {
		fixture := loadContractFixture(t, c.File)
		meta := fixture.Meta
		if meta.ID != c.ID {
			t.Errorf("%s: meta.id = %q, want %q", c.File, meta.ID, c.ID)
		}
		if meta.Kind != c.Kind {
			t.Errorf("%s: meta.kind = %q, want %q", c.File, meta.Kind, c.Kind)
		}
		if meta.Endpoint != c.Endpoint {
			t.Errorf("%s: meta.endpoint = %q, want %q", c.File, meta.Endpoint, c.Endpoint)
		}
		if meta.HTTPStatus != c.HTTPStatus {
			t.Errorf("%s: meta.httpStatus = %d, want %d", c.File, meta.HTTPStatus, c.HTTPStatus)
		}
		if meta.Producer != "go" {
			t.Errorf("%s: meta.producer = %q, want go (producer is one-way authoritative)", c.File, meta.Producer)
		}
		if meta.SchemaVersion != 1 {
			t.Errorf("%s: meta.schemaVersion = %d, want 1", c.File, meta.SchemaVersion)
		}
		if meta.Description == "" || meta.VolatileNote == "" {
			t.Errorf("%s: meta.description/volatileNote must be non-empty", c.File)
		}
		if len(meta.Consumers) == 0 {
			t.Errorf("%s: meta.consumers must not be empty", c.File)
		}
		if meta.GeneratedFrom.File == "" || meta.GeneratedFrom.Symbol == "" {
			t.Errorf("%s: meta.generatedFrom.file/symbol must be non-empty", c.File)
		} else if _, err := os.Stat(filepath.Join("..", filepath.FromSlash(meta.GeneratedFrom.File))); err != nil {
			t.Errorf("%s: generatedFrom.file %s does not exist: %v", c.File, meta.GeneratedFrom.File, err)
		}
		if !commitRe.MatchString(meta.GeneratedFrom.Commit) {
			t.Errorf("%s: generatedFrom.commit %q is not a short git hash", c.File, meta.GeneratedFrom.Commit)
		}
	}
}

// -------------------------------------------------------------- dot-path DSL

// lookupDotPath walks a decoded JSON document along a dot path whose segments
// are object keys or array indices. Isomorphic with the walker in
// control-plane/node-gateway.fixtures.test.ts.
func lookupDotPath(doc any, path string) (any, bool) {
	cur := doc
	for _, seg := range strings.Split(path, ".") {
		switch node := cur.(type) {
		case map[string]any:
			value, ok := node[seg]
			if !ok {
				return nil, false
			}
			cur = value
		case []any:
			idx, err := strconv.Atoi(seg)
			if err != nil || idx < 0 || idx >= len(node) {
				return nil, false
			}
			cur = node[idx]
		default:
			return nil, false
		}
	}
	return cur, true
}

// checkDotPath asserts one dot-path rule: a type word or "=<json literal>".
func checkDotPath(t *testing.T, file, path, rule string, doc any) {
	t.Helper()
	got, ok := lookupDotPath(doc, path)
	if !ok {
		t.Errorf("%s: dot path %q missing", file, path)
		return
	}
	if rule == "exists" {
		return
	}
	if literal, ok := strings.CutPrefix(rule, "="); ok {
		var want any
		if err := json.Unmarshal([]byte(literal), &want); err != nil {
			t.Errorf("%s: %s: bad literal rule %q: %v", file, path, rule, err)
			return
		}
		if !reflect.DeepEqual(got, want) {
			t.Errorf("%s: %s = %#v, want literal %s", file, path, got, rule)
		}
		return
	}
	badType := func() bool { t.Errorf("%s: %s = %#v (%T), want %s", file, path, got, got, rule); return false }
	switch rule {
	case "string":
		if _, ok := got.(string); !ok {
			badType()
		}
	case "number":
		if _, ok := got.(float64); !ok {
			badType()
		}
	case "integer":
		f, ok := got.(float64)
		if !ok || f != math.Trunc(f) {
			badType()
		}
	case "boolean":
		if _, ok := got.(bool); !ok {
			badType()
		}
	case "array":
		if _, ok := got.([]any); !ok {
			badType()
		}
	case "object":
		if _, ok := got.(map[string]any); !ok {
			badType()
		}
	case "null":
		if got != nil {
			badType()
		}
	default:
		t.Errorf("%s: %s: unknown rule %q", file, path, rule)
	}
}

// ------------------------------------------------------------ named probes

var contractGoProbes = map[string]func(*testing.T, contractFixture){
	"probeObservedMutation":            probeObservedMutation,
	"probePublishedMutation":           probePublishedMutation,
	"probeHealthCapabilities":          probeHealthCapabilities,
	"probeConflictRequestHashMismatch": probeConflictRequestHashMismatch,
	"probeReplayedIdempotent":          probeReplayedIdempotent,
	"probeResumedTransferUpload":       probeResumedTransferUpload,
	"probeCommandStatusRecord":         probeCommandStatusRecord,
	"probeResumeUploadReconcile":       probeResumeUploadReconcile,
	"probeBgStatusKeys":                probeBgStatusKeys,
	"probeCommandHeadBlocked":          probeCommandHeadBlocked,
	"probeTransferUploadStatusMid":     probeTransferUploadStatusMid,
	"probeMutationQueueBusy":           probeMutationQueueBusy,
	"probeMutationQueueDraining":       probeMutationQueueDraining,
	"probeMutationQueueFull":           probeMutationQueueFull,
}

func TestContractFixtureShapes(t *testing.T) {
	index := loadContractIndex(t)
	for _, c := range index.Cases {
		c := c
		t.Run(c.ID, func(t *testing.T) {
			fixture := loadContractFixture(t, c.File)
			if len(fixture.Payload) == 0 {
				t.Fatalf("%s: payload must be a non-empty object", c.File)
			}
			if len(fixture.ExpectedParsedKeys) == 0 {
				t.Fatalf("%s: expectedParsedKeys must not be empty", c.File)
			}
			doc := any(map[string]any{"meta": fixture.Meta, "payload": fixture.Payload})
			for path, rule := range fixture.ExpectedParsedKeys {
				checkDotPath(t, c.File, path, rule, doc)
			}
			if fixture.Assert.GoProbe == "" {
				return
			}
			probe, ok := contractGoProbes[fixture.Assert.GoProbe]
			if !ok {
				t.Fatalf("%s: unregistered goProbe %q", c.File, fixture.Assert.GoProbe)
			}
			probe(t, fixture)
		})
	}
}

// probeHealthCapabilities runs handleHealth — the real producer — and anchors
// the fixture to it. Top-level /health keys and platform-independent
// capabilities are locked bidirectionally on every host OS so future drift is
// caught immediately; platform-specific os/xattr/ads assertions additionally
// run when payload.os matches runtime.GOOS.
func probeHealthCapabilities(t *testing.T, fixture contractFixture) {
	t.Helper()
	fixtureOS, _ := fixture.Payload["os"].(string)
	health := handleHealth(&config{journal: &commandJournal{epoch: "fixture-epoch"}}, time.Now())

	// 1. Exact bidirectional top-level key lock on /health (runs on all OSes).
	for key := range health {
		if _, ok := fixture.Payload[key]; !ok {
			t.Errorf("live handleHealth key %q is missing from fixture %s", key, fixture.Meta.ID)
		}
	}
	for key := range fixture.Payload {
		if _, ok := health[key]; !ok {
			t.Errorf("fixture %s key %q is absent from live handleHealth", fixture.Meta.ID, key)
		}
	}
	// Verify mutationLane sub-object keys match live idle Snapshot().
	if liveLane, ok := health["mutationLane"].(map[string]any); ok {
		fxLane, ok := fixture.Payload["mutationLane"].(map[string]any)
		if !ok {
			t.Fatalf("fixture payload.mutationLane = %#v, want object", fixture.Payload["mutationLane"])
		}
		assertExactMapKeys(t, fixture.Meta.ID+".mutationLane", liveLane, fxLane)
	}

	liveCaps, ok := health["capabilities"].([]string)
	if !ok {
		t.Fatalf("handleHealth capabilities = %#v, want []string", health["capabilities"])
	}
	liveSet := map[string]bool{}
	for _, c := range liveCaps {
		liveSet[c] = true
	}
	rawCaps, ok := fixture.Payload["capabilities"].([]any)
	if !ok || len(rawCaps) == 0 {
		t.Fatalf("fixture payload.capabilities = %#v, want non-empty array", fixture.Payload["capabilities"])
	}
	fixtureSet := map[string]bool{}
	for _, raw := range rawCaps {
		capability, ok := raw.(string)
		if !ok || capability == "" {
			t.Fatalf("fixture capability entry %#v is not a non-empty string", raw)
		}
		fixtureSet[capability] = true
	}

	// 2. Bidirectional capability lock for all platform-independent capabilities.
	platformSpecificCaps := map[string]bool{
		"xattr-preserve-v1": true,
		"ads-preserve-v1":   true,
		"pwsh-v1":           true,
	}
	for _, capName := range liveCaps {
		if platformSpecificCaps[capName] {
			continue
		}
		if !fixtureSet[capName] {
			t.Errorf("live handleHealth capability %q is missing from fixture %s", capName, fixture.Meta.ID)
		}
	}
	for capName := range fixtureSet {
		if platformSpecificCaps[capName] {
			continue
		}
		if !liveSet[capName] {
			t.Errorf("fixture capability %q is absent from live handleHealth output %v", capName, liveCaps)
		}
	}

	// 3. Required core anchors across all hosts.
	for _, want := range []string{
		"transfer-v2", "transfer-random-read-v1", "transfer-random-write-v1",
		"transfer-resume-v1", "transfer-expiry-v1",
		"acl-preserve-v1", "command-journal-v1", "mutation-queue-v1", "fencing-token-v1",
	} {
		if !liveSet[want] {
			t.Errorf("live handleHealth missing capability %q", want)
		}
		if !fixtureSet[want] {
			t.Errorf("fixture %s missing capability %q", fixture.Meta.ID, want)
		}
	}

	// 4. Platform-specific assertions when host OS matches fixture OS.
	if fixtureOS == runtime.GOOS {
		if fixtureOS == "windows" {
			if !liveSet["ads-preserve-v1"] {
				t.Errorf("live windows handleHealth missing ads-preserve-v1")
			}
			if liveSet["xattr-preserve-v1"] {
				t.Errorf("windows health must not advertise xattr-preserve-v1")
			}
		} else if !liveSet["xattr-preserve-v1"] {
			t.Errorf("live %s handleHealth missing xattr-preserve-v1", fixtureOS)
		}
		for key, want := range map[string]any{"ok": true, "mode": "open", "version": fixture.Payload["version"], "os": fixtureOS} {
			if health[key] != want {
				t.Errorf("live handleHealth %s = %#v, want %#v", key, health[key], want)
			}
		}
	}
}

// probeConflictRequestHashMismatch seeds the journal with a finished exec row
// (at-most-once) exactly like journal_retry_resume_test.go, then re-begins the
// same commandId with a different body and generates the 409 via the real
// journalConflictPayload. The fixture's payload is anchored to the live one on
// the machine-readable subset — including existing.retry, so any note rewording
// in the retry policy reddens here.
func probeConflictRequestHashMismatch(t *testing.T, fixture contractFixture) {
	t.Helper()
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	first := idempotentReq("pi-stream-hecatos", "fixture-conflict-probe-1", 1, filepath.Join(dir, "conflict-fixture.txt"), "first-body")
	h, err := j.begin(first, "exec")
	if err != nil {
		t.Fatal(err)
	}
	// commandJournalBegin always calls markRunning(h, nil) (the pid column
	// stays NULL), so the probe seeds the row the same way — an injected pid
	// would fabricate a key the real producer never emits.
	if err := j.markRunning(h, nil); err != nil {
		t.Fatal(err)
	}
	if err := j.finish(h, "succeeded", map[string]any{"stdout": "fixture-output\n", "exitCode": 0}, intPtr(0), false, ""); err != nil {
		t.Fatal(err)
	}

	different := first
	otherBody := "different-body"
	different.Content = &otherBody
	_, err = j.begin(different, "exec")
	var conflict *journalConflict
	if !errors.As(err, &conflict) || conflict.Reason != "request_hash_mismatch" {
		t.Fatalf("second begin err = %#v, want request_hash_mismatch conflict", err)
	}
	live, status := journalConflictPayload(err)
	if status != http.StatusConflict {
		t.Fatalf("conflict status = %d, want 409", status)
	}

	fx := fixture.Payload
	if fx["reason"] != live["reason"] {
		t.Errorf("fixture reason = %#v, want live %#v", fx["reason"], live["reason"])
	}
	if fx["requestHashMismatch"] != live["requestHashMismatch"] || fx["requestHashMismatch"] != true {
		t.Errorf("fixture/live requestHashMismatch = %#v / %#v, want true", fx["requestHashMismatch"], live["requestHashMismatch"])
	}
	if fx["message"] != live["message"] {
		t.Errorf("fixture message = %#v, want live %#v", fx["message"], live["message"])
	}
	for _, key := range []string{"expectedRequestHash", "receivedRequestHash"} {
		liveHash, _ := live[key].(string)
		fxHash, _ := fx[key].(string)
		if len(liveHash) != 64 {
			t.Errorf("live %s = %q, want 64 hex chars", key, liveHash)
		}
		if len(fxHash) != 64 {
			t.Errorf("fixture %s = %q, want a 64-hex deterministic placeholder", key, fxHash)
		}
	}

	fxExisting, ok := fx["existing"].(map[string]any)
	if !ok {
		t.Fatalf("fixture payload.existing missing: %#v", fx["existing"])
	}
	liveExisting, ok := live["existing"].(map[string]any)
	if !ok {
		t.Fatalf("live payload.existing missing: %#v", live["existing"])
	}
	for _, key := range []string{"status", "kind", "operationClass", "effectiveClass"} {
		if fxExisting[key] != liveExisting[key] {
			t.Errorf("fixture existing.%s = %#v, want live %#v", key, fxExisting[key], liveExisting[key])
		}
	}
	fxRetry, ok := fxExisting["retry"].(map[string]any)
	if !ok {
		t.Fatalf("fixture existing.retry missing: %#v", fxExisting["retry"])
	}
	liveRetry, ok := liveExisting["retry"].(map[string]any)
	if !ok {
		t.Fatalf("live existing.retry missing: %#v", liveExisting["retry"])
	}
	// The drill target: reword any retry note and this comparison goes red.
	if fxRetry["note"] != liveRetry["note"] {
		t.Errorf("fixture existing.retry.note = %#v, want live %#v", fxRetry["note"], liveRetry["note"])
	}
	if fxRetry["reconcileOnly"] != true || liveRetry["reconcileOnly"] != true {
		t.Errorf("existing.retry.reconcileOnly fixture/live = %#v / %#v, want true", fxRetry["reconcileOnly"], liveRetry["reconcileOnly"])
	}
}

// probeReplayedIdempotent seeds a finished idempotent-mutation (write) row and
// re-begins the identical commandId+body so begin returns *journalReplay; the
// fixture is anchored to the real replayPayload projection, including the
// retry policy note.
func probeReplayedIdempotent(t *testing.T, fixture contractFixture) {
	t.Helper()
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	first := idempotentReq("pi-stream-hecatos", "fixture-replay-probe-1", 1, filepath.Join(dir, "replay-fixture.txt"), "hello")
	h, err := j.begin(first, "write")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.markRunning(h, nil); err != nil {
		t.Fatal(err)
	}
	if err := j.finish(h, "succeeded", map[string]any{"path": filepath.Join(dir, "replay-fixture.txt"), "bytes": 5}, nil, false, ""); err != nil {
		t.Fatal(err)
	}

	_, err = j.begin(first, "write")
	replay, ok := err.(*journalReplay)
	if !ok {
		t.Fatalf("duplicate begin err = %#v, want *journalReplay", err)
	}
	live := replayPayload(replay)
	if live["replayed"] != true {
		t.Fatalf("live replayed = %#v, want true", live["replayed"])
	}

	fx := fixture.Payload
	if fx["replayed"] != true {
		t.Errorf("fixture replayed = %#v, want true", fx["replayed"])
	}
	for _, key := range []string{"message", "status", "kind", "operationClass", "effectiveClass"} {
		if fx[key] != live[key] {
			t.Errorf("fixture %s = %#v, want live %#v", key, fx[key], live[key])
		}
	}
	fxRetry, ok := fx["retry"].(map[string]any)
	if !ok {
		t.Fatalf("fixture payload.retry missing: %#v", fx["retry"])
	}
	liveRetry, ok := live["retry"].(map[string]any)
	if !ok {
		t.Fatalf("live payload.retry missing: %#v", live["retry"])
	}
	// The drill target: reword any retry note and this comparison goes red.
	if fxRetry["note"] != liveRetry["note"] {
		t.Errorf("fixture retry.note = %#v, want live %#v", fxRetry["note"], liveRetry["note"])
	}
	for _, key := range []string{"autoRetry", "queryRecover", "reconcileAllowed", "reconcileOnly"} {
		if fxRetry[key] != liveRetry[key] {
			t.Errorf("fixture retry.%s = %#v, want live %#v", key, fxRetry[key], liveRetry[key])
		}
	}
}

// probeResumedTransferUpload builds a half-full transferUpload session with the
// fixture's own deterministic values and generates the payload via the real
// resumeTransferUploadPayload. Nothing here is volatile, so the comparison is
// full-payload equality; the nextOffset == ranges[0].end anchor is asserted
// explicitly on both sides.
func probeResumedTransferUpload(t *testing.T, fixture contractFixture) {
	t.Helper()
	u := &transferUpload{
		id:       "0a1b2c3d4e5f60718a9bacbdcedfe0f1",
		path:     "/data/hand/incoming/fixture-resume.bin",
		total:    1048576,
		sha256:   "52544a5b6c7d8e9f00112233445566778899aabbccddeeff0123456789abcdef",
		ranges:   []transferRange{{Start: 0, End: 262144}},
		received: 262144,
	}
	live := resumeTransferUploadPayload(u)

	// Self-anchor on the live payload: nextOffset == ranges[0].end.
	if live["nextOffset"].(int64) != u.ranges[0].End {
		t.Errorf("live nextOffset = %d, want ranges[0].end %d", live["nextOffset"], u.ranges[0].End)
	}
	fx := fixture.Payload
	fxNext, _ := fx["nextOffset"].(float64)
	fxRanges, _ := fx["ranges"].([]any)
	if len(fxRanges) == 0 {
		t.Fatalf("fixture ranges missing: %#v", fx["ranges"])
	}
	fxFirst, _ := fxRanges[0].(map[string]any)
	if fxNext != fxFirst["end"] {
		t.Errorf("fixture nextOffset = %#v, want ranges[0].end %#v", fx["nextOffset"], fxFirst["end"])
	}
	if fx["resumed"] != true {
		t.Errorf("fixture resumed = %#v, want true", fx["resumed"])
	}

	// Full-payload producer lock: the probe session is built from the same
	// deterministic values, so live and fixture must be equal after JSON
	// normalization (int64 vs float64 unification).
	raw, err := json.Marshal(live)
	if err != nil {
		t.Fatal(err)
	}
	var normalized map[string]any
	if err := json.Unmarshal(raw, &normalized); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(normalized, fx) {
		liveJSON, _ := json.MarshalIndent(normalized, "", "  ")
		fxJSON, _ := json.MarshalIndent(fx, "", "  ")
		t.Errorf("fixture payload diverged from live resumeTransferUploadPayload:\n--- live ---\n%s\n--- fixture ---\n%s", liveJSON, fxJSON)
	}
}

// -------------------------------------------------- key-set comparison DSL

// contractNormalize JSON-normalizes a live producer payload (int64 counters,
// time.Time values, *int pointers) into the same plain any-tree that
// json.Unmarshal produces for the fixture file, so key-set walks and
// reflect.DeepEqual compare like-for-like.
func contractNormalize(t *testing.T, value any) any {
	t.Helper()
	raw, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("normalize contract payload: %v", err)
	}
	var out any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("decode normalized contract payload: %v", err)
	}
	return out
}

// sortedContractKeys orders an object's keys so probe failures read stably.
func sortedContractKeys(obj map[string]any) []string {
	keys := make([]string, 0, len(obj))
	for key := range obj {
		keys = append(keys, key)
	}
	sort.Strings(keys)
	return keys
}

// compareFixtureKeySets asserts the fixture object at a dot path has EXACTLY
// the live producer's key set, recursing into objects present on both sides.
//
// Comparison strength: KEY SET (structure), not values — volatile placeholder
// values (timestamps, hashes, IDs, output text) are deliberately not compared
// against the live run; authoritative values are anchored separately by each
// probe. A whitelist entry names a volatile key the fixture may omit while the
// live producer emits it; every unlisted divergence is producer drift and
// reddens here.
func compareFixtureKeySets(t *testing.T, label, path string, live, fx any, whitelist map[string]bool) {
	t.Helper()
	liveObj, ok := live.(map[string]any)
	if !ok {
		t.Errorf("%s: %s: live producer output is %T, want object", label, path, live)
		return
	}
	fxObj, ok := fx.(map[string]any)
	if !ok {
		t.Errorf("%s: %s: fixture payload is %T, want object", label, path, fx)
		return
	}
	for _, key := range sortedContractKeys(fxObj) {
		liveValue, present := liveObj[key]
		if !present {
			t.Errorf("%s: %s: fixture key %q is absent from live producer output", label, path, key)
			continue
		}
		if _, isObj := fxObj[key].(map[string]any); isObj {
			compareFixtureKeySets(t, label, path+"."+key, liveValue, fxObj[key], whitelist)
		}
	}
	for _, key := range sortedContractKeys(liveObj) {
		if _, present := fxObj[key]; !present && !whitelist[key] {
			t.Errorf("%s: %s: live producer key %q is missing from the fixture (declare it in the probe whitelist only if it is volatile)", label, path, key)
		}
	}
}

// requireObject spots a type mismatch early so the anchors below can index.
func requireObject(t *testing.T, label, path string, doc any) map[string]any {
	t.Helper()
	obj, ok := doc.(map[string]any)
	if !ok {
		t.Fatalf("%s: %s = %T, want object", label, path, doc)
	}
	return obj
}

// probeCommandStatusRecord serves BOTH command-status fixtures by seeding the
// sqlite journal exactly as the HTTP layer does and reading the record back
// through commandStatus → journalCommandMap (the real producer).
//
// Comparison strength: KEY SET on the whole record (timestamps and identity
// fields are placeholders) plus per-field comparison of the five retry keys
// and the authoritative scalars (status/kind/operationClass/effectiveClass/
// timedOut), which are deterministic on both sides.
//   - succeeded-exec-at-most-once: begin("exec") → markRunning(nil) → finish.
//     commandJournalBegin always calls markRunning(h, nil), so the record —
//     like the fixture — carries no pid key.
//   - unknown-idempotent-mutation-after-crash: begin("write") → markRunning(nil)
//     → close → reopen. recoverInterrupted flips the in-flight row to
//     status=unknown and injects the fixed error text, and the effective class
//     must upgrade to unknown-after-crash while operationClass preserves
//     idempotent-mutation.
func probeCommandStatusRecord(t *testing.T, fixture contractFixture) {
	t.Helper()
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}

	var commandID string
	var live map[string]any
	var wantKind, wantOperationClass, wantEffectiveClass, wantStatus string
	switch fixture.Meta.ID {
	case "command-status.succeeded-exec-at-most-once":
		commandID = "cmd-fixture-exec-probe-0001"
		args := []string{"fixture"}
		seq := int64(1)
		req := reqBody{
			Program:          stringPtr("echo"),
			Args:             &args,
			CommandId:        stringPtr(commandID),
			CommandSessionId: stringPtr("pi-session-fixture"),
			StreamId:         stringPtr("pi-stream-hecatos"),
			CommandSeq:       &seq,
		}
		h, beginErr := j.begin(req, "exec")
		if beginErr != nil {
			t.Fatal(beginErr)
		}
		if err := j.markRunning(h, nil); err != nil {
			t.Fatal(err)
		}
		if err := j.finish(h, "succeeded", map[string]any{"stdout": "fixture-output\n", "exitCode": 0}, intPtr(0), false, ""); err != nil {
			t.Fatal(err)
		}
		wantKind, wantOperationClass, wantEffectiveClass, wantStatus = "exec", "at-most-once", "at-most-once", "succeeded"
	case "command-status.unknown-idempotent-mutation-after-crash":
		first := idempotentReq("pi-stream-hecatos", "cmd-fixture-write-unknown-probe-0001", 1, filepath.Join(dir, "fixture-unknown.txt"), "partial-body")
		commandID = *first.CommandId
		h, beginErr := j.begin(first, "write")
		if beginErr != nil {
			t.Fatal(beginErr)
		}
		if err := j.markRunning(h, nil); err != nil {
			t.Fatal(err)
		}
		// Simulate the Hand restart: recoverInterrupted runs on open and
		// downgrades every in-flight row to status=unknown.
		if err := j.close(); err != nil {
			t.Fatal(err)
		}
		j, err = openCommandJournal(dir)
		if err != nil {
			t.Fatal(err)
		}
		wantKind, wantOperationClass, wantEffectiveClass, wantStatus = "write", "idempotent-mutation", "unknown-after-crash", "unknown"
	default:
		t.Fatalf("probeCommandStatusRecord does not handle fixture id %q", fixture.Meta.ID)
	}
	defer j.close()

	live, err = j.commandStatus(commandID)
	if err != nil {
		t.Fatal(err)
	}
	if live["effectiveClass"] != wantEffectiveClass {
		t.Errorf("live effectiveClass = %#v, want %q", live["effectiveClass"], wantEffectiveClass)
	}
	if live["operationClass"] != wantOperationClass {
		t.Errorf("live operationClass = %#v, want %q (static class must survive the crash upgrade)", live["operationClass"], wantOperationClass)
	}
	if _, hasPID := live["pid"]; hasPID {
		t.Errorf("live record carries a pid key; the producer must keep it NULL (markRunning(nil))")
	}

	label := fixture.Meta.ID
	compareFixtureKeySets(t, label, "payload", contractNormalize(t, live), contractNormalize(t, fixture.Payload), nil)

	// Authoritative scalar anchors.
	if live["status"] != wantStatus || live["kind"] != wantKind {
		t.Errorf("live status/kind = %#v/%#v, want %q/%q", live["status"], live["kind"], wantStatus, wantKind)
	}
	if live["timedOut"] != false {
		t.Errorf("live timedOut = %#v, want false", live["timedOut"])
	}
	// The drill target: reword any retry note or flip a retry boolean and this
	// per-field comparison goes red.
	liveRetry, ok := live["retry"].(map[string]any)
	if !ok {
		t.Fatalf("live payload.retry = %#v, want object", live["retry"])
	}
	fxRetry, ok := fixture.Payload["retry"].(map[string]any)
	if !ok {
		t.Fatalf("fixture payload.retry missing: %#v", fixture.Payload["retry"])
	}
	for _, key := range []string{"autoRetry", "queryRecover", "reconcileAllowed", "reconcileOnly", "note"} {
		if fxRetry[key] != liveRetry[key] {
			t.Errorf("%s: fixture retry.%s = %#v, want live %#v", label, key, fxRetry[key], liveRetry[key])
		}
	}
	if fixture.Meta.ID == "command-status.unknown-idempotent-mutation-after-crash" {
		if live["error"] != "Hand restarted before command completion" {
			t.Errorf("live error = %#v, want the fixed recoverInterrupted text", live["error"])
		}
		if _, hasResult := live["result"]; hasResult {
			t.Errorf("unknown record must not carry a result key")
		}
	}
}

// probeResumeUploadReconcile calls resumeUploadReconcile("upload") — the 409
// recovery body served when an in-flight upload command's in-memory session is
// gone after a node-agent restart — and requires FULL EQUALITY with the
// fixture payload after JSON normalization: the function's only input is the
// kind string, so the fixture has no volatile field at all.
func probeResumeUploadReconcile(t *testing.T, fixture contractFixture) {
	t.Helper()
	live := contractNormalize(t, resumeUploadReconcile("upload"))
	fx := contractNormalize(t, fixture.Payload)
	if !reflect.DeepEqual(live, fx) {
		liveJSON, _ := json.MarshalIndent(live, "", "  ")
		fxJSON, _ := json.MarshalIndent(fx, "", "  ")
		t.Errorf("fixture payload diverged from live resumeUploadReconcile(\"upload\"):\n--- live ---\n%s\n--- fixture ---\n%s", liveJSON, fxJSON)
	}
}

// probeBgStatusKeys builds a terminal bgJob (20KB raw/text cumulative output,
// started/ended pair, status=done, exit-code pointer, osPid), publishes it in
// the bgJobs registry, and runs the real handleBgStatus.
//
// Comparison strength: KEY SET plus real cumulative counter/input/finalization
// anchors and deterministic values the TS projection keys
// off (status/exitCode/osPid/runningMs/startedAt/endedAt, all fixed by the
// constructed job). The commandId/commandSessionId keys come from
// commandFields and are present on both sides because the probe job carries
// both. The registry entry is removed again when the test ends.
func probeBgStatusKeys(t *testing.T, fixture contractFixture) {
	t.Helper()
	started := time.Date(2026, 8, 27, 0, 0, 0, 0, time.UTC)
	job := &bgJob{
		id:               "b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0b0",
		commandId:        "cmd-fixture-bg-0001",
		commandSessionId: "pi-session-fixture",
		osPid:            4242,
		mode:             "shell",
		command:          "printf 'fixture line\\n'; sleep 30",
		status:           "done",
		exitCode:         intPtr(0),
		stdout:           newRingBuf(4 * 1024),
		stderr:           newRingBuf(4 * 1024),
		started:          started,
		ended:            started.Add(30 * time.Second),
		done:             true,
		retention:        "manual",
		runtimeTaskID:    "read:fixture-boot:fixture-generation:0:1:fixture",
	}
	var err error
	job.stdout, err = newBgTextRing(4*1024, "utf8")
	if err != nil {
		t.Fatal(err)
	}
	job.stderr, err = newBgTextRing(4*1024, "utf8")
	if err != nil {
		t.Fatal(err)
	}
	tail := "fixture tail kept by the 4KB ring buffer\n"
	_, _ = job.stdout.Write([]byte(strings.Repeat("x", 20000-len(tail)) + tail))
	job.stdout.closeText()
	job.stderr.closeText()
	bgMu.Lock()
	_, existed := bgJobs[job.id]
	bgJobs[job.id] = job
	bgMu.Unlock()
	t.Cleanup(func() {
		bgMu.Lock()
		if current := bgJobs[job.id]; current == job && !existed {
			delete(bgJobs, job.id)
		}
		bgMu.Unlock()
	})

	bgID := job.id
	live, status := handleBgStatus(reqBody{BgId: &bgID})
	if status != http.StatusOK {
		t.Fatalf("handleBgStatus status = %d, want 200", status)
	}
	compareFixtureKeySets(t, fixture.Meta.ID, "payload", contractNormalize(t, live), contractNormalize(t, fixture.Payload), nil)

	doc := requireObject(t, fixture.Meta.ID, "payload", contractNormalize(t, live))
	for key, want := range map[string]any{
		"status":          "done",
		"exitCode":        float64(0),
		"osPid":           float64(4242),
		"runningMs":       float64(30000),
		"startedAt":       "2026-08-27T00:00:00Z",
		"endedAt":         "2026-08-27T00:00:30Z",
		"finalizing":      false,
		"stdin":           false,
		"retention":       "manual",
		"ownerId":         "",
		"stdoutBytes":     float64(20000),
		"stdoutTextBytes": float64(20000),
		"stderrTextBytes": float64(0),
		"tailTruncated":   true,
		"outputTruncated": true,
		"stderrBytes":     float64(0),
		"taskId":          job.runtimeTaskID,
	} {
		if doc[key] != want {
			t.Errorf("live handleBgStatus %s = %#v, want %#v", key, doc[key], want)
		}
	}
	input := requireObject(t, fixture.Meta.ID, "payload.input", doc["input"])
	if input["status"] != "disabled" || input["closed"] != true || input["nextSeq"] != float64(1) || input["pendingSeq"] != float64(0) {
		t.Errorf("invalid disabled input state: %#v", input)
	}
}

// probeCommandHeadBlocked seeds a journal whose stream is blocked by an
// in-flight upload (the stream's very first command — exactly the
// reconcileStaleUpload recovery scenario), then runs the real head().
//
// Comparison strength: KEY SET on the whole document (timestamps/hashes are
// placeholders) plus deterministic value anchors: nextSeq == headSeq+1, and
// blockedBy.{kind,status,commandSeq,preview} — the exact fields
// nextNodeCommandSeq and reconcileStaleUpload consume. Like every producer
// row, the blocked upload carries no pid key (markRunning(nil)).
func probeCommandHeadBlocked(t *testing.T, fixture contractFixture) {
	t.Helper()
	dir := t.TempDir()
	j, err := openCommandJournal(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()

	const streamID = "pi-stream-hecatos"
	uploadPath := filepath.Join(dir, "fixture-blocked-upload.tmp")
	uploadSeq := int64(1)
	uploadReq := reqBody{
		Path:             stringPtr(uploadPath),
		TotalBytes:       int64Ptr(1048576),
		CommandId:        stringPtr("cmd-fixture-upload-blocked-probe"),
		CommandSessionId: stringPtr("pi-session-fixture"),
		StreamId:         stringPtr(streamID),
		CommandSeq:       &uploadSeq,
	}
	h, err := j.begin(uploadReq, "upload")
	if err != nil {
		t.Fatal(err)
	}
	if err := j.markRunning(h, nil); err != nil {
		t.Fatal(err)
	}

	live, err := j.head(streamID)
	if err != nil {
		t.Fatal(err)
	}
	compareFixtureKeySets(t, fixture.Meta.ID, "payload", contractNormalize(t, live), contractNormalize(t, fixture.Payload), nil)

	doc := requireObject(t, fixture.Meta.ID, "payload", contractNormalize(t, live))
	if doc["headSeq"] != float64(1) || doc["nextSeq"] != float64(2) {
		t.Errorf("live headSeq/nextSeq = %#v/%#v, want 1/2", doc["headSeq"], doc["nextSeq"])
	}
	blocked, ok := doc["blockedBy"].(map[string]any)
	if !ok {
		t.Fatalf("live blockedBy = %#v, want object", live["blockedBy"])
	}
	if blocked["kind"] != "upload" || blocked["status"] != "running" {
		t.Errorf("live blockedBy kind/status = %#v/%#v, want upload/running", blocked["kind"], blocked["status"])
	}
	if blocked["commandSeq"] != float64(1) {
		t.Errorf("live blockedBy.commandSeq = %#v, want 1", blocked["commandSeq"])
	}
	if blocked["preview"] != uploadPath {
		t.Errorf("live blockedBy.preview = %#v, want the upload path %q", blocked["preview"], uploadPath)
	}
	for _, key := range []string{"pid", "finishedAt", "exitCode", "result"} {
		if _, present := blocked[key]; present {
			t.Errorf("live blockedBy.%s must be absent on a running row", key)
		}
	}

	// Fixture-side anchor for the TS gate: nextSeq is headSeq+1 and the
	// reconcile freshness gate needs a parseable updatedAt.
	fxHead, _ := fixture.Payload["headSeq"].(float64)
	fxNext, _ := fixture.Payload["nextSeq"].(float64)
	if fxNext != fxHead+1 {
		t.Errorf("fixture nextSeq = %#v, want headSeq+1 (%#v)", fxNext, fxHead+1)
	}
	fxBlocked, ok := fixture.Payload["blockedBy"].(map[string]any)
	if !ok {
		t.Fatalf("fixture payload.blockedBy missing: %#v", fixture.Payload["blockedBy"])
	}
	if _, err := time.Parse(time.RFC3339, fmt.Sprint(fxBlocked["updatedAt"])); err != nil {
		t.Errorf("fixture blockedBy.updatedAt %q is not RFC3339: %v", fxBlocked["updatedAt"], err)
	}
}

// probeTransferUploadStatusMid registers a half-transferred transferUpload —
// deterministic values identical to the fixture's, with a mid-file gap between
// two received ranges — and runs the real handleTransferUploadStatus.
//
// Comparison strength: FULL EQUALITY after JSON normalization. Every output
// field is deterministic (no timestamps in the payload), so any producer drift
// reddens, mirroring probeResumedTransferUpload.
func probeTransferUploadStatusMid(t *testing.T, fixture contractFixture) {
	t.Helper()
	u := &transferUpload{
		id:       "1a2b3c4d5e6f60718a9bacbdcedfe0f2",
		path:     "/data/hand/incoming/fixture-mid-upload.bin",
		total:    1048576,
		sha256:   "11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff",
		ranges:   []transferRange{{Start: 0, End: 262144}, {Start: 524288, End: 786432}},
		received: 524288,
		// handleTransferUploadStatus runs cleanupExpiredTransfers first; a
		// zero lastUsed would be reaped as an idle-expired session before the
		// lookup. Stamp it fresh like handleTransferUploadStart does.
		lastUsed: time.Now(),
	}
	defaultRuntimeState.uploads.PutForTest(u)
	t.Cleanup(func() {
		defaultRuntimeState.uploads.Delete(u)
	})

	uploadID := u.id
	live, status := handleTransferUploadStatus(reqBody{UploadId: &uploadID})
	if status != http.StatusOK {
		t.Fatalf("handleTransferUploadStatus status = %d, want 200", status)
	}

	// Self-anchor on the live payload: receivedTotal equals the sum of the
	// received range widths (the invariant transferParts' dedup relies on).
	var width int64
	for _, r := range u.ranges {
		width += r.End - r.Start
	}
	if u.received != width {
		t.Errorf("live receivedTotal = %d, want the range widths' sum %d", u.received, width)
	}

	liveDoc := contractNormalize(t, live)
	fxDoc := contractNormalize(t, fixture.Payload)
	if !reflect.DeepEqual(liveDoc, fxDoc) {
		liveJSON, _ := json.MarshalIndent(liveDoc, "", "  ")
		fxJSON, _ := json.MarshalIndent(fxDoc, "", "  ")
		t.Errorf("fixture payload diverged from live handleTransferUploadStatus:\n--- live ---\n%s\n--- fixture ---\n%s", liveJSON, fxJSON)
	}
}

func probeObservedMutation(t *testing.T, fixture contractFixture) {
	j, err := openCommandJournal(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer j.close()
	req := idempotentReq("s", "observe-fixture", 1, "/data/out", "hello")
	cfg := &config{journal: j}
	if _, _, code := commandJournalBegin(cfg, req, "write"); code != 200 {
		t.Fatal(code)
	}
	_, live, code := commandJournalBegin(cfg, req, "write")
	if code != fixture.Meta.HTTPStatus {
		t.Fatal(code)
	}
	assertExactMapKeys(t, fixture.Meta.ID, live, fixture.Payload)
	for _, key := range []string{"resumed", "errorCode", "status", "kind", "message", "operationClass", "effectiveClass", "timedOut"} {
		if !reflect.DeepEqual(live[key], fixture.Payload[key]) {
			t.Fatalf("%s = %#v, want %#v", key, live[key], fixture.Payload[key])
		}
	}
	liveRetry, _ := live["retry"].(map[string]any)
	fxRetry, _ := fixture.Payload["retry"].(map[string]any)
	assertExactMapKeys(t, fixture.Meta.ID+".retry", liveRetry, fxRetry)
	for k, want := range fxRetry {
		if !reflect.DeepEqual(liveRetry[k], want) {
			t.Fatalf("retry.%s = %#v, want %#v", k, liveRetry[k], want)
		}
	}
}

func probePublishedMutation(t *testing.T, fixture contractFixture) {
	live, code := writeError(&atomicCommitError{Published: true, err: fmt.Errorf("sync parent directory: injected failure")}, "/data/out")
	if code != fixture.Meta.HTTPStatus {
		t.Fatal(code)
	}
	assertExactMapKeys(t, fixture.Meta.ID, live, fixture.Payload)
	for key, want := range fixture.Payload {
		if live[key] != want {
			t.Fatalf("%s = %#v, want %#v", key, live[key], want)
		}
	}
}

func assertExactMapKeys(t *testing.T, label string, live, fx map[string]any) {
	t.Helper()
	for k := range live {
		if _, ok := fx[k]; !ok {
			t.Errorf("%s: live key %q missing from fixture", label, k)
		}
	}
	for k := range fx {
		if _, ok := live[k]; !ok {
			t.Errorf("%s: fixture key %q missing from live payload", label, k)
		}
	}
}

func probeMutationQueueBusy(t *testing.T, fixture contractFixture) {
	t.Helper()
	mq := newMutationQueue(4)
	lease, _, err := mq.Acquire(context.Background(), "bg-start", "cmd-bg-fixture-1", "sleep 30", time.Second)
	if err != nil || lease == nil {
		t.Fatalf("acquire initial lease failed: %+v", err)
	}
	defer lease.Release()
	lease.AttachBgID("bg-fixture-1")

	_, _, busy := mq.Acquire(context.Background(), "write", "cmd-write-1", "/tmp/x", 0)
	if busy == nil || busy.Status != fixture.Meta.HTTPStatus {
		t.Fatalf("busy = %+v, want status %d", busy, fixture.Meta.HTTPStatus)
	}
	assertExactMapKeys(t, "busy-409", busy.Payload, fixture.Payload)
	for _, key := range []string{"errorCode", "retryable", "hint"} {
		if !reflect.DeepEqual(busy.Payload[key], fixture.Payload[key]) {
			t.Errorf("busy-409 %s = %#v, want %#v", key, busy.Payload[key], fixture.Payload[key])
		}
	}
	liveHolder, _ := busy.Payload["holder"].(map[string]any)
	fxHolder, _ := fixture.Payload["holder"].(map[string]any)
	assertExactMapKeys(t, "busy-409.holder", liveHolder, fxHolder)
	for _, key := range []string{"kind", "bgId", "commandId", "preview"} {
		if liveHolder[key] != fxHolder[key] {
			t.Errorf("busy-409 holder.%s = %#v, want %#v", key, liveHolder[key], fxHolder[key])
		}
	}
}

func probeMutationQueueDraining(t *testing.T, fixture contractFixture) {
	t.Helper()
	mq := newMutationQueue(4)
	mq.Drain("node-agent shutting down")
	_, _, busy := mq.Acquire(context.Background(), "write", "cmd-write-1", "/tmp/x", time.Second)
	if busy == nil || busy.Status != fixture.Meta.HTTPStatus {
		t.Fatalf("draining = %+v, want status %d", busy, fixture.Meta.HTTPStatus)
	}
	assertExactMapKeys(t, "draining-409", busy.Payload, fixture.Payload)
	for key, want := range fixture.Payload {
		if !reflect.DeepEqual(busy.Payload[key], want) {
			t.Errorf("draining-409 %s = %#v, want %#v", key, busy.Payload[key], want)
		}
	}
}

func probeMutationQueueFull(t *testing.T, fixture contractFixture) {
	t.Helper()
	mq := newMutationQueue(1)
	lease, _, err := mq.Acquire(context.Background(), "exec", "cmd-exec-fixture-1", "make test", time.Second)
	if err != nil || lease == nil {
		t.Fatalf("acquire initial lease failed: %+v", err)
	}
	defer lease.Release()

	waitCtx, cancelWait := context.WithCancel(context.Background())
	waitDone := make(chan struct{})
	go func() {
		defer close(waitDone)
		l, _, _ := mq.Acquire(waitCtx, "write", "cmd-queued", "/tmp/q", 5*time.Second)
		if l != nil {
			l.Release()
		}
	}()
	waitQueueDepth(t, mq, 1)
	defer func() {
		cancelWait()
		<-waitDone
	}()

	_, _, full := mq.Acquire(context.Background(), "write", "cmd-overflow", "/tmp/o", time.Second)
	if full == nil || full.Status != fixture.Meta.HTTPStatus {
		t.Fatalf("queue-full = %+v, want status %d", full, fixture.Meta.HTTPStatus)
	}
	assertExactMapKeys(t, "queue-full-429", full.Payload, fixture.Payload)
	for _, key := range []string{"errorCode", "retryable", "hint"} {
		if !reflect.DeepEqual(full.Payload[key], fixture.Payload[key]) {
			t.Errorf("queue-full-429 %s = %#v, want %#v", key, full.Payload[key], fixture.Payload[key])
		}
	}
	liveHolder, _ := full.Payload["holder"].(map[string]any)
	fxHolder, _ := fixture.Payload["holder"].(map[string]any)
	assertExactMapKeys(t, "queue-full-429.holder", liveHolder, fxHolder)
	for _, key := range []string{"kind", "commandId", "preview"} {
		if liveHolder[key] != fxHolder[key] {
			t.Errorf("queue-full-429 holder.%s = %#v, want %#v", key, liveHolder[key], fxHolder[key])
		}
	}
}
