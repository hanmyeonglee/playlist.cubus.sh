package db

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand/v2"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type brokerDBConfig struct {
	Database string `json:"database"`
	Username string `json:"username"`
	Password string `json:"password"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	URL      string `json:"url"`
}

// ResolveDatabaseURL prefers DB_BROKER_URL (production under cubus.sh) and falls back to DATABASE_URL.
func ResolveDatabaseURL(ctx context.Context) (string, error) {
	brokerURL := strings.TrimSpace(os.Getenv("DB_BROKER_URL"))
	if brokerURL == "" {
		dsn := strings.TrimSpace(os.Getenv("DATABASE_URL"))
		if dsn == "" {
			return "", errors.New("set DB_BROKER_URL or DATABASE_URL")
		}
		return dsn, nil
	}

	client := &http.Client{Timeout: 10 * time.Second}
	var lastErr error
	for attempt := range 5 {
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, brokerURL, strings.NewReader("{}"))
		if err != nil {
			return "", err
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := client.Do(req)
		if err == nil {
			var cfg brokerDBConfig
			decErr := json.NewDecoder(resp.Body).Decode(&cfg)
			resp.Body.Close()
			if resp.StatusCode == http.StatusOK && decErr == nil && cfg.URL != "" {
				return cfg.URL, nil
			}
			if resp.StatusCode == http.StatusBadRequest ||
				resp.StatusCode == http.StatusForbidden ||
				resp.StatusCode == http.StatusConflict {
				return "", fmt.Errorf("db-broker rejected request: status %d", resp.StatusCode)
			}
			delay := time.Duration(500<<attempt) * time.Millisecond
			if ra := resp.Header.Get("Retry-After"); ra != "" {
				if secs, pErr := strconv.Atoi(ra); pErr == nil && secs > 0 {
					delay = time.Duration(secs) * time.Second
				}
			}
			lastErr = fmt.Errorf("db-broker status %d", resp.StatusCode)
			if attempt < 4 {
				jitter := time.Duration(rand.IntN(250)) * time.Millisecond
				select {
				case <-ctx.Done():
					return "", ctx.Err()
				case <-time.After(delay + jitter):
				}
			}
			continue
		}
		lastErr = err
		if attempt < 4 {
			delay := time.Duration(500<<attempt)*time.Millisecond + time.Duration(rand.IntN(250))*time.Millisecond
			select {
			case <-ctx.Done():
				return "", ctx.Err()
			case <-time.After(delay):
			}
		}
	}
	return "", lastErr
}

type Track struct {
	ID                 string          `json:"id"`
	Position           int             `json:"position"`
	YouTubeID          string          `json:"youtube_id"`
	Title              string          `json:"title"`
	Artist             string          `json:"artist"`
	DurationSec        int             `json:"duration_sec"`
	ThumbnailURL       string          `json:"thumbnail_url"`
	BPM                float64         `json:"bpm"`
	Palette            json.RawMessage `json:"palette"`
	BackdropURL        string          `json:"backdrop_url"`
	BackdropStyle      string          `json:"backdrop_style"`
	BackdropSource     string          `json:"backdrop_source,omitempty"`
	BackdropCandidates json.RawMessage `json:"backdrop_candidates,omitempty"`
	VisualizerMode     string          `json:"visualizer_mode"`
	LyricsType         string          `json:"lyrics_type"`
	LyricsLRC          string          `json:"lyrics_lrc,omitempty"`
	LyricsPlain        string          `json:"lyrics_plain,omitempty"`
	LyricsOffsetMS     int             `json:"lyrics_offset_ms"`
	LyricsSyncStatus   string          `json:"lyrics_sync_status"`
	SubjectGrid        json.RawMessage `json:"subject_grid,omitempty"`
	Layout             json.RawMessage `json:"layout"`
	Analysis           json.RawMessage `json:"analysis,omitempty"`
	Status             string          `json:"status"`
	ErrorMessage       string          `json:"error_message,omitempty"`
	CreatedAt          time.Time       `json:"created_at"`
	UpdatedAt          time.Time       `json:"updated_at"`
}

type TrackPatch struct {
	Title          *string         `json:"title,omitempty"`
	Artist         *string         `json:"artist,omitempty"`
	VisualizerMode *string         `json:"visualizer_mode,omitempty"`
	LyricsType     *string         `json:"lyrics_type,omitempty"`
	LyricsLRC      *string         `json:"lyrics_lrc,omitempty"`
	LyricsPlain    *string         `json:"lyrics_plain,omitempty"`
	LyricsOffsetMS *int            `json:"lyrics_offset_ms,omitempty"`
	LyricsSyncStat *string         `json:"lyrics_sync_status,omitempty"`
	Layout         json.RawMessage `json:"layout,omitempty"`
}

type Store struct {
	pool *pgxpool.Pool
}

func Open(ctx context.Context, dsn string) (*Store, error) {
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		return nil, fmt.Errorf("parse db url: %w", err)
	}
	cfg.MaxConns = 10
	cfg.MinConns = 1
	cfg.MaxConnIdleTime = 5 * time.Minute

	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("open db pool: %w", err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("ping db: %w", err)
	}
	s := &Store{pool: pool}
	if err := s.migrate(ctx); err != nil {
		pool.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() {
	if s != nil && s.pool != nil {
		s.pool.Close()
	}
}

func (s *Store) Ping(ctx context.Context) error {
	return s.pool.Ping(ctx)
}

func (s *Store) migrate(ctx context.Context) error {
	const ddl = `
CREATE TABLE IF NOT EXISTS tracks (
	id TEXT PRIMARY KEY,
	position INT NOT NULL DEFAULT 0,
	youtube_id TEXT UNIQUE NOT NULL,
	title TEXT NOT NULL DEFAULT '',
	artist TEXT NOT NULL DEFAULT '',
	duration_sec INT NOT NULL DEFAULT 0,
	thumbnail_url TEXT NOT NULL DEFAULT '',
	bpm REAL NOT NULL DEFAULT 120,
	palette JSONB NOT NULL DEFAULT '["#d92b4b","#f06a38","#3b1332","#ffb454"]'::jsonb,
	backdrop_url TEXT NOT NULL DEFAULT '',
	backdrop_style TEXT NOT NULL DEFAULT 'photo',
	backdrop_source TEXT NOT NULL DEFAULT '',
	backdrop_candidates JSONB NOT NULL DEFAULT '[]'::jsonb,
	visualizer_mode TEXT NOT NULL DEFAULT 'orb',
	lyrics_type TEXT NOT NULL DEFAULT 'none' CHECK (lyrics_type IN ('synced','plain','none')),
	lyrics_lrc TEXT NOT NULL DEFAULT '',
	lyrics_plain TEXT NOT NULL DEFAULT '',
	lyrics_offset_ms INT NOT NULL DEFAULT 0,
	lyrics_sync_status TEXT NOT NULL DEFAULT 'aligned',
	subject_grid JSONB NOT NULL DEFAULT '[]'::jsonb,
	layout JSONB NOT NULL DEFAULT '{}'::jsonb,
	analysis_json JSONB NOT NULL DEFAULT '{}'::jsonb,
	status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','analyzing','ready','failed')),
	error_message TEXT NOT NULL DEFAULT '',
	created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS app_settings (
	key TEXT PRIMARY KEY,
	value JSONB NOT NULL,
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`
	if _, err := s.pool.Exec(ctx, ddl); err != nil {
		return fmt.Errorf("migrate schema: %w", err)
	}
	return nil
}

// SeedIfEmpty populates the 3 initial curated tracks from mock-tracks.json on a fresh database.
func (s *Store) SeedIfEmpty(ctx context.Context, publicDir string) error {
	var count int
	if err := s.pool.QueryRow(ctx, `SELECT COUNT(*) FROM tracks`).Scan(&count); err != nil {
		return err
	}
	if count > 0 {
		return nil
	}

	seedPath := filepath.Join(publicDir, "mock-tracks.json")
	raw, err := os.ReadFile(seedPath)
	if err != nil {
		return nil // Optional seed file
	}
	var payload struct {
		Tracks []Track `json:"tracks"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		return fmt.Errorf("parse seed mock-tracks.json: %w", err)
	}

	for i, t := range payload.Tracks {
		id := t.ID
		if id == "" {
			id = uuid.NewString()
		}
		backdropURL := t.BackdropURL
		if strings.HasPrefix(backdropURL, "./backdrops/") {
			backdropURL = "/backdrops/" + strings.TrimPrefix(backdropURL, "./backdrops/")
		}
		if len(t.Palette) == 0 {
			t.Palette = json.RawMessage(`["#d92b4b","#f06a38","#3b1332","#ffb454"]`)
		}
		if len(t.Layout) == 0 {
			t.Layout = json.RawMessage(`{}`)
		}
		if len(t.SubjectGrid) == 0 {
			t.SubjectGrid = json.RawMessage(`[]`)
		}
		if len(t.Analysis) == 0 {
			t.Analysis = json.RawMessage(`{}`)
		}
		if t.VisualizerMode == "" {
			t.VisualizerMode = "orb"
		}
		if t.LyricsType == "" {
			t.LyricsType = "none"
		}
		if t.LyricsSyncStatus == "" {
			t.LyricsSyncStatus = "aligned"
		}
		if t.BackdropStyle == "" {
			t.BackdropStyle = "photo"
		}
		_, err := s.pool.Exec(ctx, `
			INSERT INTO tracks (
				id, position, youtube_id, title, artist, duration_sec, thumbnail_url, bpm,
				palette, backdrop_url, backdrop_style, backdrop_source, visualizer_mode,
				lyrics_type, lyrics_lrc, lyrics_plain, lyrics_offset_ms, lyrics_sync_status,
				subject_grid, layout, analysis_json, status
			) VALUES (
				$1,$2,$3,$4,$5,$6,$7,$8,
				$9,$10,$11,$12,$13,
				$14,$15,$16,$17,$18,
				$19,$20,$21,'ready'
			) ON CONFLICT (youtube_id) DO NOTHING
		`,
			id, i, t.YouTubeID, t.Title, t.Artist, t.DurationSec, t.ThumbnailURL, t.BPM,
			[]byte(t.Palette), backdropURL, t.BackdropStyle, t.BackdropSource, t.VisualizerMode,
			t.LyricsType, t.LyricsLRC, t.LyricsPlain, t.LyricsOffsetMS, t.LyricsSyncStatus,
			[]byte(t.SubjectGrid), []byte(t.Layout), []byte(t.Analysis),
		)
		if err != nil {
			return fmt.Errorf("seed track %s: %w", t.YouTubeID, err)
		}
	}
	return nil
}

func (s *Store) ListReadyTracks(ctx context.Context) ([]Track, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, position, youtube_id, title, artist, duration_sec, thumbnail_url, bpm,
		       palette, backdrop_url, backdrop_style, backdrop_source, visualizer_mode,
		       lyrics_type, lyrics_offset_ms, lyrics_sync_status, layout, status, created_at, updated_at
		FROM tracks
		WHERE status = 'ready'
		ORDER BY position ASC, created_at ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Track, 0)
	for rows.Next() {
		var t Track
		if err := rows.Scan(
			&t.ID, &t.Position, &t.YouTubeID, &t.Title, &t.Artist, &t.DurationSec, &t.ThumbnailURL, &t.BPM,
			&t.Palette, &t.BackdropURL, &t.BackdropStyle, &t.BackdropSource, &t.VisualizerMode,
			&t.LyricsType, &t.LyricsOffsetMS, &t.LyricsSyncStatus, &t.Layout, &t.Status, &t.CreatedAt, &t.UpdatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (s *Store) ListAllTracks(ctx context.Context) ([]Track, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, position, youtube_id, title, artist, duration_sec, thumbnail_url, bpm,
		       palette, backdrop_url, backdrop_style, backdrop_source, backdrop_candidates, visualizer_mode,
		       lyrics_type, lyrics_lrc, lyrics_plain, lyrics_offset_ms, lyrics_sync_status,
		       layout, status, error_message, created_at, updated_at
		FROM tracks
		ORDER BY position ASC, created_at ASC
	`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Track, 0)
	for rows.Next() {
		var t Track
		if err := rows.Scan(
			&t.ID, &t.Position, &t.YouTubeID, &t.Title, &t.Artist, &t.DurationSec, &t.ThumbnailURL, &t.BPM,
			&t.Palette, &t.BackdropURL, &t.BackdropStyle, &t.BackdropSource, &t.BackdropCandidates, &t.VisualizerMode,
			&t.LyricsType, &t.LyricsLRC, &t.LyricsPlain, &t.LyricsOffsetMS, &t.LyricsSyncStatus,
			&t.Layout, &t.Status, &t.ErrorMessage, &t.CreatedAt, &t.UpdatedAt,
		); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

func (s *Store) GetTrack(ctx context.Context, id string, readyOnly bool) (*Track, error) {
	q := `
		SELECT id, position, youtube_id, title, artist, duration_sec, thumbnail_url, bpm,
		       palette, backdrop_url, backdrop_style, backdrop_source, backdrop_candidates, visualizer_mode,
		       lyrics_type, lyrics_lrc, lyrics_plain, lyrics_offset_ms, lyrics_sync_status,
		       subject_grid, layout, analysis_json, status, error_message, created_at, updated_at
		FROM tracks
		WHERE id = $1
	`
	if readyOnly {
		q += ` AND status = 'ready'`
	}
	var t Track
	err := s.pool.QueryRow(ctx, q, id).Scan(
		&t.ID, &t.Position, &t.YouTubeID, &t.Title, &t.Artist, &t.DurationSec, &t.ThumbnailURL, &t.BPM,
		&t.Palette, &t.BackdropURL, &t.BackdropStyle, &t.BackdropSource, &t.BackdropCandidates, &t.VisualizerMode,
		&t.LyricsType, &t.LyricsLRC, &t.LyricsPlain, &t.LyricsOffsetMS, &t.LyricsSyncStatus,
		&t.SubjectGrid, &t.Layout, &t.Analysis, &t.Status, &t.ErrorMessage, &t.CreatedAt, &t.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &t, nil
}

func (s *Store) CreatePendingTrack(ctx context.Context, youtubeID string) (*Track, error) {
	var maxPos int
	_ = s.pool.QueryRow(ctx, `SELECT COALESCE(MAX(position), -1) FROM tracks`).Scan(&maxPos)

	id := "trk_" + strings.ReplaceAll(uuid.NewString(), "-", "")[:12]
	thumb := fmt.Sprintf("https://i.ytimg.com/vi/%s/hqdefault.jpg", youtubeID)

	var t Track
	err := s.pool.QueryRow(ctx, `
		INSERT INTO tracks (id, position, youtube_id, title, artist, thumbnail_url, status)
		VALUES ($1, $2, $3, $4, 'Analyzing...', $5, 'pending')
		RETURNING id, position, youtube_id, title, artist, duration_sec, thumbnail_url, bpm,
		          palette, backdrop_url, backdrop_style, visualizer_mode, lyrics_type,
		          lyrics_offset_ms, lyrics_sync_status, layout, status, error_message, created_at, updated_at
	`, id, maxPos+1, youtubeID, youtubeID, thumb).Scan(
		&t.ID, &t.Position, &t.YouTubeID, &t.Title, &t.Artist, &t.DurationSec, &t.ThumbnailURL, &t.BPM,
		&t.Palette, &t.BackdropURL, &t.BackdropStyle, &t.VisualizerMode, &t.LyricsType,
		&t.LyricsOffsetMS, &t.LyricsSyncStatus, &t.Layout, &t.Status, &t.ErrorMessage, &t.CreatedAt, &t.UpdatedAt,
	)
	if err != nil {
		return nil, err
	}
	return &t, nil
}

func (s *Store) SetTrackStatus(ctx context.Context, id, status, errMsg string) error {
	_, err := s.pool.Exec(ctx, `
		UPDATE tracks SET status = $2, error_message = $3, updated_at = NOW() WHERE id = $1
	`, id, status, errMsg)
	return err
}

func (s *Store) SaveTrackAnalysis(ctx context.Context, t Track) error {
	_, err := s.pool.Exec(ctx, `
		UPDATE tracks SET
			title = $2,
			artist = $3,
			duration_sec = $4,
			thumbnail_url = $5,
			bpm = $6,
			palette = $7,
			backdrop_url = $8,
			backdrop_style = $9,
			backdrop_source = $10,
			backdrop_candidates = $11,
			visualizer_mode = $12,
			lyrics_type = $13,
			lyrics_lrc = $14,
			lyrics_plain = $15,
			lyrics_offset_ms = $16,
			lyrics_sync_status = $17,
			subject_grid = $18,
			layout = $19,
			analysis_json = $20,
			status = 'ready',
			error_message = '',
			updated_at = NOW()
		WHERE id = $1
	`,
		t.ID, t.Title, t.Artist, t.DurationSec, t.ThumbnailURL, t.BPM,
		[]byte(t.Palette), t.BackdropURL, t.BackdropStyle, t.BackdropSource, []byte(t.BackdropCandidates),
		t.VisualizerMode, t.LyricsType, t.LyricsLRC, t.LyricsPlain, t.LyricsOffsetMS, t.LyricsSyncStatus,
		[]byte(t.SubjectGrid), []byte(t.Layout), []byte(t.Analysis),
	)
	return err
}

func (s *Store) PatchTrack(ctx context.Context, id string, p TrackPatch) (*Track, error) {
	cur, err := s.GetTrack(ctx, id, false)
	if err != nil || cur == nil {
		return nil, err
	}
	if p.Title != nil {
		cur.Title = strings.TrimSpace(*p.Title)
	}
	if p.Artist != nil {
		cur.Artist = strings.TrimSpace(*p.Artist)
	}
	if p.VisualizerMode != nil {
		cur.VisualizerMode = *p.VisualizerMode
	}
	if p.LyricsType != nil {
		cur.LyricsType = *p.LyricsType
	}
	if p.LyricsLRC != nil {
		cur.LyricsLRC = *p.LyricsLRC
	}
	if p.LyricsPlain != nil {
		cur.LyricsPlain = *p.LyricsPlain
	}
	if p.LyricsOffsetMS != nil {
		cur.LyricsOffsetMS = *p.LyricsOffsetMS
	}
	if p.LyricsSyncStat != nil {
		cur.LyricsSyncStatus = *p.LyricsSyncStat
	}
	if len(p.Layout) > 0 {
		cur.Layout = p.Layout
	}
	_, err = s.pool.Exec(ctx, `
		UPDATE tracks SET
			title = $2, artist = $3, visualizer_mode = $4,
			lyrics_type = $5, lyrics_lrc = $6, lyrics_plain = $7,
			lyrics_offset_ms = $8, lyrics_sync_status = $9, layout = $10,
			updated_at = NOW()
		WHERE id = $1
	`, cur.ID, cur.Title, cur.Artist, cur.VisualizerMode,
		cur.LyricsType, cur.LyricsLRC, cur.LyricsPlain,
		cur.LyricsOffsetMS, cur.LyricsSyncStatus, []byte(cur.Layout))
	if err != nil {
		return nil, err
	}
	return s.GetTrack(ctx, id, false)
}

func (s *Store) ReorderTracks(ctx context.Context, ids []string) error {
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return err
	}
	defer tx.Rollback(ctx)
	for i, id := range ids {
		if _, err := tx.Exec(ctx, `UPDATE tracks SET position = $2, updated_at = NOW() WHERE id = $1`, id, i); err != nil {
			return err
		}
	}
	return tx.Commit(ctx)
}

func (s *Store) DeleteTrack(ctx context.Context, id string) (string, error) {
	var backdropURL string
	err := s.pool.QueryRow(ctx, `DELETE FROM tracks WHERE id = $1 RETURNING backdrop_url`, id).Scan(&backdropURL)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", nil
	}
	return backdropURL, err
}

func (s *Store) GetSettings(ctx context.Context) (map[string]any, error) {
	out := map[string]any{
		"blur_radius": 6,
	}
	rows, err := s.pool.Query(ctx, `SELECT key, value FROM app_settings`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var k string
		var raw json.RawMessage
		if err := rows.Scan(&k, &raw); err != nil {
			return nil, err
		}
		var v any
		if json.Unmarshal(raw, &v) == nil {
			out[k] = v
		}
	}
	return out, rows.Err()
}

func (s *Store) PatchSettings(ctx context.Context, patch map[string]any) (map[string]any, error) {
	for k, v := range patch {
		if k != "blur_radius" {
			continue
		}
		raw, err := json.Marshal(v)
		if err != nil {
			return nil, err
		}
		_, err = s.pool.Exec(ctx, `
			INSERT INTO app_settings (key, value, updated_at) VALUES ($1, $2, NOW())
			ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()
		`, k, raw)
		if err != nil {
			return nil, err
		}
	}
	return s.GetSettings(ctx)
}
