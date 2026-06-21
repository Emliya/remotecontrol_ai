import { Router, Request, Response } from 'express';
import { ServerConfig } from '../config';
import { scanSessionGroups, getSessionHistory } from '../sessions';

export function createSessionRoutes(config: ServerConfig) {
  const router = Router();

  router.get('/', async (req: Request, res: Response) => {
    try {
      const groups = await scanSessionGroups(config);
      res.json({ groups });
    } catch (err) {
      console.error('Error listing sessions:', err);
      res.status(500).json({ error: 'Failed to list sessions' });
    }
  });

  router.get('/:id/history', async (req: Request, res: Response) => {
    const { id } = req.params;
    const projectHash = req.query.projectHash as string;

    if (!projectHash) {
      return res.status(400).json({ error: 'projectHash required' });
    }

    try {
      const messages = await getSessionHistory(id, projectHash, config);
      res.json({ messages });
    } catch (err) {
      console.error('Error getting session history:', err);
      res.status(500).json({ error: 'Failed to get session history' });
    }
  });

  router.post('/:id/resume', async (req: Request, res: Response) => {
    const { id } = req.params;  // Claude sessionId
    const { projectHash, projectPath } = req.body;

    if (!projectHash) {
      return res.status(400).json({ error: 'projectHash required' });
    }

    // Get session history from Claude's native .jsonl files
    const messages = await getSessionHistory(id, projectHash, config);

    res.json({
      success: true,
      sessionId: id,
      projectHash,
      projectPath,
      messages,
      messageCount: messages.length,
    });
  });

  return router;
}