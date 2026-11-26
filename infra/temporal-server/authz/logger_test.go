package authz

import (
	"sync"

	"go.temporal.io/server/common/log"
	"go.temporal.io/server/common/log/tag"
)

// warnCounter records the Warn calls and their tags; every other level goes to the wrapped no-op logger.
type warnCounter struct {
	log.Logger
	mu    sync.Mutex
	warns int
	last  map[string]any
}

func (w *warnCounter) Warn(_ string, tags ...tag.Tag) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.warns++
	w.last = map[string]any{}
	for _, t := range tags {
		if z, ok := t.(tag.ZapTag); ok {
			w.last[z.Key()] = z.Value()
		}
	}
}
