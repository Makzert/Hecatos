package brainservice

import (
	"context"
	"sort"
	"strings"
)

const (
	CredentialsRegistryCapability = "credentials-registry-v1"
	maxCredentialProviders        = 256
	maxCredentialProviderID       = 128
	maxCredentialKeyID            = 128
	maxCredentialNonceB64         = 64
	maxCredentialCipherB64        = 64 * 1024
)

// EncryptedCredentialRecord stores an opaque client-encrypted (AES-256-GCM) LLM credential.
// brain-service never sees plaintext API keys or OAuth tokens and never generates randomness in FSM.Apply.
type EncryptedCredentialRecord struct {
	ProviderID    string `json:"providerId"`
	KeyID         string `json:"keyId,omitempty"`
	RecordVersion uint64 `json:"recordVersion"`
	NonceB64      string `json:"nonceB64"`
	CipherB64     string `json:"cipherB64"`
	UpdatedAt     int64  `json:"updatedAt,omitempty"`
}

// CredentialsRegistryView is the sorted snapshot of replicated encrypted credentials.
type CredentialsRegistryView struct {
	Index               uint64                      `json:"index,omitempty"`
	CredentialsVersion  uint64                      `json:"credentialsVersion"`
	Credentials         []EncryptedCredentialRecord `json:"credentials"`
	CredentialsMigrated bool                        `json:"credentialsMigrated"`
}

type CredentialsImportRequest struct {
	Credentials []EncryptedCredentialRecord `json:"credentials,omitempty"`
}

type CredentialUpsertRequest struct {
	ExpectedRecordVersion uint64                    `json:"expectedRecordVersion"`
	Record                EncryptedCredentialRecord `json:"record"`
}

type CredentialDeleteRequest struct {
	ProviderID            string `json:"providerId"`
	ExpectedRecordVersion uint64 `json:"expectedRecordVersion"`
}

func cloneCredentialsRegistryView(v *CredentialsRegistryView) *CredentialsRegistryView {
	if v == nil {
		return nil
	}
	out := &CredentialsRegistryView{
		Index:               v.Index,
		CredentialsVersion:  v.CredentialsVersion,
		Credentials:         make([]EncryptedCredentialRecord, len(v.Credentials)),
		CredentialsMigrated: v.CredentialsMigrated,
	}
	copy(out.Credentials, v.Credentials)
	return out
}

func credentialsRegistryViewFromState(d *state) CredentialsRegistryView {
	creds := make([]EncryptedCredentialRecord, 0, len(d.Credentials))
	for _, c := range d.Credentials {
		creds = append(creds, c)
	}
	sort.Slice(creds, func(i, j int) bool {
		return creds[i].ProviderID < creds[j].ProviderID
	})
	return CredentialsRegistryView{
		Index:               d.Index,
		CredentialsVersion:  d.CredentialsVersion,
		Credentials:         creds,
		CredentialsMigrated: d.CredentialsMigrated,
	}
}

func (f *FSM) credentialsRegistryViewLocked() CredentialsRegistryView {
	return credentialsRegistryViewFromState(&f.data)
}

func validateEncryptedCredentialRecord(r EncryptedCredentialRecord) (EncryptedCredentialRecord, error) {
	r.ProviderID = strings.TrimSpace(r.ProviderID)
	r.KeyID = strings.TrimSpace(r.KeyID)
	r.NonceB64 = strings.TrimSpace(r.NonceB64)
	r.CipherB64 = strings.TrimSpace(r.CipherB64)
	if r.ProviderID == "" || r.NonceB64 == "" || r.CipherB64 == "" {
		return r, conflict("credential providerId, nonceB64, and cipherB64 are required")
	}
	if len(r.ProviderID) > maxCredentialProviderID {
		return r, conflict("credential providerId exceeds max length (%d)", maxCredentialProviderID)
	}
	if len(r.KeyID) > maxCredentialKeyID {
		return r, conflict("credential keyId exceeds max length (%d)", maxCredentialKeyID)
	}
	if len(r.NonceB64) > maxCredentialNonceB64 {
		return r, conflict("credential nonceB64 exceeds max length (%d)", maxCredentialNonceB64)
	}
	if len(r.CipherB64) > maxCredentialCipherB64 {
		return r, conflict("credential cipherB64 exceeds max length (%d)", maxCredentialCipherB64)
	}
	return r, nil
}

func (f *FSM) applyImportCredentialsIfEmptyLocked(req *CredentialsImportRequest) (*applyResult, bool) {
	if req == nil {
		return &applyResult{Err: conflict("missing credentials import request")}, false
	}
	if f.data.CredentialsMigrated || len(f.data.Credentials) > 0 {
		view := f.credentialsRegistryViewLocked()
		return &applyResult{CredentialsRegistry: &view}, false
	}
	if len(req.Credentials) > maxCredentialProviders {
		return &applyResult{Err: conflict("credentials count exceeds maximum (%d)", maxCredentialProviders)}, false
	}
	next := make(map[string]EncryptedCredentialRecord, len(req.Credentials))
	for _, raw := range req.Credentials {
		rec, err := validateEncryptedCredentialRecord(raw)
		if err != nil {
			return &applyResult{Err: err}, false
		}
		if _, dup := next[rec.ProviderID]; dup {
			return &applyResult{Err: conflict("duplicate credential providerId %q in import request", rec.ProviderID)}, false
		}
		rec.RecordVersion = 1
		next[rec.ProviderID] = rec
	}
	f.data.Credentials = next
	f.data.CredentialsMigrated = true
	f.data.CredentialsVersion++
	view := f.credentialsRegistryViewLocked()
	return &applyResult{CredentialsRegistry: &view}, true
}

func (f *FSM) applyUpsertCredentialLocked(req *CredentialUpsertRequest) *applyResult {
	if req == nil {
		return &applyResult{Err: conflict("missing credential upsert request")}
	}
	rec, err := validateEncryptedCredentialRecord(req.Record)
	if err != nil {
		return &applyResult{Err: err}
	}
	var currentVersion uint64
	existing, exists := f.data.Credentials[rec.ProviderID]
	if exists {
		currentVersion = existing.RecordVersion
	}
	if req.ExpectedRecordVersion != currentVersion {
		return &applyResult{Err: conflict("credential %q version conflict: expected %d, current %d", rec.ProviderID, req.ExpectedRecordVersion, currentVersion)}
	}
	if !exists && len(f.data.Credentials) >= maxCredentialProviders {
		return &applyResult{Err: conflict("credentials count exceeds maximum (%d)", maxCredentialProviders)}
	}
	if f.data.Credentials == nil {
		f.data.Credentials = map[string]EncryptedCredentialRecord{}
	}
	rec.RecordVersion = currentVersion + 1
	f.data.Credentials[rec.ProviderID] = rec
	f.data.CredentialsMigrated = true
	f.data.CredentialsVersion++
	view := f.credentialsRegistryViewLocked()
	return &applyResult{CredentialsRegistry: &view}
}

func (f *FSM) applyDeleteCredentialLocked(req *CredentialDeleteRequest) *applyResult {
	if req == nil {
		return &applyResult{Err: conflict("missing credential delete request")}
	}
	providerID := strings.TrimSpace(req.ProviderID)
	if providerID == "" {
		return &applyResult{Err: conflict("credential providerId is required")}
	}
	existing, ok := f.data.Credentials[providerID]
	if !ok {
		if req.ExpectedRecordVersion != 0 {
			return &applyResult{Err: conflict("credential %q version conflict: expected %d, current 0", providerID, req.ExpectedRecordVersion)}
		}
		f.data.CredentialsMigrated = true
		view := f.credentialsRegistryViewLocked()
		return &applyResult{CredentialsRegistry: &view}
	}
	if req.ExpectedRecordVersion != existing.RecordVersion {
		return &applyResult{Err: conflict("credential %q version conflict: expected %d, current %d", providerID, req.ExpectedRecordVersion, existing.RecordVersion)}
	}
	delete(f.data.Credentials, providerID)
	f.data.CredentialsMigrated = true
	f.data.CredentialsVersion++
	view := f.credentialsRegistryViewLocked()
	return &applyResult{CredentialsRegistry: &view}
}

func (s *Service) CredentialsRegistry(ctx context.Context) (CredentialsRegistryView, error) {
	if err := s.barrier(ctx); err != nil {
		return CredentialsRegistryView{}, err
	}
	s.fsm.mu.RLock()
	defer s.fsm.mu.RUnlock()
	if err := s.checkLeaderReadLocked(); err != nil {
		return CredentialsRegistryView{}, err
	}
	return s.fsm.credentialsRegistryViewLocked(), nil
}

func (s *Service) ImportCredentialsIfEmpty(ctx context.Context, req CredentialsImportRequest, token string) (CredentialsRegistryView, error) {
	if err := s.fastBarrier(ctx); err != nil {
		return CredentialsRegistryView{}, err
	}
	if err := s.requireClusterCapability(ctx, CredentialsRegistryCapability); err != nil {
		return CredentialsRegistryView{}, err
	}
	r, err := s.applyAfterBarrier(ctx, command{Type: "import_credentials_if_empty", CredentialsImport: &req, OwnerToken: token})
	if err != nil {
		return CredentialsRegistryView{}, err
	}
	return *cloneCredentialsRegistryView(r.CredentialsRegistry), nil
}

func (s *Service) UpsertCredential(ctx context.Context, req CredentialUpsertRequest, token string) (CredentialsRegistryView, error) {
	if err := s.fastBarrier(ctx); err != nil {
		return CredentialsRegistryView{}, err
	}
	if err := s.requireClusterCapability(ctx, CredentialsRegistryCapability); err != nil {
		return CredentialsRegistryView{}, err
	}
	r, err := s.applyAfterBarrier(ctx, command{Type: "upsert_credential", CredentialUpsert: &req, OwnerToken: token})
	if err != nil {
		return CredentialsRegistryView{}, err
	}
	return *cloneCredentialsRegistryView(r.CredentialsRegistry), nil
}

func (s *Service) DeleteCredential(ctx context.Context, req CredentialDeleteRequest, token string) (CredentialsRegistryView, error) {
	if err := s.fastBarrier(ctx); err != nil {
		return CredentialsRegistryView{}, err
	}
	if err := s.requireClusterCapability(ctx, CredentialsRegistryCapability); err != nil {
		return CredentialsRegistryView{}, err
	}
	r, err := s.applyAfterBarrier(ctx, command{Type: "delete_credential", CredentialDelete: &req, OwnerToken: token})
	if err != nil {
		return CredentialsRegistryView{}, err
	}
	return *cloneCredentialsRegistryView(r.CredentialsRegistry), nil
}
