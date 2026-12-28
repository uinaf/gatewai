package management

import (
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/MoeForge/moego/json"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/redisqueue"
)

type usageQueueRecord []byte

func (r usageQueueRecord) MarshalJSON() ([]byte, error) {
	if json.Valid(r) {
		return append([]byte(nil), r...), nil
	}
	return json.Marshal(string(r))
}

// GetUsageQueue pops queued usage records from the usage queue.
func (h *Handler) GetUsageQueue(c *gin.Context) {
	if h == nil {
		c.JSON(http.StatusInternalServerError, gin.H{"error": "handler unavailable"})
		return
	}

	count, errCount := parseUsageQueueCount(c.Query("count"))
	if errCount != nil {
		c.JSON(http.StatusBadRequest, gin.H{"error": errCount.Error()})
		return
	}

	if redisqueue.Durable != nil {
		if c.GetHeader("X-Gatewai-Delivery") != "1" {
			c.AbortWithStatus(http.StatusConflict)
			return
		}
		c.Header("Cache-Control", "no-store")
		batch := redisqueue.Durable.Read(count)
		body, err := json.Marshal(batch)
		// Marshal validates raw records. Keep malformed bytes out of the response.
		if err != nil && batch.Queue != nil {
			batch.Queue.Blocked = true
			batch.StorageError = true
			batch.Records = batch.Records[:0]
			body, err = json.Marshal(batch)
		}
		if err != nil {
			c.AbortWithStatus(http.StatusInternalServerError)
			return
		}
		c.Data(http.StatusOK, "application/json; charset=utf-8", body)
		return
	}
	items := redisqueue.PopOldest(count)
	records := make([]usageQueueRecord, 0, len(items))
	for _, item := range items {
		records = append(records, usageQueueRecord(append([]byte(nil), item...)))
	}

	c.JSON(http.StatusOK, records)
}

func (h *Handler) AckUsageQueue(c *gin.Context) {
	if redisqueue.Durable == nil {
		c.AbortWithStatus(http.StatusConflict)
		return
	}
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, 32768)
	var ids []uuid.UUID
	if c.ShouldBindJSON(&ids) != nil || len(ids) == 0 || len(ids) > 500 {
		c.AbortWithStatus(http.StatusBadRequest)
		return
	}
	if redisqueue.Durable.Ack(ids) != nil {
		c.AbortWithStatus(http.StatusServiceUnavailable)
		return
	}
	c.JSON(http.StatusOK, gin.H{"acknowledged": true})
}

func parseUsageQueueCount(value string) (int, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return 1, nil
	}
	count, errCount := strconv.Atoi(value)
	if errCount != nil || count <= 0 {
		return 0, errors.New("count must be a positive integer")
	}
	return count, nil
}
