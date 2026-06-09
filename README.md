# Morph

**A mobile terminal for [Claude Code](https://docs.anthropic.com/en/docs/claude-code).**

See your Mac's Claude Code sessions on your phone, and message them from anywhere.
Morph wraps each terminal pane in a transparent PTY relay so your phone gets a
live, tappable mirror of every session — with a spatial grid that matches your
on-screen layout.

> Self-hosted and single-user by design: you run the relay on your own Mac and
> connect your own phone to it. Nothing is sent to a third party.

## Features

- **Live session mirror** — every Claude Code pane streams to your phone in real time.
- **Spatial grid** — a multi-pane view that mirrors your terminal layout.
- **Send from anywhere** — type a reply on your phone; it goes straight to the right pane.
- **Content review inbox** — approve/reject queued items and answer questions from a unified list (optional integration).
- **Installable PWA** — add to home screen, works offline-first.

## Quick Start

**Prerequisites:** macOS, Node.js >= 20, [Claude Code](https://docs.anthropic.com/en/docs/claude-code), and a terminal that exposes panes (e.g. [Ghostty](https://ghostty.org) or [WezTerm](https://wezfurlong.org/wezterm/)).

```bash
git clone https://github.com/mkmkkkkk/morph
cd morph
make install
```

Configure secrets (never commit these):

```bash
cp relay/.env.example relay/.env
# edit relay/.env: set a STRONG STATIC_TOKEN and a random JWT_SECRET
```

Start the relay, then in each terminal pane run the wrapper instead of `claude`:

```bash
make start          # relay + worker (PM2)
morph-claude        # in each pane, instead of 'claude'
```

Open `http://<your-mac-ip>:3001` on your phone and enter your `STATIC_TOKEN`.

### Make targets

| Command | Purpose |
|---------|---------|
| `make start` | Start relay + worker |
| `make stop` | Stop all |
| `make restart` | Restart all |
| `make status` | Show process status |
| `make logs` | Tail logs |
| `make update` | Pull latest + restart |
| `make uninstall` | Remove Morph |

### Remote access (optional)

For access outside your LAN, put a tunnel in front of `localhost:3001`:
[Cloudflare Tunnel](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/),
[ngrok](https://ngrok.com/), or any reverse proxy. Set `CORS_ORIGINS` in
`relay/.env` to your public origin.

## Architecture

```
┌─────────────┐         ┌──────────────────┐         ┌──────────────────┐
│  Phone PWA  │ ──────► │  Morph Relay     │ ◄────── │  PTY Wrapper     │
│  (web/)     │ ◄────── │  (relay/)        │ ──────► │  morph-claude    │
│             │  WS     │  Fastify + S.IO  │  S.IO   │  (cli/)          │
└─────────────┘         └──────────────────┘         └──────────────────┘
                               │
                        JSONL matching + fs.watch + tty-preload
```

Data flow:
1. **Wrapper** (`cli/`) spawns Claude in a PTY, buffers all output, forwards it to the relay — it does no parsing.
2. **Relay** (`relay/`) accumulates PTY text, matches it to the session's JSONL transcript, and preloads it to the phone.
3. **Phone** (`web/`) shows preloaded data instantly on tap and subscribes for live updates.

Routing is **TTY-based**, not session-ID-based.

## Components

| Directory | Description |
|-----------|-------------|
| `cli/` | `morph-claude.mjs` — transparent PTY wrapper, forward-only |
| `relay/` | Fastify + Socket.IO relay: TTY routing, JSONL matching, layout detection, auth, rate limiting, watchdog |
| `web/` | React + Vite PWA — the phone interface |
| `worker/` | Optional remote worker that runs sessions on another machine |
| `app/` | Expo/React Native client (legacy; the PWA in `web/` is the primary client) |
| `hub/` | Optional standalone push/tunnel hub |

## Security

Morph relays input to command-executing Claude Code sessions, so treat the relay
as sensitive:

- **Auth** — all API + WebSocket endpoints require a Bearer token (`STATIC_TOKEN`),
  or a JWT issued via the approval flow. Set a strong, random `STATIC_TOKEN`.
- **Rotate the token** — `node relay/scripts/rotate-token.mjs` generates a 256-bit
  token and rewrites `.env`; then restart the relay and re-enter it on each device.
- **Rate limiting** — public endpoints are rate-limited per real client IP, with a
  tighter limit on the auth endpoint.
- **Never commit `.env`** — it is gitignored. `*.env.example` files hold placeholders only.

## Configuration

Key environment variables (see `relay/.env.example`):

| Var | Purpose |
|-----|---------|
| `STATIC_TOKEN` | Bearer token the PWA uses to authenticate (set a strong value) |
| `JWT_SECRET` | Secret for issued JWTs (required) |
| `PORT` | Relay port (default 3001) |
| `CORS_ORIGINS` | Comma-separated allowed origins |
| `WORKER_TOKEN` | Token a remote worker uses to connect |
| `NERVE_DIR` | Optional: path to a content-queue integration (feature no-ops if unset) |
| `NERVE_LOCK_PATH` / `HELM_LOCK_PATH` | Optional: named-session lock files to tag specific panes |

## License

[MIT](./LICENSE) © Michael Yang
