import { Request, Response, NextFunction } from 'express';
import { ServerConfig } from '../config';
import bcrypt from 'bcrypt';

export function createAuthMiddleware(config: ServerConfig) {
  return async (req: Request, res: Response, next: NextFunction) => {
    // Skip auth for login and SSE stream endpoints
    if (req.path.startsWith('/auth/login') || req.path.startsWith('/chat/stream')) {
      return next();
    }

    const token = req.headers.authorization?.replace('Bearer ', '') ||
      req.cookies?.sessionToken;

    if (!token) {
      return res.status(401).json({ error: 'Unauthorized' });
    }

    if (config.auth.type === 'token') {
      if (token !== config.auth.token) {
        return res.status(401).json({ error: 'Invalid token' });
      }
    } else {
      // Password auth would validate against hash
      // For simplicity, we require username in header
      const username = req.headers['x-username'];
      if (!username || username !== config.auth.username) {
        return res.status(401).json({ error: 'Invalid credentials' });
      }
      // In production, validate password hash from session token
    }

    next();
  };
}

export async function validatePassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, 10);
}