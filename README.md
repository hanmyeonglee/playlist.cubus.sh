# playlist.cubus.sh

Subject-Aware Living Stage music showcase for `cubus.sh`.

- **Public port:** `8080` (read-only showcase UI, `/api/tracks`, `/api/tracks/{id}`, `/backdrops/{file}`, `/healthz`)
- **Internal admin port:** `9090` (strictly bound to `ADMIN_BIND_CIDR`, restricted to `ADMIN_ALLOW_CIDR`, Bearer token `ADMIN_API_TOKEN`)
- **Database:** PostgreSQL (`DB_BROKER_URL` in `cubus.sh`, or `DATABASE_URL` standalone)
- **LLM Metadata & Backdrop Queries:** Optional centralized `gpu-worker` (`GPU_WORKER_URL`, injected by `cubus.sh`; falls back to heuristic title/artist parsing when unset or unreachable)

## Environment Variables (`.env`)

Copy `.env.example` to `.env`:

- `ADMIN_API_TOKEN` (required): Shared Bearer token matching `ADMIN_TOKEN_PLAYLIST` in `admin.cubus.sh`.
- `PIXABAY_API_KEY` (optional): Free Pixabay API key to broaden photo + illustration backdrop candidates alongside Wallhaven.
- `GPU_WORKER_URL` (optional): Base URL of `cubus.sh`'s internal `gpu-worker` (e.g. `http://gpu-worker:8080`, injected automatically by `cubus.sh`). Calls `POST /v1/chat` (`qwen2.5-1.5b`) to clean YouTube track metadata and generate backdrop search queries; gracefully falls back to heuristic parsing when unset or unreachable.

## Local Standalone Run

```sh
cp .env.example .env
docker compose up --build
```
