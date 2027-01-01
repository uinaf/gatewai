package handlers_test

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/MoeForge/moego/ojson"
	"github.com/gin-gonic/gin"
	"github.com/gorilla/websocket"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/api/handlers"
	"github.com/router-for-me/CLIProxyAPI/v8/sdk/api/handlers/openai"
	coreauth "github.com/router-for-me/CLIProxyAPI/v8/sdk/cliproxy/auth"
	sdkconfig "github.com/router-for-me/CLIProxyAPI/v8/sdk/config"
)

func TestUinafClientProvidersRejectWebsocketWithErrorEvent(t *testing.T) {
	gin.SetMode(gin.TestMode)
	handlers.UseUinafClientProvidersForTest(t)

	h := openai.NewOpenAIResponsesAPIHandler(handlers.NewBaseAPIHandlers(&sdkconfig.SDKConfig{}, coreauth.NewManager(nil, nil, nil)))
	router := gin.New()
	router.GET("/v1/responses", func(c *gin.Context) { c.Set("userApiKey", "restricted-key") }, h.ResponsesWebsocket)
	server := httptest.NewServer(router)
	defer server.Close()

	conn, _, err := websocket.DefaultDialer.Dial("ws"+strings.TrimPrefix(server.URL, "http")+"/v1/responses", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer func() { _ = conn.Close() }()

	if err := conn.WriteMessage(websocket.TextMessage, []byte(`{"type":"response.create","model":"uinaf-claude-model","input":[]}`)); err != nil {
		t.Fatalf("write: %v", err)
	}
	_, payload, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read error event: %v", err)
	}
	event := ojson.ParseBytes(payload)
	if event.Get("type").String() != "error" || event.Get("status").Int() != http.StatusForbidden ||
		event.Get("error.code").String() != "model_not_allowed" || event.Get("error.type").String() != "permission_error" {
		t.Fatalf("event = %s", payload)
	}
	if _, extra, err := conn.ReadMessage(); err == nil {
		t.Fatalf("socket stayed open after the error event: %s", extra)
	}
}
