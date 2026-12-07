package main

import (
	"bytes"
	"fmt"
	"math/rand"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"unicode/utf8"
)

func assertTextRingSuffix(t *testing.T, ring *ringBuf, original string) {
	t.Helper()
	first, err := ring.textPage(0)
	if err != nil || first.end != int64(len(original)) || first.start < 0 || first.gap != (first.start > 0) {
		t.Fatalf("invalid page for %q: %+v (%v)", original, first, err)
	}
	var retained strings.Builder
	cursor := first.start
	for cursor < first.end {
		page, err := ring.textPage(cursor)
		if err != nil || page.start != cursor || len(page.data) == 0 || !utf8.ValidString(page.data) {
			t.Fatalf("invalid continuation at %d: %+v (%v)", cursor, page, err)
		}
		retained.WriteString(page.data)
		cursor += int64(len(page.data))
	}
	if got, want := retained.String(), original[first.start:]; got != want {
		t.Fatalf("retained text is not a contiguous suffix: got %q, want %q", got, want)
	}
	for _, limit := range []int{0, 1, 3, 7, 32, 4096} {
		if got, want := ring.Tail(limit), textTail([]byte(retained.String()), limit); got != want {
			t.Fatalf("tail(%d) = %q, want %q", limit, got, want)
		}
	}
	if first.start < first.end {
		_, size := utf8.DecodeRuneInString(original[first.start:])
		if size > 1 {
			if _, err := ring.textPage(first.start + 1); err == nil {
				t.Fatal("accepted a cursor inside a retained UTF-8 character")
			}
		}
	}
}

func TestBgTextRingMatchesUTF8SuffixAcrossWrapAndSharedBudget(t *testing.T) {
	for _, capacity := range []int{0, 1, 4, 19, 63, 4096} {
		for _, limit := range []int64{0, 5, 64, 8192} {
			t.Run(fmt.Sprintf("capacity=%d/budget=%d", capacity, limit), func(t *testing.T) {
				var budget atomic.Int64
				var rings [2]*ringBuf
				var full [2]string
				for i := range rings {
					rings[i], _ = newBgTextRing(capacity, "utf8")
					rings[i].budget, rings[i].budgetMax = &budget, limit
				}
				rng := rand.New(rand.NewSource(139))
				pieces := []string{"a", "中文", "😀", "é", "末尾", strings.Repeat("x", 31)}
				for step := 0; step < 120; step++ {
					i := step % 2
					piece := pieces[rng.Intn(len(pieces))]
					full[i] += piece
					input := []byte(piece)
					for len(input) > 0 {
						n := min(len(input), 1+rng.Intn(7))
						rings[i].Write(input[:n])
						input = input[n:]
					}
					if budget.Load() > limit {
						t.Fatal("shared storage exceeded its byte budget", budget.Load())
					}
					for j, ring := range rings {
						assertTextRingSuffix(t, ring, full[j])
						if limit >= int64(2*capacity) {
							start := max(0, len(full[j])-capacity)
							for start < len(full[j]) && !utf8.RuneStart(full[j][start]) {
								start++
							}
							if got, want := ring.Tail(capacity), full[j][start:]; got != want {
								t.Fatalf("retained %q instead of the longest UTF-8 suffix %q", got, want)
							}
						}
					}
				}
				for _, ring := range rings {
					ring.Reset()
					ring.Reset()
				}
				if budget.Load() != 0 {
					t.Fatal("reset did not return shared storage", budget.Load())
				}
				rings[0].Write([]byte("新"))
				assertTextRingSuffix(t, rings[0], full[0]+"新")
				rings[0].Reset()
			})
		}
	}
}

func TestBgTextRingPagesAcrossWrappedStorage(t *testing.T) {
	ring, _ := newBgTextRing(4096, "utf8")
	full := strings.Repeat("中文😀x", 900)
	for at := 0; at < len(full); at += 11 {
		ring.Write([]byte(full[at:min(len(full), at+11)]))
	}
	ring.closeText()
	assertTextRingSuffix(t, ring, full)
}

func TestBgTextRingSmallWritesHaveBoundedAllocation(t *testing.T) {
	ring, _ := newBgTextRing(512<<10, "utf8")
	ring.Write(bytes.Repeat([]byte("x"), 512<<10))
	chunk := bytes.Repeat([]byte("x"), 4096)
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	for i := 0; i < 64; i++ {
		ring.Write(chunk)
	}
	runtime.ReadMemStats(&after)
	// Decoder allocations are included. Reallocating a 512KiB tail on every
	// small pipe read exceeds this generous bound by more than four times.
	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 8<<20 {
		t.Fatalf("256KiB of small writes allocated %d bytes", allocated)
	}
}

func BenchmarkBgTextRingWarmWrites(b *testing.B) {
	for _, size := range []int{128, 4096, 32768} {
		b.Run(fmt.Sprint(size), func(b *testing.B) {
			ring, _ := newBgTextRing(512<<10, "utf8")
			ring.Write(bytes.Repeat([]byte("x"), 512<<10))
			chunk := bytes.Repeat([]byte("x"), size)
			b.SetBytes(int64(size))
			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				ring.Write(chunk)
			}
		})
	}
}
