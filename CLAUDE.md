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

npx vitest run src/websocket/streamParser.test.ts   # Run a single test file
npx vitest run -t "not truncated"                    # Run tests matching a name
```

Tests use **vitest** and live next to the code as `*.test.ts` / `*.integration.test.ts`. Note `tsc` (and `npm run build`) compiles the test files too, so they import `describe/it/expect` from `vitest` even though `globals: true` is set for the runtime. Collaborators (`PtyManager`, `WSManager`, `SessionManager`) are mocked — `PtyManager` is stubbed by extending `EventEmitter` so the route's `.on()/.emit()` wiring still type-checks (its `runPrint` is a `vi.fn`); `WSManager` is a plain object with `startTurn`/`broadcast`. HTTP routes are tested with `supertest`.

## Architecture

```
src/
├── index.ts           # Express server entry point
├── config.ts          # Configuration from environment variables
├── auth/
│   └── authMiddleware.ts # Protects /api/*, skips only /auth/login
├── api/               # Express route handlers
│   ├── authRoutes.ts  # POST /login (token/password), GET /status
│   ├── sessionRoutes.ts # GET / (list), GET /:id/history, POST /:id/resume
│   ├── chatRoutes.ts  # POST / (run one print turn), DELETE /:chatId
│   └── tunnelRoutes.ts   # GET /status, POST /start, POST /stop
├── claude/
│   ├── index.ts       # Exports
│   └── ptyManager.ts  # Spawns the Claude CLI in headless print mode (child_process)
├── websocket/
│   ├── server.ts      # WebSocket server for real-time updates (keyed by chatId)
│   └── streamParser.ts # Single stream-json → ParsedEvent mapper
├── sessions/
│   ├── index.ts       # Exports
│   ├── sessionScanner.ts  # Reads native ~/.claude/projects/*/*.jsonl
│   └── sessionManager.ts  # Persists to ~/.claude/remote-sessions/*.json
├── tunnel/
│   └── ngrokManager.ts # ngrok process manager
└── web/static/       # Frontend SPA (HTML/CSS/JS, no framework)
```

### Key Patterns

- **Headless print mode (one process per turn)**: `PtyManager.runPrint()` spawns the Claude CLI via `child_process.spawn` (piped stdio, **not** a PTY) with `--print --output-format stream-json --verbose --include-partial-messages --permission-mode <mode>`. The user message is fed on **stdin**; multi-turn continuity is via `--resume <sessionId>`. Each turn is a fresh short-lived process — the prompt cache is reused across turns within its ~5-min TTL, so this is cost-equivalent to a long-lived process for active chats. stdout is parsed as **NDJSON** (line-buffered across chunks) and re-emitted as `stream-event`; `session_id` is captured from the `system/init` event and exposed via the `runPrint` result promise. **Why not interactive/PTY**: `--output-format stream-json` only works with `--print`; in interactive mode the CLI renders its TUI and the flag is ignored, which is what caused the old output-scraping/truncation bugs.
- **Two session stores (coexist)**:
  - `sessionScanner.ts` — read-only view of Claude's **native** `~/.claude/projects/<hash>/<sessionId>.jsonl`, grouped by project path, sorted by last active.
  - `sessionManager.ts` — our own `~/.claude/remote-sessions/<id>.json` for messages/status (active/paused/completed/busy). Written async during chat.
- **Real-time output (WebSocket, keyed by chatId)**: `chatRoutes` parses each turn's stream-json with `createStreamParser()` and pushes `ParsedEvent`s to `WSManager.broadcast(chatId, evt)`; it also persists the final reply to `sessionManager`. The WS channel is keyed by **chatId** (stable across turns, so a client subscribes once) and keeps a short per-chat replay buffer flushed on `subscribe` — this covers the first-turn race where the client connects just after a turn starts. `startTurn(chatId)` resets the buffer each turn.
- **Single stream-json parser**: `websocket/streamParser.ts` is the one place that maps real CLI event shapes to UI events. Real shapes (with `--include-partial-messages`): assistant text streams as `{type:"stream_event",event:{type:"content_block_delta",delta:{type:"text_delta",text}}}`; the turn ends with `{type:"result",result:"<full text>"}` → emitted as a `DONE` event. UI event types: `MESSAGE`/`THINKING`/`STATUS`/`METADATA`/`DONE`. (The old `AnsiParser` and the duplicated `parseStreamEvent` copies were removed.)
- **Auth Middleware**: Protects `/api/*` routes, skips only `/auth/login`. Two modes: `token` (plaintext compare, default) and `password` (bcrypt helpers exist in `authMiddleware.ts` but the login flow is only partially wired).

### Configuration

Environment variables (see `.env.example`):
- `PORT` / `HOST` - Server binding (default `0.0.0.0:3000`)
- `AUTH_TYPE` - `token` or `password` (default `token`)
- `AUTH_TOKEN` - Secret token for token auth
- `AUTH_USERNAME` / `AUTH_PASSWORD_HASH` - For password auth
- `CLAUDE_CONFIG_DIR` - Claude config directory (default: `~/.claude`)
- `CLAUDE_CLI_PATH` - Path to `claude` binary (default: `claude`, or the npm `claude.cmd` on Windows). `ptyManager` runs `.cmd`/`.bat` shims through the shell automatically.
- `PERMISSION_MODE` - Passed to `claude --permission-mode` for the headless turns. One of `acceptEdits` (default) | `auto` | `bypassPermissions` | `default` | `dontAsk` | `plan`. `acceptEdits` auto-approves file edits while still gating risky Bash; `bypassPermissions` skips all checks (dangerous on a public tunnel). Per-action approval prompts in the UI are not implemented (would need the stream-json bidirectional control protocol).

### API Routes

| Method | Path | Purpose |
|---|---|---|
| POST | `/api/auth/login` | Token/password login → returns token |
| GET | `/api/auth/status` | Check current auth |
| GET | `/api/sessions` | List native sessions grouped by project |
| GET | `/api/sessions/:id/history?projectHash=` | Read session history from `.jsonl` |
| POST | `/api/sessions/:id/resume` | Return history for a resume (no PTY spawn) |
| POST | `/api/chat` | Run one headless print turn; returns `{chatId, ptyId, sessionId}` |
| DELETE | `/api/chat/:chatId` | Kill the process for a chat |
| GET/POST | `/api/tunnel/{status,start,stop}` | ngrok management |

### Data Flow

1. User authenticates via web UI (`POST /api/auth/login`) → receives token, stored in `localStorage`
2. Sessions screen loads from native `~/.claude/projects/*/*.jsonl` (`GET /api/sessions`)
3. User clicks session → UI loads its history (`GET /api/sessions/:id/history`) into the chat screen. **No resume endpoint is called here** — the old `/api/chat/resume` was removed.
4. User sends a message → `POST /api/chat` → `PtyManager.runPrint()` spawns `claude --print … [--resume <sessionId>]` and feeds the message on stdin. For a new chat the response waits for the `system/init` event to return the Claude `sessionId` (so the next turn can resume); the UI stores it and opens a WebSocket. Every subsequent message is another `POST /api/chat` (a fresh print turn), not a WS `input`.
5. `chatRoutes` parses the turn's stream-json (`createStreamParser`) → `WSManager.broadcast(chatId, …)` emits `MESSAGE`(streaming)/`THINKING`/`STATUS`/`METADATA`, then `DONE` (full authoritative text from the `result` event). The final reply is persisted to `sessionManager`.
6. UI streams assistant text into one bubble per turn, finalizes on `DONE`, and renders collapsible thinking blocks, status indicators, and quick-replies parsed from option lists in the finalized reply.