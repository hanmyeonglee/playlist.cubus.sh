package main

import (
	"context"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"cubus.sh/playlist/internal/analyzer"
	"cubus.sh/playlist/internal/db"
	"cubus.sh/playlist/internal/server"
)

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	publicDir := envOr("PUBLIC_DIR", "/app/public")
	dataDir := envOr("DATA_DIR", "/data")
	scriptsDir := envOr("SCRIPTS_DIR", "/app/scripts")
	gpuWorkerURL := strings.TrimSpace(os.Getenv("GPU_WORKER_URL"))
	publicPort := envOr("PORT", "8080")
	adminPort := envOr("ADMIN_PORT", "9090")
	adminBindCIDR := strings.TrimSpace(os.Getenv("ADMIN_BIND_CIDR"))
	adminAllowCIDR := strings.TrimSpace(os.Getenv("ADMIN_ALLOW_CIDR"))
	adminToken := strings.TrimSpace(os.Getenv("ADMIN_API_TOKEN"))

	dsn, err := db.ResolveDatabaseURL(ctx)
	if err != nil {
		logger.Error("failed to resolve database URL", "err", err)
		os.Exit(1)
	}

	store, err := db.Open(ctx, dsn)
	if err != nil {
		logger.Error("failed to open database", "err", err)
		os.Exit(1)
	}
	defer store.Close()

	if err := store.SeedIfEmpty(ctx, publicDir); err != nil {
		logger.Warn("seed skipped or failed", "err", err)
	}

	worker := analyzer.NewWorker(store, dataDir, scriptsDir, gpuWorkerURL, logger)
	defer worker.Close()

	srv, err := server.New(store, worker, publicDir, dataDir, adminToken, adminAllowCIDR, logger)
	if err != nil {
		logger.Error("failed to initialize server", "err", err)
		os.Exit(1)
	}

	publicHTTP := &http.Server{
		Addr:              ":" + publicPort,
		Handler:           srv.PublicHandler(),
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       60 * time.Second,
	}

	var adminHTTP *http.Server
	if adminBindCIDR != "" && adminToken != "" {
		bindIP, err := server.ResolveAdminBindIP(adminBindCIDR)
		if err != nil {
			logger.Error("failed to resolve ADMIN_BIND_CIDR interface", "cidr", adminBindCIDR, "err", err)
			os.Exit(1)
		}
		adminHTTP = &http.Server{
			Addr:              bindIP + ":" + adminPort,
			Handler:           srv.AdminHandler(),
			ReadHeaderTimeout: 10 * time.Second,
			IdleTimeout:       60 * time.Second,
		}
		go func() {
			logger.Info("starting internal admin API", "addr", adminHTTP.Addr)
			if err := adminHTTP.ListenAndServe(); err != nil && err != http.ErrServerClosed {
				logger.Error("admin server error", "err", err)
				stop()
			}
		}()
	} else {
		logger.Info("internal admin API disabled (ADMIN_BIND_CIDR or ADMIN_API_TOKEN unset)")
	}

	go func() {
		logger.Info("starting public playlist server", "addr", publicHTTP.Addr)
		if err := publicHTTP.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			logger.Error("public server error", "err", err)
			stop()
		}
	}()

	<-ctx.Done()
	logger.Info("shutting down playlist server")

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = publicHTTP.Shutdown(shutdownCtx)
	if adminHTTP != nil {
		_ = adminHTTP.Shutdown(shutdownCtx)
	}
}
