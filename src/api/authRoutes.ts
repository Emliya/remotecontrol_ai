import { Router, Request, Response } from 'express';
import { ServerConfig } from '../config';

export function createAuthRoutes(config: ServerConfig) {
  const router = Router();

  router.post('/login', async (req: Request, res: Response) => {
    const { token, username, password } = req.body;

    if (config.auth.type === 'token') {
      if (token === config.auth.token) {
        res.json({ success: true, token: config.auth.token });
      } else {
        res.status(401).json({ error: 'Invalid token' });
      }
    } else {
      // Password auth
      if (username === config.auth.username) {
        // In production, validate password hash
        res.json({ success: true, token: 'session-token' });
      } else {
        res.status(401).json({ error: 'Invalid credentials' });
      }
    }
  });

  router.get('/status', (req: Request, res: Response) => {
    const token = req.headers.authorization?.replace('Bearer ', '') ||
      req.cookies?.sessionToken;

    if (token && (config.auth.type === 'token' ? token === config.auth.token : true)) {
      res.json({ authenticated: true, permissionMode: config.claude.permissionMode });
    } else {
      res.status(401).json({ authenticated: false });
    }
  });

  return router;
}