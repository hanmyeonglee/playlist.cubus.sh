package analyzer

import (
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"cubus.sh/playlist/internal/db"
)

var (
	ytIDPattern       = regexp.MustCompile(`^[A-Za-z0-9_-]{11}$`)
	quotedTitleRe     = regexp.MustCompile(`^(.+?)\s*['"‘’“”「『《]([^'"‘’“”」』》]{1,120})['"‘’“”」』》]\s*(.*)$`)
	dashSepRe         = regexp.MustCompile(`\s+[-–—|]\s+`)
	trailingNoiseRe   = regexp.MustCompile(`(?i)\s*(?:[\[\(]\s*(?:official\s*(?:music\s*)?video|official\s*lyric\s*video|official\s*audio|official\s*mv|m/?v|lyrics?|audio|visualizer|hd|4k)\s*[\]\)]|\b(?:official\s*(?:music\s*)?video|official\s*mv|m/?v)\b)\s*$`)
)

// ExtractYouTubeID validates and extracts an 11-char YouTube video ID from a URL or bare ID.
func ExtractYouTubeID(raw string) (string, error) {
	s := strings.TrimSpace(raw)
	if ytIDPattern.MatchString(s) {
		return s, nil
	}
	u, err := url.Parse(s)
	if err != nil {
		return "", errors.New("invalid YouTube URL")
	}
	host := strings.ToLower(strings.TrimPrefix(u.Hostname(), "www."))
	switch host {
	case "youtube.com", "m.youtube.com", "music.youtube.com", "youtube-nocookie.com":
		if v := u.Query().Get("v"); ytIDPattern.MatchString(v) {
			return v, nil
		}
		parts := strings.Split(strings.Trim(u.Path, "/"), "/")
		if len(parts) >= 2 && (parts[0] == "embed" || parts[0] == "shorts" || parts[0] == "v") && ytIDPattern.MatchString(parts[1]) {
			return parts[1], nil
		}
	case "youtu.be":
		id := strings.Trim(u.Path, "/")
		if ytIDPattern.MatchString(id) {
			return id, nil
		}
	}
	return "", errors.New("unsupported YouTube URL or invalid video ID")
}

type Worker struct {
	store      *db.Store
	dataDir    string
	scriptsDir string
	logger     *slog.Logger
	queue      chan string
	stopCh     chan struct{}
	wg         sync.WaitGroup
}

func NewWorker(store *db.Store, dataDir, scriptsDir string, logger *slog.Logger) *Worker {
	if logger == nil {
		logger = slog.Default()
	}
	w := &Worker{
		store:      store,
		dataDir:    dataDir,
		scriptsDir: scriptsDir,
		logger:     logger,
		queue:      make(chan string, 64),
		stopCh:     make(chan struct{}),
	}
	w.wg.Add(1)
	go w.loop()
	return w
}

func (w *Worker) Enqueue(trackID string) {
	select {
	case w.queue <- trackID:
	default:
		w.logger.Warn("analyzer queue full, dropping enqueue", "track_id", trackID)
	}
}

func (w *Worker) Close() {
	close(w.stopCh)
	w.wg.Wait()
}

func (w *Worker) loop() {
	defer w.wg.Done()
	for {
		select {
		case <-w.stopCh:
			return
		case id := <-w.queue:
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
			if err := w.processTrack(ctx, id); err != nil {
				w.logger.Error("track analysis failed", "track_id", id, "err", err)
				_ = w.store.SetTrackStatus(context.Background(), id, "failed", err.Error())
			}
			cancel()
		}
	}
}

type ytMetadata struct {
	Title    string  `json:"title"`
	Artist   string  `json:"artist"`
	Track    string  `json:"track"`
	Uploader string  `json:"uploader"`
	Channel  string  `json:"channel"`
	Duration float64 `json:"duration"`
}

type AudioAnalysis struct {
	FPS   int       `json:"fps"`
	Bass  []float64 `json:"bass"`
	Mid   []float64 `json:"mid"`
	High  []float64 `json:"high"`
	Peaks []float64 `json:"peaks"`
	Beats []float64 `json:"beats"`
}

func (w *Worker) processTrack(ctx context.Context, trackID string) error {
	track, err := w.store.GetTrack(ctx, trackID, false)
	if err != nil || track == nil {
		return fmt.Errorf("load track %s: %w", trackID, err)
	}
	if err := w.store.SetTrackStatus(ctx, trackID, "analyzing", ""); err != nil {
		return err
	}

	ytURL := "https://www.youtube.com/watch?v=" + track.YouTubeID

	// 1. Fetch YouTube metadata via yt-dlp (guarded)
	meta, err := fetchYouTubeMeta(ctx, ytURL)
	if err != nil {
		return fmt.Errorf("yt-dlp metadata: %w", err)
	}
	title, artist, llmQueries := w.extractMetadataWithLLM(ctx, meta)
	durSec := int(math.Round(meta.Duration))
	if durSec <= 0 {
		durSec = 180
	}

	// 2. Stream audio in-memory via yt-dlp | ffmpeg (0 bytes audio stored on disk!)
	analysis, bpm, percussionRatio, err := analyzeAudioInMemory(ctx, ytURL, durSec)
	if err != nil {
		w.logger.Warn("in-memory audio DSP fallback", "track_id", trackID, "err", err)
		analysis, bpm, percussionRatio = syntheticFallbackAnalysis(durSec)
	}

	// 3. Fetch lyrics from LRCLIB & auto-align using SponsorBlock music_offtopic (intro + mid-MV breaks)
	lyricsType, lyricsLRC, lyricsPlain, lrcDur, syncStatus := fetchLRCLIBLyrics(ctx, title, artist, durSec)
	lyricsOffsetMS := 0
	if lyricsType == "synced" {
		lyricsLRC, lyricsOffsetMS, syncStatus = alignLyricsToYouTube(ctx, track.YouTubeID, lyricsLRC, durSec, lrcDur, analysis)
	}

	// 4. Auto-select 1 of 5 visualizer modes based on audio features
	vizMode := chooseVisualizerMode(lyricsType, bpm, percussionRatio)

	// 5. Run Python backdrop pipeline (Wallhaven + optional Pixabay + depth-blur WebP + 8x5 layout)
	outWebp := filepath.Join(w.dataDir, "backdrops", trackID+".webp")
	_ = os.MkdirAll(filepath.Dir(outWebp), 0o755)
	bpRes := w.runBackdropScript(ctx, title, artist, bpm, vizMode, lyricsType != "none", llmQueries, outWebp)

	analysisRaw, _ := json.Marshal(analysis)
	updated := *track
	updated.Title = title
	updated.Artist = artist
	updated.DurationSec = durSec
	updated.ThumbnailURL = fmt.Sprintf("https://i.ytimg.com/vi/%s/hqdefault.jpg", track.YouTubeID)
	updated.BPM = bpm
	updated.VisualizerMode = vizMode
	updated.LyricsType = lyricsType
	updated.LyricsLRC = lyricsLRC
	updated.LyricsPlain = lyricsPlain
	updated.LyricsOffsetMS = lyricsOffsetMS
	updated.LyricsSyncStatus = syncStatus
	updated.Analysis = analysisRaw
	updated.Palette = bpRes.Palette
	updated.BackdropURL = bpRes.BackdropURL
	updated.BackdropStyle = bpRes.Style
	updated.BackdropSource = bpRes.Source
	updated.BackdropCandidates = bpRes.Candidates
	updated.SubjectGrid = bpRes.SubjectGrid
	updated.Layout = bpRes.Layout

	return w.store.SaveTrackAnalysis(ctx, updated)
}

func fetchYouTubeMeta(ctx context.Context, ytURL string) (ytMetadata, error) {
	cmd := exec.CommandContext(ctx, "yt-dlp",
		"--ignore-config", "--no-exec", "--no-playlist",
		"--js-runtimes", "node",
		"--match-filter", "!is_live & duration<=1200",
		"--dump-single-json", "--no-warnings",
		ytURL,
	)
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		return ytMetadata{}, fmt.Errorf("%w: %s", err, strings.TrimSpace(errBuf.String()))
	}
	var m ytMetadata
	if err := json.Unmarshal(out.Bytes(), &m); err != nil {
		return ytMetadata{}, err
	}
	return m, nil
}

func stripTitleNoise(s string) string {
	out := strings.TrimSpace(s)
	for range 4 {
		next := strings.TrimSpace(trailingNoiseRe.ReplaceAllString(out, ""))
		if next == out {
			break
		}
		out = next
	}
	return out
}

func cleanTitleArtist(m ytMetadata) (string, string) {
	title := strings.TrimSpace(m.Track)
	artist := strings.TrimSpace(m.Artist)
	if title != "" && artist != "" {
		return stripTitleNoise(title), artist
	}
	raw := stripTitleNoise(m.Title)

	// Pattern 1: K-pop / YouTube quoted format: "권은비(KWON EUN BI) 'Underwater' MV"
	if sm := quotedTitleRe.FindStringSubmatch(raw); len(sm) >= 3 {
		candArtist := strings.TrimSpace(sm[1])
		candTitle := strings.TrimSpace(sm[2])
		if candArtist != "" && candTitle != "" {
			if artist == "" {
				artist = candArtist
			}
			if title == "" {
				title = candTitle
			}
		}
	}

	// Pattern 2: Standard "Artist - Title" / "Artist – Title" / "Artist | Title"
	if title == "" || artist == "" {
		if parts := dashSepRe.Split(raw, 2); len(parts) == 2 {
			if artist == "" {
				artist = strings.TrimSpace(parts[0])
			}
			if title == "" {
				title = stripTitleNoise(parts[1])
			}
		}
	}

	if title == "" {
		title = raw
	}
	if artist == "" {
		artist = strings.TrimSuffix(strings.TrimSpace(m.Channel), " - Topic")
		if artist == "" {
			artist = strings.TrimSpace(m.Uploader)
		}
	}
	return stripTitleNoise(title), strings.TrimSpace(artist)
}

// analyzeAudioInMemory pipes yt-dlp bestaudio -> ffmpeg mono 22050Hz f32le PCM and computes 20fps 3-band energy.
func analyzeAudioInMemory(ctx context.Context, ytURL string, durSec int) (AudioAnalysis, float64, float64, error) {
	const sampleRate = 22050
	const fps = 20
	samplesPerFrame := sampleRate / fps // 1102

	ytCmd := exec.CommandContext(ctx, "yt-dlp",
		"--ignore-config", "--no-exec", "--no-playlist",
		"--js-runtimes", "node",
		"--max-filesize", "150M",
		"--match-filter", "!is_live & duration<=1200",
		"-f", "bestaudio/best", "-o", "-", ytURL,
	)
	ffCmd := exec.CommandContext(ctx, "ffmpeg",
		"-v", "error", "-i", "pipe:0",
		"-ac", "1", "-ar", fmt.Sprintf("%d", sampleRate),
		"-f", "f32le", "pipe:1",
	)

	pr, pw := io.Pipe()
	ytCmd.Stdout = pw
	ffCmd.Stdin = pr

	var pcmOut bytes.Buffer
	ffCmd.Stdout = &pcmOut

	if err := ffCmd.Start(); err != nil {
		return AudioAnalysis{}, 0, 0, err
	}
	if err := ytCmd.Start(); err != nil {
		_ = ffCmd.Process.Kill()
		return AudioAnalysis{}, 0, 0, err
	}

	go func() {
		_ = ytCmd.Wait()
		_ = pw.Close()
	}()
	if err := ffCmd.Wait(); err != nil && pcmOut.Len() == 0 {
		return AudioAnalysis{}, 0, 0, err
	}

	raw := pcmOut.Bytes()
	totalSamples := len(raw) / 4
	if totalSamples < samplesPerFrame*5 {
		return AudioAnalysis{}, 0, 0, errors.New("PCM stream too short")
	}

	samples := make([]float64, totalSamples)
	for i := 0; i < totalSamples; i++ {
		bits := binary.LittleEndian.Uint32(raw[i*4 : i*4+4])
		samples[i] = float64(math.Float32frombits(bits))
	}

	numFrames := totalSamples / samplesPerFrame
	bass := make([]float64, numFrames)
	mid := make([]float64, numFrames)
	high := make([]float64, numFrames)
	peaks := make([]float64, numFrames)

	// Fast 1st-order IIR 3-band splitter: low-pass @ 250Hz, band-pass @ 250-2200Hz, high-pass @ 2200Hz
	alphaLow := 1.0 - math.Exp(-2.0*math.Pi*250.0/sampleRate)
	alphaMid := 1.0 - math.Exp(-2.0*math.Pi*2200.0/sampleRate)
	var lpLow, lpMid float64
	var maxB, maxM, maxH, maxP float64

	for f := 0; f < numFrames; f++ {
		var sb, sm, sh, pk float64
		base := f * samplesPerFrame
		for i := 0; i < samplesPerFrame; i++ {
			x := samples[base+i]
			lpLow += alphaLow * (x - lpLow)
			lpMid += alphaMid * (x - lpMid)
			bVal := lpLow
			mVal := lpMid - lpLow
			hVal := x - lpMid
			sb += bVal * bVal
			sm += mVal * mVal
			sh += hVal * hVal
			if ax := math.Abs(x); ax > pk {
				pk = ax
			}
		}
		n := float64(samplesPerFrame)
		bass[f] = math.Sqrt(sb / n)
		mid[f] = math.Sqrt(sm / n)
		high[f] = math.Sqrt(sh / n)
		peaks[f] = pk
		if bass[f] > maxB {
			maxB = bass[f]
		}
		if mid[f] > maxM {
			maxM = mid[f]
		}
		if high[f] > maxH {
			maxH = high[f]
		}
		if peaks[f] > maxP {
			maxP = peaks[f]
		}
	}

	norm := func(arr []float64, mx float64) {
		if mx <= 1e-6 {
			return
		}
		for i := range arr {
			v := math.Pow(arr[i]/mx, 0.72)
			arr[i] = math.Round(math.Min(1, math.Max(0, v))*1000) / 1000
		}
	}
	norm(bass, maxB)
	norm(mid, maxM)
	norm(high, maxH)
	norm(peaks, maxP)

	// Onset detection on bass+mid flux -> beats + BPM estimate
	beats := make([]float64, 0, durSec*2)
	var fluxSum float64
	lastBeat := -0.4
	for f := 1; f < numFrames; f++ {
		flux := math.Max(0, bass[f]-bass[f-1]) + 0.5*math.Max(0, mid[f]-mid[f-1])
		fluxSum += flux
		tSec := float64(f) / float64(fps)
		if flux > 0.16 && tSec-lastBeat >= 0.30 {
			beats = append(beats, math.Round(tSec*1000)/1000)
			lastBeat = tSec
		}
	}

	bpm := 120.0
	if len(beats) >= 8 {
		avgInterval := (beats[len(beats)-1] - beats[0]) / float64(len(beats)-1)
		if avgInterval > 0.25 && avgInterval < 1.5 {
			bpm = math.Round(60.0 / avgInterval)
			for bpm < 75 {
				bpm *= 2
			}
			for bpm > 175 {
				bpm /= 2
			}
		}
	}
	percussionRatio := fluxSum / math.Max(1, float64(numFrames))

	return AudioAnalysis{
		FPS:   fps,
		Bass:  bass,
		Mid:   mid,
		High:  high,
		Peaks: peaks,
		Beats: beats,
	}, bpm, percussionRatio, nil
}

func syntheticFallbackAnalysis(durSec int) (AudioAnalysis, float64, float64) {
	const fps = 20
	n := durSec * fps
	bass := make([]float64, n)
	mid := make([]float64, n)
	high := make([]float64, n)
	peaks := make([]float64, n)
	beats := make([]float64, 0, durSec*2)
	for i := 0; i < n; i++ {
		t := float64(i) / fps
		bass[i] = math.Round((0.35+0.3*math.Sin(t*4.0))*1000) / 1000
		mid[i] = math.Round((0.3+0.25*math.Cos(t*3.1))*1000) / 1000
		high[i] = math.Round((0.25+0.2*math.Sin(t*6.2))*1000) / 1000
		peaks[i] = math.Max(bass[i], math.Max(mid[i], high[i]))
	}
	for t := 0.0; t < float64(durSec); t += 0.5 {
		beats = append(beats, math.Round(t*1000)/1000)
	}
	return AudioAnalysis{FPS: fps, Bass: bass, Mid: mid, High: high, Peaks: peaks, Beats: beats}, 120, 0.08
}

type lrclibResult struct {
	TrackName    string  `json:"trackName"`
	ArtistName   string  `json:"artistName"`
	Duration     float64 `json:"duration"`
	Instrumental bool    `json:"instrumental"`
	SyncedLyrics string  `json:"syncedLyrics"`
	PlainLyrics  string  `json:"plainLyrics"`
}

func pickBestLRCLIB(candidates []lrclibResult, ytDurSec int) *lrclibResult {
	var best *lrclibResult
	bestScore := -1e9
	for i := range candidates {
		c := &candidates[i]
		if c.Instrumental {
			continue
		}
		hasSync := strings.TrimSpace(c.SyncedLyrics) != ""
		hasPlain := strings.TrimSpace(c.PlainLyrics) != ""
		if !hasSync && !hasPlain {
			continue
		}
		score := 0.0
		if hasSync {
			score += 100.0
		} else {
			score += 20.0
		}
		if c.Duration > 0 && ytDurSec > 0 {
			diff := math.Abs(c.Duration - float64(ytDurSec))
			score -= math.Min(diff, 60.0)
		}
		if score > bestScore {
			bestScore = score
			best = c
		}
	}
	return best
}

func queryLRCLIBSearch(ctx context.Context, client *http.Client, query string) []lrclibResult {
	q := url.Values{}
	q.Set("q", strings.TrimSpace(query))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://lrclib.net/api/search?"+q.Encode(), nil)
	if err != nil {
		return nil
	}
	req.Header.Set("User-Agent", "playlist.cubus.sh/1.0")
	resp, err := client.Do(req)
	if err != nil || resp.StatusCode != http.StatusOK {
		if resp != nil {
			resp.Body.Close()
		}
		return nil
	}
	defer resp.Body.Close()
	var list []lrclibResult
	if err := json.NewDecoder(resp.Body).Decode(&list); err != nil {
		return nil
	}
	return list
}

func fetchLRCLIBLyrics(ctx context.Context, title, artist string, ytDurSec int) (string, string, string, float64, string) {
	client := &http.Client{Timeout: 8 * time.Second}

	// 1. Try exact /api/get first
	var chosen *lrclibResult
	q := url.Values{}
	q.Set("track_name", title)
	if artist != "" {
		q.Set("artist_name", artist)
	}
	if ytDurSec > 0 {
		q.Set("duration", fmt.Sprintf("%d", ytDurSec))
	}
	if req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://lrclib.net/api/get?"+q.Encode(), nil); err == nil {
		req.Header.Set("User-Agent", "playlist.cubus.sh/1.0")
		if resp, err := client.Do(req); err == nil {
			if resp.StatusCode == http.StatusOK {
				var res lrclibResult
				if json.NewDecoder(resp.Body).Decode(&res) == nil && !res.Instrumental &&
					(strings.TrimSpace(res.SyncedLyrics) != "" || strings.TrimSpace(res.PlainLyrics) != "") {
					chosen = &res
				}
			}
			resp.Body.Close()
		}
	}

	// 2. Fallback to fuzzy /api/search (handles Korean/romanized artist variants & missing album)
	if chosen == nil && artist != "" {
		if list := queryLRCLIBSearch(ctx, client, title+" "+artist); len(list) > 0 {
			chosen = pickBestLRCLIB(list, ytDurSec)
		}
	}
	if chosen == nil && title != "" {
		if list := queryLRCLIBSearch(ctx, client, title); len(list) > 0 {
			chosen = pickBestLRCLIB(list, ytDurSec)
		}
	}

	if chosen == nil {
		return "none", "", "", 0, "instrumental"
	}

	syncStatus := "aligned"
	if chosen.Duration > 0 && math.Abs(chosen.Duration-float64(ytDurSec)) > 3.5 {
		syncStatus = "needs_review"
	}
	if strings.TrimSpace(chosen.SyncedLyrics) != "" {
		return "synced", chosen.SyncedLyrics, chosen.PlainLyrics, chosen.Duration, syncStatus
	}
	if strings.TrimSpace(chosen.PlainLyrics) != "" {
		return "plain", "", chosen.PlainLyrics, chosen.Duration, "plain"
	}
	return "none", "", "", 0, "instrumental"
}

type sponsorSegment struct {
	Category string     `json:"category"`
	Segment  [2]float64 `json:"segment"`
}

var lrcTimeTagRe = regexp.MustCompile(`\[(\d{1,2}):(\d{2})(?:[.:](\d{1,3}))?\]`)

// alignLyricsToYouTube maps studio LRC timestamps onto the YouTube video timeline using
// SponsorBlock music_offtopic segments (handling both intros and mid-MV breaks), with an
// audio-onset fallback when SponsorBlock has no data.
func alignLyricsToYouTube(ctx context.Context, youtubeID, lrc string, ytDurSec int, lrcDur float64, analysis AudioAnalysis) (string, int, string) {
	client := &http.Client{Timeout: 6 * time.Second}
	sbURL := "https://sponsor.ajay.app/api/skipSegments?videoID=" + url.QueryEscape(youtubeID) +
		"&categories=" + url.QueryEscape(`["music_offtopic"]`)

	var segs []sponsorSegment
	if req, err := http.NewRequestWithContext(ctx, http.MethodGet, sbURL, nil); err == nil {
		req.Header.Set("User-Agent", "playlist.cubus.sh/1.0")
		if resp, err := client.Do(req); err == nil {
			if resp.StatusCode == http.StatusOK {
				_ = json.NewDecoder(resp.Body).Decode(&segs)
			}
			resp.Body.Close()
		}
	}

	if len(segs) > 0 {
		// Sort segments by start time ascending
		for i := 0; i < len(segs); i++ {
			for j := i + 1; j < len(segs); j++ {
				if segs[j].Segment[0] < segs[i].Segment[0] {
					segs[i], segs[j] = segs[j], segs[i]
				}
			}
		}

		// Compute total non-music duration to verify post-alignment fit against studio duration
		var totalOfftopic float64
		var introEnd float64
		hasMidBreak := false
		for _, s := range segs {
			d := s.Segment[1] - s.Segment[0]
			if d <= 0 {
				continue
			}
			totalOfftopic += d
			if s.Segment[0] <= 1.5 && s.Segment[1] > introEnd {
				introEnd = s.Segment[1]
			} else if s.Segment[0] > 1.5 && s.Segment[1] < float64(ytDurSec)-5.0 {
				hasMidBreak = true
			}
		}

		// Map studio time -> YouTube time by skipping each music_offtopic segment
		mapStudioToYT := func(studioSec float64) float64 {
			t := studioSec
			for _, s := range segs {
				segStart, segEnd := s.Segment[0], s.Segment[1]
				if segEnd <= segStart {
					continue
				}
				if segStart <= 1.5 {
					t += segEnd
				} else if t >= segStart {
					t += (segEnd - segStart)
				}
			}
			return t
		}

		alignedStatus := "aligned"
		if lrcDur > 0 && math.Abs((float64(ytDurSec)-totalOfftopic)-lrcDur) > 4.0 {
			alignedStatus = "needs_review"
		}

		if hasMidBreak {
			// Rewrite LRC timestamps directly to handle mid-MV dialogue breaks
			rewritten := lrcTimeTagRe.ReplaceAllStringFunc(lrc, func(tag string) string {
				m := lrcTimeTagRe.FindStringSubmatch(tag)
				if len(m) < 3 {
					return tag
				}
				mins := parseIntFast(m[1])
				secs := parseIntFast(m[2])
				frac := 0.0
				if len(m) >= 4 && m[3] != "" {
					switch len(m[3]) {
					case 1:
						frac = float64(parseIntFast(m[3])) / 10.0
					case 2:
						frac = float64(parseIntFast(m[3])) / 100.0
					default:
						frac = float64(parseIntFast(m[3])) / 1000.0
					}
				}
				ytT := mapStudioToYT(float64(mins*60+secs) + frac)
				outMin := int(ytT) / 60
				outSec := ytT - float64(outMin*60)
				return fmt.Sprintf("[%02d:%05.2f]", outMin, outSec)
			})
			return rewritten, 0, alignedStatus
		}
		if introEnd > 0 {
			return lrc, int(math.Round(introEnd * 1000)), alignedStatus
		}
	}

	// Fallback: if no SponsorBlock data and MV is longer than studio track, estimate intro silence/onset
	if lrcDur > 0 && float64(ytDurSec)-lrcDur > 3.5 && len(analysis.Peaks) > 0 && analysis.FPS > 0 {
		sustained := 0
		for i, pk := range analysis.Peaks {
			if pk >= 0.14 {
				sustained++
				if sustained >= analysis.FPS/2 {
					onsetSec := float64(i-sustained+1) / float64(analysis.FPS)
					if onsetSec >= 1.0 && onsetSec <= float64(ytDurSec)-lrcDur+2.0 {
						return lrc, int(math.Round(onsetSec * 1000)), "needs_review"
					}
					break
				}
			} else {
				sustained = 0
			}
		}
		return lrc, 0, "needs_review"
	}

	status := "aligned"
	if lrcDur > 0 && math.Abs(lrcDur-float64(ytDurSec)) > 3.5 {
		status = "needs_review"
	}
	return lrc, 0, status
}

func parseIntFast(s string) int {
	n := 0
	for i := 0; i < len(s); i++ {
		if s[i] >= '0' && s[i] <= '9' {
			n = n*10 + int(s[i]-'0')
		}
	}
	return n
}

func chooseVisualizerMode(lyricsType string, bpm, percussionRatio float64) string {
	if lyricsType == "none" && bpm < 105 {
		return "wave"
	}
	if percussionRatio >= 0.11 {
		return "drums"
	}
	if bpm >= 145 {
		return "beat"
	}
	if bpm < 95 {
		return "wave"
	}
	if percussionRatio >= 0.08 && bpm >= 115 {
		return "spectrum"
	}
	return "orb"
}

type backdropResult struct {
	BackdropURL string          `json:"backdrop_url"`
	Style       string          `json:"backdrop_style"`
	Source      string          `json:"backdrop_source"`
	Palette     json.RawMessage `json:"palette"`
	Candidates  json.RawMessage `json:"backdrop_candidates"`
	SubjectGrid json.RawMessage `json:"subject_grid"`
	Layout      json.RawMessage `json:"layout"`
}

type llmMetaResult struct {
	Title           string   `json:"title"`
	Artist          string   `json:"artist"`
	BackdropQueries []string `json:"backdrop_queries"`
}

func (w *Worker) extractMetadataWithLLM(ctx context.Context, m ytMetadata) (string, string, []string) {
	scriptPath := filepath.Join(w.scriptsDir, "extract_metadata.py")
	if _, err := os.Stat(scriptPath); err == nil {
		cmd := exec.CommandContext(ctx, "python3", scriptPath,
			"--raw-title", m.Title,
			"--channel", m.Channel,
			"--uploader", m.Uploader,
			"--yt-track", m.Track,
			"--yt-artist", m.Artist,
			"--data-dir", w.dataDir,
		)
		var out, errBuf bytes.Buffer
		cmd.Stdout = &out
		cmd.Stderr = &errBuf
		if err := cmd.Run(); err == nil {
			var res llmMetaResult
			if json.Unmarshal(out.Bytes(), &res) == nil && strings.TrimSpace(res.Title) != "" {
				w.logger.Info("LLM extracted metadata", "title", res.Title, "artist", res.Artist, "queries", res.BackdropQueries)
				return strings.TrimSpace(res.Title), strings.TrimSpace(res.Artist), res.BackdropQueries
			}
		} else {
			w.logger.Warn("LLM metadata extraction fallback", "err", err, "stderr", strings.TrimSpace(errBuf.String()))
		}
	}
	t, a := cleanTitleArtist(m)
	return t, a, nil
}

func (w *Worker) runBackdropScript(ctx context.Context, title, artist string, bpm float64, vizMode string, hasLyrics bool, llmQueries []string, outWebp string) backdropResult {
	fallback := backdropResult{
		BackdropURL: "",
		Style:       "photo",
		Palette:     json.RawMessage(`["#d92b4b","#f06a38","#3b1332","#ffb454"]`),
		Candidates:  json.RawMessage(`[]`),
		SubjectGrid: json.RawMessage(`[]`),
		Layout:      defaultLayoutJSON(hasLyrics),
	}

	scriptPath := filepath.Join(w.scriptsDir, "analyze_backdrop.py")
	if _, err := os.Stat(scriptPath); err != nil {
		return fallback
	}

	args := []string{
		scriptPath,
		"--title", title,
		"--artist", artist,
		"--bpm", fmt.Sprintf("%.0f", bpm),
		"--viz", vizMode,
		"--out", outWebp,
	}
	if len(llmQueries) > 0 {
		args = append(args, "--queries", strings.Join(llmQueries, "|"))
	}
	if hasLyrics {
		args = append(args, "--has-lyrics")
	}
	cmd := exec.CommandContext(ctx, "python3", args...)
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		w.logger.Warn("backdrop script fallback", "err", err, "stderr", strings.TrimSpace(errBuf.String()))
		return fallback
	}
	var parsed backdropResult
	if err := json.Unmarshal(out.Bytes(), &parsed); err != nil || len(parsed.Layout) == 0 {
		return fallback
	}
	parsed.BackdropURL = "/backdrops/" + filepath.Base(outWebp)
	if len(parsed.Palette) == 0 {
		parsed.Palette = fallback.Palette
	}
	if len(parsed.Candidates) == 0 {
		parsed.Candidates = fallback.Candidates
	}
	if len(parsed.SubjectGrid) == 0 {
		parsed.SubjectGrid = fallback.SubjectGrid
	}
	return parsed
}

type BackdropCandidate struct {
	ID       string `json:"id"`
	Style    string `json:"style"`
	ThumbURL string `json:"thumb_url"`
	FullURL  string `json:"full_url"`
	Source   string `json:"source"`
}

// ApplyBackdropCandidate switches a track's backdrop to one of its stored candidates and re-bakes its WebP + layout.
func (w *Worker) ApplyBackdropCandidate(ctx context.Context, trackID, candidateID string) (*db.Track, error) {
	track, err := w.store.GetTrack(ctx, trackID, false)
	if err != nil || track == nil {
		return nil, errors.New("track not found")
	}
	var cands []BackdropCandidate
	if err := json.Unmarshal(track.BackdropCandidates, &cands); err != nil || len(cands) == 0 {
		return nil, errors.New("no backdrop candidates stored for this track (run Reanalyze first)")
	}
	var chosen *BackdropCandidate
	for i := range cands {
		if cands[i].ID == candidateID {
			chosen = &cands[i]
			break
		}
	}
	if chosen == nil || chosen.FullURL == "" {
		return nil, errors.New("candidate not found or missing full_url (run Reanalyze first)")
	}

	outWebp := filepath.Join(w.dataDir, "backdrops", trackID+".webp")
	_ = os.MkdirAll(filepath.Dir(outWebp), 0o755)
	scriptPath := filepath.Join(w.scriptsDir, "analyze_backdrop.py")

	args := []string{
		scriptPath,
		"--title", track.Title,
		"--artist", track.Artist,
		"--bpm", fmt.Sprintf("%.0f", track.BPM),
		"--viz", track.VisualizerMode,
		"--image-url", chosen.FullURL,
		"--style", chosen.Style,
		"--source", chosen.Source,
		"--out", outWebp,
	}
	if track.LyricsType != "none" {
		args = append(args, "--has-lyrics")
	}
	cmd := exec.CommandContext(ctx, "python3", args...)
	var out, errBuf bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &errBuf
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("backdrop bake failed: %s", strings.TrimSpace(errBuf.String()))
	}
	var res backdropResult
	if err := json.Unmarshal(out.Bytes(), &res); err != nil {
		return nil, fmt.Errorf("parse backdrop output: %w", err)
	}

	updated := *track
	updated.BackdropURL = fmt.Sprintf("/backdrops/%s.webp?v=%d", trackID, time.Now().Unix())
	updated.BackdropStyle = res.Style
	updated.BackdropSource = res.Source
	if len(res.Palette) > 0 {
		updated.Palette = res.Palette
	}
	if len(res.SubjectGrid) > 0 {
		updated.SubjectGrid = res.SubjectGrid
	}
	if len(res.Layout) > 0 {
		updated.Layout = res.Layout
	}
	if err := w.store.SaveTrackAnalysis(ctx, updated); err != nil {
		return nil, err
	}
	return w.store.GetTrack(ctx, trackID, false)
}

func defaultLayoutJSON(hasLyrics bool) json.RawMessage {
	if hasLyrics {
		return json.RawMessage(`{"info":{"x":0,"y":0,"w":2,"h":2},"queue":{"x":0,"y":2,"w":2,"h":3},"visualizer":{"x":6,"y":0,"w":2,"h":2},"lyrics":{"x":5,"y":2,"w":3,"h":3},"player":{"x":2,"y":4,"w":3,"h":1},"clock":{"x":2,"y":0,"w":2,"h":1}}`)
	}
	return json.RawMessage(`{"info":{"x":0,"y":0,"w":2,"h":1},"queue":{"x":0,"y":1,"w":1,"h":2},"visualizer":{"x":6,"y":1,"w":2,"h":1},"player":{"x":0,"y":4,"w":3,"h":1},"clock":{"x":6,"y":0,"w":2,"h":1}}`)
}
