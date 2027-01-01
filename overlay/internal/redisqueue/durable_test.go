package redisqueue

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/usage"
	bolt "go.etcd.io/bbolt"
)

func testQueue(t *testing.T, path string) *deliveryQueue {
	t.Helper()
	q := openQueue(path)
	t.Cleanup(func() {
		if q.db != nil {
			if err := q.db.Close(); err != nil {
				t.Error(err)
			}
		}
	})
	return q
}

type commitObserver struct {
	bolt.Logger
	beforeCommit func()
}

func (o *commitObserver) Debugf(format string, args ...any) {
	if format == "Committing transaction %d" && o.beforeCommit != nil {
		o.beforeCommit()
	}
}

func TestLossVisibleDuringCommit(t *testing.T) {
	path := filepath.Join(t.TempDir(), "usage.db")
	t.Run("publish", func(t *testing.T) {
		q := testQueue(t, path)
		// Bolt logs before writing the transaction, while readers still see
		// the previous snapshot. An oversized publish writes only the loss.
		observer := &commitObserver{Logger: new(bolt.DB).Logger()}
		db, err := bolt.Open(path, 0600, &bolt.Options{Logger: observer})
		if err != nil {
			t.Fatal(err)
		}
		q.db = db
		var during *QueueStatus
		observer.beforeCommit = func() { during = q.Read(1).Queue }
		q.publish(requestDetail{}, usage.TokenBreakdown{}, "test", strings.Repeat("x", 17000), "", "", "")
		if during == nil || during.Lost != 1 {
			t.Errorf("during commit: %+v, want one loss", during)
		}
		if after := q.Read(1).Queue; after.Lost != 1 {
			t.Errorf("after commit: %+v, want one loss", after)
		}
	})
	if reopened := testQueue(t, path).Read(1).Queue; reopened.Lost != 1 {
		t.Errorf("after restart: %+v, want one loss", reopened)
	}
}

func TestSaturatedQueueSurvivesRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "usage.db")
	var first uuid.UUID
	t.Run("fill", func(t *testing.T) {
		q := testQueue(t, path)
		db, err := q.database()
		if err != nil {
			t.Fatal(err)
		}
		// Fill the production capacity in one transaction, without 100,000 fsyncs.
		if err := db.Update(func(tx *bolt.Tx) error {
			b, err := tx.CreateBucket(pending)
			if err != nil {
				return err
			}
			for i := range 100000 {
				id, err := uuid.NewV7()
				if err != nil {
					return err
				}
				if i == 0 {
					first = id
				}
				if err := b.Put(id[:], []byte(`{"request_id":"`+id.String()+`"}`)); err != nil {
					return err
				}
			}
			return b.SetSequence(100000)
		}); err != nil {
			t.Fatal(err)
		}
		for range 2 {
			q.publish(requestDetail{}, usage.TokenBreakdown{}, "test", "test", "", "", "")
		}
		if !q.Read(1).StorageError {
			t.Fatal("saturation invisible")
		}
	})
	q := testQueue(t, path)
	batch := q.Read(501)
	oldest := time.Unix(first.Time().UnixTime())
	if len(batch.Records) != 500 || batch.Queue.Depth != 100000 || batch.Queue.Lost != 2 || !batch.Queue.OldestAt.Equal(oldest) {
		t.Fatalf("after restart: %d records, %+v", len(batch.Records), batch.Queue)
	}
	if err := q.Ack([]uuid.UUID{first, first}); err != nil {
		t.Fatal(err)
	}
	if q.Read(1).Queue.Depth != 99999 {
		t.Fatal("duplicate acknowledgement changed depth")
	}
	q.publish(requestDetail{}, usage.TokenBreakdown{}, "test", "test", "", "", "")
	if status := q.Read(1).Queue; status.Depth != 100000 || status.Lost != 2 {
		t.Fatalf("refill: %+v", status)
	}
}

func TestLossFlushRetry(t *testing.T) {
	path := filepath.Join(t.TempDir(), "usage.db")
	t.Run("seed", func(t *testing.T) {
		q := testQueue(t, path)
		q.publish(requestDetail{}, usage.TokenBreakdown{}, "test", strings.Repeat("x", 17000), "", "", "")
	})
	t.Run("recover", func(t *testing.T) {
		q := testQueue(t, filepath.Join(t.TempDir(), "absent", "usage.db"))
		q.publish(requestDetail{}, usage.TokenBreakdown{}, "test", "test", "", "", "")
		db, err := bolt.Open(path, 0600, &bolt.Options{ReadOnly: true})
		if err != nil {
			t.Fatal(err)
		}
		err = q.flushLosses(db)
		if closeErr := db.Close(); closeErr != nil {
			t.Fatal(closeErr)
		}
		if err == nil {
			t.Fatal("expected read-only flush to fail")
		}
		q.path = path
		if status := q.Read(1).Queue; status == nil || status.Lost != 2 {
			t.Fatalf("after recovery: %+v, want two losses", status)
		}
	})
	if status := testQueue(t, path).Read(1).Queue; status == nil || status.Lost != 2 {
		t.Fatalf("after restart: %+v, want two losses", status)
	}
}

func TestQueueLossesAndBlockedRecord(t *testing.T) {
	path := filepath.Join(t.TempDir(), "absent", "usage.db")
	q := testQueue(t, path)
	q.publish(requestDetail{}, usage.TokenBreakdown{}, "test", "test", "", "", "")
	if batch := q.Read(1); !batch.StorageError || batch.Queue != nil {
		t.Fatal("unavailable storage reported a depth")
	}
	if err := os.Mkdir(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	q.publish(requestDetail{}, usage.TokenBreakdown{}, "test", strings.Repeat("x", 17000), "", "", "")
	q.publish(requestDetail{}, usage.TokenBreakdown{}, "test", "test", "", "", "")
	id, err := uuid.NewV7()
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{`{`, `{"request_id":"wrong"}`} {
		if err := q.db.Update(func(tx *bolt.Tx) error {
			b := tx.Bucket(pending)
			if b.Get(id[:]) == nil {
				if _, err := b.NextSequence(); err != nil {
					return err
				}
			}
			return b.Put(id[:], []byte(bad))
		}); err != nil {
			t.Fatal(err)
		}
		for range 2 {
			batch := q.Read(500)
			if !batch.Queue.Blocked || batch.Queue.Lost != 2 || len(batch.Records) != 0 || batch.Queue.Depth != 2 {
				t.Fatalf("blocked: %+v", batch.Queue)
			}
		}
	}
}
