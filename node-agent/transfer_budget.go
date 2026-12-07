package main

import "sync/atomic"

func reserveTransferMetadata(lease *atomic.Int64, n int64) bool {
	return defaultRuntimeState.transferMeta.ReserveLease(lease, n)
}

func adjustTransferMetadata(lease *atomic.Int64, delta int64) bool {
	return defaultRuntimeState.transferMeta.AdjustLease(lease, delta)
}

func releaseTransferMetadata(lease *atomic.Int64) {
	defaultRuntimeState.transferMeta.ReleaseLease(lease)
}
