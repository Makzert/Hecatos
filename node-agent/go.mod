// Module path "node-agent" is pinned by binary self-update verification
// (node_lifecycle.go and scripts/sign-update.mjs check debug.ReadBuildInfo().Path == "node-agent").
module node-agent

go 1.27.4

require (
	golang.org/x/sys v0.47.0
	golang.org/x/text v0.38.0
	modernc.org/sqlite v1.56.0
)

require (
	github.com/dustin/go-humanize v1.0.1 // indirect
	github.com/google/uuid v1.6.0 // indirect
	github.com/mattn/go-isatty v0.0.24 // indirect
	github.com/ncruces/go-strftime v1.0.0 // indirect
	github.com/remyoudompheng/bigfft v0.0.0-20230129092748-24d4a6f8daec // indirect
	modernc.org/libc v1.74.4 // indirect
	modernc.org/mathutil v1.7.1 // indirect
	modernc.org/memory v1.11.0 // indirect
)
