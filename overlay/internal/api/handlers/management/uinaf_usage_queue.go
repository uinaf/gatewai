package management

import (
	"net/http"

	"github.com/MoeForge/moego/json"
	"github.com/gin-gonic/gin"
	"github.com/google/uuid"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/redisqueue"
)

// uinafServeDurableUsageQueue answers from the durable queue when it is active
// and reports whether it handled the request.
func uinafServeDurableUsageQueue(c *gin.Context, count int) bool {
	if redisqueue.Durable == nil {
		return false
	}
	if c.GetHeader("X-Gatewai-Delivery") != "1" {
		c.AbortWithStatus(http.StatusConflict)
		return true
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
		return true
	}
	c.Data(http.StatusOK, "application/json; charset=utf-8", body)
	return true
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
