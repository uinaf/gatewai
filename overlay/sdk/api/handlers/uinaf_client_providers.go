package handlers

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strings"

	"github.com/MoeForge/moego/ojson"
	"github.com/gin-gonic/gin"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/interfaces"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/registry"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/thinking"
	"github.com/router-for-me/CLIProxyAPI/v8/internal/util"
	log "github.com/sirupsen/logrus"
	"golang.org/x/net/context"
)

// uinafClientProvidersEnv names the client inventory that limits each client key
// to its listed providers: {"clients":[{"fingerprint":"<first 16 hex of sha256(key)>","providers":["codex"]}]}.
// Unset leaves every key unrestricted.
const uinafClientProvidersEnv = "GATEWAI_CLIENT_PROVIDERS"

// uinafClientProviderPolicy maps a key fingerprint to its allowed providers. Nil
// means unrestricted; otherwise a key missing from it may use no provider.
var uinafClientProviderPolicy map[string]map[string]struct{}

var uinafFingerprintPattern = regexp.MustCompile(`^[0-9a-f]{16}$`)

func init() {
	path := strings.TrimSpace(os.Getenv(uinafClientProvidersEnv))
	if path == "" {
		log.Warnf("%s is unset: every client key may use every provider", uinafClientProvidersEnv)
		return
	}
	policy, err := loadUinafClientProviderPolicy(path)
	if err != nil {
		log.Fatalf("%s: %v", uinafClientProvidersEnv, err)
	}
	uinafClientProviderPolicy = policy
	log.Infof("client provider allowlist loaded for %d client keys", len(policy))
}

func loadUinafClientProviderPolicy(path string) (map[string]map[string]struct{}, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var inventory struct {
		Clients []struct {
			Name        string   `json:"name"`
			Fingerprint string   `json:"fingerprint"`
			Providers   []string `json:"providers"`
		} `json:"clients"`
	}
	if err := json.Unmarshal(data, &inventory); err != nil {
		return nil, fmt.Errorf("parse %s: %w", path, err)
	}
	if len(inventory.Clients) == 0 {
		return nil, errors.New("no clients")
	}
	policy := make(map[string]map[string]struct{}, len(inventory.Clients))
	for i, client := range inventory.Clients {
		label := client.Name
		if label == "" {
			label = fmt.Sprintf("clients[%d]", i)
		}
		if !uinafFingerprintPattern.MatchString(client.Fingerprint) {
			return nil, fmt.Errorf("%s: fingerprint must be 16 lowercase hex characters", label)
		}
		if _, exists := policy[client.Fingerprint]; exists {
			return nil, fmt.Errorf("%s: duplicate fingerprint", label)
		}
		providers := make(map[string]struct{}, len(client.Providers))
		for _, provider := range client.Providers {
			provider = strings.ToLower(strings.TrimSpace(provider))
			if provider == "" {
				return nil, fmt.Errorf("%s: empty provider", label)
			}
			providers[provider] = struct{}{}
		}
		if len(providers) == 0 {
			return nil, fmt.Errorf("%s: no providers", label)
		}
		policy[client.Fingerprint] = providers
	}
	return policy, nil
}

// uinafKeyProviders returns the providers the client key of c may use. It
// reports false when no inventory is loaded, so every key may use every provider.
func uinafKeyProviders(c *gin.Context) (map[string]struct{}, bool) {
	policy := uinafClientProviderPolicy
	if policy == nil {
		return nil, false
	}
	key := ""
	if c != nil {
		if value, exists := c.Get("userApiKey"); exists && value != nil {
			key = fmt.Sprint(value)
		}
	}
	sum := sha256.Sum256([]byte(key))
	return policy[hex.EncodeToString(sum[:])[:16]], true
}

func uinafContextProviders(ctx context.Context) (map[string]struct{}, bool) {
	ginCtx, _ := ctx.Value("gin").(*gin.Context)
	return uinafKeyProviders(ginCtx)
}

func uinafAnyAllowed(allowed map[string]struct{}, providers []string) bool {
	for _, provider := range providers {
		if _, ok := allowed[strings.ToLower(strings.TrimSpace(provider))]; ok {
			return true
		}
	}
	return false
}

// UinafKeyAllowsModel reports whether the client key of c may use a provider
// that serves model.
func UinafKeyAllowsModel(c *gin.Context, model string) bool {
	allowed, restricted := uinafKeyProviders(c)
	return !restricted || uinafAnyAllowed(allowed, util.GetProviderName(model))
}

// UinafFilterModels keeps the listed models the client key of c may use. Each
// model is named by its idKey field; a Gemini "models/" prefix is ignored.
func UinafFilterModels(c *gin.Context, models []map[string]any, idKey string) []map[string]any {
	if _, restricted := uinafKeyProviders(c); !restricted {
		return models
	}
	kept := make([]map[string]any, 0, len(models))
	for _, model := range models {
		id, _ := model[idKey].(string)
		if UinafKeyAllowsModel(c, strings.TrimPrefix(id, "models/")) {
			kept = append(kept, model)
		}
	}
	return kept
}

// uinafResolveAutoModel resolves "auto" to the newest available model the
// calling client key may use. Upstream picks the newest across every provider
// before the gate runs, so a newer model of another provider would 403 "auto".
func uinafResolveAutoModel(ctx context.Context, modelName string) string {
	allowed, restricted := uinafContextProviders(ctx)
	suffix := thinking.ParseSuffix(modelName)
	if !restricted || suffix.ModelName != "auto" {
		return modelName
	}
	modelRegistry := registry.GetGlobalRegistry()
	models := modelRegistry.GetAvailableModels("")
	sort.SliceStable(models, func(i, j int) bool {
		createdI, _ := models[i]["created"].(int64)
		createdJ, _ := models[j]["created"].(int64)
		return createdI > createdJ
	})
	for _, model := range models {
		id, _ := model["id"].(string)
		if id == "" || modelRegistry.GetModelCount(id) == 0 || !uinafAnyAllowed(allowed, util.GetProviderName(id)) {
			continue
		}
		if suffix.HasSuffix {
			return fmt.Sprintf("%s(%s)", id, suffix.RawSuffix)
		}
		return id
	}
	return modelName
}

// Apply the client policy only after protocol and any image checks, so a
// provider that cannot handle the request never satisfies the allowlist.
func (h *BaseAPIHandler) uinafProtocolProviders(ctx context.Context, protocol, model string, allowImage bool, route modelRouteDecision, opts modelExecutionOptions) ([]string, string, *interfaces.ErrorMessage) {
	providers, normalized, errMsg := h.providersForExecution(uinafResolveAutoModel(ctx, model), model, allowImage, route, opts, ctx)
	if errMsg != nil {
		return nil, "", errMsg
	}
	return adjustExecutionProvidersForEntryProtocol(protocol, providers), normalized, nil
}

// Count and retry discovery use the upstream non-image pool.
func (h *BaseAPIHandler) uinafClientExecutionPool(ctx context.Context, protocol, model string, route modelRouteDecision, opts modelExecutionOptions) ([]string, string, *interfaces.ErrorMessage) {
	providers, normalized, errMsg := h.uinafProtocolProviders(ctx, protocol, model, false, route, opts)
	if errMsg != nil {
		return nil, "", errMsg
	}
	providers, errMsg = uinafAllowedProviders(ctx, normalized, providers)
	return providers, normalized, errMsg
}

func (h *BaseAPIHandler) uinafExecutionProviders(ctx context.Context, protocol, model string, allowImage bool, route modelRouteDecision, opts modelExecutionOptions) ([]string, string, *interfaces.ErrorMessage) {
	providers, normalized, errMsg := h.uinafProtocolProviders(ctx, protocol, model, allowImage, route, opts)
	if errMsg != nil {
		return nil, "", errMsg
	}
	explicitProvider := strings.TrimSpace(opts.ForcedProvider) != "" || strings.TrimSpace(route.Provider) != ""
	providers, errMsg = filterExecutionProvidersForOpenAIImage(protocol, normalized, model, providers, explicitProvider)
	if errMsg != nil {
		return nil, "", errMsg
	}
	providers, errMsg = uinafAllowedProviders(ctx, normalized, providers)
	return providers, normalized, errMsg
}

func uinafAllowedProvidersOnSuccess(ctx context.Context, model string, providers []string, errMsg *interfaces.ErrorMessage) ([]string, *interfaces.ErrorMessage) {
	if errMsg != nil {
		return providers, errMsg
	}
	return uinafAllowedProviders(ctx, model, providers)
}

// Only reject a key with 403 if at least one provider could serve the request.
func uinafAllowedProviders(ctx context.Context, model string, providers []string) ([]string, *interfaces.ErrorMessage) {
	allowed, restricted := uinafContextProviders(ctx)
	if !restricted {
		return providers, nil
	}
	if len(providers) == 0 {
		return nil, &interfaces.ErrorMessage{
			StatusCode: http.StatusBadRequest,
			Error:      fmt.Errorf("model %s has no provider for this protocol", model),
		}
	}
	kept := make([]string, 0, len(providers))
	for _, provider := range providers {
		if _, ok := allowed[strings.ToLower(strings.TrimSpace(provider))]; ok {
			kept = append(kept, provider)
		}
	}
	if len(kept) > 0 {
		return kept, nil
	}
	// The model name is client supplied, so ojson escapes it.
	body := `{"error":{"message":"","type":"permission_error","code":"model_not_allowed","param":"model"}}`
	message := fmt.Sprintf("this client key may not use %s models (model %s)", strings.Join(providers, ", "), model)
	if encoded, err := ojson.Set(body, "error.message", message); err == nil {
		body = encoded
	}
	return nil, &interfaces.ErrorMessage{StatusCode: http.StatusForbidden, Error: &uinafModelNotAllowedError{body: body}}
}

// uinafModelNotAllowedError marks the gate's own rejection. Responses
// WebSockets close silently on an upstream 403 so the client reconnects to
// another credential; no credential lifts this one, so the client is told.
type uinafModelNotAllowedError struct{ body string }

func (e *uinafModelNotAllowedError) Error() string { return e.body }

// IsUinafModelNotAllowed reports whether err is a client key provider rejection.
func IsUinafModelNotAllowed(err error) bool {
	var rejection *uinafModelNotAllowedError
	return errors.As(err, &rejection)
}

// uinafTimingProbe exists only to measure a small change.
const uinafTimingProbe = "probe"
