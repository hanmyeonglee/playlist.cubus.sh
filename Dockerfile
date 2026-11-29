FROM golang:1.27.3-trixie AS builder

WORKDIR /build
COPY go.mod ./
COPY cmd ./cmd
COPY internal ./internal
RUN go mod tidy && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/playlist-server ./cmd/server

FROM node:24.22.3-trixie-slim AS runtime

ARG YT_DLP_VERSION=2026.08.19
ARG YT_DLP_SHA256=58162f9bfdc27458ea47bfcb311cf47028f17d8154a8bf7d689861d46399230a

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      ffmpeg \
      python3 \
      python3-pil \
      python3-numpy \
    && rm -rf /var/lib/apt/lists/*

RUN set -eux; \
    release_url="https://github.com/yt-dlp/yt-dlp/releases/download/${YT_DLP_VERSION}"; \
    curl -fsSL "$release_url/yt-dlp_linux" -o /tmp/yt-dlp_linux; \
    echo "${YT_DLP_SHA256}  /tmp/yt-dlp_linux" | sha256sum --check -; \
    chmod 0755 /tmp/yt-dlp_linux; \
    mv /tmp/yt-dlp_linux /usr/local/bin/yt-dlp

RUN mkdir -p /app /data/backdrops && chown -R node:node /app /data
COPY --from=builder /out/playlist-server /app/playlist-server
COPY public /app/public
COPY scripts /app/scripts

RUN chmod 0755 /app /app/playlist-server && chmod -R a+rX /app/public /app/scripts

ENV PUBLIC_DIR=/app/public \
    DATA_DIR=/data \
    SCRIPTS_DIR=/app/scripts

WORKDIR /app
USER node
EXPOSE 8080 9090
CMD ["./playlist-server"]
