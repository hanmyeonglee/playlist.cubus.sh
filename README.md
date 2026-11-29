# playlist.cubus.sh

Subject-Aware Living Stage music showcase for `cubus.sh`.

- **Public port:** `8080` (read-only showcase UI, `/api/tracks`, `/api/tracks/{id}`, `/backdrops/{file}`, `/healthz`)
- **Internal admin port:** `9090` (strictly bound to `ADMIN_BIND_CIDR`, restricted to `ADMIN_ALLOW_CIDR`, Bearer token `ADMIN_API_TOKEN`)
- **Database:** PostgreSQL (`DB_BROKER_URL` in `cubus.sh`, or `DATABASE_URL` standalone)

## Environment Variables (`.env`)

Copy `.env.example` to `.env`:

- `ADMIN_API_TOKEN` (required): Shared Bearer token matching `ADMIN_TOKEN_PLAYLIST` in `admin.cubus.sh`.
- `PIXABAY_API_KEY` (optional): Free Pixabay API key to broaden photo + illustration backdrop candidates alongside Wallhaven.

## Local Standalone Run

```sh
cp .env.example .env
docker compose up --build
```
