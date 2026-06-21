# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

Mobile remote control server for Claude Code CLI. Provides a web UI to interact with Claude Code, manage sessions, and tunnel via ngrok.

## Commands

```bash
npm run dev        # Development with hot reload (tsx watch)
npm run build      # TypeScript compilation + copies src/web/static → dist/web/static
npm start          # Run production build (loads .env via dotenv/config)
npm test           # Run vitest in watch mode
npm run test:run   # Run vitest once (CI/non-interactive)

npx vitest run src/api/chatRoutes.test.ts   # Run a single test file
npx vitest run -t "session-busy"            # Run tests matching a name
```

Tests use **vitest** with `globals: true` (no need to import `describe/it/expect`) and live next to the code as `*.test.ts` / `*.integration.test.ts`. Collaborators (`PtyManager`, `WSManager`, `SessionManager`) are mocked — `PtyManager` is typically stubbed by extending `EventEmitter` so the route's `.on()/.emit()` wiring still type-checks. HTTP routes are tested with `supertest`.

## Architecture

```
src/
├── index.ts           # Express server entry point
├── config.ts          # Configuration from environment variables
├── auth/
│   └── authMiddleware.ts # Protects /api/*, skips /auth/login and /chat/stream
├── api/               # Express route handlers
│   ├── authRoutes.ts  # POST /login (token/password), GET /status
│   ├── sessionRoutes.ts # GET / (list), GET /:id/history, POST /:id/resume
│   ├── chatRoutes.ts  # POST / (spawn PTY), GET /stream (SSE, legacy), DELETE /:chatId
│   └── tunnelRoutes.ts   # GET /status, POST /start, POST /stop
├── claude/
│   ├── index.ts       # Exports
│   └── ptyManager.ts  # node-pty wrapper for Claude Code CLI
├── websocket/
│   ├── server.ts      # WebSocket server for real-time updates
│   └── ansiParser.ts  # Terminal ANSI output parser
├── sessions/
│   ├── index.ts       # Exports
│   ├── sessionScanner.ts  # Reads native ~/.claude/projects/*/*.jsonl
│   └── sessionManager.ts  # Persists to ~/.claude/remote-sessions/*.json
├── tunnel/
│   └── ngrokManager.ts # ngrok process manager
└── web/static/       # Frontend SPA (HTML/CSS/JS, no framework)
```

### Key Patterns

- **PTY Management**: `PtyManager` spawns Claude Code via node-pty with `--output-format stream-json --verbose`. Two modes: **print** (`--print`, single request-response then exit) and **persistent** (stays running, fed via `sendLine`). Resumes sessions with `--resume <sessionId>`. The `ready` Promise resolves on `system/init` event, readable content, or a 3s timeout fallback. Detects "Session already in use" and emits `session-busy`.
- **Two session stores (coexist)**:
  - `sessionScanner.ts` — read-only view of Claude's **native** `~/.claude/projects/<hash>/<sessionId>.jsonl`, grouped by project path, sorted by last active.
  - `sessionManager.ts` — our own `~/.claude/remote-sessions/<id>.json` for messages/status (active/paused/completed/busy). Written async during chat.
- **Real-time output, two channels**: the frontend uses **WebSocket** (`WSManager`). A **legacy SSE** endpoint `GET /api/chat/stream` still exists in `chatRoutes.ts` (and is still auth-whitelisted in `authMiddleware.ts`) but the UI does not consume it. Prefer WebSocket for new work.
- **Stream-json parsing, duplicated in 3 places**: `chatRoutes.ts`, `websocket/server.ts`, and `app.js` each maintain their own `parseStreamEvent` / ANSI noise filtering. Keep them in sync when changing event shapes (`MESSAGE`/`THINKING`/`STATUS`/`METADATA`).
- **ANSI Parsing**: `AnsiParser` strips ANSI codes, detects spinner animations, thinking blocks, and metadata for clean output to web UI.
- **Auth Middleware**: Protects `/api/*` routes, skips `/auth/login` and `/chat/stream`. Two modes: `token` (plaintext compare, default) and `password` (bcrypt helpers exist in `authMiddleware.ts` but the login flow is only partially wired).

### Configuration

Environment variables (see `.env.example`):
- `PORT` / `HOST` - Server binding (default `0.0.0.0:3000`)
- `AUTH_TYPE` - `token` or `password` (default `token`)
- `AUTH_TOKEN` - Secret token for token auth
- `AUTH_USERNAME` / `AUTH_PASSWORD_HASH` - For password auth
- `CLAUDE_CONFIG_DIR` - Claude config directory (default: `~/.claude`)
- `CLAUDE_CLI_PATH` - Path to `claude` binary (default: `claude`, or the npm `claude.cmd` on Windows)

Note: on Windows, `ptyManager.ts` currently bypasses `CLAUDE_CLI_PATH` and spawns a **hardcoded** `C:\Users\LiZhi\...\claude.exe` path — this breaks for other users/machines and should be reconciled with the config.

### API Routes

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/auth/login` | Token/password login → returns token |
| GET | `/api/auth/status` | Check current auth |
| GET | `/api/sessions` | List native sessions grouped by project |
| GET | `/api/sessions/:id/history?projectHash=` | Read session history from `.jsonl` |
| POST | `/api/sessions/:id/resume` | Return history for a resume (no PTY spawn) |
| POST | `/api/chat` | Spawn/resume a persistent PTY and send a message |
| GET | `/api/chat/stream?chatId=` | **Legacy** SSE output channel (UI uses WebSocket) |
| DELETE | `/api/chat/:chatId` | Kill the PTY for a chat |
| GET/POST | `/api/tunnel/{status,start,stop}` | ngrok management |

### Data Flow

1. User authenticates via web UI (`POST /api/auth/login`) → receives token, stored in `localStorage`
2. Sessions screen loads from native `~/.claude/projects/*/*.jsonl` (`GET /api/sessions`)
3. User clicks session → UI loads its history (`GET /api/sessions/:id/history`) into the chat screen. **No resume endpoint is called here** — the old `/api/chat/resume` was removed.
4. User sends the first message → `POST /api/chat` → `PtyManager.spawnInteractive(persistent=true)` with `--resume <sessionId>`, then `sendLine(message)`. Response returns `chatId`/`ptyId`, and the UI opens a WebSocket.
5. Claude output flows as PTY `stream-event`/`output` → `WSManager` parses stream-json → broadcasts `MESSAGE`/`THINKING`/`STATUS`/`METADATA` to the UI. Messages are also persisted to `sessionManager`.
6. UI renders messages, collapsible thinking blocks, status indicators, and quick-replies parsed from option lists.