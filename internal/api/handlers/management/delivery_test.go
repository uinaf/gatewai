package management

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/redisqueue"
	usage "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/usage"
)

func TestUsageDelivery(t *testing.T) {
	const marker = "synthetic-must-never-persist"
	stage := os.Getenv("GATEWAI_DELIVERY_TEST")
	if stage == "" {
		dir := t.TempDir()
		path := filepath.Join(dir, "usage.db")
		for _, step := range []string{"publish", "recover", "unavailable"} {
			cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestUsageDelivery$")
			target := path
			if step == "unavailable" {
				target = filepath.Join(dir, "absent", "usage.db")
			}
			cmd.Env = append(os.Environ(), "GATEWAI_USAGE_DB="+target, "GATEWAI_DELIVERY_TEST="+step)
			if output, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("%s: %v: %s", step, err, output)
			}
			data, err := os.ReadFile(path)
			if err != nil || bytes.Contains(data, []byte(marker)) {
				t.Fatal("missing database or leaked client key")
			}
		}
		return
	}
	redisqueue.SetEnabled(true)
	redisqueue.SetUsageStatisticsEnabled(true)
	publish := func() {
		usage.PublishRecord(t.Context(), usage.Record{APIKey: marker, Source: marker, Provider: "example", Model: "test", Fail: usage.Failure{Body: marker}, ResponseHeaders: http.Header{"Authorization": {marker}}})
	}
	if stage == "publish" {
		publish()
		publish()
		usage.PublishRecord(t.Context(), usage.Record{APIKey: marker, Provider: "example", Model: "test", Failed: true, Fail: usage.Failure{StateOnly: true}})
		return
	}
	if stage == "unavailable" {
		publish()
		if !redisqueue.Durable.Read(1).StorageError {
			t.Fatal("failure invisible")
		}
		return
	}
	h := &Handler{}
	request := func(ids []string, version string) *httptest.ResponseRecorder {
		w := httptest.NewRecorder()
		c, _ := gin.CreateTestContext(w)
		body, _ := json.Marshal(ids)
		c.Request = httptest.NewRequest(http.MethodGet, "/usage-queue?count=500", bytes.NewReader(body))
		c.Request.Header.Set("X-Gatewai-Delivery", version)
		if ids == nil {
			h.GetUsageQueue(c)
		} else {
			h.AckUsageQueue(c)
		}
		return w
	}
	if request(nil, "").Code != 409 {
		t.Fatal("legacy reader consumed queue")
	}
	read := func() []string {
		var batch struct {
			Records []struct {
				ID   string `json:"request_id"`
				Hash string `json:"client_hash"`
			} `json:"records"`
		}
		if err := json.Unmarshal(request(nil, "1").Body.Bytes(), &batch); err != nil {
			t.Fatal(err)
		}
		var ids []string
		for _, r := range batch.Records {
			if len(r.Hash) != 64 {
				t.Fatal("missing fingerprint")
			}
			ids = append(ids, r.ID)
		}
		return ids
	}
	first := read()
	if len(first) != 2 || first[0] == first[1] || len(read()) != 2 {
		t.Fatal("read lost or merged records")
	}
	if request([]string{first[0], "bad"}, "").Code != 400 || len(read()) != 2 {
		t.Fatal("partial malformed ack")
	}
	if request(first, "").Code != 200 || len(read()) != 0 {
		t.Fatal("ack failed")
	}
	publish()
	if request(first, "").Code != 200 || len(read()) != 1 {
		t.Fatal("old ack removed new event")
	}
}
