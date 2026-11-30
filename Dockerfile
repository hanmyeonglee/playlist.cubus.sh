FROM golang:1.27.3-trixie AS builder

WORKDIR /build
COPY go.mod ./
COPY cmd ./cmd
COPY internal ./internal
RUN go mod tidy && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/playlist-server ./cmd/server

FROM node:24.22.3-trixie-slim AS runtime

ARG YT_DLP_VERSION=2026.08.19
ARG YT_DLP_SHA256=1fa6733c37ea6fb51c99ad8fe785e7b7e5f3246c9b980230329d4fb72ed8d4d6
ARG LLAMA_CPP_TAG=b12857
ARG LLAMA_CPP_SHA256=11602d2702fae8b6ecb337f8b0e395079c4bb17f1b847bca65fc06706d9d8b71

RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      curl \
      ffmpeg \
      libgomp1 \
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

RUN set -eux; \
    curl -fsSL "https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_CPP_TAG}/llama-${LLAMA_CPP_TAG}-bin-ubuntu-x64.tar.gz" -o /tmp/llama.tar.gz; \
    echo "${LLAMA_CPP_SHA256}  /tmp/llama.tar.gz" | sha256sum --check -; \
    mkdir -p /opt/llama; \
    tar -xzf /tmp/llama.tar.gz --strip-components=1 -C /opt/llama; \
    rm -f /tmp/llama.tar.gz; \
    chmod -R a+rX /opt/llama

RUN mkdir -p /app /data/backdrops /data/models && chown -R node:node /app /data
COPY --from=builder /out/playlist-server /app/playlist-server
COPY public /app/public
COPY scripts /app/scripts

RUN chmod 0755 /app /app/playlist-server && chmod -R a+rX /app/public /app/scripts

ENV PUBLIC_DIR=/app/public \
    DATA_DIR=/data \
    SCRIPTS_DIR=/app/scripts \
    LLAMA_DIR=/opt/llama \
    LD_LIBRARY_PATH=/opt/llama

WORKDIR /app
USER node
EXPOSE 8080 9090
CMD ["./playlist-server"]
