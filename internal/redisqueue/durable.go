package redisqueue

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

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

func (q *deliveryQueue) publish(detail requestDetail, tokens coreusage.TokenBreakdown, provider, model, effort, tier, key string) {
	defer func() {
		if recover() != nil {
			q.failed()
		}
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
		q.failed()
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
		q.failed()
		return
	}
	db, err := q.database()
	if err != nil {
		q.failed()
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
	if err != nil {
		q.failed()
	}
}

type Batch struct {
	Records      []json.RawMessage `json:"records"`
	StorageError bool              `json:"storage_error"`
}

func (q *deliveryQueue) Read(count int) Batch {
	batch := Batch{Records: []json.RawMessage{}}
	db, err := q.database()
	if err == nil {
		err = db.View(func(tx *bolt.Tx) error {
			b := tx.Bucket(pending)
			if b == nil {
				return nil
			}
			c := b.Cursor()
			for k, v := c.First(); k != nil && len(batch.Records) < min(count, 500); k, v = c.Next() {
				batch.Records = append(batch.Records, append(json.RawMessage(nil), v...))
			}
			return nil
		})
	}
	if err != nil {
		q.failed()
	}
	batch.StorageError = time.Now().Unix()-q.failedAt.Load() < 900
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
