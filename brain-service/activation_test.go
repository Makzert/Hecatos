package brainservice

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestHostActivationBindingReplacementAndRetirement(t *testing.T) {
	h := newHarness(t)
	original := *h.f.data.HostActivation
	request := ActivationRequest{ClusterID: "test", ReplicaID: "n1", HostInstanceID: "second-process", LeadershipIndex: h.f.data.Leadership.Index, Term: h.term, BindNonceHash: strings.Repeat("h", 64), Credential: strings.Repeat("s", 40)}
	bind := func(r ActivationRequest) *applyResult { return h.apply(command{Type: "bind_host", Activation: &r}) }
	if bind(request).Err == nil {
		t.Fatal("ordinary second Host was admitted")
	}
	expected := original.ActivationIndex
	request.ExpectedActivationIndex = &expected
	replacement := bind(request)
	if replacement.Err != nil {
		t.Fatal(replacement.Err)
	}
	if h.f.validExecutionTokenLocked(original.OwnerToken) {
		t.Fatal("replaced credential still accepted")
	}
	if bind(request).Activation.ActivationIndex != replacement.Activation.ActivationIndex {
		t.Fatal("binding retry changed identity")
	}
	wrong := expected + 100
	request.ExpectedActivationIndex = &wrong
	if bind(request).Err == nil {
		t.Fatal("same Host identity accepted different binding payload")
	}
	request.HostInstanceID = "third-process"
	if bind(request).Err == nil {
		t.Fatal("stale replacement CAS accepted")
	}
	if r := h.apply(command{Type: "retire_host", OwnerToken: replacement.Activation.OwnerToken}); r.Err != nil {
		t.Fatal(r.Err)
	}
	if h.f.validExecutionTokenLocked(replacement.Activation.OwnerToken) {
		t.Fatal("retired credential accepted")
	}
	request.HostInstanceID = original.HostInstanceID
	request.ExpectedActivationIndex = nil
	if bind(request).Err == nil {
		t.Fatal("retired incarnation reactivated")
	}
	if publicActivation(h.f.data.HostActivation).OwnerToken != "" {
		t.Fatal("public activation exposed credential")
	}
}

func TestConcurrentHostBindingsHaveOneConfirmedActivation(t *testing.T) {
	c := newCluster(t)
	i, info := c.leader()
	s := c.nodes[i]
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := s.RetireHost(ctx, info.OwnerToken); err != nil {
		t.Fatal(err)
	}
	requests := make([]ActivationRequest, 8)
	for i := range requests {
		requests[i] = ActivationRequest{ClusterID: info.ClusterID, ReplicaID: info.ReplicaID,
			HostInstanceID: fmt.Sprintf("concurrent-host-%d", i), LeadershipIndex: info.Index,
			Term: info.Term, BindNonce: strings.Repeat(fmt.Sprint(i), 64)}
	}
	type bindingResult struct {
		request    ActivationRequest
		activation HostActivation
		err        error
	}
	bindTogether := func(requests []ActivationRequest) bindingResult {
		t.Helper()
		results := make(chan bindingResult, len(requests))
		start := make(chan struct{})
		for _, request := range requests {
			go func() {
				<-start
				a, err := s.BindHost(ctx, request)
				results <- bindingResult{request, a, err}
			}()
		}
		close(start)
		var winner bindingResult
		succeeded := 0
		for range requests {
			if result := <-results; result.err == nil {
				succeeded++
				winner = result
			}
		}
		if succeeded != 1 {
			t.Fatalf("concurrent bindings accepted %d Hosts", succeeded)
		}
		return winner
	}
	original := bindTogether(requests)
	retry, err := s.BindHost(ctx, original.request)
	if err != nil || retry.OwnerToken != original.activation.OwnerToken || retry.ActivationIndex != original.activation.ActivationIndex {
		t.Fatalf("original private binding did not reconcile: %v", err)
	}
	copied := original.request
	copied.BindNonce = strings.Repeat("wrong", 16)
	if _, err := s.BindHost(ctx, copied); err == nil {
		t.Fatal("copied public identity recovered credential without its private nonce")
	}
	replacements := make([]ActivationRequest, 2)
	for i := range replacements {
		replacements[i] = requests[i]
		replacements[i].HostInstanceID = fmt.Sprintf("replacement-%d", i)
		replacements[i].ExpectedActivationIndex = &original.activation.ActivationIndex
	}
	bindTogether(replacements)
	if s.validExecutionToken(original.activation.OwnerToken) {
		t.Fatal("replaced token remains executable")
	}
	if _, err := s.BindHost(ctx, original.request); err == nil {
		t.Fatal("retired Host instance reopened")
	}
}

func TestPublicBindingIdentityCannotRecoverCredentialWithoutPrivateNonce(t *testing.T) {
	c := newCluster(t)
	i, _ := c.leader()
	s := c.nodes[i]
	ctx := context.Background()
	public, err := s.Leadership(ctx)
	if err != nil {
		t.Fatal(err)
	}
	a := public.Activation
	if a == nil || a.OwnerToken != "" || a.BindingHash != "" {
		t.Fatal("public activation exposed private material")
	}
	request := ActivationRequest{ClusterID: a.ClusterID, ReplicaID: a.ReplicaID, HostInstanceID: a.HostInstanceID, LeadershipIndex: a.LeadershipIndex, Term: a.Term, BindNonce: strings.Repeat("wrong", 16)}
	if _, err = s.BindHost(ctx, request); err == nil {
		t.Fatal("public identity recovered execution credential")
	}
	request.BindNonce = strings.Repeat("test", 16)
	if recovered, err := s.BindHost(ctx, request); err != nil || recovered.OwnerToken == "" || recovered.ActivationIndex != a.ActivationIndex {
		t.Fatal("original private binding did not reconcile", err)
	}
}

func TestCheckPostCommitLeaderReturnsLeadershipNotReady(t *testing.T) {
	c := newCluster(t)
	leaderIdx, info := c.leader()
	leader := c.nodes[leaderIdx]
	follower := c.nodes[(leaderIdx+1)%len(c.nodes)]

	if err := leader.checkPostCommitLeader(info.OwnerToken); err != nil {
		t.Fatalf("expected active leader token to pass checkPostCommitLeader: %v", err)
	}

	assertLeadershipNotReady := func(label string, err error) {
		t.Helper()
		var pe *ProtocolError
		if !errors.As(err, &pe) || pe.Code != "LEADERSHIP_NOT_READY" {
			t.Fatalf("%s: expected ProtocolError{LEADERSHIP_NOT_READY}, got %T %v", label, err, err)
		}
	}

	// On a non-leader replica, checkPostCommitLeader must return LEADERSHIP_NOT_READY (503), not conflict (409).
	assertLeadershipNotReady("follower replica", follower.checkPostCommitLeader(info.OwnerToken))

	// Verify HTTP Handler maps non-leader write endpoints to 503 (never 409).
	for _, tc := range []struct {
		path string
		body string
	}{
		{path: "/v1/host-activations", body: fmt.Sprintf(`{"clusterId":%q,"replicaId":%q,"hostInstanceId":"h-503","leadershipIndex":%d,"term":%d,"bindNonce":"%s"}`, info.ClusterID, info.ReplicaID, info.Index, info.Term, strings.Repeat("x", 32))},
		{path: "/v1/stages", body: fmt.Sprintf(`{"ownerToken":%q,"expectedHead":0,"stage":{"stageId":"st-503","sessionId":"s","branchId":"main","kind":"user_message","payload":{"text":"hi"},"createdAt":1}}`, info.OwnerToken)},
	} {
		req := httptest.NewRequest(http.MethodPost, tc.path, strings.NewReader(tc.body))
		req.Header.Set("Authorization", "Bearer "+follower.cfg.BearerToken)
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		follower.Handler().ServeHTTP(rec, req)
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("follower POST %s status = %d, want 503: %s", tc.path, rec.Code, rec.Body.String())
		}
		var pe ProtocolError
		if err := json.Unmarshal(rec.Body.Bytes(), &pe); err != nil || (pe.Code != "NOT_LEADER" && pe.Code != "LEADERSHIP_NOT_READY") {
			t.Fatalf("follower POST %s body = %q, want NOT_LEADER or LEADERSHIP_NOT_READY", tc.path, rec.Body.String())
		}
	}

	// If FSM leadership term lags current Raft term, checkPostCommitLeader must return LEADERSHIP_NOT_READY (503).
	leader.fsm.mu.Lock()
	origTerm := leader.fsm.data.Leadership.Term
	leader.fsm.data.Leadership.Term = origTerm - 1
	leader.fsm.mu.Unlock()
	assertLeadershipNotReady("stale leadership term on leader", leader.checkPostCommitLeader(info.OwnerToken))
	leader.fsm.mu.Lock()
	leader.fsm.data.Leadership.Term = origTerm
	leader.fsm.mu.Unlock()

	// After token retirement/change on the leader, checkPostCommitLeader must return LEADERSHIP_NOT_READY (503).
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := leader.RetireHost(ctx, info.OwnerToken); err != nil {
		t.Fatal(err)
	}
	assertLeadershipNotReady("retired token on leader", leader.checkPostCommitLeader(info.OwnerToken))
}

func TestOldTermRetireHostRejectedAfterNewLeadership(t *testing.T) {
	h := newHarness(t)
	oldToken := h.f.data.HostActivation.OwnerToken

	// Same-term retire succeeds and is idempotent on retry in the same term.
	if r := h.apply(command{Type: "retire_host", OwnerToken: oldToken}); r.Err != nil {
		t.Fatalf("initial same-term retire_host failed: %v", r.Err)
	}
	if r := h.apply(command{Type: "retire_host", OwnerToken: oldToken}); r.Err != nil {
		t.Fatalf("same-term idempotent retire_host retry failed: %v", r.Err)
	}

	// Advance leadership to a new term (before any new host binds).
	h.term++
	if r := h.apply(command{Type: "begin_leadership", ClusterID: "test", ReplicaID: "n2", ExpectedTerm: h.term}); r.Err != nil {
		t.Fatalf("begin_leadership in new term failed: %v", r.Err)
	}

	// Old-term retire_host retry in the new term must be rejected as stale conflict, not 200.
	r := h.apply(command{Type: "retire_host", OwnerToken: oldToken})
	var pe *ProtocolError
	if !errors.As(r.Err, &pe) || pe.Code != "STAGE_COMMIT_CONFLICT" {
		t.Fatalf("old-term retire_host in new term = %v, want STAGE_COMMIT_CONFLICT", r.Err)
	}
}

func TestHostBindTakeoverAndRenewLeaseRemainingMs(t *testing.T) {
	// 1. publicActivation must explicitly clear transient LeaseRemainingMs so it never leaks.
	remSample := int64(4321)
	pub := publicActivation(&HostActivation{
		ClusterID:          "c1",
		ReplicaID:          "r1",
		HostInstanceID:     "h1",
		OwnerToken:         "secret-owner-token",
		BindingHash:        "secret-binding-hash",
		LeaseExpiresUnixMs: 10_000,
		LeaseRemainingMs:   &remSample,
	})
	if pub == nil || pub.OwnerToken != "" || pub.BindingHash != "" || pub.LeaseRemainingMs != nil {
		t.Fatalf("publicActivation leaked fields: %+v", pub)
	}
	pubRaw, err := json.Marshal(pub)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(pubRaw), "leaseRemainingMs") {
		t.Fatalf("publicActivation JSON should omit nil leaseRemainingMs: %s", pubRaw)
	}

	// 2. Live cluster tests for initial BindHost, RenewHost, and expired takeover BindHost.
	c := newCluster(t)
	leaderIdx, info := c.leader()
	leader := c.nodes[leaderIdx]
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	// Retire the harness's initial host so we can perform a fresh BindHost with explicit LeaseTTLMs.
	if err := leader.RetireHost(ctx, info.OwnerToken); err != nil {
		t.Fatal(err)
	}

	// Initial bind with 5s TTL.
	initial, err := leader.BindHost(ctx, ActivationRequest{
		ClusterID:       info.ClusterID,
		ReplicaID:       info.ReplicaID,
		HostInstanceID:  "lease-host-initial",
		LeadershipIndex: info.Index,
		Term:            info.Term,
		BindNonce:       strings.Repeat("a", 36),
		LeaseTTLMs:      5_000,
	})
	if err != nil {
		t.Fatalf("initial BindHost failed: %v", err)
	}
	if initial.LeaseRemainingMs == nil || *initial.LeaseRemainingMs <= 0 || *initial.LeaseRemainingMs > clampHostLeaseTTL(5_000) {
		t.Fatalf("initial BindHost LeaseRemainingMs = %v, want in (0, %d]", initial.LeaseRemainingMs, clampHostLeaseTTL(5_000))
	}
	if initial.OwnerToken == "" || initial.BindingHash != "" {
		t.Fatalf("initial BindHost unexpected token/hash state: tokenEmpty=%v hash=%q", initial.OwnerToken == "", initial.BindingHash)
	}

	// Leadership() and ReplicaStatus() must never expose LeaseRemainingMs on Activation.
	lv, err := leader.Leadership(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if lv.Activation == nil || lv.Activation.LeaseRemainingMs != nil {
		t.Fatalf("Leadership().Activation leaked LeaseRemainingMs: %+v", lv.Activation)
	}
	rs := leader.ReplicaStatus()
	if rs.Activation == nil || rs.Activation.LeaseRemainingMs != nil {
		t.Fatalf("ReplicaStatus().Activation leaked LeaseRemainingMs: %+v", rs.Activation)
	}

	// RenewHost with 9s TTL (and verify TTL clamping upper bound on 999_999ms too).
	renewed, err := leader.RenewHost(ctx, RenewRequest{
		OwnerToken: initial.OwnerToken,
		LeaseTTLMs: 9_000,
	})
	if err != nil {
		t.Fatalf("RenewHost failed: %v", err)
	}
	if renewed.LeaseRemainingMs == nil || *renewed.LeaseRemainingMs <= 0 || *renewed.LeaseRemainingMs > clampHostLeaseTTL(9_000) {
		t.Fatalf("RenewHost LeaseRemainingMs = %v, want in (0, %d]", renewed.LeaseRemainingMs, clampHostLeaseTTL(9_000))
	}
	if renewed.OwnerToken != "" || renewed.BindingHash != "" {
		t.Fatalf("RenewHost leaked private fields: %+v", renewed)
	}
	// Verify TTL clamping when requested TTL is below MinHostLeaseTTLMs (e.g. 250ms -> clamped to 1000ms).
	renewedClamped, err := leader.RenewHost(ctx, RenewRequest{
		OwnerToken: initial.OwnerToken,
		LeaseTTLMs: 250,
	})
	if err != nil {
		t.Fatalf("RenewHost clamped failed: %v", err)
	}
	if renewedClamped.LeaseRemainingMs == nil || *renewedClamped.LeaseRemainingMs <= 0 || *renewedClamped.LeaseRemainingMs > clampHostLeaseTTL(250) {
		t.Fatalf("RenewHost clamped LeaseRemainingMs = %v, want in (0, %d]", renewedClamped.LeaseRemainingMs, clampHostLeaseTTL(250))
	}

	// Expire current lease deterministically via FSM LastLeaseNowUnixMs, then verify takeover BindHost.
	leader.fsm.mu.Lock()
	leader.fsm.data.LastLeaseNowUnixMs = renewedClamped.LeaseExpiresUnixMs + 1
	leader.fsm.mu.Unlock()

	expectedIdx := initial.ActivationIndex
	takeover, err := leader.BindHost(ctx, ActivationRequest{
		ClusterID:               info.ClusterID,
		ReplicaID:               info.ReplicaID,
		HostInstanceID:          "lease-host-takeover",
		LeadershipIndex:         info.Index,
		Term:                    info.Term,
		ExpectedActivationIndex: &expectedIdx,
		AllowExpiredTakeover:    true,
		BindNonce:               strings.Repeat("b", 36),
		LeaseTTLMs:              6_000,
	})
	if err != nil {
		t.Fatalf("takeover BindHost failed: %v", err)
	}
	if takeover.LeaseRemainingMs == nil || *takeover.LeaseRemainingMs <= 0 || *takeover.LeaseRemainingMs > clampHostLeaseTTL(6_000) {
		t.Fatalf("takeover BindHost LeaseRemainingMs = %v, want in (0, %d]", takeover.LeaseRemainingMs, clampHostLeaseTTL(6_000))
	}
	if takeover.ActivationIndex <= initial.ActivationIndex {
		t.Fatalf("takeover did not advance ActivationIndex: %d <= %d", takeover.ActivationIndex, initial.ActivationIndex)
	}
}
