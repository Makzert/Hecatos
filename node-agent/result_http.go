package main

import "net/http"

func journalEpoch(cfg *config) string {
	if cfg.journal == nil {
		return ""
	}
	return cfg.journal.epoch
}

func commandResponse(cfg *config, h *journalHandle, payload any) any {
	if cfg.journal == nil || h == nil {
		return payload
	}
	return cfg.journal.storedEnvelope("command", h.commandID, payload)
}

func registerResultHandlers(mux *http.ServeMux, cfg *config, auth func(http.ResponseWriter, *http.Request) bool) {
	for _, path := range []string{"/result/status", "/result/read"} {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			if !auth(w, r) {
				return
			}
			if r.Method != http.MethodPost {
				httpErr(w, 405, "method not allowed")
				return
			}
			if cfg.journal == nil {
				httpErr(w, 501, "persistent results unavailable")
				return
			}
			body, ok := parseBody(w, r)
			if !ok {
				return
			}
			if body.ResultId == nil || *body.ResultId == "" || len(*body.ResultId) > 128 {
				httpErr(w, 400, "resultId is required")
				return
			}
			var result map[string]any
			var status int
			if r.URL.Path == "/result/status" {
				result, status = cfg.journal.resultStatus(*body.ResultId)
			} else {
				section := "payload"
				if body.Section != nil {
					section = *body.Section
				}
				switch {
				case body.Grep != nil:
					result, status = cfg.journal.resultSearch(r.Context(), cfg, *body.ResultId, section, body)
				case body.IsRegex != nil || body.CaseSensitive != nil || body.ContextLines != nil || body.MatchOffset != nil:
					result, status = map[string]any{"errorCode": "invalid_read_params", "error": "isRegex, caseSensitive, contextLines, and matchOffset require grep"}, http.StatusBadRequest
				default:
					var offset, limit int64
					if body.Offset != nil {
						offset = *body.Offset
					}
					if body.Limit != nil {
						limit = *body.Limit
					}
					result, status = cfg.journal.resultRead(*body.ResultId, section, offset, limit)
				}
			}
			writeJSON(w, status, result)
		})
	}
}
