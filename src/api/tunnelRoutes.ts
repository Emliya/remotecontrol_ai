import { Router, Request, Response } from 'express';
import { NgrokManager } from '../tunnel/ngrokManager';
import { ServerConfig } from '../config';

export function createTunnelRoutes(config: ServerConfig, ngrokManager: NgrokManager) {
  const router = Router();

  router.get('/status', (req: Request, res: Response) => {
    res.json(ngrokManager.getStatus());
  });

  router.post('/start', async (req: Request, res: Response) => {
    const port = req.body.port || config.port;
    const status = await ngrokManager.start(port);
    res.json(status);
  });

  router.post('/stop', async (req: Request, res: Response) => {
    await ngrokManager.stop();
    res.json({ active: false });
  });

  return router;
}