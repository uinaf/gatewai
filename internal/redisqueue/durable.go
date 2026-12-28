package redisqueue

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/MoeForge/moego/json"
	"github.com/MoeForge/moego/ojson"
	"github.com/google/uuid"
	coreusage "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/usage"
	log "github.com/sirupsen/logrus"
	bolt "go.etcd.io/bbolt"
)

var Durable = openQueue(os.Getenv("GATEWAI_USAGE_DB"))

func init() {
	if Durable != nil {
		coreusage.DefaultManager().BeforeDispatch = &usageQueuePlugin{synchronous: true}
	}
}

type deliveryQueue struct {
	path     string
	mu       sync.Mutex
	db       *bolt.DB
	failedAt atomic.Int64
	lost     atomic.Uint64
	dirty    atomic.Bool
}

func openQueue(path string) *deliveryQueue {
	if path == "" {
		return nil
	}
	return &deliveryQueue{path: path}
}

func (q *deliveryQueue) database() (*bolt.DB, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.db == nil {
		db, err := bolt.Open(q.path, 0600, &bolt.Options{Timeout: 100 * time.Millisecond})
		if err != nil {
			return nil, err
		}
		// Include losses recorded while the database was unavailable.
		if err := db.View(func(tx *bolt.Tx) error {
			if b := tx.Bucket(losses); b != nil {
				q.lost.Add(b.Sequence())
			}
			return nil
		}); err != nil {
			_ = db.Close()
			return nil, err
		}
		q.db = db
	}
	return q.db, nil
}

func (q *deliveryQueue) failed() {
	now := time.Now().Unix()
	if now-q.failedAt.Swap(now) > 0 {
		log.Error("usage delivery storage failure; inference remains available")
	}
}

var pending = []byte("pending")
var losses = []byte("losses")

// A failed read or acknowledgement leaves the event replayable. Only a failed
// publish loses a record. Readers must see it even while Bolt is committing.
func (q *deliveryQueue) recordLoss() {
	q.lost.Add(1)
	q.dirty.Store(true)
	q.failed()
}

func (q *deliveryQueue) flushLosses(db *bolt.DB) error {
	if !q.dirty.Load() || !q.dirty.Swap(false) {
		return nil
	}
	err := db.Update(func(tx *bolt.Tx) error {
		b, err := tx.CreateBucketIfNotExists(losses)
		if err != nil {
			return err
		}
		// Sample inside the single-writer transaction so concurrent flushes
		// cannot overwrite a newer total with an older one.
		return b.SetSequence(q.lost.Load())
	})
	if err != nil {
		q.dirty.Store(true)
	}
	return err
}

func (q *deliveryQueue) publish(detail requestDetail, tokens coreusage.TokenBreakdown, provider, model, effort, tier, key string) {
	defer func() {
		if recover() != nil {
			q.failed()
		}
	}()
	db, err := q.database()
	if err != nil {
		q.recordLoss()
		return
	}
	stored := false
	defer func() {
		if !stored {
			q.recordLoss()
		}
		_ = q.flushLosses(db)
	}()
	sum := sha256.Sum256([]byte(key))
	clean := func(text string) string {
		if key != "" && strings.Contains(text, key) {
			return "[redacted]"
		}
		return text
	}
	id, err := uuid.NewV7()
	if err != nil {
		return
	}
	payload, err := json.Marshal(map[string]any{
		"request_id": id.String(), "client_hash": hex.EncodeToString(sum[:]),
		"timestamp": detail.Timestamp, "model": clean(model), "provider": clean(provider),
		"auth_index": clean(detail.AuthIndex), "user_agent": clean(detail.UserAgent),
		"reasoning_effort": clean(effort), "service_tier": clean(tier),
		"stream": detail.Stream, "failed": detail.Failed, "token_breakdown": tokens,
		"fail": map[string]any{"status_code": detail.Fail.StatusCode, "body": clean(detail.Fail.Code)},
	})
	if err != nil || len(payload) > 16384 {
		return
	}
	err = db.Update(func(tx *bolt.Tx) error {
		b, err := tx.CreateBucketIfNotExists(pending)
		if err != nil {
			return err
		}
		if b.Sequence() >= 100000 {
			return errors.New("usage backlog full")
		}
		if _, err = b.NextSequence(); err != nil {
			return err
		}
		return b.Put(id[:], payload)
	})
	stored = err == nil
}

type QueueStatus struct {
	Depth    uint64     `json:"depth"`
	OldestAt *time.Time `json:"oldest_at"`
	Lost     uint64     `json:"lost"`
	Blocked  bool       `json:"blocked"`
}

type Batch struct {
	Records      []json.RawMessage `json:"records"`
	StorageError bool              `json:"storage_error"`
	Queue        *QueueStatus      `json:"queue,omitempty"`
}

func (q *deliveryQueue) Read(count int) Batch {
	batch := Batch{Records: []json.RawMessage{}}
	db, err := q.database()
	if err == nil {
		if q.flushLosses(db) != nil {
			q.failed()
		}
		err = db.View(func(tx *bolt.Tx) error {
			batch.Queue = &QueueStatus{Lost: q.lost.Load()}
			b := tx.Bucket(pending)
			if b == nil {
				return nil
			}
			batch.Queue.Depth = b.Sequence()
			c := b.Cursor()
			for k, v := c.First(); k != nil && len(batch.Records) < min(count, 500); k, v = c.Next() {
				id, err := uuid.FromBytes(k)
				if len(batch.Records) == 0 && id.Version() == 7 {
					oldest := time.Unix(id.Time().UnixTime()).UTC()
					batch.Queue.OldestAt = &oldest
				}
				if err != nil || ojson.GetBytesNoCopy(v, "request_id").String() != id.String() {
					batch.Records = batch.Records[:0]
					batch.Queue.Blocked = true
					return nil
				}
				batch.Records = append(batch.Records, append(json.RawMessage(nil), v...))
			}
			return nil
		})
	}
	if err != nil {
		q.failed()
	}
	batch.StorageError = time.Now().Unix()-q.failedAt.Load() < 900 || (batch.Queue != nil && batch.Queue.Blocked)
	return batch
}

func (q *deliveryQueue) Ack(ids []uuid.UUID) error {
	db, err := q.database()
	if err == nil {
		err = db.Update(func(tx *bolt.Tx) error {
			b := tx.Bucket(pending)
			if b == nil {
				return nil
			}
			n := b.Sequence()
			for _, id := range ids {
				if b.Get(id[:]) == nil {
					continue
				}
				if err := b.Delete(id[:]); err != nil {
					return err
				}
				n--
			}
			return b.SetSequence(n)
		})
	}
	if err != nil {
		q.failed()
	}
	return err
}
