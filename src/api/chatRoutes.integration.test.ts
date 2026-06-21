import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { createChatRoutes } from './chatRoutes';
import { ServerConfig } from '../config';
import { PtyManager } from '../claude';
import { WSManager } from '../websocket/server';
import { SessionManager, PersistedSession } from '../sessions';

// Integration tests for POST/DELETE on /chat using stubbed collaborators.
// PtyManager is mocked by extending EventEmitter so the route's .on()/.emit()
// wiring against real PtyManager still type-checks.

type SpawnArgs = {
  cwd?: string;
  sessionId?: string;
  prompt?: string;
  persistent: boolean;
};

function makeMockPty(overrides: Partial<PtyManager> = {}): PtyManager {
  const emitter = new EventEmitter() as PtyManager;
  // Bind the EventEmitter methods the route relies on
  const stub = Object.assign(emitter, {
    spawnInteractive: vi.fn(),
    sendLine: vi.fn().mockResolvedValue(undefined),
    sendInput: vi.fn().mockResolvedValue(undefined),
    kill: vi.fn(),
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    emit: emitter.emit.bind(emitter),
    ...overrides,
  });
  return stub;
}

function makeMockSessionManager(overrides: Partial<SessionManager> = {}): SessionManager {
  return {
    getSessionBySessionId: vi.fn().mockResolvedValue(undefined),
    createSession: vi.fn(),
    addMessage: vi.fn().mockResolvedValue(undefined),
    updateStatus: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as unknown as SessionManager;
}

function makeConfig(): ServerConfig {
  return {
    port: 3000,
    host: 'localhost',
    auth: { type: 'token', token: 't' },
    claude: {
      cliPath: 'claude',
      configDir: '/tmp',
      projectsDir: '/tmp/projects',
      historyFile: '/tmp/h.jsonl',
    },
  };
}

describe('chatRoutes (integration)', () => {
  let config: ServerConfig;

  beforeEach(() => {
    config = makeConfig();
  });

  it('POST / returns 400 when message is missing', async () => {
    const pty = makeMockPty();
    const ws = {} as unknown as WSManager;
    const sm = makeMockSessionManager();
    const app = express();
    app.use(express.json());
    app.use(createChatRoutes(config, pty, ws, sm));

    const res = await request(app).post('/').send({});
    expect(res.status).toBe(400);
    expect(pty.spawnInteractive).not.toHaveBeenCalled();
  });

  it('POST / returns 404 when the referenced session does not exist', async () => {
    const pty = makeMockPty();
    const ws = {} as unknown as WSManager;
    const sm = makeMockSessionManager();
    const app = express();
    app.use(express.json());
    app.use(createChatRoutes(config, pty, ws, sm));

    // config points projectsDir at /tmp/projects/<hash>/<id>.jsonl which doesn't exist
    const res = await request(app).post('/').send({
      message: 'hello',
      sessionId: 'ghost',
      projectHash: 'ghosthash',
    });
    expect(res.status).toBe(404);
    expect(pty.spawnInteractive).not.toHaveBeenCalled();
  });

  it('POST / returns 409 when the PTY reports the session is busy', async () => {
    // Build `ready` so the rejection is produced inside a then() callback:
    // the promise only rejects once something awaits it, which prevents an
    // unhandled-rejection warning before the route attaches its handler.
    const pty = makeMockPty({
      spawnInteractive: vi.fn().mockImplementation(async () => ({
        ptyId: 'pty-1',
        ready: Promise.resolve().then(() => {
          throw new Error('Session is already in use by another process');
        }),
      })),
    });
    const ws = {} as unknown as WSManager;
    const sm = makeMockSessionManager();
    const app = express();
    app.use(express.json());
    app.use(createChatRoutes(config, pty, ws, sm));

    const res = await request(app).post('/').send({ message: 'hi' });
    expect(res.status).toBe(409);
  });

  it('POST / spawns a persistent PTY, sends the line, and returns chatId/ptyId', async () => {
    const spawnCalls: SpawnArgs[] = [];
    const pty = makeMockPty({
      spawnInteractive: vi.fn(async (cwd?: string, sessionId?: string, prompt?: string, persistent = false) => {
        spawnCalls.push({ cwd, sessionId, prompt, persistent });
        return { ptyId: 'pty-42', ready: Promise.resolve() };
      }),
    });
    const ws = {} as unknown as WSManager;
    const sm = makeMockSessionManager();
    const app = express();
    app.use(express.json());
    app.use(createChatRoutes(config, pty, ws, sm));

    const res = await request(app)
      .post('/')
      .set('X-Chat-Id', 'chat-custom')
      .send({ message: 'hello world' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ chatId: 'chat-custom', ptyId: 'pty-42' });

    // Spawned in persistent mode
    expect(spawnCalls[0].persistent).toBe(true);
    // The message was forwarded to the PTY after readiness
    expect(pty.sendLine).toHaveBeenCalledWith('pty-42', 'hello world');
  });

  it('POST / persists messages when sessionId + projectHash are provided', async () => {
    // Create the session file so sessionExists passes.
    const tmpRoot = path.join(os.tmpdir(), `chat-routes-${Date.now()}`);
    const tmpProjectsRoot = path.join(tmpRoot, 'projects');
    const projectDir = path.join(tmpProjectsRoot, 'realhash');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, 'real.jsonl'),
      JSON.stringify({ type: 'user', message: { content: 'x' } }) + '\n',
    );
    const localConfig: ServerConfig = { ...config, claude: { ...config.claude, projectsDir: tmpProjectsRoot } };

    const created: PersistedSession = {
      id: 'remote-1',
      sessionId: 'real',
      projectHash: 'realhash',
      projectPath: '/proj',
      messages: [],
      createdAt: '2024-01-01T00:00:00Z',
      lastActive: '2024-01-01T00:00:00Z',
      status: 'active',
    };
    const pty = makeMockPty({
      spawnInteractive: vi.fn().mockResolvedValue({ ptyId: 'p1', ready: Promise.resolve() }),
    });
    const ws = {} as unknown as WSManager;
    const sm = makeMockSessionManager({
      getSessionBySessionId: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue(created),
    });
    const app = express();
    app.use(express.json());
    app.use(createChatRoutes(localConfig, pty, ws, sm));

    const res = await request(app).post('/').send({
      message: 'hi',
      sessionId: 'real',
      projectHash: 'realhash',
      projectPath: '/proj',
    });

    expect(res.status).toBe(200);
    expect(sm.createSession).toHaveBeenCalledWith('real', 'realhash', '/proj');
    // user message persisted
    expect(sm.addMessage).toHaveBeenCalledWith('remote-1', 'user', 'hi');
  });

  it('DELETE /:chatId kills the PTY and responds success', async () => {
    const pty = makeMockPty({
      spawnInteractive: vi.fn().mockResolvedValue({ ptyId: 'pty-d', ready: Promise.resolve() }),
    });
    const ws = {} as unknown as WSManager;
    const sm = makeMockSessionManager();
    const app = express();
    app.use(express.json());
    app.use(createChatRoutes(config, pty, ws, sm));

    // Establish the chat first so it exists in activeChats
    await request(app).post('/').set('X-Chat-Id', 'chat-d').send({ message: 'hi' });

    const res = await request(app).delete('/chat-d');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(pty.kill).toHaveBeenCalledWith('pty-d');
  });

  it('DELETE /:chatId for an unknown chatId still returns success', async () => {
    const pty = makeMockPty();
    const ws = {} as unknown as WSManager;
    const sm = makeMockSessionManager();
    const app = express();
    app.use(express.json());
    app.use(createChatRoutes(config, pty, ws, sm));

    const res = await request(app).delete('/unknown');
    expect(res.status).toBe(200);
    expect(pty.kill).not.toHaveBeenCalled();
  });
});
