package main

import (
	"encoding/json"
	"net/http"
)

func httpErr(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("content-type", "application/json; charset=utf-8")
	w.Header().Set("cache-control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

type reqBody struct {
	runtimeTaskID        string
	admittedSessionLease *sessionLease
	ResultId             *string            `json:"resultId,omitempty"`
	Section              *string            `json:"section,omitempty"`
	Command              *string            `json:"command"`
	Program              *string            `json:"program"`
	Args                 *[]string          `json:"args"`
	CommandId            *string            `json:"commandId"`
	CommandSessionId     *string            `json:"commandSessionId"`
	StreamId             *string            `json:"streamId"`
	CommandSeq           *int64             `json:"commandSeq"`
	Cwd                  *string            `json:"cwd"`
	Timeout              *int               `json:"timeout"`
	JobId                *string            `json:"jobId"`
	Path                 *string            `json:"path"`
	Offset               *int64             `json:"offset"`
	Limit                *int64             `json:"limit"`
	FromSeq              *int64             `json:"fromSeq"`
	ToSeq                *int64             `json:"toSeq"`
	Hash                 *bool              `json:"hash"`
	ExpectedSha256       *string            `json:"expectedSha256"`
	Content              *string            `json:"content"`
	Encoding             *string            `json:"encoding"`
	Edits                *[]editReq         `json:"edits"`
	SessionId            *string            `json:"sessionId"`
	Env                  *map[string]string `json:"env"`
	BgId                 *string            `json:"bgId"`
	Stdin                *bool              `json:"stdin,omitempty"`
	StdinData            *string            `json:"stdinData,omitempty"`
	Eof                  *bool              `json:"eof,omitempty"`
	Input                *string            `json:"input,omitempty"`
	InputSeq             *int64             `json:"inputSeq,omitempty"`
	Cursor               *map[string]int64  `json:"cursor,omitempty"`
	SourceEncoding       *string            `json:"sourceEncoding,omitempty"`
	ShellProfile         *string            `json:"shellProfile,omitempty"`
	MutationLane         *string            `json:"mutationLane,omitempty"`
	QueueWaitMs          *int               `json:"queueWaitMs,omitempty"`
	LeaseHoldMs          *int64             `json:"leaseHoldMs,omitempty"`
	Text                 *bool              `json:"text,omitempty"`
	StartLine            *int               `json:"startLine,omitempty"`
	EndLine              *int               `json:"endLine,omitempty"`
	TailLines            *int               `json:"tailLines,omitempty"`
	MaxBytes             *int               `json:"maxBytes,omitempty"`
	Grep                 *string            `json:"grep,omitempty"`
	IsRegex              *bool              `json:"isRegex,omitempty"`
	CaseSensitive        *bool              `json:"caseSensitive,omitempty"`
	ContextLines         *int               `json:"contextLines,omitempty"`
	MatchOffset          *int               `json:"matchOffset,omitempty"`
	Retention            *string            `json:"retention,omitempty"`
	OwnerId              *string            `json:"ownerId,omitempty"`
	Recursive            *bool              `json:"recursive"`
	Src                  *string            `json:"src"`
	Dst                  *string            `json:"dst"`
	UploadId             *string            `json:"uploadId"`
	DownloadId           *string            `json:"downloadId"`
	Data                 *string            `json:"data"`
	DryRun               *bool              `json:"dryRun"`
	ReconcileStatus      *string            `json:"reconcileStatus"`
	ExpectedStatus       *string            `json:"expectedStatus"`
	Reason               *string            `json:"reason"`
	TotalBytes           *int64             `json:"totalBytes"`
	Sha256               *string            `json:"sha256"`
	Signature            *string            `json:"signature,omitempty"`
	TargetVersion        *string            `json:"targetVersion,omitempty"`
	TargetBuildSeq       *int64             `json:"targetBuildSeq,omitempty"`
	Size                 *int64             `json:"size"`
	// Retained without omitempty solely for SQLite commandJournal requestHash
	// backward compatibility with existing node journal databases. Do not remove
	// without migrating journal hash calculation.
	Provider        *string         `json:"provider"`
	WorkerSessionId *string         `json:"workerSessionId"`
	WorkerTurnId    *string         `json:"workerTurnId"`
	RequestId       *string         `json:"requestId"`
	Response        *map[string]any `json:"response"`
	Prompt          *string         `json:"prompt"`
	PermissionMode  *string         `json:"permissionMode"`
	Model           *string         `json:"model"`
	Action          *string         `json:"action"`
}

type editReq struct {
	OldText string `json:"oldText"`
	NewText string `json:"newText"`
}

func parseBody(w http.ResponseWriter, r *http.Request) (reqBody, bool) {
	return parseBodyMax(w, r, maxBody)
}

func parseBodyMax(w http.ResponseWriter, r *http.Request, max int64) (reqBody, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, max)
	var b reqBody
	if err := json.NewDecoder(r.Body).Decode(&b); err != nil {
		httpErr(w, http.StatusBadRequest, "invalid JSON body: "+err.Error())
		return b, false
	}
	return b, true
}
