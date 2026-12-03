FROM golang:1.27.3-trixie AS builder

WORKDIR /build
COPY go.mod go.sum ./
RUN go mod download
COPY cmd ./cmd
COPY internal ./internal
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/playlist-server ./cmd/server

FROM node:24.22.3-trixie-slim AS runtime

ARG YT_DLP_VERSION=2026.08.19
ARG YT_DLP_SHA256=1fa6733c37ea6fb51c99ad8fe785e7b7e5f3246c9b980230329d4fb72ed8d4d6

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
    curl -fsSL "$release_url/yt-dlp" -o /tmp/yt-dlp; \
    echo "${YT_DLP_SHA256}  /tmp/yt-dlp" | sha256sum --check -; \
    chmod 0755 /tmp/yt-dlp; \
    mv /tmp/yt-dlp /usr/local/bin/yt-dlp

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
