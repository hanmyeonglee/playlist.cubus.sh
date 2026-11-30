package server

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"cubus.sh/playlist/internal/analyzer"
	"cubus.sh/playlist/internal/db"
)

const (
	publicCSP = "default-src 'none'; script-src 'self' https://www.youtube.com https://s.ytimg.com; style-src 'self'; img-src 'self' https://i.ytimg.com data:; connect-src 'self'; frame-src https://www.youtube-nocookie.com https://www.youtube.com; frame-ancestors 'none'; base-uri 'none'"
	maxBody   = 256 << 10
)

var (
	safeBackdropFile = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}\.webp$`)
	safeTrackID      = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
)

type Server struct {
	store      *db.Store
	worker     *analyzer.Worker
	publicDir  string
	dataDir    string
	adminToken string
	allowCIDR  netip.Prefix
	logger     *slog.Logger
}

func New(store *db.Store, worker *analyzer.Worker, publicDir, dataDir, adminToken, allowCIDRStr string, logger *slog.Logger) (*Server, error) {
	if logger == nil {
		logger = slog.Default()
	}
	var allowPfx netip.Prefix
	if strings.TrimSpace(allowCIDRStr) != "" {
		var err error
		allowPfx, err = netip.ParsePrefix(strings.TrimSpace(allowCIDRStr))
		if err != nil {
			return nil, fmt.Errorf("parse ADMIN_ALLOW_CIDR: %w", err)
		}
	}
	return &Server{
		store:      store,
		worker:     worker,
		publicDir:  publicDir,
		dataDir:    dataDir,
		adminToken: adminToken,
		allowCIDR:  allowPfx,
		logger:     logger,
	}, nil
}

// ResolveAdminBindIP finds the local interface IP inside ADMIN_BIND_CIDR (never 0.0.0.0).
func ResolveAdminBindIP(cidr string) (string, error) {
	pfx, err := netip.ParsePrefix(strings.TrimSpace(cidr))
	if err != nil {
		return "", fmt.Errorf("parse ADMIN_BIND_CIDR: %w", err)
	}
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return "", err
	}
	for _, a := range addrs {
		var ip net.IP
		switch v := a.(type) {
		case *net.IPNet:
			ip = v.IP
		case *net.IPAddr:
			ip = v.IP
		}
		if ip == nil {
			continue
		}
		if addr, ok := netip.AddrFromSlice(ip); ok {
			addr = addr.Unmap()
			if pfx.Contains(addr) {
				return addr.String(), nil
			}
		}
	}
	return "", fmt.Errorf("no local interface IP found in %s", cidr)
}

func (s *Server) PublicHandler() http.Handler {
	mux := http.NewServeMux()
	fileServer := http.FileServer(http.Dir(s.publicDir))

	mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		if err := s.store.Ping(r.Context()); err != nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"status": "unhealthy"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})

	mux.HandleFunc("GET /api/tracks", func(w http.ResponseWriter, r *http.Request) {
		tracks, err := s.store.ListReadyTracks(r.Context())
		if err != nil {
			s.logger.Error("list ready tracks", "err", err)
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "database error"})
			return
		}
		w.Header().Set("Cache-Control", "no-cache")
		writeJSON(w, http.StatusOK, map[string]any{"tracks": tracks})
	})

	mux.HandleFunc("GET /api/tracks/{id}", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		if !safeTrackID.MatchString(id) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid track id"})
			return
		}
		track, err := s.store.GetTrack(r.Context(), id, true)
		if err != nil {
			s.logger.Error("get track", "id", id, "err", err)
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "database error"})
			return
		}
		if track == nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "track not found"})
			return
		}
		w.Header().Set("Cache-Control", "no-cache")
		writeJSON(w, http.StatusOK, track)
	})

	mux.HandleFunc("GET /backdrops/{file}", func(w http.ResponseWriter, r *http.Request) {
		file := r.PathValue("file")
		if !safeBackdropFile.MatchString(file) {
			http.NotFound(w, r)
			return
		}
		// Prefer writable /data/backdrops, fallback to seeded /app/public/backdrops
		candidate := filepath.Join(s.dataDir, "backdrops", file)
		if _, err := os.Stat(candidate); err != nil {
			candidate = filepath.Join(s.publicDir, "backdrops", file)
			if _, err2 := os.Stat(candidate); err2 != nil {
				http.NotFound(w, r)
				return
			}
		}
		w.Header().Set("Content-Type", "image/webp")
		w.Header().Set("Cache-Control", "public, max-age=86400")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		http.ServeFile(w, r, candidate)
	})

	mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", publicCSP)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Referrer-Policy", "strict-origin-when-cross-origin")
		if r.URL.Path == "/" || strings.HasSuffix(r.URL.Path, ".html") || strings.HasSuffix(r.URL.Path, ".js") || strings.HasSuffix(r.URL.Path, ".css") {
			w.Header().Set("Cache-Control", "no-cache")
		}
		fileServer.ServeHTTP(w, r)
	})

	return mux
}

func (s *Server) AdminHandler() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /admin/v1/manifest", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, http.StatusOK, map[string]any{
			"service":      "playlist",
			"version":      "1.0.0",
			"capabilities": []string{"playlist", "settings"},
			"endpoints": map[string]string{
				"tracks":   "/admin/v1/tracks",
				"settings": "/admin/v1/settings",
			},
			"settings_schema": []map[string]any{
				{
					"key":   "blur_radius",
					"label": "Backdrop Blur Radius (px)",
					"type":  "int",
					"min":   0,
					"max":   20,
					"help":  "Depth-blur radius applied outside the detected Subject when pre-baking new track backdrops (default: 6).",
				},
			},
		})
	})

	mux.HandleFunc("GET /admin/v1/tracks", func(w http.ResponseWriter, r *http.Request) {
		tracks, err := s.store.ListAllTracks(r.Context())
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "database error"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"tracks": tracks})
	})

	mux.HandleFunc("POST /admin/v1/tracks", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			URL string `json:"url"`
		}
		if err := decodeJSON(r, &req); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		ytID, err := analyzer.ExtractYouTubeID(req.URL)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		track, err := s.store.CreatePendingTrack(r.Context(), ytID)
		if err != nil {
			if strings.Contains(err.Error(), "duplicate key") || strings.Contains(err.Error(), "23505") {
				writeJSON(w, http.StatusConflict, map[string]string{"error": "track already exists in playlist"})
				return
			}
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "failed to create track"})
			return
		}
		if s.worker != nil {
			s.worker.Enqueue(track.ID)
		}
		writeJSON(w, http.StatusAccepted, track)
	})

	mux.HandleFunc("PATCH /admin/v1/tracks/{id}", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		if !safeTrackID.MatchString(id) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid track id"})
			return
		}
		var patch db.TrackPatch
		if err := decodeJSON(r, &patch); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		if patch.VisualizerMode != nil {
			switch *patch.VisualizerMode {
			case "orb", "drums", "beat", "wave", "spectrum":
			default:
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid visualizer_mode"})
				return
			}
		}
		if patch.LyricsType != nil {
			switch *patch.LyricsType {
			case "synced", "plain", "none":
			default:
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid lyrics_type"})
				return
			}
		}
		updated, err := s.store.PatchTrack(r.Context(), id, patch)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "failed to update track"})
			return
		}
		if updated == nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "track not found"})
			return
		}
		writeJSON(w, http.StatusOK, updated)
	})

	mux.HandleFunc("POST /admin/v1/tracks/reorder", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			TrackIDs []string `json:"track_ids"`
		}
		if err := decodeJSON(r, &req); err != nil || len(req.TrackIDs) == 0 {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "track_ids required"})
			return
		}
		for _, id := range req.TrackIDs {
			if !safeTrackID.MatchString(id) {
				writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid track id in list"})
				return
			}
		}
		if err := s.store.ReorderTracks(r.Context(), req.TrackIDs); err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "reorder failed"})
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
	})

	mux.HandleFunc("POST /admin/v1/tracks/{id}/reanalyze", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		if !safeTrackID.MatchString(id) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid track id"})
			return
		}
		track, err := s.store.GetTrack(r.Context(), id, false)
		if err != nil || track == nil {
			writeJSON(w, http.StatusNotFound, map[string]string{"error": "track not found"})
			return
		}
		_ = s.store.SetTrackStatus(r.Context(), id, "pending", "")
		if s.worker != nil {
			s.worker.Enqueue(id)
		}
		writeJSON(w, http.StatusAccepted, map[string]string{"status": "queued", "id": id})
	})

	mux.HandleFunc("POST /admin/v1/tracks/{id}/backdrop", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		if !safeTrackID.MatchString(id) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid track id"})
			return
		}
		var req struct {
			CandidateID string `json:"candidate_id"`
		}
		if err := decodeJSON(r, &req); err != nil || strings.TrimSpace(req.CandidateID) == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "candidate_id required"})
			return
		}
		if s.worker == nil {
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{"error": "worker unavailable"})
			return
		}
		updated, err := s.worker.ApplyBackdropCandidate(r.Context(), id, strings.TrimSpace(req.CandidateID))
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, updated)
	})

	mux.HandleFunc("DELETE /admin/v1/tracks/{id}", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		if !safeTrackID.MatchString(id) {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "invalid track id"})
			return
		}
		backdropURL, err := s.store.DeleteTrack(r.Context(), id)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "delete failed"})
			return
		}
		if strings.HasPrefix(backdropURL, "/backdrops/") {
			base := filepath.Base(backdropURL)
			if safeBackdropFile.MatchString(base) {
				_ = os.Remove(filepath.Join(s.dataDir, "backdrops", base))
			}
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "deleted", "id": id})
	})

	mux.HandleFunc("GET /admin/v1/settings", func(w http.ResponseWriter, r *http.Request) {
		settings, err := s.store.GetSettings(r.Context())
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "database error"})
			return
		}
		writeJSON(w, http.StatusOK, settings)
	})

	mux.HandleFunc("PATCH /admin/v1/settings", func(w http.ResponseWriter, r *http.Request) {
		var patch map[string]any
		if err := decodeJSON(r, &patch); err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": err.Error()})
			return
		}
		settings, err := s.store.PatchSettings(r.Context(), patch)
		if err != nil {
			writeJSON(w, http.StatusInternalServerError, map[string]string{"error": "update settings failed"})
			return
		}
		writeJSON(w, http.StatusOK, settings)
	})

	return s.adminAuthMiddleware(mux)
}

func (s *Server) adminAuthMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")

		if s.allowCIDR.IsValid() {
			host, _, err := net.SplitHostPort(r.RemoteAddr)
			if err != nil {
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "forbidden"})
				return
			}
			addr, err := netip.ParseAddr(host)
			if err != nil || !s.allowCIDR.Contains(addr.Unmap()) {
				writeJSON(w, http.StatusForbidden, map[string]string{"error": "peer not allowed"})
				return
			}
		}

		authHeader := r.Header.Get("Authorization")
		if !strings.HasPrefix(authHeader, "Bearer ") {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "missing bearer token"})
			return
		}
		got := strings.TrimPrefix(authHeader, "Bearer ")
		if s.adminToken == "" || subtle.ConstantTimeCompare([]byte(got), []byte(s.adminToken)) != 1 {
			writeJSON(w, http.StatusUnauthorized, map[string]string{"error": "invalid token"})
			return
		}

		next.ServeHTTP(w, r)
	})
}

func decodeJSON(r *http.Request, dst any) error {
	r.Body = http.MaxBytesReader(nil, r.Body, maxBody)
	dec := json.NewDecoder(r.Body)
	if err := dec.Decode(dst); err != nil {
		return errors.New("invalid JSON payload")
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}
