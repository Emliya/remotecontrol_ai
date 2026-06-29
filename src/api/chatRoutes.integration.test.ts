import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { createChatRoutes } from './chatRoutes';
import { ServerConfig } from '../config';
import { PtyManager } from '../claude';
import { WSManager } from '../websocket/server';
import { SessionManager, PersistedSession } from '../sessions';

// Integration tests for POST/DELETE on /chat using stubbed collaborators.
// PtyManager is mocked by extending EventEmitter so the route's .on()/.emit()
// wiring against the real PtyManager still type-checks.

type RunPrintArgs = { message: string; sessionId?: string; projectPath?: string };

function makeMockPty(overrides: Partial<PtyManager> = {}): PtyManager {
  const emitter = new EventEmitter() as PtyManager;
  const stub = Object.assign(emitter, {
    runPrint: vi.fn(() => ({ ptyId: 'pty-1', sessionId: Promise.resolve('sess-1') })),
    kill: vi.fn(),
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    emit: emitter.emit.bind(emitter),
    ...overrides,
  });
  return stub as PtyManager;
}

function makeMockWs(): WSManager {
  return { startTurn: vi.fn(), broadcast: vi.fn() } as unknown as WSManager;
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
      permissionMode: 'acceptEdits',
    },
  };
}

function makeApp(config: ServerConfig, pty: PtyManager, ws: WSManager, sm: SessionManager) {
  const app = express();
  app.use(express.json());
  app.use(createChatRoutes(config, pty, ws, sm));
  return app;
}

describe('chatRoutes (integration)', () => {
  let config: ServerConfig;

  beforeEach(() => {
    config = makeConfig();
  });

  it('POST / returns 400 when message is missing', async () => {
    const pty = makeMockPty();
    const app = makeApp(config, pty, makeMockWs(), makeMockSessionManager());

    const res = await request(app).post('/').send({});
    expect(res.status).toBe(400);
    expect(pty.runPrint).not.toHaveBeenCalled();
  });

  it('POST / returns 404 when the referenced session does not exist', async () => {
    const pty = makeMockPty();
    const app = makeApp(config, pty, makeMockWs(), makeMockSessionManager());

    const res = await request(app).post('/').send({
      message: 'hello',
      sessionId: 'ghost',
      projectHash: 'ghosthash',
    });
    expect(res.status).toBe(404);
    expect(pty.runPrint).not.toHaveBeenCalled();
  });

  it('POST / for a new chat returns the Claude session id from init', async () => {
    const calls: RunPrintArgs[] = [];
    const pty = makeMockPty({
      runPrint: vi.fn((opts: RunPrintArgs) => {
        calls.push(opts);
        return { ptyId: 'pty-42', sessionId: Promise.resolve('sess-new') };
      }),
    });
    const ws = makeMockWs();
    const app = makeApp(config, pty, ws, makeMockSessionManager());

    const res = await request(app).post('/').send({ message: 'hello world' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ chatId: 'sess-new', ptyId: 'pty-42', sessionId: 'sess-new' });
    expect(calls[0]).toEqual({ message: 'hello world', sessionId: undefined, projectPath: undefined });
    expect(ws.startTurn).toHaveBeenCalledWith('sess-new');
  });

  it('POST / honors an explicit X-Chat-Id header', async () => {
    const pty = makeMockPty({
      runPrint: vi.fn(() => ({ ptyId: 'pty-7', sessionId: Promise.resolve('sess-x') })),
    });
    const app = makeApp(config, pty, makeMockWs(), makeMockSessionManager());

    const res = await request(app)
      .post('/')
      .set('X-Chat-Id', 'chat-custom')
      .send({ message: 'hi' });

    expect(res.status).toBe(200);
    expect(res.body.chatId).toBe('chat-custom');
    expect(res.body.sessionId).toBe('sess-x');
  });

  it('POST / resumes and persists when sessionId + projectHash are provided', async () => {
    // Create the session file so sessionExists passes.
    const tmpRoot = path.join(os.tmpdir(), `chat-routes-${Date.now()}`);
    const projectDir = path.join(tmpRoot, 'projects', 'realhash');
    fs.mkdirSync(projectDir, { recursive: true });
    fs.writeFileSync(
      path.join(projectDir, 'real.jsonl'),
      JSON.stringify({ type: 'user', message: { content: 'x' } }) + '\n',
    );
    const localConfig: ServerConfig = {
      ...config,
      claude: { ...config.claude, projectsDir: path.join(tmpRoot, 'projects') },
    };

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
    const calls: RunPrintArgs[] = [];
    const pty = makeMockPty({
      runPrint: vi.fn((opts: RunPrintArgs) => {
        calls.push(opts);
        return { ptyId: 'p1', sessionId: Promise.resolve('real') };
      }),
    });
    const sm = makeMockSessionManager({
      getSessionBySessionId: vi.fn().mockResolvedValue(undefined),
      createSession: vi.fn().mockResolvedValue(created),
    });
    const app = makeApp(localConfig, pty, makeMockWs(), sm);

    const res = await request(app).post('/').send({
      message: 'hi',
      sessionId: 'real',
      projectHash: 'realhash',
      projectPath: '/proj',
    });

    expect(res.status).toBe(200);
    expect(res.body.sessionId).toBe('real');
    expect(calls[0]).toEqual({ message: 'hi', sessionId: 'real', projectPath: '/proj' });
    expect(sm.createSession).toHaveBeenCalledWith('real', 'realhash', '/proj');
    expect(sm.addMessage).toHaveBeenCalledWith('remote-1', 'user', 'hi');
  });

  it('DELETE /:chatId kills the process and responds success', async () => {
    const pty = makeMockPty({
      runPrint: vi.fn(() => ({ ptyId: 'pty-d', sessionId: Promise.resolve('sess-d') })),
    });
    const app = makeApp(config, pty, makeMockWs(), makeMockSessionManager());

    await request(app).post('/').set('X-Chat-Id', 'chat-d').send({ message: 'hi' });

    const res = await request(app).delete('/chat-d');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true });
    expect(pty.kill).toHaveBeenCalledWith('pty-d');
  });

  it('DELETE /:chatId for an unknown chatId still returns success', async () => {
    const pty = makeMockPty();
    const app = makeApp(config, pty, makeMockWs(), makeMockSessionManager());

    const res = await request(app).delete('/unknown');
    expect(res.status).toBe(200);
    expect(pty.kill).not.toHaveBeenCalled();
  });
});
