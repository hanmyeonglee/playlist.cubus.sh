package analyzer

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const (
	gpuWorkerModel            = "qwen2.5-1.5b"
	gpuWorkerMaxTokens        = 160
	gpuWorkerTemperature      = 0.1
	gpuWorkerTimeoutSeconds   = 60.0
	gpuWorkerPriority         = "normal"
	gpuWorkerHTTPTimeout      = 70 * time.Second
	maxGPUWorkerResponseBytes = 256 << 10 // 256 KiB
	maxMetadataFieldRunes     = 2000
	maxJSONScanCandidates     = 64
	maxBackdropQueries        = 3

	metadataSystemPrompt = "You extract clean music metadata from YouTube video info. " +
		"Remove MV, M/V, Official Video, Official Audio, Lyrics, brackets, and label names. " +
		"Preserve the artist's natural name (keep Korean/Japanese/English as appropriate, e.g. '권은비' or 'Ed Sheeran') " +
		"and the clean song title only. Also output 2 short English landscape photography/2D-art search queries " +
		"(3-4 words each) that match the song's vibe (NO text, NO album cover, NO microphones). " +
		`Output ONLY valid JSON: {"title":"...","artist":"...","backdrop_queries":["...","..."]}`
)

var promptFieldReplacer = strings.NewReplacer(
	"\x00", "",
	"<|im_start|>", "",
	"<|im_end|>", "",
	"<|endoftext|>", "",
	"\r", " ",
	"\n", " ",
)

var outputTextReplacer = strings.NewReplacer(
	"\x00", "",
	"\r", " ",
	"\n", " ",
)

var backdropQueryReplacer = strings.NewReplacer(
	"\x00", "",
	"\r", " ",
	"\n", " ",
	"|", " ",
)

type gpuChatRequest struct {
	Model          string  `json:"model"`
	System         string  `json:"system"`
	User           string  `json:"user"`
	MaxTokens      int     `json:"max_tokens"`
	Temperature    float64 `json:"temperature"`
	TimeoutSeconds float64 `json:"timeout_seconds"`
	Priority       string  `json:"priority"`
}

type gpuChatResponse struct {
	Model   string `json:"model"`
	Content string `json:"content"`
}

type gpuErrorEnvelope struct {
	Error struct {
		Message string `json:"message"`
		Type    string `json:"type"`
		Code    string `json:"code"`
	} `json:"error"`
}

type gpuWorkerClient struct {
	endpoint         string
	redactedEndpoint string
	httpClient       *http.Client
	timeoutSeconds   float64
}

func newGPUWorkerClient(rawURL string, logger *slog.Logger) *gpuWorkerClient {
	raw := strings.TrimSpace(rawURL)
	if raw == "" {
		return nil
	}
	u, err := url.Parse(raw)
	if err != nil {
		if logger != nil {
			logger.Warn("ignoring invalid GPU_WORKER_URL; falling back to heuristic metadata extraction", "err", err)
		}
		return nil
	}
	if (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" {
		if logger != nil {
			logger.Warn("ignoring invalid GPU_WORKER_URL; falling back to heuristic metadata extraction", "url", u.Redacted())
		}
		return nil
	}

	cleanPath := strings.TrimRight(u.Path, "/")
	if !strings.HasSuffix(cleanPath, "/v1/chat") {
		cleanPath += "/v1/chat"
	}
	u.Path = cleanPath
	u.RawPath = ""
	u.RawQuery = ""
	u.Fragment = ""

	return &gpuWorkerClient{
		endpoint:         u.String(),
		redactedEndpoint: u.Redacted(),
		httpClient: &http.Client{
			Timeout: gpuWorkerHTTPTimeout,
			CheckRedirect: func(*http.Request, []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
		timeoutSeconds: gpuWorkerTimeoutSeconds,
	}
}

func buildMetadataUserPrompt(m ytMetadata) string {
	return fmt.Sprintf(
		"YouTube Title: %s\nChannel: %s\nUploader: %s\nMetadata Track: %s\nMetadata Artist: %s\nReturn JSON only.",
		sanitizePromptField(m.Title, maxMetadataFieldRunes),
		sanitizePromptField(m.Channel, maxMetadataFieldRunes),
		sanitizePromptField(m.Uploader, maxMetadataFieldRunes),
		sanitizePromptField(m.Track, maxMetadataFieldRunes),
		sanitizePromptField(m.Artist, maxMetadataFieldRunes),
	)
}

func sanitizePromptField(s string, maxRunes int) string {
	clean := promptFieldReplacer.Replace(strings.ToValidUTF8(s, ""))
	return truncateRunes(clean, maxRunes)
}

func sanitizeOutputText(s string) string {
	return strings.TrimSpace(outputTextReplacer.Replace(strings.ToValidUTF8(s, "")))
}

func sanitizeBackdropQuery(s string) string {
	return strings.TrimSpace(backdropQueryReplacer.Replace(strings.ToValidUTF8(s, "")))
}

func truncateRunes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	n := 0
	for i := range s {
		if n == maxRunes {
			return s[:i]
		}
		n++
	}
	return s
}

func (c *gpuWorkerClient) extractMetadata(ctx context.Context, m ytMetadata) (llmMetaResult, error) {
	reqPayload := gpuChatRequest{
		Model:          gpuWorkerModel,
		System:         metadataSystemPrompt,
		User:           buildMetadataUserPrompt(m),
		MaxTokens:      gpuWorkerMaxTokens,
		Temperature:    gpuWorkerTemperature,
		TimeoutSeconds: c.timeoutSeconds,
		Priority:       gpuWorkerPriority,
	}
	bodyBytes, err := json.Marshal(reqPayload)
	if err != nil {
		return llmMetaResult{}, fmt.Errorf("marshal gpu-worker chat request: %w", err)
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, bytes.NewReader(bodyBytes))
	if err != nil {
		return llmMetaResult{}, fmt.Errorf("build gpu-worker request: %w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "playlist.cubus.sh/1.0")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return llmMetaResult{}, fmt.Errorf("gpu-worker request failed: %w", err)
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, maxGPUWorkerResponseBytes+1))
	if err != nil {
		return llmMetaResult{}, fmt.Errorf("read gpu-worker response: %w", err)
	}
	if len(respBytes) > maxGPUWorkerResponseBytes {
		return llmMetaResult{}, fmt.Errorf("gpu-worker response exceeded %d bytes", maxGPUWorkerResponseBytes)
	}

	if resp.StatusCode != http.StatusOK {
		var errEnv gpuErrorEnvelope
		if json.Unmarshal(respBytes, &errEnv) == nil && (errEnv.Error.Code != "" || errEnv.Error.Message != "") {
			code := strings.TrimSpace(truncateRunes(errEnv.Error.Code, 64))
			msg := strings.TrimSpace(truncateRunes(errEnv.Error.Message, 200))
			return llmMetaResult{}, fmt.Errorf("gpu-worker HTTP %d (%s): %s", resp.StatusCode, code, msg)
		}
		return llmMetaResult{}, fmt.Errorf("gpu-worker HTTP %d: %s", resp.StatusCode, strings.TrimSpace(truncateRunes(string(respBytes), 200)))
	}

	var chatResp gpuChatResponse
	if err := json.Unmarshal(respBytes, &chatResp); err != nil {
		return llmMetaResult{}, fmt.Errorf("decode gpu-worker response: %w", err)
	}

	res, ok := parseLLMMetadataContent(chatResp.Content)
	if !ok {
		return llmMetaResult{}, fmt.Errorf("unparseable LLM metadata output: %s", strings.TrimSpace(truncateRunes(chatResp.Content, 300)))
	}
	return res, nil
}

// parseLLMMetadataContent extracts the first valid JSON object containing a non-empty string "title"
// from potentially noisy LLM output (markdown fences, preamble/postscript text, braces inside strings).
func parseLLMMetadataContent(text string) (llmMetaResult, bool) {
	attempts := 0
	for offset := 0; offset < len(text) && attempts < maxJSONScanCandidates; {
		rel := strings.IndexByte(text[offset:], '{')
		if rel < 0 {
			break
		}
		pos := offset + rel
		attempts++

		dec := json.NewDecoder(strings.NewReader(text[pos:]))
		var raw map[string]json.RawMessage
		if err := dec.Decode(&raw); err == nil && raw != nil {
			if res, ok := normalizeLLMMetaMap(raw); ok {
				return res, true
			}
		}
		offset = pos + 1
	}
	return llmMetaResult{}, false
}

func normalizeLLMMetaMap(raw map[string]json.RawMessage) (llmMetaResult, bool) {
	titleRaw, exists := raw["title"]
	if !exists {
		return llmMetaResult{}, false
	}
	var title string
	if err := json.Unmarshal(titleRaw, &title); err != nil {
		return llmMetaResult{}, false
	}
	title = sanitizeOutputText(title)
	if title == "" {
		return llmMetaResult{}, false
	}

	var artist string
	if artistRaw, ok := raw["artist"]; ok {
		var a string
		if json.Unmarshal(artistRaw, &a) == nil {
			artist = sanitizeOutputText(a)
		}
	}

	var queries []string
	if queriesRaw, ok := raw["backdrop_queries"]; ok {
		var items []json.RawMessage
		if json.Unmarshal(queriesRaw, &items) == nil {
			for _, item := range items {
				var q string
				if json.Unmarshal(item, &q) != nil {
					continue
				}
				q = sanitizeBackdropQuery(q)
				if q == "" {
					continue
				}
				queries = append(queries, q)
				if len(queries) == maxBackdropQueries {
					break
				}
			}
		}
	}

	return llmMetaResult{
		Title:           title,
		Artist:          artist,
		BackdropQueries: queries,
	}, true
}
