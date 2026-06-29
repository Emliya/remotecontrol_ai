import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { createTunnelRoutes } from './tunnelRoutes';
import { NgrokManager } from '../tunnel/ngrokManager';
import { ServerConfig } from '../config';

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

// Build a fake NgrokManager exposing just the methods the route touches.
function makeMockNgrok(startImpl: (port: number) => Promise<any>, stopImpl?: () => Promise<void>) {
  return {
    getStatus: vi.fn(),
    start: vi.fn(startImpl),
    stop: vi.fn(stopImpl ?? (async () => {})),
  } as unknown as NgrokManager;
}

describe('tunnelRoutes', () => {
  it('GET /status returns the manager status', async () => {
    const ngrok = makeMockNgrok(async () => ({ active: true }));
    (ngrok.getStatus as any).mockReturnValue({ active: false });

    const app = express();
    app.use(createTunnelRoutes(makeConfig(), ngrok));

    const res = await request(app).get('/status');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ active: false });
    expect(ngrok.getStatus).toHaveBeenCalled();
  });

  it('POST /start starts ngrok and returns the established status', async () => {
    const url = 'https://abc.ngrok.io';
    const ngrok = makeMockNgrok(async () => ({ active: true, url }));

    const app = express();
    app.use(express.json());
    app.use(createTunnelRoutes(makeConfig(), ngrok));

    const res = await request(app).post('/start').send({ port: 3000 });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ active: true, url });
    expect(ngrok.start).toHaveBeenCalledWith(3000);
  });

  it('POST /start defaults to config.port when no port provided', async () => {
    const ngrok = makeMockNgrok(async (port: number) => ({ active: true, url: `u:${port}` }));

    const app = express();
    app.use(express.json());
    app.use(createTunnelRoutes(makeConfig(), ngrok));

    const res = await request(app).post('/start').send({});
    expect(res.status).toBe(200);
    expect(ngrok.start).toHaveBeenCalledWith(makeConfig().port);
  });

  it('POST /stop stops the tunnel and returns active:false', async () => {
    const ngrok = makeMockNgrok(async () => ({}));

    const app = express();
    app.use(express.json());
    app.use(createTunnelRoutes(makeConfig(), ngrok));

    const res = await request(app).post('/stop');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ active: false });
    expect(ngrok.stop).toHaveBeenCalled();
  });
});
