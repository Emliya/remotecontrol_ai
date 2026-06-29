import { describe, it, expect, beforeEach } from 'vitest';
import express, { Request, Response } from 'express';
import cookieParser from 'cookie-parser';
import request from 'supertest';
import { createAuthMiddleware, validatePassword, hashPassword } from './authMiddleware';
import { ServerConfig } from '../config';

// Helper: build a minimal app with the middleware mounted under /api, plus a
// couple of probe routes that mirror the real path-based skips. cookie-parser
// is included to match the real app wiring so cookie-based auth can be tested.
function buildApp(config: ServerConfig) {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use('/api', createAuthMiddleware(config));

  // A normal protected route
  app.get('/api/protected', (_req: Request, res: Response) => res.json({ ok: true }));

  // Routes that the middleware must skip (mirror real auth login + chat stream)
  app.post('/api/auth/login', (_req: Request, res: Response) => res.json({ skipped: true }));
  app.get('/api/chat/stream', (_req: Request, res: Response) => res.json({ skipped: true }));

  return app;
}

describe('createAuthMiddleware - token mode', () => {
  const config: ServerConfig = {
    port: 3000,
    host: 'localhost',
    auth: { type: 'token', token: 'correct-token' },
    claude: { cliPath: 'claude', configDir: '/tmp', projectsDir: '/tmp/projects', historyFile: '/tmp/h.jsonl', permissionMode: 'acceptEdits' },
  };

  it('rejects requests with no token (401)', async () => {
    const res = await request(buildApp(config)).get('/api/protected');
    expect(res.status).toBe(401);
  });

  it('rejects requests with the wrong bearer token (401)', async () => {
    const res = await request(buildApp(config))
      .get('/api/protected')
      .set('Authorization', 'Bearer wrong-token');
    expect(res.status).toBe(401);
  });

  it('accepts a correct Bearer token', async () => {
    const res = await request(buildApp(config))
      .get('/api/protected')
      .set('Authorization', 'Bearer correct-token');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
  });

  it('accepts a correct token sent via sessionToken cookie', async () => {
    const res = await request(buildApp(config))
      .get('/api/protected')
      .set('Cookie', ['sessionToken=correct-token']);
    expect(res.status).toBe(200);
  });

  it('skips auth for /auth/login', async () => {
    const res = await request(buildApp(config)).post('/api/auth/login').send({});
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ skipped: true });
  });

  it('no longer whitelists /chat/stream (legacy SSE endpoint removed)', async () => {
    const res = await request(buildApp(config)).get('/api/chat/stream');
    expect(res.status).toBe(401);
  });
});

describe('createAuthMiddleware - password mode', () => {
  const config: ServerConfig = {
    port: 3000,
    host: 'localhost',
    auth: { type: 'password', username: 'admin' },
    claude: { cliPath: 'claude', configDir: '/tmp', projectsDir: '/tmp/projects', historyFile: '/tmp/h.jsonl', permissionMode: 'acceptEdits' },
  };

  it('still requires some token to be present', async () => {
    const res = await request(buildApp(config)).get('/api/protected');
    expect(res.status).toBe(401);
  });

  it('requires the correct username header', async () => {
    // token is non-empty so it passes the initial token check; then username
    // validation fails because the header is missing.
    const res = await request(buildApp(config))
      .get('/api/protected')
      .set('Authorization', 'Bearer anything');
    expect(res.status).toBe(401);

    const ok = await request(buildApp(config))
      .get('/api/protected')
      .set('Authorization', 'Bearer anything')
      .set('X-Username', 'admin');
    expect(ok.status).toBe(200);
  });
});

describe('bcrypt helpers', () => {
  beforeEach(() => {
    // bcrypt can be slow on CI; nothing to reset here but keeps the hook intent clear
  });

  it('hashPassword produces a hash that validatePassword accepts', async () => {
    const password = 's3cret-pass';
    const hash = await hashPassword(password);

    expect(hash).not.toBe(password);
    expect(await validatePassword(password, hash)).toBe(true);
    expect(await validatePassword('wrong', hash)).toBe(false);
  });
});
