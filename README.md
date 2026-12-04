# Auctioneer 

Go auction engine backed by Redis. Each bid is applied in one Lua script, so the price, the winner, and the idempotency record commit together. The script keys that record on `bid_id`: sending the same id again returns the cached result with `duplicate=true` and does not move the price. Accepted bids are appended to a Redis stream. A dispatcher reads the stream and fans each acceptance out to WebSocket clients subscribed to that auction.

A circuit breaker sits in front of Redis. After repeated failures it opens, and `PlaceBid` fails fast with an unavailable status instead of queueing writers against a down server. WebSocket connections stay up. Clients dropped because their send queue is full are counted on `auction_ws_dropped_clients_total`.

`REDIS_ADDRS` accepts a comma-separated list. Auctions are spread across those servers with a CRC32 of the auction id. One address is the usual setup.

The inspection dashboard runs the Go suite and turns the JSON output into a report: what each check proved, what failed, and what was skipped.

## Requirements

- Go 1.25 or newer
- Node.js 18 or newer, and pnpm 9
- Docker, or a Redis server already listening on `127.0.0.1:6379`
- A C compiler on `PATH` (`gcc`) for `pnpm --filter api race`. On Windows that is 64-bit MinGW GCC, and the race detector runs on `windows/amd64` only.

Docker is how Redis is provided when the machine has no `redis-server`, including Windows. The commands below are the same in PowerShell, Command Prompt, and a Unix shell.

## Run

Start Redis from the repo root:

```bash
docker compose up -d
```

From the repo root:

```bash
pnpm install
pnpm dev
```

`pnpm dev` starts the API and the dashboard. `pnpm dev:api` starts only the API. `pnpm --filter api build` writes the server to `apps/api/bin/server`, or `apps/api/bin/server.exe` on Windows. The API logs JSON to stdout. A non-numeric or non-duration setting (for example `REDIS_POOL_SIZE=nope`) stops the process and names the bad variable.

| Surface | Address |
|---|---|
| gRPC `CreateAuction` / `PlaceBid` | `localhost:8081` |
| `GET /healthz`, `GET /readyz`, `GET /metrics`, `GET /ws` | `localhost:8080` |
| Inspection dashboard | `localhost:3000` |

`/healthz` answers when the process is up. `/readyz` answers when Redis answers a ping, and returns 503 `{"status":"redis_unavailable"}` otherwise.

`GET /ws?auction_id=<id>` upgrades to a WebSocket for that auction. A missing `auction_id` is a 400. Accepted bids arrive as text frames:

```json
{"type":"bid_accepted","auction_id":"...","bid_id":"...","user_id":"...","amount_cents":150,"version":3,"timestamp_ms":1710000000000}
```

The socket sends a ping every 20 seconds. Only bids accepted after the client connects are delivered.

### gRPC

`CreateAuction` takes `auction_id`, `opening_price_cents`, and `duration_sec`. A duration of zero uses `DEFAULT_AUCTION_DURATION` (10 minutes). `PlaceBid` takes `auction_id`, `bid_id`, `user_id`, and `amount_cents`.

`PlaceBid` reasons are `accepted`, `bid_too_low`, `auction_ended`, `auction_closed`, and `auction_not_found`. A bid at or below the current price is rejected. A bid at or after the auction end closes it and is rejected. An empty id or an amount that is not positive is `InvalidArgument`. An open breaker is `Unavailable`. Too many bids in flight is `ResourceExhausted` (`server overloaded`).

`/metrics` exposes `auction_bid_requests_total` (by outcome), `auction_bid_latency_seconds`, `auction_inflight_bids`, `auction_redis_breaker_open`, `auction_ws_dropped_clients_total`, and `auction_stream_dispatch_lag_ms`.

## Dashboard

Open `http://localhost:3000`. **Run Engine Tests** executes `go test` in `apps/api` and streams a report grouped by package. Each check has a plain-language title and a sentence about what it proved. Filter to failed, skipped, or passed, and print the report from the browser.

**Include Live Redis** points that run at `127.0.0.1:6379`, so the live Redis checks execute. Leave it off and those checks are skipped. The rest of the suite uses an in-memory Redis stand-in and does not need Docker.

The header polls the API `/healthz` and `/readyz`. The last report is kept in the temp directory and shown again on refresh.

## Test

```bash
pnpm --filter api test
pnpm --filter dashboard test
```

The API unit suite does not need Redis. The dashboard test checks that a `go test` JSON stream becomes the report the page renders.

Benchmarks talk to Redis. The load generator talks to a running API:

```bash
pnpm --filter api bench
pnpm --filter api load
pnpm --filter api test:all
```

`bench` uses `127.0.0.1:6379` unless `REDIS_ADDR` or `REDIS_ADDRS` is already set. `load` sends 1,000,000 bids from 512 workers to `127.0.0.1:8081`. Start the API first.

`test:all` runs `go vet` and the unit suite, runs `docker compose up -d` when Redis is not already listening, starts the API, then runs the live Redis test, `BenchmarkRedisPlaceBid`, one load pass, and three soak passes. It prints a short metrics snapshot and stops the Redis container it started. The API log is `auction_api.log` in the system temp directory.

| Variable | Default | Used by |
|---|---|---|
| `REQUESTS` | `1000000` | `test:all` load and soak |
| `CONCURRENCY` | `512` | `test:all` |
| `RPC_TIMEOUT_MS` | `500` | `test:all` |
| `SOAK_RUNS` | `3` | `test:all` |
| `REDIS_PORT` | `6379` | `test:all`, when it has to start Redis |
| `GRPC_ADDR` | `127.0.0.1:8081` | `test:all` load client |
| `HTTP_ADDR` | `127.0.0.1:8080` | `test:all` readiness and metrics |

`pnpm --filter api race` runs `go test -race`. It needs cgo, so `gcc` must be on `PATH`. On Windows that is `windows/amd64` with 64-bit MinGW GCC.

## Config

| Variable | Default |
|---|---|
| `AUCTION_GRPC_ADDR` | `:8081` |
| `AUCTION_HTTP_ADDR` | `:8080` |
| `REDIS_ADDRS` | `127.0.0.1:6379` |
| `REDIS_PASSWORD` | empty |
| `REDIS_DB` | `0` |
| `REDIS_POOL_SIZE` | `256` |
| `MAX_INFLIGHT_BIDS` | `100000` |
| `MAX_WS_QUEUE_DEPTH` | `2048` |
| `DEFAULT_AUCTION_DURATION` | `10m` |
| `STREAM_READ_COUNT` | `256` |
| `BID_IDEMPOTENCY_TTL` | `10m` |
| `BREAKER_FAILURE_THRESHOLD` | `20` |
| `BREAKER_OPEN_FOR` | `500ms` |
| `LOG_LEVEL` | `info` |
| `GRACEFUL_SHUTDOWN_TIMEOUT` | `10s` |
| `GOGC` | `100` |
| `GOMEMLIMIT_BYTES` | `0` (Go's own limit) |

Tests and benchmarks read `REDIS_ADDR` first, then the first entry in `REDIS_ADDRS`. The server reads `REDIS_ADDRS` only.
