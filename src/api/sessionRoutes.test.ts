import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express, { Request, Response } from 'express';
import request from 'supertest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { createSessionRoutes } from './sessionRoutes';
import { ServerConfig } from '../config';

// sessionRoutes uses scanSessionGroups/getSessionHistory which are pure file
// operations, so we point them at a temp dir instead of mocking.

describe('sessionRoutes', () => {
  let tempDir: string;
  let config: ServerConfig;
  let app: express.Application;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-routes-test-'));
    config = {
      port: 3000,
      host: 'localhost',
      auth: { type: 'token', token: 't' },
      claude: {
        cliPath: 'claude',
        configDir: tempDir,
        projectsDir: path.join(tempDir, 'projects'),
        historyFile: path.join(tempDir, 'history.jsonl'),
        permissionMode: 'acceptEdits',
      },
    };
    await fs.mkdir(config.claude.projectsDir, { recursive: true });

    app = express();
    app.use(express.json());
    app.use(createSessionRoutes(config));
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  describe('GET /', () => {
    it('returns empty groups when there are no projects', async () => {
      const res = await request(app).get('/');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ groups: [] });
    });

    it('lists grouped sessions', async () => {
      const projectDir = path.join(config.claude.projectsDir, 'hash1');
      await fs.mkdir(projectDir, { recursive: true });
      await fs.writeFile(
        path.join(projectDir, 'sess-1.jsonl'),
        JSON.stringify({ type: 'user', message: { content: 'hi' }, timestamp: '2024-01-01T00:00:00Z' }) + '\n',
      );

      const res = await request(app).get('/');
      expect(res.status).toBe(200);
      expect(res.body.groups).toHaveLength(1);
      expect(res.body.groups[0].sessions[0].id).toBe('sess-1');
    });
  });

  describe('GET /:id/history', () => {
    it('returns 400 when projectHash is missing', async () => {
      const res = await request(app).get('/some-id/history');
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/projectHash required/i);
    });

    it('returns messages for an existing session', async () => {
      const projectDir = path.join(config.claude.projectsDir, 'hash2');
      await fs.mkdir(projectDir, { recursive: true });
      await fs.writeFile(
        path.join(projectDir, 'sess-2.jsonl'),
        [
          JSON.stringify({ type: 'user', message: { content: 'Hello' }, timestamp: '2024-01-01T00:00:00Z' }),
          JSON.stringify({ type: 'assistant', message: { content: 'Hi' }, timestamp: '2024-01-01T00:00:01Z' }),
        ].join('\n'),
      );

      const res = await request(app).get('/sess-2/history?projectHash=hash2');
      expect(res.status).toBe(200);
      expect(res.body.messages).toHaveLength(2);
      expect(res.body.messages[0].content).toBe('Hello');
    });

    it('returns empty messages for a non-existent session', async () => {
      const res = await request(app).get('/no-such/history?projectHash=none');
      expect(res.status).toBe(200);
      expect(res.body.messages).toEqual([]);
    });
  });

  describe('POST /:id/resume', () => {
    it('returns 400 when projectHash is missing', async () => {
      const res = await request(app).post('/some-id/resume').send({});
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/projectHash required/i);
    });

    it('returns history and count for an existing session', async () => {
      const projectDir = path.join(config.claude.projectsDir, 'hash3');
      await fs.mkdir(projectDir, { recursive: true });
      await fs.writeFile(
        path.join(projectDir, 'sess-3.jsonl'),
        JSON.stringify({ type: 'user', message: { content: 'resume-me' }, timestamp: '2024-01-01T00:00:00Z' }) + '\n',
      );

      const res = await request(app)
        .post('/sess-3/resume')
        .send({ projectHash: 'hash3', projectPath: '/proj' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.sessionId).toBe('sess-3');
      expect(res.body.projectHash).toBe('hash3');
      expect(res.body.messageCount).toBe(1);
      expect(res.body.messages[0].content).toBe('resume-me');
    });
  });
});
