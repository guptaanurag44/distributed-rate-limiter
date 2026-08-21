# Distributed Rate Limiting API Gateway

A stateless API Gateway implementing distributed rate limiting with Redis and atomic Lua scripting, with end-to-end testing and verification.

![Node.js](https://img.shields.io/badge/node.js-339933?style=for-the-badge&logo=nodedotjs&logoColor=white)
![Express.js](https://img.shields.io/badge/express.js-000000?style=for-the-badge&logo=express&logoColor=white)
![Redis](https://img.shields.io/badge/redis-DC382D?style=for-the-badge&logo=redis&logoColor=white)
![Docker](https://img.shields.io/badge/docker-2496ED?style=for-the-badge&logo=docker&logoColor=white)
![JavaScript](https://img.shields.io/badge/javascript-F7DF1E?style=for-the-badge&logo=javascript&logoColor=black)

---

## Overview

This project is a stateless API Gateway that enforces per-client rate limits in front of a backend service, using a **token bucket algorithm** backed by **Redis** for shared, distributed state across multiple gateway instances. The core correctness guarantee — no client can exceed their limit even under concurrent requests hitting different gateway instances — comes from running the entire check-and-consume operation as a single **atomic Redis Lua script**.

---

## Repository Highlights

- Full request pipeline: metrics → rate-limit policy resolution → atomic Redis check → reverse proxy to backend
- Token bucket algorithm implemented twice — atomically in Redis via Lua, and as a JS fallback for high availability
- Tiered rate-limit policies: per-API-key, per-endpoint, and combined key+endpoint, resolved by specificity
- **Found and fixed a real bug**: an unbounded Redis reconnect strategy caused the gateway to hang indefinitely on startup if Redis was unreachable — fixed with a bounded `Promise.race` timeout for deliberate fail-open startup behavior
- Fully containerized with Docker Compose — gateway, backend, and Redis with health checks and persistent storage
- Verified correctness by inspecting actual token-bucket state directly inside Redis (`HGETALL`), not just status codes

---

## Architecture

```
                         Client Requests
                                │
                                ▼
                ┌───────────────────────────────┐
                │      API Gateway (Stateless)   │
                │  ┌──────────────────────────┐  │
                │  │   Metrics Middleware      │  │
                │  └────────────┬─────────────┘  │
                │               │                │
                │  ┌────────────▼─────────────┐  │
                │  │  Rate Limiting Middleware │  │
                │  │  - Policy Resolution      │  │
                │  │  - Token Bucket Check     │  │
                │  └────────────┬─────────────┘  │
                │               │                │
                │  ┌────────────▼─────────────┐  │
                │  │       RateLimiter         │  │
                │  │  ┌─────────┐ ┌──────────┐ │  │
                │  │  │  Redis  │ │In-Memory │ │  │
                │  │  │(Primary)│ │(Fallback)│ │  │
                │  │  └────┬────┘ └──────────┘ │  │
                │  └───────┼──────────────────┘  │
                │          │                     │
                │  ┌───────▼──────────────────┐  │
                │  │    Proxy Middleware       │  │
                │  └───────┬──────────────────┘  │
                └──────────┼─────────────────────┘
                           │
                           ▼
                ┌─────────────────────┐
                │   Backend Service    │
                └─────────────────────┘

                ┌──────────────────────┐
                │        Redis          │
                │  Shared State, Lua     │
                │  Scripts, Atomic Ops   │
                └──────────────────────┘
```

**Component overview**

| Component | Role |
|---|---|
| API Gateway | Stateless Express server — the only public entry point |
| Rate Limiter | Token bucket, backed by Redis with an in-memory fallback |
| Redis | Shared state store, enables consistent limits across gateway instances |
| Backend Service | The API being protected — the gateway forwards `/api/*` traffic here |
| Metrics Collector | Request counts and latency, exposed via `/metrics` |

---

## Algorithm Choice & Tradeoffs

**Why Token Bucket**

| Algorithm | Pros | Cons | Verdict |
|---|---|---|---|
| Fixed Window | Simple, low memory | Uncontrolled burst at window boundaries — can allow ~2x the intended rate | Rejected |
| Sliding Window Log | Very accurate | Memory grows with request count | Rejected |
| Leaky Bucket | Smooth, constant output | Disallows legitimate bursts entirely | Rejected |
| **Token Bucket** | Deliberate burst allowance + steady sustained rate, O(1) memory per key | Slightly more moving parts | **Chosen** |

Token bucket is the only one of these that treats "burst allowance" as a first-class concept — the bucket's capacity *is* the burst size, and the refill rate is the sustained rate afterward. Implementation uses **lazy refill**: tokens are computed on-demand from elapsed time at request time, rather than via a background timer ticking every bucket every second.

**Why Redis + Lua, not just Redis**

A rate-limit check is a classic *check-then-act* pattern: read the current token count, decide, then write the new count. Done as separate Redis calls from application code, two concurrent requests can both read the same "before" state and both be allowed — a race condition. Running the entire read-compute-write sequence as one Redis Lua script makes it **atomic**: Redis guarantees the whole script executes as a single, uninterruptible unit, so no other client's request can interleave in the middle of it.

---

## Quick Start

**Using Docker Compose (recommended)**

```bash
docker-compose up -d
docker-compose ps
docker-compose logs -f gateway
```

The gateway is available at `http://localhost:3000`, the backend at `http://localhost:3001`, Redis at `localhost:6379`.

**Local development**

```bash
npm install
cp .env.example .env
npm start
# or, with auto-restart on change:
npm run dev
```

---

## Configuration

Environment variables, set via `.env`:

```bash
# Redis
REDIS_HOST=localhost
REDIS_PORT=6379
REDIS_PASSWORD=

# Gateway
GATEWAY_PORT=3000
BACKEND_SERVICE_URL=http://localhost:3001

# Rate limiting
FAIL_OPEN_ON_REDIS_ERROR=false
DEFAULT_RATE_LIMIT_CAPACITY=100
DEFAULT_RATE_LIMIT_REFILL_RATE=10
```

---

## Rate Limiting Policies

Policies live in `src/middleware/rateLimitMiddleware.js` and resolve in priority order — most specific match wins:

**1. Combined (API key + endpoint)** — highest priority
```js
'key-abc123:/api/users': { capacity: 20, refillRate: 2 }
```

**2. Per endpoint**
```js
'/api/orders': { capacity: 30, refillRate: 3 }
```

**3. Per API key**
```js
'key-xyz789': { capacity: 200, refillRate: 20 }
```

**4. Default** — falls back to API key or client IP if nothing else matches.

**Priority order:** `Combined → Endpoint → API Key → Default`

---

## Failure Handling

**Redis unavailability**

| Mode | Behavior | When to use |
|---|---|---|
| Fail-open | Falls back to in-memory rate limiting per gateway instance — less globally accurate, stays available | Public/read-heavy APIs where an outage hurts more than brief under-protection |
| Fail-closed (default here) | Rejects requests with `503` until Redis recovers | Systems where bypassing rate limiting is unacceptable |

A background loop checks Redis availability every 30 seconds and automatically reconnects (and reloads the cached Lua script, in case Redis restarted) once it's healthy again.

**Startup reliability — a bug I found and fixed**

The original reconnect strategy always returned a retry delay, never signaling "give up." Combined with an unbounded `await client.connect()`, this meant that if Redis was unreachable when the gateway started, it would **hang indefinitely** instead of falling back — the server would never even begin listening. Fixed by racing the connection attempt against a bounded timeout with `Promise.race`, so the gateway now deliberately gives up after 5 seconds and boots in fallback mode if Redis isn't ready yet.

---

## Horizontal Scaling

The gateway holds no durable state of its own — every piece of data that needs to persist or be shared across instances lives in Redis. This is what makes it safe to run multiple gateway instances behind a load balancer: any instance can crash, restart, or be replaced freely without losing correctness, since none of them were ever the source of truth.

```
                    Load Balancer
                          │
        ┌─────────────────┼─────────────────┐
        │                 │                 │
   Gateway 1          Gateway 2          Gateway 3
        │                 │                 │
        └─────────────────┼─────────────────┘
                          │
                      Redis (shared)
```

For Redis itself at scale, Redis Cluster or Sentinel provides high availability — with the caveat that this Lua script's atomicity is only guaranteed per-key, per-shard, which this design already respects (the script only ever touches one key).

---

## API Endpoints

**Gateway**
| Route | Description |
|---|---|
| `GET /health` | Health check — not rate limited |
| `GET /metrics` | Observability metrics — not rate limited |
| `GET/POST /api/*` | Proxied to the backend service — rate limited |

**Backend (example service)**
| Route | Description |
|---|---|
| `GET /api/users` | List users |
| `GET /api/orders` | List orders |
| `POST /api/orders` | Create an order |

---

## Testing

```bash
# unit tests
npm test

# verify rate limiting manually
for i in {1..60}; do
  curl -s -o /dev/null -w "%{http_code}\n" http://localhost:3000/api/users
done
# expect 200 x 50, then 429

# check headers on an allowed request
curl -v http://localhost:3000/api/orders 2>&1 | grep -i ratelimit

# metrics
curl http://localhost:3000/metrics
```

**Verification beyond HTTP status codes** — correctness was also confirmed by inspecting Redis's actual internal state directly:
```bash
docker exec -it rate-limit-redis redis-cli HGETALL "endpoint:/api/orders"
# 1) "tokens"      2) "0"
# 3) "last_refill" 4) "<timestamp>"
```
This confirms the atomic Lua script's math matches the algorithm exactly, not just that the client-facing behavior happened to look right.

---

## Observability

`GET /metrics` returns:
```json
{
  "total_requests": 150,
  "allowed_requests": 100,
  "blocked_requests": 50,
  "redis_failures": 0,
  "average_request_latency_ms": 15,
  "redis_available": true
}
```

---

## Project Structure

```
.
├── src/
│   ├── config/index.js          # env-based settings, single source of truth
│   ├── redis/client.js          # single shared Redis connection (singleton)
│   ├── metrics/metrics.js       # request counters (singleton)
│   ├── middleware/
│   │   ├── rateLimitMiddleware.js   # policy resolution + enforcement
│   │   └── metricsMiddleware.js
│   ├── rateLimiter/
│   │   ├── index.js             # RateLimiter — switches Redis <-> in-memory
│   │   ├── redisRateLimiter.js  # calls the Lua script via evalSha
│   │   ├── inMemoryRateLimiter.js
│   │   └── lua-script.js        # the atomic token bucket, runs inside Redis
│   └── index.js                 # entry point — wires everything together
├── backend/                     # example/mock backend service
├── Dockerfile
├── docker-compose.yml
└── README.md
```

---

## Known Limitations

Honestly naming these rather than glossing over them:

- **Metrics gap** — the reverse proxy writes responses via Node's raw `res.write()`/`res.end()`, which bypasses the metrics middleware's `res.send` hook, so actual proxied backend traffic may not be fully reflected in latency/allowed-request stats.
- **`/metrics` has no authentication** — it exposes aggregate, system-wide traffic stats and Redis health to anyone who can reach the gateway.
- **`NOSCRIPT` not specifically handled** — a Redis restart clearing its script cache is treated like any other Redis failure rather than being detected and recovered from directly.
- **Policies are hardcoded** — changing a client's rate limit currently requires a code change and redeploy, not a config update.

## What I'd Add For Production

- Authentication layer on `/metrics` and the gateway itself
- Move rate-limit policies into a database or config service, looked up (and cached) per request
- Fix the proxy/metrics tracking gap by listening on `res.on('finish', ...)` instead of wrapping `res.send`
- Circuit breaker pattern around Redis calls, with proper `NOSCRIPT` recovery
- Redis Cluster/Sentinel for high availability of the shared state store