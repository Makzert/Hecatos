package brainservice

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/hashicorp/raft"
)

func generateTestPKI(t *testing.T, dir string) (caFile, certFile, keyFile string) {
	t.Helper()
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	caTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "hecatos-test-ca"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	caFile = filepath.Join(dir, "ca.pem")
	if err := os.WriteFile(caFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER}), 0o600); err != nil {
		t.Fatal(err)
	}

	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	leafTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: "127.0.0.1"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		DNSNames:     []string{"localhost"},
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, caTmpl, &leafKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	certFile = filepath.Join(dir, "node.pem")
	if err := os.WriteFile(certFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leafDER}), 0o600); err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalECPrivateKey(leafKey)
	if err != nil {
		t.Fatal(err)
	}
	keyFile = filepath.Join(dir, "node-key.pem")
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0o600); err != nil {
		t.Fatal(err)
	}
	return caFile, certFile, keyFile
}

func TestReplicatedNodesRegistryAntiResurrectionAndMcpCompaction(t *testing.T) {
	f, token, logIdx := setupTestFSMWithHost(t, "c-nodes-reg")

	// 1. Initial import succeeds when NodesMigrated == false
	logIdx++
	imp1 := applyTestCmd(t, f, logIdx, 1, command{
		Type:       "import_nodes_if_empty",
		OwnerToken: token,
		NodesImport: &NodesImportRequest{
			Nodes:            []ReplicatedNode{{Name: "node-a", URL: "https://node-a:18789", Token: "tok-node-a", Approval: true}},
			BootstrapInvites: []string{"INV-1"},
		},
	})
	if imp1.Err != nil || !imp1.NodesRegistry.NodesMigrated || len(imp1.NodesRegistry.Nodes) != 1 || len(imp1.NodesRegistry.BootstrapInvites) != 1 {
		t.Fatalf("initial import failed: err=%v view=%+v", imp1.Err, imp1.NodesRegistry)
	}

	// 2. Upsert with RequireTokenMatch rejects wrong token and preserves Approval on matching token
	logIdx++
	hijack := applyTestCmd(t, f, logIdx, 1, command{
		Type:       "upsert_node",
		OwnerToken: token,
		NodeUpsert: &NodeUpsertRequest{
			Node:              ReplicatedNode{Name: "node-a", URL: "https://evil:18789", Token: "wrong-tok"},
			RequireTokenMatch: true,
			PreserveApproval:  true,
		},
	})
	if hijack.Err == nil {
		t.Fatal("expected RequireTokenMatch to reject mismatched token")
	}
	logIdx++
	reReg := applyTestCmd(t, f, logIdx, 1, command{
		Type:       "upsert_node",
		OwnerToken: token,
		NodeUpsert: &NodeUpsertRequest{
			Node:              ReplicatedNode{Name: "node-a", URL: "https://node-a-new:18789", Token: "tok-node-a", Approval: false},
			RequireTokenMatch: true,
			PreserveApproval:  true,
		},
	})
	if reReg.Err != nil || !reReg.NodesRegistry.Nodes[0].Approval || reReg.NodesRegistry.Nodes[0].URL != "https://node-a-new:18789" {
		t.Fatalf("preserveApproval upsert failed: err=%v view=%+v", reReg.Err, reReg.NodesRegistry)
	}

	// 3. Delete all nodes; subsequent import_nodes_if_empty MUST NOT resurrect deleted nodes!
	logIdx++
	del := applyTestCmd(t, f, logIdx, 1, command{Type: "delete_node", OwnerToken: token, NodeName: "node-a"})
	if del.Err != nil || len(del.NodesRegistry.Nodes) != 0 || !del.NodesRegistry.NodesMigrated {
		t.Fatalf("delete_node failed: err=%v view=%+v", del.Err, del.NodesRegistry)
	}
	logIdx++
	resurrect := applyTestCmd(t, f, logIdx, 1, command{
		Type:       "import_nodes_if_empty",
		OwnerToken: token,
		NodesImport: &NodesImportRequest{
			Nodes: []ReplicatedNode{{Name: "ghost", URL: "https://ghost:18789", Token: "tok-ghost"}},
		},
	})
	if resurrect.Err != nil || len(resurrect.NodesRegistry.Nodes) != 0 {
		t.Fatalf("deleted nodes were resurrected by import_nodes_if_empty: %+v", resurrect.NodesRegistry)
	}

	// 3b. set_invites on an empty unmigrated FSM must also set NodesMigrated = true
	fInv, tokInv, invIdx := setupTestFSMWithHost(t, "c-inv-mig")
	invIdx++
	si := applyTestCmd(t, fInv, invIdx, 1, command{Type: "set_invites", OwnerToken: tokInv, BootstrapInvites: []string{"INV-ONLY"}})
	if si.Err != nil || !si.NodesRegistry.NodesMigrated {
		t.Fatalf("set_invites must set NodesMigrated=true: err=%v view=%+v", si.Err, si.NodesRegistry)
	}
	invIdx++
	noResurrect := applyTestCmd(t, fInv, invIdx, 1, command{
		Type:        "import_nodes_if_empty",
		OwnerToken:  tokInv,
		NodesImport: &NodesImportRequest{Nodes: []ReplicatedNode{{Name: "stale", URL: "https://stale:18789", Token: "t"}}},
	})
	if noResurrect.Err != nil || len(noResurrect.NodesRegistry.Nodes) != 0 {
		t.Fatalf("import after set_invites must not resurrect local nodes: %+v", noResurrect.NodesRegistry)
	}

	// 4. Snapshot + Restore preserves NodesMigrated, Nodes, and BootstrapInvites
	logIdx++
	applyTestCmd(t, f, logIdx, 1, command{Type: "set_invites", OwnerToken: token, BootstrapInvites: []string{"INV-2", "INV-2", "INV-3"}})
	snap, err := f.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	sink := &memSnapshotSink{id: "nodes-snap"}
	if err := snap.Persist(sink); err != nil {
		t.Fatal(err)
	}
	restored := NewFSM("c-nodes-reg")
	if err := restored.Restore(io.NopCloser(bytes.NewReader(sink.buf.Bytes()))); err != nil {
		t.Fatal(err)
	}
	if !restored.data.NodesMigrated || len(restored.data.BootstrapInvites) != 2 {
		t.Fatalf("restored nodes state mismatch: migrated=%v invites=%v", restored.data.NodesMigrated, restored.data.BootstrapInvites)
	}

	// 5. runtime:mcp-exec:<node> wholesale compaction: blocked on 0-stage fresh session and while call open, compacted once completed!
	mcpSid := "runtime:mcp-exec:node-a"
	logIdx++
	applyTestCmd(t, f, logIdx, 1, command{Type: "create_session", OwnerToken: token, Session: &Session{SessionID: mcpSid, BranchID: "main", Config: json.RawMessage(`{"kind":"mcp_exec"}`)}})
	logIdx++
	cFresh := applyTestCmd(t, f, logIdx, 1, command{Type: "compact_history", OwnerToken: token, Compact: &CompactRequest{SessionIDs: []string{mcpSid}}})
	if cFresh.Err != nil || len(cFresh.Compact.CompactedSessionIDs) != 0 {
		t.Fatalf("fresh 0-stage runtime:mcp-exec session must not be compacted: %+v", cFresh.Compact)
	}
	tcStage := makeStageForTest(t, "mcp-tc-1", mcpSid, "main", "tool_call", map[string]any{"toolCallId": "call-1", "toolName": "node_write"})
	logIdx++
	applyTestCmd(t, f, logIdx, 1, command{Type: "append_stage", Stage: &tcStage, ExpectedHead: 0, OwnerToken: token})
	head := logIdx

	logIdx++
	cOpen := applyTestCmd(t, f, logIdx, 1, command{Type: "compact_history", OwnerToken: token, Compact: &CompactRequest{SessionIDs: []string{mcpSid}}})
	if cOpen.Err != nil || len(cOpen.Compact.CompactedSessionIDs) != 0 {
		t.Fatalf("open runtime:mcp-exec session must not be compacted: %+v", cOpen.Compact)
	}

	trStage := makeStageForTest(t, "mcp-tr-1", mcpSid, "main", "tool_result", map[string]any{"toolCallId": "call-1", "isError": false})
	logIdx++
	applyTestCmd(t, f, logIdx, 1, command{Type: "append_stage", Stage: &trStage, ExpectedHead: head, OwnerToken: token})

	logIdx++
	cDone := applyTestCmd(t, f, logIdx, 1, command{Type: "compact_history", OwnerToken: token, Compact: &CompactRequest{SessionIDs: []string{mcpSid}}})
	if cDone.Err != nil || len(cDone.Compact.CompactedSessionIDs) != 1 || cDone.Compact.CompactedSessionIDs[0] != mcpSid {
		t.Fatalf("completed idle runtime:mcp-exec session should be compacted: err=%v res=%+v", cDone.Err, cDone.Compact)
	}

	// 6. runtime:mcp-ctrl:<node> follows the exact same compaction lifecycle (0-stage/open blocked, completed compacted).
	ctrlSid := "runtime:mcp-ctrl:node-a"
	logIdx++
	applyTestCmd(t, f, logIdx, 1, command{Type: "create_session", OwnerToken: token, Session: &Session{SessionID: ctrlSid, BranchID: "main", Config: json.RawMessage(`{"kind":"mcp_ctrl"}`)}})
	logIdx++
	ctrlFresh := applyTestCmd(t, f, logIdx, 1, command{Type: "compact_history", OwnerToken: token, Compact: &CompactRequest{SessionIDs: []string{ctrlSid}}})
	if ctrlFresh.Err != nil || len(ctrlFresh.Compact.CompactedSessionIDs) != 0 {
		t.Fatalf("fresh 0-stage runtime:mcp-ctrl session must not be compacted: %+v", ctrlFresh.Compact)
	}
	ctrlTc := makeStageForTest(t, "mcp-ctrl-tc-1", ctrlSid, "main", "tool_call", map[string]any{"toolCallId": "ctrl-1", "toolName": "node_bg"})
	logIdx++
	applyTestCmd(t, f, logIdx, 1, command{Type: "append_stage", Stage: &ctrlTc, ExpectedHead: 0, OwnerToken: token})
	ctrlHead := logIdx
	logIdx++
	ctrlOpen := applyTestCmd(t, f, logIdx, 1, command{Type: "compact_history", OwnerToken: token, Compact: &CompactRequest{SessionIDs: []string{ctrlSid}}})
	if ctrlOpen.Err != nil || len(ctrlOpen.Compact.CompactedSessionIDs) != 0 {
		t.Fatalf("open runtime:mcp-ctrl session must not be compacted: %+v", ctrlOpen.Compact)
	}
	ctrlTr := makeStageForTest(t, "mcp-ctrl-tr-1", ctrlSid, "main", "tool_result", map[string]any{"toolCallId": "ctrl-1", "isError": false})
	logIdx++
	applyTestCmd(t, f, logIdx, 1, command{Type: "append_stage", Stage: &ctrlTr, ExpectedHead: ctrlHead, OwnerToken: token})
	logIdx++
	ctrlDone := applyTestCmd(t, f, logIdx, 1, command{Type: "compact_history", OwnerToken: token, Compact: &CompactRequest{SessionIDs: []string{ctrlSid}}})
	if ctrlDone.Err != nil || len(ctrlDone.Compact.CompactedSessionIDs) != 1 || ctrlDone.Compact.CompactedSessionIDs[0] != ctrlSid {
		t.Fatalf("completed idle runtime:mcp-ctrl session should be compacted: err=%v res=%+v", ctrlDone.Err, ctrlDone.Compact)
	}
}

func TestRaftTLSFailClosedValidationAndRealMTLSClusterAndHTTPSTLS(t *testing.T) {
	// 1. Fail-closed checks for non-loopback local RaftAddress and non-loopback peer RaftAddress
	errLocal := validateRaftTransportSecurity(&Config{
		RaftAddress: "10.0.0.1:18900",
		Peers:       []Peer{{ID: "r1", RaftAddress: "10.0.0.1:18900"}},
	})
	if errLocal == nil || !strings.Contains(errLocal.Error(), "requires raftTls") {
		t.Fatalf("expected non-loopback local raftAddress to fail closed, got %v", errLocal)
	}
	errPeer := validateRaftTransportSecurity(&Config{
		RaftAddress: "127.0.0.1:18900",
		Peers: []Peer{
			{ID: "r1", RaftAddress: "127.0.0.1:18900"},
			{ID: "r2", RaftAddress: "192.168.1.20:18900"},
		},
	})
	if errPeer == nil || !strings.Contains(errPeer.Error(), "requires raftTls") {
		t.Fatalf("expected non-loopback peer raftAddress to fail closed, got %v", errPeer)
	}
	if err := validateRaftTransportSecurity(&Config{
		RaftAddress: "10.0.0.1:18900",
		RaftTLS:     &RaftTLSConfig{AllowInsecureRaft: true},
	}); err != nil {
		t.Fatalf("explicit allowInsecureRaft should pass: %v", err)
	}
	// Partial TLS configs (missing CertFile, KeyFile, or CAFile) must fail closed!
	if err := validateRaftTransportSecurity(&Config{
		RaftAddress: "127.0.0.1:18900",
		RaftTLS:     &RaftTLSConfig{CAFile: "/tmp/ca.pem"},
	}); err == nil || !strings.Contains(err.Error(), "certFile, keyFile, and caFile") {
		t.Fatalf("partial raftTls with only CAFile must fail closed, got %v", err)
	}
	// H-2 regression: omitting caFile on raftTls MUST fail closed (never silently disable mTLS client auth).
	if err := validateRaftTransportSecurity(&Config{
		RaftAddress: "10.0.0.1:18900",
		RaftTLS:     &RaftTLSConfig{CertFile: "/tmp/cert.pem", KeyFile: "/tmp/key.pem"},
	}); err == nil || !strings.Contains(err.Error(), "certFile, keyFile, and caFile") {
		t.Fatalf("raftTls missing caFile must fail closed, got %v", err)
	}
	if _, err := BuildHTTPServerTLSConfig(&HTTPTLSConfig{ClientCAFile: "/tmp/ca.pem"}); err == nil || !strings.Contains(err.Error(), "requires both certFile and keyFile") {
		t.Fatalf("partial httpTls with only ClientCAFile must fail closed, got %v", err)
	}

	// 2. Real 3-node Raft cluster over mTLS (tlsRaftStreamLayer) + HTTPS server
	pkiDir := t.TempDir()
	caFile, certFile, keyFile := generateTestPKI(t, pkiDir)
	reservePort := func() int {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		port := ln.Addr().(*net.TCPAddr).Port
		_ = ln.Close()
		return port
	}
	ports := []int{reservePort(), reservePort(), reservePort()}
	peers := make([]Peer, 3)
	for i := 0; i < 3; i++ {
		peers[i] = Peer{
			ID:          fmt.Sprintf("tls-%d", i+1),
			RaftAddress: fmt.Sprintf("127.0.0.1:%d", ports[i]),
			HTTPURL:     fmt.Sprintf("https://127.0.0.1:%d", 28000+i),
		}
	}
	svcs := make([]*Service, 3)
	for i := 0; i < 3; i++ {
		mode := "join"
		if i == 0 {
			mode = "bootstrap"
		}
		svc, err := Open(Config{
			ClusterID:          "c-mtls-cluster",
			ReplicaID:          peers[i].ID,
			DataDir:            t.TempDir(),
			RaftAddress:        peers[i].RaftAddress,
			Peers:              peers,
			BearerToken:        "mtls-secret",
			StartupMode:        mode,
			HeartbeatTimeout:   1000 * time.Millisecond,
			ElectionTimeout:    1000 * time.Millisecond,
			LeaderLeaseTimeout: 500 * time.Millisecond,
			RaftTLS: &RaftTLSConfig{
				CertFile:   certFile,
				KeyFile:    keyFile,
				CAFile:     caFile,
				ServerName: "127.0.0.1",
			},
		})
		if err != nil {
			t.Fatalf("open mTLS node %d: %v", i, err)
		}
		svcs[i] = svc
		defer svc.Close()
	}

	// Wait for leader election over mTLS
	var leader *Service
	var lv LeadershipView
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) && leader == nil {
		for _, svc := range svcs {
			v, err := svc.Leadership(context.Background())
			if err == nil && v.Ready {
				leader = svc
				lv = v
				break
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	if leader == nil {
		t.Fatal("3-node mTLS cluster failed to elect a leader")
	}

	// Negative mTLS checks on Raft port:
	// (a) TLS client WITHOUT a client certificate MUST be rejected promptly with TLS alert/EOF (NEVER timeout!).
	caPool, err := loadCertPool(caFile)
	if err != nil {
		t.Fatal(err)
	}
	assertRejectedByMTLS := func(label string, dialCfg *tls.Config) {
		t.Helper()
		conn, dialErr := tls.DialWithDialer(&net.Dialer{Timeout: 2 * time.Second}, "tcp", leader.RaftAddress(), dialCfg)
		if dialErr != nil {
			var ne net.Error
			if errors.As(dialErr, &ne) && ne.Timeout() {
				t.Fatalf("%s: dial timed out instead of active mTLS rejection: %v", label, dialErr)
			}
			return
		}
		defer conn.Close()
		// In TLS 1.3 the server sends its certificate_required / bad_certificate alert post-handshake
		// when processing client handshake / first read. Reject timeout so tls.NoClientCert cannot falsely pass!
		_ = conn.SetDeadline(time.Now().Add(2 * time.Second))
		buf := make([]byte, 16)
		_, readErr := conn.Read(buf)
		if readErr == nil {
			t.Fatalf("%s: Raft mTLS server unexpectedly allowed connection", label)
		}
		var ne net.Error
		if errors.As(readErr, &ne) && ne.Timeout() {
			t.Fatalf("%s: Read timed out (server did not reject client cert; mTLS may be disabled!): %v", label, readErr)
		}
	}

	assertRejectedByMTLS("no client cert", &tls.Config{
		RootCAs:    caPool,
		ServerName: "127.0.0.1",
		MinVersion: tls.VersionTLS12,
	})

	// (b) TLS client signed by an UNTRUSTED CA MUST be rejected promptly!
	rogueDir := t.TempDir()
	_, rogueCertFile, rogueKeyFile := generateTestPKI(t, rogueDir)
	rogueKeyPair, err := tls.LoadX509KeyPair(rogueCertFile, rogueKeyFile)
	if err != nil {
		t.Fatal(err)
	}
	assertRejectedByMTLS("untrusted CA client cert", &tls.Config{
		RootCAs:      caPool,
		Certificates: []tls.Certificate{rogueKeyPair},
		ServerName:   "127.0.0.1",
		MinVersion:   tls.VersionTLS12,
	})

	// (c) H-1 DoS regression: hold 5 silent TCP connections open to leader Raft port (0 bytes sent);
	//     1. A FRESH valid mTLS client dialing leader.RaftAddress() MUST complete its TLS handshake promptly (< 1.5s),
	//        proving Accept() is truly non-blocking (not just riding already-pooled outbound connections!).
	//     2. Legitimate Raft quorum writes MUST also complete promptly (< 1.5s).
	silentConns := make([]net.Conn, 0, 5)
	for i := 0; i < 5; i++ {
		c, dialErr := net.DialTimeout("tcp", leader.RaftAddress(), time.Second)
		if dialErr != nil {
			t.Fatalf("dial silent conn %d: %v", i, dialErr)
		}
		silentConns = append(silentConns, c)
	}
	validClientCert, err := tls.LoadX509KeyPair(certFile, keyFile)
	if err != nil {
		t.Fatal(err)
	}
	freshStart := time.Now()
	freshConn, err := tls.DialWithDialer(&net.Dialer{Timeout: 1500 * time.Millisecond}, "tcp", leader.RaftAddress(), &tls.Config{
		RootCAs:      caPool,
		Certificates: []tls.Certificate{validClientCert},
		ServerName:   "127.0.0.1",
		MinVersion:   tls.VersionTLS12,
	})
	if err != nil {
		t.Fatalf("fresh valid mTLS dial stalled/failed under 5 silent TCP connections: %v", err)
	}
	_ = freshConn.Close()
	if elapsed := time.Since(freshStart); elapsed > 1500*time.Millisecond {
		t.Fatalf("fresh valid mTLS handshake stalled under silent TCP DoS: elapsed=%v (>1.5s)", elapsed)
	}

	act, err := leader.BindHost(context.Background(), ActivationRequest{
		ClusterID:       lv.ClusterID,
		ReplicaID:       lv.ReplicaID,
		HostInstanceID:  "mtls-host-1",
		LeadershipIndex: lv.Index,
		Term:            lv.Term,
		BindNonce:       strings.Repeat("b", 36),
	})
	if err != nil {
		t.Fatalf("BindHost over mTLS cluster failed: %v", err)
	}

	applyStart := time.Now()
	if _, err := leader.UpsertNode(context.Background(), NodeUpsertRequest{
		Node: ReplicatedNode{Name: "dos-check-node", URL: "https://dos:18789", Token: "tok-dos"},
	}, act.OwnerToken); err != nil {
		t.Fatalf("Raft write under silent TCP DoS failed: %v", err)
	}
	if elapsed := time.Since(applyStart); elapsed > 1500*time.Millisecond {
		t.Fatalf("Raft write stalled under silent TCP connections: elapsed=%v (>1.5s)", elapsed)
	}

	// Serve leader HTTP over HTTPS mTLS (with ClientCAFile!) and verify both negative & positive clients
	httpTLSCfg, err := BuildHTTPServerTLSConfig(&HTTPTLSConfig{
		CertFile:     certFile,
		KeyFile:      keyFile,
		ClientCAFile: caFile,
	})
	if err != nil {
		t.Fatal(err)
	}
	rawLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	tlsLn := tls.NewListener(rawLn, httpTLSCfg)
	httpSrv := &http.Server{Handler: leader.Handler()}
	go func() { _ = httpSrv.Serve(tlsLn) }()
	defer httpSrv.Close()

	// HTTP client WITHOUT client cert MUST fail against HTTP mTLS server
	noClientCertHTTP := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{RootCAs: caPool, MinVersion: tls.VersionTLS12},
		},
		Timeout: 3 * time.Second,
	}
	badReq, _ := http.NewRequest(http.MethodGet, "https://"+rawLn.Addr().String()+"/v1/nodes-registry", nil)
	badReq.Header.Set("Authorization", "Bearer mtls-secret")
	if badResp, badErr := noClientCertHTTP.Do(badReq); badErr == nil {
		_ = badResp.Body.Close()
		t.Fatalf("HTTP mTLS server accepted request without client certificate (status=%d)", badResp.StatusCode)
	}

	// HTTP client WITH an UNTRUSTED-CA client cert MUST ALSO fail (catches RequireAnyClientCert mutation!)
	rogueHTTPClient := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{
				RootCAs:      caPool,
				Certificates: []tls.Certificate{rogueKeyPair},
				MinVersion:   tls.VersionTLS12,
			},
		},
		Timeout: 3 * time.Second,
	}
	rogueReq, _ := http.NewRequest(http.MethodGet, "https://"+rawLn.Addr().String()+"/v1/nodes-registry", nil)
	rogueReq.Header.Set("Authorization", "Bearer mtls-secret")
	if rogueResp, rogueErr := rogueHTTPClient.Do(rogueReq); rogueErr == nil {
		_ = rogueResp.Body.Close()
		t.Fatalf("HTTP mTLS server accepted untrusted-CA client certificate (status=%d)", rogueResp.StatusCode)
	}

	// HTTP client WITH valid CA-signed client cert MUST succeed
	httpsClient := &http.Client{
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{
				RootCAs:      caPool,
				Certificates: []tls.Certificate{validClientCert},
				MinVersion:   tls.VersionTLS12,
			},
		},
		Timeout: 5 * time.Second,
	}

	upBody, _ := json.Marshal(map[string]any{
		"node":       ReplicatedNode{Name: "gpu-1", URL: "https://gpu-1:18789", Token: "tok-gpu"},
		"ownerToken": act.OwnerToken,
	})
	req, _ := http.NewRequest(http.MethodPost, "https://"+rawLn.Addr().String()+"/v1/nodes-registry/upsert", bytes.NewReader(upBody))
	req.Header.Set("Authorization", "Bearer mtls-secret")
	req.Header.Set("Content-Type", "application/json")
	resp, err := httpsClient.Do(req)
	if err != nil {
		t.Fatalf("HTTPS mTLS upsert failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("HTTPS mTLS upsert status=%d body=%s", resp.StatusCode, b)
	}
	var reg NodesRegistryView
	if err := json.NewDecoder(resp.Body).Decode(&reg); err != nil {
		t.Fatal(err)
	}
	if len(reg.Nodes) != 2 || !reg.NodesMigrated {
		t.Fatalf("unexpected HTTPS mTLS nodes registry view: %+v", reg)
	}

	// (d) Dial fresh silent TCP connections immediately before leader.Close() so the 5s handshake
	//     timeout cannot race slow CI runtime, then verify leader.Close() aborts them promptly (< 500ms EOF/RST —
	//     fails if l.cancel() is removed!).
	for _, c := range silentConns {
		_ = c.Close()
	}
	closeSilentConns := make([]net.Conn, 0, 3)
	for i := 0; i < 3; i++ {
		c, dialErr := net.DialTimeout("tcp", leader.RaftAddress(), time.Second)
		if dialErr != nil {
			t.Fatalf("dial closeSilentConn %d: %v", i, dialErr)
		}
		closeSilentConns = append(closeSilentConns, c)
	}
	closeStart := time.Now()
	if err := leader.Close(); err != nil {
		t.Fatalf("leader.Close() under hung silent handshakes failed: %v", err)
	}
	if elapsed := time.Since(closeStart); elapsed > 1500*time.Millisecond {
		t.Fatalf("leader.Close() stalled waiting for hung TLS handshakes: elapsed=%v (>1.5s)", elapsed)
	}
	for i, c := range closeSilentConns {
		_ = c.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		buf := make([]byte, 1)
		_, rerr := c.Read(buf)
		var ne net.Error
		if rerr == nil || (errors.As(rerr, &ne) && ne.Timeout()) {
			t.Fatalf("closeSilentConn[%d] was NOT promptly aborted on leader.Close() (l.cancel() broken?): err=%v", i, rerr)
		}
		_ = c.Close()
	}
}

func TestNodesRegistryReplaceCASBootstrapPortAndNoOpRingSilence(t *testing.T) {
	f := NewFSM("c-nodes-cas")
	applyTestCmd(t, f, 1, 1, command{Type: "begin_leadership", ClusterID: "c-nodes-cas", ReplicaID: "r1", ExpectedTerm: 1})
	bind := applyTestCmd(t, f, 2, 1, command{
		Type: "bind_host",
		Activation: &ActivationRequest{
			ClusterID: "c-nodes-cas", ReplicaID: "r1", HostInstanceID: "h1",
			LeadershipIndex: 1, Term: 1,
			Credential:    strings.Repeat("k", 40),
			BindNonceHash: strings.Repeat("a", 64),
			NowUnixMs:     1000, LeaseTTLMs: 15_000,
		},
	})
	if bind.Err != nil || bind.Activation == nil {
		t.Fatalf("bind failed: err=%v", bind.Err)
	}
	tok := bind.Activation.OwnerToken

	// 1. Import with BootstrapPort=9300 -> NodesVersion=1, emits 1 event
	evBeforeImport := len(f.data.Events)
	imp := applyTestCmd(t, f, 3, 1, command{
		Type: "import_nodes_if_empty",
		NodesImport: &NodesImportRequest{
			Nodes:            []ReplicatedNode{{Name: "n1", URL: "https://n1:18789", Token: "t1"}},
			BootstrapInvites: []string{"inv-1"},
			BootstrapPort:    9300,
		},
		OwnerToken: tok,
	})
	if imp.Err != nil || imp.NodesRegistry.NodesVersion != 1 || imp.NodesRegistry.BootstrapPort != 9300 {
		t.Fatalf("import failed: err=%v view=%+v", imp.Err, imp.NodesRegistry)
	}
	if len(f.data.Events) != evBeforeImport+1 {
		t.Fatalf("expected 1 nodes event after real import, got %d", len(f.data.Events)-evBeforeImport)
	}

	// 2. No-op second import & no-op compact_history MUST NOT churn f.data.Events!
	evCount := len(f.data.Events)
	noopImp := applyTestCmd(t, f, 4, 1, command{
		Type:        "import_nodes_if_empty",
		NodesImport: &NodesImportRequest{Nodes: []ReplicatedNode{{Name: "ghost", URL: "https://g:1", Token: "tg"}}},
		OwnerToken:  tok,
	})
	if noopImp.Err != nil || noopImp.NodesRegistry.NodesVersion != 1 {
		t.Fatalf("no-op import failed: err=%v view=%+v", noopImp.Err, noopImp.NodesRegistry)
	}
	noopComp := applyTestCmd(t, f, 5, 1, command{
		Type:       "compact_history",
		Compact:    &CompactRequest{SessionIDs: []string{"subagent-nonexistent"}},
		OwnerToken: tok,
	})
	if noopComp.Err != nil {
		t.Fatalf("no-op compact failed: %v", noopComp.Err)
	}
	if len(f.data.Events) != evCount {
		t.Fatalf("no-op import/compact must not churn event ring: before=%d after=%d", evCount, len(f.data.Events))
	}

	// 3. Advance global Raft index with create_session + renew_host -> MUST NOT cause 409 on NodesVersion=1!
	applyTestCmd(t, f, 6, 1, command{
		Type:       "create_session",
		Session:    &Session{SessionID: "chat-1", BranchID: "main"},
		OwnerToken: tok,
	})
	applyTestCmd(t, f, 7, 1, command{
		Type:  "renew_host",
		Renew: &RenewRequest{OwnerToken: tok, NowUnixMs: 2000, LeaseTTLMs: 15_000},
	})
	rep := applyTestCmd(t, f, 8, 1, command{
		Type: "replace_nodes_registry",
		NodesReplace: &ReplaceNodesRegistryRequest{
			ExpectedNodesVersion: 1, // global Index is 8, but NodesVersion is still 1!
			Nodes: []ReplicatedNode{
				{Name: "n1", URL: "https://n1:18789", Token: "t1", Approval: true},
				{Name: "n2", URL: "https://n2:18789", Token: "t2"},
			},
			BootstrapInvites: []string{"inv-2"},
			BootstrapPort:    9400,
		},
		OwnerToken: tok,
	})
	if rep.Err != nil || rep.NodesRegistry.NodesVersion != 2 || rep.NodesRegistry.BootstrapPort != 9400 || len(rep.NodesRegistry.Nodes) != 2 {
		t.Fatalf("replace with NodesVersion=1 should succeed despite global Index=8: err=%v view=%+v", rep.Err, rep.NodesRegistry)
	}

	// 4. Stale ExpectedNodesVersion=1 MUST fail with version conflict!
	stale := applyTestCmd(t, f, 9, 1, command{
		Type: "replace_nodes_registry",
		NodesReplace: &ReplaceNodesRegistryRequest{
			ExpectedNodesVersion: 1,
			Nodes:                []ReplicatedNode{},
			BootstrapInvites:     []string{},
		},
		OwnerToken: tok,
	})
	if stale.Err == nil || !strings.Contains(stale.Err.Error(), "nodes registry version conflict") {
		t.Fatalf("expected version conflict on stale ExpectedNodesVersion, got %v", stale.Err)
	}

	// 5. Snapshot + Restore preserves NodesVersion and BootstrapPort
	snap, err := f.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	sink := &memSnapshotSink{id: "nodes-version-snap"}
	if err := snap.Persist(sink); err != nil {
		t.Fatal(err)
	}
	restored := NewFSM("c-nodes-cas")
	if err := restored.Restore(io.NopCloser(bytes.NewReader(sink.buf.Bytes()))); err != nil {
		t.Fatal(err)
	}
	v := restored.nodesRegistryViewLocked()
	if v.NodesVersion != 2 || v.BootstrapPort != 9400 || len(v.Nodes) != 2 || !v.NodesMigrated {
		t.Fatalf("restored nodes registry lost version/port: %+v", v)
	}
}

func TestAllPhase2And3HTTPRoutesAndFollowerReplication(t *testing.T) {
	reservePort := func() int {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		port := ln.Addr().(*net.TCPAddr).Port
		_ = ln.Close()
		return port
	}
	ports := []int{reservePort(), reservePort(), reservePort()}
	peers := make([]Peer, 3)
	for i := 0; i < 3; i++ {
		peers[i] = Peer{
			ID:          fmt.Sprintf("http-r%d", i+1),
			RaftAddress: fmt.Sprintf("127.0.0.1:%d", ports[i]),
			HTTPURL:     fmt.Sprintf("http://127.0.0.1:%d", 29000+i),
		}
	}
	svcs := make([]*Service, 3)
	for i := 0; i < 3; i++ {
		mode := "join"
		if i == 0 {
			mode = "bootstrap"
		}
		svc, err := Open(Config{
			ClusterID:          "c-http-routes",
			ReplicaID:          peers[i].ID,
			DataDir:            t.TempDir(),
			RaftAddress:        peers[i].RaftAddress,
			Peers:              peers,
			BearerToken:        "routes-tok",
			StartupMode:        mode,
			HeartbeatTimeout:   1000 * time.Millisecond,
			ElectionTimeout:    1000 * time.Millisecond,
			LeaderLeaseTimeout: 500 * time.Millisecond,
		})
		if err != nil {
			t.Fatal(err)
		}
		svcs[i] = svc
		defer svc.Close()
	}

	var leader *Service
	var lv LeadershipView
	deadline := time.Now().Add(8 * time.Second)
	for time.Now().Before(deadline) {
		var candidate *Service
		var candidateView LeadershipView
		for _, svc := range svcs {
			v, err := svc.Leadership(context.Background())
			if err == nil && v.Ready {
				candidate = svc
				candidateView = v
				break
			}
		}
		if candidate != nil {
			converged := true
			for _, peer := range svcs {
				st := peer.ReplicaStatus()
				wantRole := "follower"
				if peer == candidate {
					wantRole = "leader"
				}
				if st.Role != wantRole ||
					st.Term != candidateView.Term ||
					st.LeaderID != candidateView.ReplicaID ||
					st.ConfirmedLeadership.ReplicaID != candidateView.ReplicaID ||
					st.ConfirmedLeadership.Term != candidateView.Term {
					converged = false
					break
				}
			}
			if converged {
				leader = candidate
				lv = candidateView
				break
			}
		}
		time.Sleep(40 * time.Millisecond)
	}
	if leader == nil {
		t.Fatal("failed to elect and converge all 3 peers on leader")
	}

	rawLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	httpSrv := &http.Server{Handler: leader.Handler()}
	go func() { _ = httpSrv.Serve(rawLn) }()
	defer httpSrv.Close()
	baseURL := "http://" + rawLn.Addr().String()

	doReq := func(method, path string, body any) (int, []byte) {
		t.Helper()
		var rdr io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rdr = bytes.NewReader(b)
		}
		req, _ := http.NewRequest(method, baseURL+path, rdr)
		req.Header.Set("Authorization", "Bearer routes-tok")
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		defer resp.Body.Close()
		out, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, out
	}

	act, err := leader.BindHost(context.Background(), ActivationRequest{
		ClusterID: lv.ClusterID, ReplicaID: lv.ReplicaID, HostInstanceID: "routes-host",
		LeadershipIndex: lv.Index, Term: lv.Term, BindNonce: strings.Repeat("x", 36), LeaseTTLMs: 10_000,
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. POST /v1/host-activations/renew
	if code, body := doReq("POST", "/v1/host-activations/renew", map[string]any{"ownerToken": act.OwnerToken, "leaseTtlMs": 12_000}); code != 200 {
		t.Fatalf("renew status=%d body=%s", code, body)
	}
	// 2. GET /v1/nodes-registry
	if code, body := doReq("GET", "/v1/nodes-registry", nil); code != 200 {
		t.Fatalf("get nodes-registry status=%d body=%s", code, body)
	}
	// 3. POST /v1/nodes-registry/import
	if code, body := doReq("POST", "/v1/nodes-registry/import", map[string]any{
		"nodes": []ReplicatedNode{{Name: "a", URL: "https://a:1", Token: "ta"}}, "bootstrapInvites": []string{"i1"}, "bootstrapPort": 9250, "ownerToken": act.OwnerToken,
	}); code != 200 {
		t.Fatalf("import status=%d body=%s", code, body)
	}
	// 4. POST /v1/nodes-registry/upsert
	if code, body := doReq("POST", "/v1/nodes-registry/upsert", map[string]any{
		"node": ReplicatedNode{Name: "b", URL: "https://b:1", Token: "tb"}, "ownerToken": act.OwnerToken,
	}); code != 200 {
		t.Fatalf("upsert status=%d body=%s", code, body)
	}
	// 5. POST /v1/nodes-registry/delete
	if code, body := doReq("POST", "/v1/nodes-registry/delete", map[string]any{
		"name": "a", "ownerToken": act.OwnerToken,
	}); code != 200 {
		t.Fatalf("delete status=%d body=%s", code, body)
	}
	// 6. POST /v1/nodes-registry/invites
	if code, body := doReq("POST", "/v1/nodes-registry/invites", map[string]any{
		"bootstrapInvites": []string{"i2"}, "ownerToken": act.OwnerToken,
	}); code != 200 {
		t.Fatalf("invites status=%d body=%s", code, body)
	}
	// 7. POST /v1/nodes-registry/replace (stale version -> 409, current version 4 -> 200)
	if code, _ := doReq("POST", "/v1/nodes-registry/replace", map[string]any{
		"expectedNodesVersion": 1, "nodes": []ReplicatedNode{}, "bootstrapInvites": []string{}, "ownerToken": act.OwnerToken,
	}); code != 409 {
		t.Fatalf("stale replace expected 409, got %d", code)
	}
	if code, body := doReq("POST", "/v1/nodes-registry/replace", map[string]any{
		"expectedNodesVersion": 4,
		"nodes":                []ReplicatedNode{{Name: "final-node", URL: "https://final:18789", Token: "tf"}},
		"bootstrapInvites":     []string{"i-final"},
		"bootstrapPort":        9555,
		"ownerToken":           act.OwnerToken,
	}); code != 200 {
		t.Fatalf("replace status=%d body=%s", code, body)
	}
	// 8. POST /v1/compaction — create a real retired subagent session with a stage, compact it, and verify both leader & follower pruned it!
	compactSid := "subagent-11111111111111111111111111111111"
	if code, body := doReq("POST", "/v1/sessions", map[string]any{
		"sessionId":  compactSid,
		"branchId":   "main",
		"config":     map[string]any{"subagent": map[string]any{"state": "retired", "parentSessionId": "parent-retired"}},
		"ownerToken": act.OwnerToken,
	}); code != 200 {
		t.Fatalf("create retired subagent session status=%d body=%s", code, body)
	}
	stageContent := makeStageForTest(t, "retire-stage-1", compactSid, "main", "user_message", map[string]any{"role": "user", "content": "retire-me"})
	if code, body := doReq("POST", "/v1/stages", map[string]any{
		"stage":        stageContent,
		"expectedHead": 0,
		"ownerToken":   act.OwnerToken,
	}); code != 200 {
		t.Fatalf("append stage to retired subagent status=%d body=%s", code, body)
	}
	if code, body := doReq("POST", "/v1/compaction", map[string]any{
		"sessionIds": []string{compactSid}, "minRetainedTerm": lv.Term, "ownerToken": act.OwnerToken,
	}); code != 200 {
		t.Fatalf("compaction status=%d body=%s", code, body)
	} else {
		var cResp map[string]any
		if err := json.Unmarshal(body, &cResp); err != nil {
			t.Fatalf("decode compaction response: %v (%s)", err, body)
		}
		if pruned, _ := cResp["removedStages"].(float64); pruned < 1 {
			t.Fatalf("expected compaction to prune >=1 stage, got %s", body)
		}
	}

	leader.fsm.mu.RLock()
	leaderCompactIndex := leader.fsm.data.Index
	leader.fsm.mu.RUnlock()

	// 9. Verify follower FSM replication of Nodes, BootstrapPort, NodesVersion, NodesMigrated, AND compacted session!
	//    Wait until follower applied index reaches leaderCompactIndex so compaction itself is proven replicated!
	repDeadline := time.Now().Add(5 * time.Second)
	for _, svc := range svcs {
		if svc == leader {
			continue
		}
		synced := false
		for time.Now().Before(repDeadline) {
			svc.fsm.mu.RLock()
			fv := svc.fsm.nodesRegistryViewLocked()
			fIdx := svc.fsm.data.Index
			_, stageStillPresent := svc.fsm.data.Stages["retire-stage-1"]
			_, sessStillPresent := svc.fsm.data.Sessions[branchKey(compactSid, "main")]
			_, branchStillPresent := svc.fsm.data.Branches[branchKey(compactSid, "main")]
			svc.fsm.mu.RUnlock()
			if fIdx >= leaderCompactIndex && fv.NodesVersion == 5 && fv.BootstrapPort == 9555 && fv.NodesMigrated && len(fv.Nodes) == 1 && fv.Nodes[0].Name == "final-node" && !stageStillPresent && !sessStillPresent && !branchStillPresent {
				synced = true
				break
			}
			time.Sleep(30 * time.Millisecond)
		}
		if !synced {
			svc.fsm.mu.RLock()
			fv := svc.fsm.nodesRegistryViewLocked()
			fIdx := svc.fsm.data.Index
			_, stageStillPresent := svc.fsm.data.Stages["retire-stage-1"]
			svc.fsm.mu.RUnlock()
			t.Fatalf("follower %s failed to replicate nodes/compaction (idx=%d want>=%d): view=%+v stageStillPresent=%v", svc.cfg.ReplicaID, fIdx, leaderCompactIndex, fv, stageStillPresent)
		}
	}
}

func TestRaftOutboundDialCertVerificationAndHandshakeSemCap(t *testing.T) {
	// 1. Outbound Dial() MUST verify peer server certificate (untrusted CA & wrong ServerName must fail!).
	pkiA := t.TempDir()
	caA, certA, keyA := generateTestPKI(t, pkiA)
	pkiB := t.TempDir()
	_, certB, keyB := generateTestPKI(t, pkiB)

	layerA, err := newTLSRaftStreamLayer("127.0.0.1:0", nil, &RaftTLSConfig{
		CertFile: certA, KeyFile: keyA, CAFile: caA, ServerName: "127.0.0.1",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer layerA.Close()

	// Start a plain TLS server presenting certB (untrusted by caA) with ClientAuth: tls.NoClientCert
	// so serverB NEVER rejects layerA's client cert — rejection can ONLY come from layerA validating serverB's cert!
	kpB, err := tls.LoadX509KeyPair(certB, keyB)
	if err != nil {
		t.Fatal(err)
	}
	rawB, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	serverB := tls.NewListener(rawB, &tls.Config{
		MinVersion:   tls.VersionTLS12,
		Certificates: []tls.Certificate{kpB},
		ClientAuth:   tls.NoClientCert,
	})
	defer serverB.Close()
	go func() {
		for {
			c, aerr := serverB.Accept()
			if aerr != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				buf := make([]byte, 16)
				_, _ = conn.Read(buf)
			}(c)
		}
	}()

	if conn, derr := layerA.Dial(raft.ServerAddress(serverB.Addr().String()), 2*time.Second); derr == nil {
		_ = conn.Close()
		t.Fatalf("outbound Raft Dial() accepted server signed by untrusted CA (InsecureSkipVerify broken!)")
	}

	// Outbound Dial() with wrong ServerName against valid PKI-A server MUST also fail!
	layerWrongSAN, err := newTLSRaftStreamLayer("127.0.0.1:0", nil, &RaftTLSConfig{
		CertFile: certA, KeyFile: keyA, CAFile: caA, ServerName: "wrong-host.invalid",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer layerWrongSAN.Close()
	go func() {
		for {
			c, aerr := layerA.Accept()
			if aerr != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				buf := make([]byte, 16)
				_, _ = conn.Read(buf)
			}(c)
		}
	}()
	if conn, derr := layerWrongSAN.Dial(raft.ServerAddress(layerA.Addr().String()), 2*time.Second); derr == nil {
		_ = conn.Close()
		t.Fatalf("outbound Raft Dial() accepted mismatched ServerName!")
	}

	// 2. Verify 64-slot handshakeSem cap rejects the 65th concurrent silent TCP connection immediately!
	capLayer, err := newTLSRaftStreamLayer("127.0.0.1:0", nil, &RaftTLSConfig{
		CertFile: certA, KeyFile: keyA, CAFile: caA, ServerName: "127.0.0.1",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer capLayer.Close()

	// Accept goroutine parks each connection on Read() (holding its handshakeSem slot during silent TLS handshake).
	accepted := make(chan struct{}, maxConcurrentRaftHandshakes+4)
	go func() {
		for {
			c, aerr := capLayer.Accept()
			if aerr != nil {
				return
			}
			accepted <- struct{}{}
			go func(conn net.Conn) {
				defer conn.Close()
				buf := make([]byte, 1)
				_, _ = conn.Read(buf)
			}(c)
		}
	}()

	held := make([]net.Conn, 0, maxConcurrentRaftHandshakes)
	defer func() {
		for _, c := range held {
			_ = c.Close()
		}
	}()
	for i := 0; i < maxConcurrentRaftHandshakes; i++ {
		c, derr := net.DialTimeout("tcp", capLayer.Addr().String(), time.Second)
		if derr != nil {
			t.Fatalf("dial slot %d: %v", i, derr)
		}
		held = append(held, c)
		select {
		case <-accepted:
		case <-time.After(2 * time.Second):
			t.Fatalf("timed out waiting for slot %d to be accepted", i)
		}
	}

	// 65th connection MUST be immediately rejected/closed by Accept() because handshakeSem is full!
	overflow, derr := net.DialTimeout("tcp", capLayer.Addr().String(), time.Second)
	if derr != nil {
		t.Fatalf("dial 65th conn: %v", derr)
	}
	defer overflow.Close()
	_ = overflow.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
	buf := make([]byte, 1)
	_, rerr := overflow.Read(buf)
	var ne net.Error
	if rerr == nil || (errors.As(rerr, &ne) && ne.Timeout()) {
		t.Fatalf("expected 65th silent conn to be rejected immediately when handshakeSem is saturated, got err=%v", rerr)
	}
}

func TestMonotonicLeaseClockWallClockImmunity(t *testing.T) {
	// Directly verify nextLeaseNowMs() and HostLeaseRemainingMs are term-scoped monotonic relative clocks
	// immune to backward/forward wall-clock jumps and strictly using > for expiration.
	s := &Service{fsm: NewFSM("c-mono-lease")}
	applyTestCmd(t, s.fsm, 1, 1, command{Type: "begin_leadership", ClusterID: "c-mono-lease", ReplicaID: "r1", ExpectedTerm: 1})

	t1 := s.nextLeaseNowMs()
	if t1 < 1 {
		t.Fatalf("expected positive monotonic lease clock >= 1, got %d", t1)
	}
	// Backdate term-1 monotonic anchor by 10 minutes so we can falsifiably test BOTH:
	// (a) cross-term anchor reset on term 2 (deleting `l.Term > s.leaderMonoTerm` leaves clock >= 600_000 and fails!)
	// (b) same-term monotonicity clamp `if elapsed < last { return last }`!
	s.leaseClockMu.Lock()
	s.leaderMonoStart = time.Now().Add(-10 * time.Minute)
	s.leaseClockMu.Unlock()
	t1Aged := s.nextLeaseNowMs()
	if t1Aged < 600_000 {
		t.Fatalf("expected aged term-1 monotonic clock >= 600_000, got %d", t1Aged)
	}
	// Simulate an activation in term 1 and verify exact strict > expiry boundary:
	// at now == exp, AllowExpiredTakeover MUST still be rejected; at now == exp+1, takeover MUST succeed!
	act := applyTestCmd(t, s.fsm, 2, 1, command{
		Type: "bind_host",
		Activation: &ActivationRequest{
			ClusterID: "c-mono-lease", ReplicaID: "r1", HostInstanceID: "h1",
			LeadershipIndex: 1, Term: 1,
			Credential:    strings.Repeat("k", 40),
			BindNonceHash: strings.Repeat("a", 64),
			NowUnixMs:     t1Aged, LeaseTTLMs: 5_000,
		},
	})
	if act.Err != nil {
		t.Fatalf("bind_host failed: %v", act.Err)
	}
	s.fsm.mu.RLock()
	exp := s.fsm.data.HostActivation.LeaseExpiresUnixMs
	actIdx := s.fsm.data.HostActivation.ActivationIndex
	s.fsm.mu.RUnlock()
	atBoundary := applyTestCmd(t, s.fsm, 3, 1, command{
		Type: "bind_host",
		Activation: &ActivationRequest{
			ClusterID: "c-mono-lease", ReplicaID: "r1", HostInstanceID: "h2",
			LeadershipIndex: 1, Term: 1,
			Credential:              strings.Repeat("m", 40),
			BindNonceHash:           strings.Repeat("b", 64),
			ExpectedActivationIndex: &actIdx,
			AllowExpiredTakeover:    true,
			NowUnixMs:               exp, LeaseTTLMs: 5_000,
		},
	})
	if atBoundary.Err == nil || !strings.Contains(atBoundary.Err.Error(), "lease has not expired") {
		t.Fatalf("at exact expiry boundary (now==exp), strict > must reject takeover; got err=%v", atBoundary.Err)
	}
	afterBoundary := applyTestCmd(t, s.fsm, 4, 1, command{
		Type: "bind_host",
		Activation: &ActivationRequest{
			ClusterID: "c-mono-lease", ReplicaID: "r1", HostInstanceID: "h2",
			LeadershipIndex: 1, Term: 1,
			Credential:              strings.Repeat("m", 40),
			BindNonceHash:           strings.Repeat("b", 64),
			ExpectedActivationIndex: &actIdx,
			AllowExpiredTakeover:    true,
			NowUnixMs:               exp + 1, LeaseTTLMs: 5_000,
		},
	})
	if afterBoundary.Err != nil {
		t.Fatalf("at exp+1, AllowExpiredTakeover should succeed, got err=%v", afterBoundary.Err)
	}
	// Monotonicity clamp: FSM LastLeaseNowUnixMs is now exp+1 (> t1Aged), so nextLeaseNowMs() MUST NOT regress!
	clamped := s.nextLeaseNowMs()
	if clamped < exp+1 {
		t.Fatalf("nextLeaseNowMs() regressed below committed LastLeaseNowUnixMs (%d < %d)", clamped, exp+1)
	}

	// New leadership term MUST reset FSM LastLeaseNowUnixMs to 0 AND Service lease clock anchor (from 600_000+ back to ~1ms)!
	applyTestCmd(t, s.fsm, 5, 2, command{Type: "begin_leadership", ClusterID: "c-mono-lease", ReplicaID: "r1", ExpectedTerm: 2})
	s.fsm.mu.RLock()
	resetClock := s.fsm.data.LastLeaseNowUnixMs
	s.fsm.mu.RUnlock()
	if resetClock != 0 {
		t.Fatalf("expected begin_leadership to reset LastLeaseNowUnixMs to 0, got %d", resetClock)
	}
	t2 := s.nextLeaseNowMs()
	if t2 < 1 || t2 > 5_000 {
		t.Fatalf("expected fresh term monotonic clock reset near 1ms (not aged 600_000+), got %d", t2)
	}

	// Verify live Service.Leadership() populates HostLeaseRemainingMs consistently with strict > (diff + 1 at boundary).
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	_ = ln.Close()
	addr := fmt.Sprintf("127.0.0.1:%d", port)
	svc, err := Open(Config{
		ClusterID: "c-mono-live", ReplicaID: "r1", DataDir: t.TempDir(),
		RaftAddress: addr, Peers: []Peer{{ID: "r1", RaftAddress: addr, HTTPURL: "http://127.0.0.1:29991"}},
		AllowSingleNode: true, BearerToken: "tok-mono", StartupMode: "bootstrap",
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	var lv LeadershipView
	waitDl := time.Now().Add(5 * time.Second)
	for time.Now().Before(waitDl) {
		v, lerr := svc.Leadership(context.Background())
		if lerr == nil && v.Ready {
			lv = v
			break
		}
		time.Sleep(25 * time.Millisecond)
	}
	if !lv.Ready {
		t.Fatal("single-node service failed to become ready")
	}
	if _, err := svc.BindHost(context.Background(), ActivationRequest{
		ClusterID: lv.ClusterID, ReplicaID: lv.ReplicaID, HostInstanceID: "mono-host",
		LeadershipIndex: lv.Index, Term: lv.Term, BindNonce: strings.Repeat("z", 36), LeaseTTLMs: 5_000,
	}); err != nil {
		t.Fatal(err)
	}
	lv2, err := svc.Leadership(context.Background())
	if err != nil || lv2.HostLeaseRemainingMs == nil || *lv2.HostLeaseRemainingMs <= 0 || *lv2.HostLeaseRemainingMs > 5_001 {
		t.Fatalf("expected valid HostLeaseRemainingMs in (0, 5001], got view=%+v err=%v", lv2, err)
	}
	// Pin FSM LastLeaseNowUnixMs == LeaseExpiresUnixMs -> HostLeaseRemainingMs MUST be 1 (strict > means still active!).
	svc.fsm.mu.Lock()
	liveExp := svc.fsm.data.HostActivation.LeaseExpiresUnixMs
	svc.fsm.data.LastLeaseNowUnixMs = liveExp
	svc.fsm.mu.Unlock()
	lvAtExp, err := svc.Leadership(context.Background())
	if err != nil || lvAtExp.HostLeaseRemainingMs == nil || *lvAtExp.HostLeaseRemainingMs != 1 {
		t.Fatalf("at now==exp, strict > requires HostLeaseRemainingMs==1, got %+v err=%v", lvAtExp.HostLeaseRemainingMs, err)
	}
	svc.fsm.mu.Lock()
	svc.fsm.data.LastLeaseNowUnixMs = liveExp + 1
	svc.fsm.mu.Unlock()
	lvAfterExp, err := svc.Leadership(context.Background())
	if err != nil || lvAfterExp.HostLeaseRemainingMs == nil || *lvAfterExp.HostLeaseRemainingMs != 0 {
		t.Fatalf("at now==exp+1, HostLeaseRemainingMs MUST be 0, got %+v err=%v", lvAfterExp.HostLeaseRemainingMs, err)
	}
}

func generateCustomPKI(t *testing.T, dir, prefix, caCN string, ekus []x509.ExtKeyUsage) (caFile, certFile, keyFile string) {
	t.Helper()
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	caTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(10),
		Subject:               pkix.Name{CommonName: caCN},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	caFile = filepath.Join(dir, prefix+"-ca.pem")
	if err := os.WriteFile(caFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER}), 0o600); err != nil {
		t.Fatal(err)
	}

	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	leafTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(20),
		Subject:      pkix.Name{CommonName: "127.0.0.1"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:  ekus,
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1")},
		DNSNames:     []string{"localhost"},
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, caTmpl, &leafKey.PublicKey, caKey)
	if err != nil {
		t.Fatal(err)
	}
	certFile = filepath.Join(dir, prefix+"-leaf.pem")
	if err := os.WriteFile(certFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leafDER}), 0o600); err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalECPrivateKey(leafKey)
	if err != nil {
		t.Fatal(err)
	}
	keyFile = filepath.Join(dir, prefix+"-leaf-key.pem")
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0o600); err != nil {
		t.Fatal(err)
	}
	return caFile, certFile, keyFile
}

func TestPeerHTTPClientTLSConfigValidationAndFailFastOpen(t *testing.T) {
	pkiDir := t.TempDir()
	serverCA, serverCert, serverKey := generateCustomPKI(t, pkiDir, "srv", "http-server-ca", []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth})
	clientCA, clientCert, clientKey := generateCustomPKI(t, pkiDir, "cli", "http-client-ca", []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth})
	raftCA, _, _ := generateCustomPKI(t, pkiDir, "raft", "raft-ca", []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth})

	corruptPEM := filepath.Join(pkiDir, "corrupt.pem")
	if err := os.WriteFile(corruptPEM, []byte("not-a-pem-cert"), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. HTTPTLSConfig.Enabled() covers all 6 fields and BuildHTTPServerTLSConfig fails fast on partial PeerCAFile.
	for _, tc := range []struct {
		name string
		cfg  *HTTPTLSConfig
	}{
		{"PeerCAFile", &HTTPTLSConfig{PeerCAFile: serverCA}},
		{"PeerClientCertFile", &HTTPTLSConfig{PeerClientCertFile: clientCert}},
		{"PeerClientKeyFile", &HTTPTLSConfig{PeerClientKeyFile: clientKey}},
	} {
		if !tc.cfg.Enabled() {
			t.Fatalf("%s: HTTPTLSConfig.Enabled() = false, want true", tc.name)
		}
		if _, err := BuildHTTPServerTLSConfig(tc.cfg); err == nil || !strings.Contains(err.Error(), "requires both certFile and keyFile") {
			t.Fatalf("%s: BuildHTTPServerTLSConfig err = %v, want missing certFile/keyFile error", tc.name, err)
		}
	}

	// 2. Disabled HTTPTLS returns nil, nil.
	if cfg, err := BuildPeerHTTPClientTLSConfig(nil, nil); err != nil || cfg != nil {
		t.Fatalf("disabled httpTls = (%v, %v), want (nil, nil)", cfg, err)
	}

	// 3. Unpaired PeerClientCertFile / PeerClientKeyFile fails fast.
	if _, err := BuildPeerHTTPClientTLSConfig(&HTTPTLSConfig{
		CertFile: serverCert, KeyFile: serverKey, PeerClientCertFile: clientCert,
	}, nil); err == nil || !strings.Contains(err.Error(), "peerClientCertFile and peerClientKeyFile") {
		t.Fatalf("unpaired PeerClientCertFile err = %v", err)
	}
	if _, err := BuildPeerHTTPClientTLSConfig(&HTTPTLSConfig{
		CertFile: serverCert, KeyFile: serverKey, PeerClientKeyFile: clientKey,
	}, nil); err == nil || !strings.Contains(err.Error(), "peerClientCertFile and peerClientKeyFile") {
		t.Fatalf("unpaired PeerClientKeyFile err = %v", err)
	}

	// 4. Missing or corrupt PeerCAFile fails fast.
	if _, err := BuildPeerHTTPClientTLSConfig(&HTTPTLSConfig{
		CertFile: serverCert, KeyFile: serverKey, PeerCAFile: filepath.Join(pkiDir, "missing-ca.pem"),
	}, nil); err == nil {
		t.Fatal("missing PeerCAFile should fail")
	}
	if _, err := BuildPeerHTTPClientTLSConfig(&HTTPTLSConfig{
		CertFile: serverCert, KeyFile: serverKey, PeerCAFile: corruptPEM,
	}, nil); err == nil {
		t.Fatal("corrupt PeerCAFile should fail")
	}

	// 5. ServerAuth-only HTTPS without mTLS (ClientCAFile == "" and PeerClientCertFile == "") omits client cert!
	tlsNoMTLS, err := BuildPeerHTTPClientTLSConfig(&HTTPTLSConfig{
		CertFile: serverCert, KeyFile: serverKey, PeerCAFile: serverCA,
	}, nil)
	if err != nil {
		t.Fatalf("HTTPS without mTLS failed: %v", err)
	}
	if tlsNoMTLS == nil || len(tlsNoMTLS.Certificates) != 0 || tlsNoMTLS.RootCAs == nil {
		t.Fatalf("HTTPS without mTLS should omit client cert and set RootCAs: certs=%d rootCAs=%v", len(tlsNoMTLS.Certificates), tlsNoMTLS.RootCAs != nil)
	}

	// 6. mTLS fallback (ClientCAFile set, no PeerClientCertFile) loads CertFile/KeyFile and uses ClientCAFile as RootCAs.
	tlsFallback, err := BuildPeerHTTPClientTLSConfig(&HTTPTLSConfig{
		CertFile: serverCert, KeyFile: serverKey, ClientCAFile: clientCA,
	}, nil)
	if err != nil {
		t.Fatalf("mTLS fallback failed: %v", err)
	}
	if len(tlsFallback.Certificates) != 1 || tlsFallback.RootCAs == nil {
		t.Fatalf("mTLS fallback should load client cert and RootCAs: certs=%d rootCAs=%v", len(tlsFallback.Certificates), tlsFallback.RootCAs != nil)
	}

	// 7. RaftTLS CA fallback when neither PeerCAFile nor ClientCAFile is set.
	tlsRaftCA, err := BuildPeerHTTPClientTLSConfig(&HTTPTLSConfig{
		CertFile: serverCert, KeyFile: serverKey,
	}, &RaftTLSConfig{CAFile: raftCA})
	if err != nil {
		t.Fatalf("RaftTLS CA fallback failed: %v", err)
	}
	if len(tlsRaftCA.Certificates) != 0 || tlsRaftCA.RootCAs == nil {
		t.Fatalf("RaftTLS CA fallback should omit client cert and load RootCAs: certs=%d rootCAs=%v", len(tlsRaftCA.Certificates), tlsRaftCA.RootCAs != nil)
	}

	// 8. Open(cfg) fails fast BEFORE creating DataDir on bad PeerCAFile or unpaired PeerClientCertFile.
	for _, tc := range []struct {
		name    string
		httpTLS *HTTPTLSConfig
	}{
		{"missing PeerCAFile", &HTTPTLSConfig{CertFile: serverCert, KeyFile: serverKey, PeerCAFile: filepath.Join(pkiDir, "nope.pem")}},
		{"corrupt PeerCAFile", &HTTPTLSConfig{CertFile: serverCert, KeyFile: serverKey, PeerCAFile: corruptPEM}},
		{"unpaired PeerClientCertFile", &HTTPTLSConfig{CertFile: serverCert, KeyFile: serverKey, PeerClientCertFile: clientCert}},
	} {
		dataDir := filepath.Join(t.TempDir(), "should-not-be-created")
		svc, err := Open(Config{
			ClusterID:       "c-fail-fast",
			ReplicaID:       "r1",
			DataDir:         dataDir,
			RaftAddress:     "127.0.0.1:0",
			Peers:           []Peer{{ID: "r1", RaftAddress: "127.0.0.1:0", HTTPURL: "https://127.0.0.1:18890"}},
			BearerToken:     "secret",
			StartupMode:     "bootstrap",
			AllowSingleNode: true,
			HTTPTLS:         tc.httpTLS,
		})
		if err == nil {
			_ = svc.Close()
			t.Fatalf("%s: Open(cfg) unexpectedly succeeded", tc.name)
		}
		if _, statErr := os.Stat(dataDir); !errors.Is(statErr, os.ErrNotExist) {
			t.Fatalf("%s: Open(cfg) created DataDir %s before validating peer HTTP TLS (statErr=%v)", tc.name, dataDir, statErr)
		}
	}
}

func TestPhase3SeparateCASingleEKUHTTPSMTLSClusterCapabilities(t *testing.T) {
	pkiDir := t.TempDir()
	// Three completely distinct CAs + single-EKU HTTP certificates:
	// - httpServerCA signs a ServerAuth-ONLY HTTP server cert
	// - httpClientCA signs a ClientAuth-ONLY HTTP peer client cert
	// - raftCA signs a separate Raft mTLS cert
	httpServerCA, httpServerCert, httpServerKey := generateCustomPKI(
		t, pkiDir, "http-server", "hecatos-http-server-ca", []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	)
	httpClientCA, httpPeerClientCert, httpPeerClientKey := generateCustomPKI(
		t, pkiDir, "http-client", "hecatos-http-client-ca", []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
	)
	raftCA, raftCert, raftKey := generateCustomPKI(
		t, pkiDir, "raft-mtls", "hecatos-raft-ca", []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth, x509.ExtKeyUsageClientAuth},
	)

	reservePort := func() int {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		port := ln.Addr().(*net.TCPAddr).Port
		_ = ln.Close()
		return port
	}

	httpListeners := make([]net.Listener, 3)
	raftPorts := make([]int, 3)
	peers := make([]Peer, 3)
	for i := 0; i < 3; i++ {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		httpListeners[i] = ln
		raftPorts[i] = reservePort()
		peers[i] = Peer{
			ID:          fmt.Sprintf("sep-ca-%d", i+1),
			RaftAddress: fmt.Sprintf("127.0.0.1:%d", raftPorts[i]),
			HTTPURL:     "https://" + ln.Addr().String(),
		}
	}
	defer func() {
		for _, ln := range httpListeners {
			if ln != nil {
				_ = ln.Close()
			}
		}
	}()

	httpTLS := &HTTPTLSConfig{
		CertFile:           httpServerCert,
		KeyFile:            httpServerKey,
		ClientCAFile:       httpClientCA,
		PeerCAFile:         httpServerCA,
		PeerClientCertFile: httpPeerClientCert,
		PeerClientKeyFile:  httpPeerClientKey,
	}
	serverTLSCfg, err := BuildHTTPServerTLSConfig(httpTLS)
	if err != nil {
		t.Fatalf("BuildHTTPServerTLSConfig failed: %v", err)
	}

	svcs := make([]*Service, 3)
	httpSrvs := make([]*http.Server, 3)
	for i := 0; i < 3; i++ {
		mode := "join"
		if i == 0 {
			mode = "bootstrap"
		}
		svc, openErr := Open(Config{
			ClusterID:          "c-separate-ca-eku",
			ReplicaID:          peers[i].ID,
			DataDir:            t.TempDir(),
			RaftAddress:        peers[i].RaftAddress,
			Peers:              peers,
			BearerToken:        "sep-ca-secret",
			StartupMode:        mode,
			HeartbeatTimeout:   1000 * time.Millisecond,
			ElectionTimeout:    1000 * time.Millisecond,
			LeaderLeaseTimeout: 500 * time.Millisecond,
			RaftTLS: &RaftTLSConfig{
				CertFile:   raftCert,
				KeyFile:    raftKey,
				CAFile:     raftCA,
				ServerName: "127.0.0.1",
			},
			HTTPTLS: httpTLS,
		})
		if openErr != nil {
			t.Fatalf("Open node %d failed: %v", i, openErr)
		}
		svcs[i] = svc
		defer svc.Close()

		srv := &http.Server{Handler: svc.Handler()}
		httpSrvs[i] = srv
		tlsLn := tls.NewListener(httpListeners[i], serverTLSCfg.Clone())
		httpListeners[i] = nil // owned by tlsLn/srv now
		go func(s *http.Server, l net.Listener) { _ = s.Serve(l) }(srv, tlsLn)
		defer srv.Close()
	}

	requiredCaps := []string{
		ContextCompactionCapability,
		CredentialsRegistryCapability,
		McpCtrlCompactionCapability,
	}
	hasAllCaps := func(caps []string) bool {
		set := make(map[string]bool, len(caps))
		for _, c := range caps {
			set[c] = true
		}
		for _, req := range requiredCaps {
			if !set[req] {
				return false
			}
		}
		return true
	}

	// Wait for leader election AND full effectiveClusterCapabilities convergence across all 3 HTTPS/mTLS peers.
	var leader *Service
	var lastCaps []string
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		for _, svc := range svcs {
			v, lerr := svc.Leadership(context.Background())
			if lerr == nil && v.Ready {
				leader = svc
				lastCaps = v.Capabilities
				if hasAllCaps(v.Capabilities) {
					break
				}
			}
		}
		if leader != nil && hasAllCaps(lastCaps) {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if leader == nil {
		t.Fatal("3-node separate-CA HTTPS/mTLS cluster failed to elect a leader")
	}
	if !hasAllCaps(lastCaps) {
		t.Fatalf("effectiveClusterCapabilities did not converge to full capabilities over separate-CA single-EKU mTLS: got %v, want %v", lastCaps, requiredCaps)
	}

	// Falsifiability check: old single-CA / server-cert-reuse config MUST fail against these HTTPS servers!
	badServerCertKP, err := tls.LoadX509KeyPair(httpServerCert, httpServerKey)
	if err != nil {
		t.Fatal(err)
	}
	httpServerCAPool, err := loadCertPool(httpServerCA)
	if err != nil {
		t.Fatal(err)
	}
	wrongClientCertHTTP := &http.Client{
		Timeout: 2 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig: &tls.Config{
				MinVersion:   tls.VersionTLS12,
				RootCAs:      httpServerCAPool,
				Certificates: []tls.Certificate{badServerCertKP}, // ServerAuth-only & wrong CA for ClientCAFile!
			},
		},
	}
	req, _ := http.NewRequest(http.MethodGet, peers[0].HTTPURL+"/v1/replica/status", nil)
	req.Header.Set("Authorization", "Bearer sep-ca-secret")
	if resp, derr := wrongClientCertHTTP.Do(req); derr == nil {
		_ = resp.Body.Close()
		t.Fatalf("expected ServerAuth-only cert from wrong CA to be rejected by mTLS server, got status %d", resp.StatusCode)
	}
}

func TestValidateHTTPTransportSecurity(t *testing.T) {
	// 1. isLoopbackHost coverage
	for _, host := range []string{"localhost", "LOCALHOST", "127.0.0.1", "127.0.0.2", "::1", "[::1]"} {
		if !isLoopbackHost(host) {
			t.Fatalf("isLoopbackHost(%q) = false, want true", host)
		}
	}
	for _, host := range []string{"", "0.0.0.0", "::", "10.0.0.1", "brain-1.internal"} {
		if isLoopbackHost(host) {
			t.Fatalf("isLoopbackHost(%q) = true, want false", host)
		}
	}

	// 2. Loopback HTTPAddress and loopback http:// peers are allowed without TLS.
	for _, tc := range []struct {
		name string
		cfg  Config
	}{
		{
			name: "empty httpAddress and loopback peers",
			cfg: Config{
				Peers: []Peer{
					{ID: "p1", HTTPURL: "http://127.0.0.1:18890"},
					{ID: "p2", HTTPURL: "http://localhost:18891"},
					{ID: "p3", HTTPURL: "http://[::1]:18892"},
					{ID: "p4", HTTPURL: "http://[::1]"},
				},
			},
		},
		{
			name: "loopback listeners",
			cfg: Config{
				HTTPAddress: "[::1]:18890",
				Peers:       []Peer{{ID: "p1", HTTPURL: "http://localhost:18890"}},
			},
		},
		{
			name: "valid https non-loopback listener and peer",
			cfg: Config{
				HTTPAddress: "0.0.0.0:18890",
				HTTPTLS:     &HTTPTLSConfig{CertFile: "/tmp/cert.pem", KeyFile: "/tmp/key.pem"},
				Peers:       []Peer{{ID: "p1", HTTPURL: "https://10.0.0.2:18890"}},
			},
		},
	} {
		if err := ValidateHTTPTransportSecurity(&tc.cfg); err != nil {
			t.Fatalf("%s: unexpected error: %v", tc.name, err)
		}
	}

	// 3. Non-loopback HTTPAddress rejected even when only PeerCAFile/ClientCAFile/CertFile-only is set.
	for _, tc := range []struct {
		name string
		cfg  Config
	}{
		{
			name: "non-loopback httpAddress without httpTls",
			cfg:  Config{HTTPAddress: "0.0.0.0:18890"},
		},
		{
			name: "wildcard port-only httpAddress without httpTls",
			cfg:  Config{HTTPAddress: ":18890"},
		},
		{
			name: "non-loopback httpAddress with only PeerCAFile (must not blanket-skip on Enabled)",
			cfg: Config{
				HTTPAddress: "10.0.0.1:18890",
				HTTPTLS:     &HTTPTLSConfig{PeerCAFile: "/tmp/ca.pem"},
			},
		},
		{
			name: "non-loopback httpAddress missing KeyFile",
			cfg: Config{
				HTTPAddress: "10.0.0.1:18890",
				HTTPTLS:     &HTTPTLSConfig{CertFile: "/tmp/cert.pem"},
			},
		},
	} {
		if err := ValidateHTTPTransportSecurity(&tc.cfg); err == nil {
			t.Fatalf("%s: expected fail-closed error, got nil", tc.name)
		}
	}

	// 4. Non-loopback http:// peer URL rejected independently even when server TLS is enabled.
	for _, tc := range []struct {
		name string
		cfg  Config
	}{
		{
			name: "non-loopback IP peer http:// with server TLS enabled",
			cfg: Config{
				HTTPAddress: "0.0.0.0:18890",
				HTTPTLS:     &HTTPTLSConfig{CertFile: "/tmp/cert.pem", KeyFile: "/tmp/key.pem"},
				Peers:       []Peer{{ID: "p2", HTTPURL: "http://10.0.0.2:18890"}},
			},
		},
		{
			name: "non-loopback hostname peer http://",
			cfg: Config{
				HTTPAddress: "127.0.0.1:18890",
				Peers:       []Peer{{ID: "p2", HTTPURL: "http://brain-2.internal:18890"}},
			},
		},
		{
			name: "non-http scheme peer URL",
			cfg: Config{
				HTTPAddress: "127.0.0.1:18890",
				Peers:       []Peer{{ID: "p2", HTTPURL: "ftp://127.0.0.1:18890"}},
			},
		},
		{
			name: "malformed peer URL",
			cfg: Config{
				HTTPAddress: "127.0.0.1:18890",
				Peers:       []Peer{{ID: "p2", HTTPURL: "http:///missing-host"}},
			},
		},
	} {
		if err := ValidateHTTPTransportSecurity(&tc.cfg); err == nil {
			t.Fatalf("%s: expected peer URL validation error, got nil", tc.name)
		}
	}

	// 5. Explicit allowInsecureHttp=true opts out while keeping HTTPTLSConfig.Enabled() false.
	insecureTLS := &HTTPTLSConfig{AllowInsecureHTTP: true}
	if insecureTLS.Enabled() {
		t.Fatal("HTTPTLSConfig.Enabled() must be false when only AllowInsecureHTTP is true")
	}
	if err := ValidateHTTPTransportSecurity(&Config{
		HTTPAddress: "0.0.0.0:18890",
		HTTPTLS:     insecureTLS,
		Peers:       []Peer{{ID: "p2", HTTPURL: "http://10.0.0.2:18890"}},
	}); err != nil {
		t.Fatalf("allowInsecureHttp=true should allow non-loopback HTTP: %v", err)
	}

	// 6. Open(cfg) fails fast BEFORE creating DataDir on HTTP transport security violation.
	dataDir := filepath.Join(t.TempDir(), "http-tls-failfast")
	svc, err := Open(Config{
		ClusterID:       "c-http-failfast",
		ReplicaID:       "r1",
		DataDir:         dataDir,
		RaftAddress:     "127.0.0.1:0",
		HTTPAddress:     "0.0.0.0:18890",
		Peers:           []Peer{{ID: "r1", RaftAddress: "127.0.0.1:0", HTTPURL: "http://127.0.0.1:18890"}},
		BearerToken:     "secret",
		StartupMode:     "bootstrap",
		AllowSingleNode: true,
	})
	if err == nil {
		_ = svc.Close()
		t.Fatal("Open(cfg) unexpectedly succeeded with non-loopback httpAddress and no httpTls")
	}
	if _, statErr := os.Stat(dataDir); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("Open(cfg) created DataDir %s despite HTTP transport security failure (statErr=%v)", dataDir, statErr)
	}
}

func TestBootstrapInviteExpiriesReplicationAndSnapshot(t *testing.T) {
	// 1. Empty BootstrapInviteExpiries preserves exact JSON shape via omitempty.
	emptyView := NodesRegistryView{
		NodesVersion:     1,
		Nodes:            []ReplicatedNode{},
		BootstrapInvites: []string{"inv-legacy"},
		NodesMigrated:    true,
	}
	rawEmpty, err := json.Marshal(emptyView)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rawEmpty), "bootstrapInviteExpiries") {
		t.Fatalf("expected empty bootstrapInviteExpiries to be omitted from JSON, got %s", rawEmpty)
	}

	// 2. FSM import, replace, set_invites sanitize keys/timestamps and deep-copy inputs.
	f, tok, logIdx := setupTestFSMWithHost(t, "c-inv-exp")
	impMap := map[string]int64{
		"inv-1":   1700000100000,
		"stale":   1700000200000,
		"inv-bad": 0,
	}
	logIdx++
	imp := applyTestCmd(t, f, logIdx, 1, command{
		Type:       "import_nodes_if_empty",
		OwnerToken: tok,
		NodesImport: &NodesImportRequest{
			Nodes:                   []ReplicatedNode{{Name: "n1", URL: "https://n1:18789", Token: "t1"}},
			BootstrapInvites:        []string{"inv-1", "inv-bad"},
			BootstrapInviteExpiries: impMap,
		},
	})
	if imp.Err != nil {
		t.Fatalf("import failed: %v", imp.Err)
	}
	// Mutate caller map after Apply to verify deep copy.
	impMap["inv-1"] = 999
	wantImp := map[string]int64{"inv-1": 1700000100000}
	if !reflect.DeepEqual(imp.NodesRegistry.BootstrapInviteExpiries, wantImp) {
		t.Fatalf("import BootstrapInviteExpiries = %v, want %v", imp.NodesRegistry.BootstrapInviteExpiries, wantImp)
	}

	// Snapshot BEFORE mutating state via replace, then Persist AFTER mutation to prove
	// shallowStateLocked() deep-copied BootstrapInviteExpiries under RLock.
	snap, err := f.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	logIdx++
	rep := applyTestCmd(t, f, logIdx, 1, command{
		Type:       "replace_nodes_registry",
		OwnerToken: tok,
		NodesReplace: &ReplaceNodesRegistryRequest{
			ExpectedNodesVersion:    1,
			Nodes:                   []ReplicatedNode{{Name: "n1", URL: "https://n1:18789", Token: "t1", Approval: true}},
			BootstrapInvites:        []string{"inv-2", "inv-3"},
			BootstrapInviteExpiries: map[string]int64{"inv-2": 1800000000000, "inv-1": 1700000100000, "inv-3": -5},
		},
	})
	if rep.Err != nil {
		t.Fatalf("replace failed: %v", rep.Err)
	}
	wantRep := map[string]int64{"inv-2": 1800000000000}
	if !reflect.DeepEqual(rep.NodesRegistry.BootstrapInviteExpiries, wantRep) {
		t.Fatalf("replace BootstrapInviteExpiries = %v, want %v", rep.NodesRegistry.BootstrapInviteExpiries, wantRep)
	}

	// Persist the earlier snapshot and verify it retained pre-replace expiries (no map aliasing).
	sink := &memSnapshotSink{id: "inv-exp-snap"}
	if err := snap.Persist(sink); err != nil {
		t.Fatal(err)
	}
	restoredPre := NewFSM("c-inv-exp")
	if err := restoredPre.Restore(io.NopCloser(bytes.NewReader(sink.buf.Bytes()))); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(restoredPre.nodesRegistryViewLocked().BootstrapInviteExpiries, wantImp) {
		t.Fatalf("persisted snapshot saw post-snapshot mutation: got %v, want %v",
			restoredPre.nodesRegistryViewLocked().BootstrapInviteExpiries, wantImp)
	}

	// set_invites removing inv-2 prunes its expiry and drops the map to nil.
	logIdx++
	si := applyTestCmd(t, f, logIdx, 1, command{
		Type:             "set_invites",
		OwnerToken:       tok,
		BootstrapInvites: []string{"inv-3"},
	})
	if si.Err != nil {
		t.Fatalf("set_invites failed: %v", si.Err)
	}
	if si.NodesRegistry.BootstrapInviteExpiries != nil {
		t.Fatalf("expected pruned BootstrapInviteExpiries to be nil, got %v", si.NodesRegistry.BootstrapInviteExpiries)
	}

	// Snapshot + Restore after replace with expiries preserves them.
	logIdx++
	rep2 := applyTestCmd(t, f, logIdx, 1, command{
		Type:       "replace_nodes_registry",
		OwnerToken: tok,
		NodesReplace: &ReplaceNodesRegistryRequest{
			ExpectedNodesVersion:    si.NodesRegistry.NodesVersion,
			Nodes:                   []ReplicatedNode{{Name: "n1", URL: "https://n1:18789", Token: "t1"}},
			BootstrapInvites:        []string{"inv-live"},
			BootstrapInviteExpiries: map[string]int64{"inv-live": 1900000000000},
		},
	})
	if rep2.Err != nil {
		t.Fatalf("replace2 failed: %v", rep2.Err)
	}
	snap2, err := f.Snapshot()
	if err != nil {
		t.Fatal(err)
	}
	sink2 := &memSnapshotSink{id: "inv-exp-snap-2"}
	if err := snap2.Persist(sink2); err != nil {
		t.Fatal(err)
	}
	restoredPost := NewFSM("c-inv-exp")
	if err := restoredPost.Restore(io.NopCloser(bytes.NewReader(sink2.buf.Bytes()))); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(restoredPost.nodesRegistryViewLocked().BootstrapInviteExpiries, map[string]int64{"inv-live": 1900000000000}) {
		t.Fatalf("restored post-snapshot BootstrapInviteExpiries mismatch: %+v", restoredPost.nodesRegistryViewLocked())
	}

	// 3. HTTP /v1/nodes-registry/{import,replace}, GET /v1/nodes-registry, and /v1/applied snapshot round-trip.
	svc, act := openSingleNodeActivated(t)
	srv := httptest.NewServer(svc.Handler())
	defer srv.Close()

	doHTTP := func(method, path string, body any) NodesRegistryView {
		t.Helper()
		var rdr io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rdr = bytes.NewReader(b)
		}
		req, _ := http.NewRequest(method, srv.URL+path, rdr)
		req.Header.Set("Authorization", "Bearer "+svc.cfg.BearerToken)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("%s %s: %v", method, path, err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			raw, _ := io.ReadAll(resp.Body)
			t.Fatalf("%s %s status=%d body=%s", method, path, resp.StatusCode, raw)
		}
		var out NodesRegistryView
		if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}

	impHTTP := doHTTP(http.MethodPost, "/v1/nodes-registry/import", map[string]any{
		"nodes":                   []ReplicatedNode{{Name: "http-n1", URL: "https://http-n1:18789", Token: "tok-1"}},
		"bootstrapInvites":        []string{"http-inv-1"},
		"bootstrapInviteExpiries": map[string]int64{"http-inv-1": 1750000000000, "extra": 123},
		"ownerToken":              act.OwnerToken,
	})
	if !reflect.DeepEqual(impHTTP.BootstrapInviteExpiries, map[string]int64{"http-inv-1": 1750000000000}) {
		t.Fatalf("HTTP import BootstrapInviteExpiries = %v", impHTTP.BootstrapInviteExpiries)
	}

	repHTTP := doHTTP(http.MethodPost, "/v1/nodes-registry/replace", map[string]any{
		"expectedNodesVersion":    impHTTP.NodesVersion,
		"nodes":                   []ReplicatedNode{{Name: "http-n1", URL: "https://http-n1:18789", Token: "tok-1"}},
		"bootstrapInvites":        []string{"http-inv-2"},
		"bootstrapInviteExpiries": map[string]int64{"http-inv-2": 1850000000000},
		"ownerToken":              act.OwnerToken,
	})
	if !reflect.DeepEqual(repHTTP.BootstrapInviteExpiries, map[string]int64{"http-inv-2": 1850000000000}) {
		t.Fatalf("HTTP replace BootstrapInviteExpiries = %v", repHTTP.BootstrapInviteExpiries)
	}

	getHTTP := doHTTP(http.MethodGet, "/v1/nodes-registry", nil)
	if !reflect.DeepEqual(getHTTP.BootstrapInviteExpiries, map[string]int64{"http-inv-2": 1850000000000}) {
		t.Fatalf("HTTP GET BootstrapInviteExpiries = %v", getHTTP.BootstrapInviteExpiries)
	}

	streamCtx, cancelStream := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancelStream()
	streamReq, _ := http.NewRequestWithContext(streamCtx, http.MethodGet, srv.URL+"/v1/applied?after=0", nil)
	streamReq.Header.Set("Authorization", "Bearer "+svc.cfg.BearerToken)
	streamResp, err := http.DefaultClient.Do(streamReq)
	if err != nil {
		t.Fatalf("GET /v1/applied: %v", err)
	}
	defer streamResp.Body.Close()
	var snapEvent AppliedEvent
	if err := json.NewDecoder(streamResp.Body).Decode(&snapEvent); err != nil {
		t.Fatalf("decode applied snapshot: %v", err)
	}
	cancelStream()
	if snapEvent.NodesRegistry == nil || !reflect.DeepEqual(snapEvent.NodesRegistry.BootstrapInviteExpiries, map[string]int64{"http-inv-2": 1850000000000}) {
		t.Fatalf("/v1/applied snapshot NodesRegistry.BootstrapInviteExpiries = %+v", snapEvent.NodesRegistry)
	}
}
