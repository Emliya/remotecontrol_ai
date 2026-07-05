import { Router, Request, Response } from 'express';
import * as fs from 'fs/promises';
import * as path from 'path';
import { PtyManager } from '../claude';
import { ServerConfig } from '../config';
import { WSManager } from '../websocket/server';
import { createStreamParser, ParsedEvent } from '../websocket/streamParser';
import { SessionManager } from '../sessions';

interface ChatSession {
  ptyId: string;
  sessionId?: string;        // Claude session ID
  remoteSessionId?: string;  // Our internal remote session ID
  projectHash?: string;
  projectPath?: string;
  detach?: () => void;       // Removes this turn's persistence listeners
}

// Check if a session exists in Claude's history files
export async function sessionExists(sessionId: string, projectHash: string, config: ServerConfig): Promise<boolean> {
  const sessionPath = path.join(config.claude.projectsDir, projectHash, `${sessionId}.jsonl`);
  try {
    await fs.access(sessionPath);
    return true;
  } catch {
    return false;
  }
}

export function createChatRoutes(config: ServerConfig, ptyManager: PtyManager, wsManager: WSManager, sessionManager: SessionManager) {
  const router = Router();
  const activeChats: Map<string, ChatSession> = new Map();

  router.post('/', async (req: Request, res: Response) => {
    const { message, sessionId, projectHash, projectPath } = req.body;

    if (!message) {
      return res.status(400).json({ error: 'Message required' });
    }

    // If sessionId is provided but doesn't exist in Claude's history, reject —
    // this prevents silently spawning a brand-new session when the user meant
    // to resume one that has since been deleted.
    if (sessionId && projectHash) {
      const exists = await sessionExists(sessionId, projectHash, config);
      if (!exists) {
        console.log(`[Chat] Session ${sessionId} not found in project ${projectHash}`);
        return res.status(404).json({ error: 'Session not found. It may have been deleted.' });
      }
    }

    console.log(`[Chat] POST message, sessionId=${sessionId || 'new'}`);

    // Spawn one headless print-mode turn. Continuity is via --resume.
    let ptyId: string;
    let sessionIdPromise: Promise<string | undefined>;
    try {
      ({ ptyId, sessionId: sessionIdPromise } = ptyManager.runPrint({
        message,
        sessionId: sessionId || undefined,
        projectPath,
      }));
    } catch (err: any) {
      return res.status(400).json({ error: err?.message || 'Failed to start turn' });
    }

    // Parse this turn's stream-json into UI events. Until we know the chatId
    // (it may depend on the session_id from the init event for a new chat),
    // queue parsed events; once resolved, flush them and broadcast live.
    const turnParser = createStreamParser();
    const pending: ParsedEvent[] = [];
    let chatIdResolved: string | null = null;
    let remoteSessionId: string | undefined;
    let finalText = '';
    let sawResult = false;
    let persisted = false;

    const emit = (evt: ParsedEvent) => {
      if (chatIdResolved) wsManager.broadcast(chatIdResolved, evt);
      else pending.push(evt);
    };
    // Persist the final reply + status once BOTH the result has arrived and the
    // persisted session is known — either ordering of those two events works.
    const persistIfReady = () => {
      if (persisted || !remoteSessionId || !sawResult) return;
      persisted = true;
      if (finalText) {
        sessionManager.addMessage(remoteSessionId, 'assistant', finalText).catch((err: unknown) => {
          console.error('[Chat] Failed to persist assistant message:', err);
        });
      }
      sessionManager.updateStatus(remoteSessionId, 'completed').catch((err: unknown) => {
        console.error('[Chat] Failed to update session status:', err);
      });
    };
    const onStream = (pid: string, event: any) => {
      if (pid !== ptyId) return;
      for (const evt of turnParser.parse(event)) emit(evt);
      if (event?.type === 'result') {
        sawResult = true;
        finalText = typeof event.result === 'string' ? event.result.trim() : '';
        persistIfReady();
      }
    };
    const onExit = (pid: string) => {
      if (pid !== ptyId) return;
      // If the process ended without a result event (session busy, crash, or
      // an explicit kill), tell the client so it can clear the typing
      // indicator and surface an error instead of hanging.
      if (!sawResult) {
        emit({ type: 'DONE', text: '', isError: true });
        if (remoteSessionId) {
          sessionManager.updateStatus(remoteSessionId, 'completed').catch(() => {});
        }
      }
      detach();
      if (chatIdResolved) activeChats.delete(chatIdResolved);
    };
    const detach = () => {
      ptyManager.off('stream-event', onStream);
      ptyManager.off('exit', onExit);
    };
    ptyManager.on('stream-event', onStream);
    ptyManager.on('exit', onExit);

    // For a new chat we must learn the Claude-assigned session id (from the
    // init event) so the client can resume on the next turn. Bounded so a
    // stalled spawn can't hang the request.
    let claudeSessionId: string | undefined = sessionId || undefined;
    if (!claudeSessionId) {
      claudeSessionId = await Promise.race([
        sessionIdPromise,
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 20000)),
      ]);
    }

    const chatId = (req.headers['x-chat-id'] as string) || claudeSessionId || `chat-${Date.now()}`;

    // Find or create a persisted session for tracking (best-effort).
    if (claudeSessionId && projectHash) {
      let persisted = await sessionManager.getSessionBySessionId(claudeSessionId);
      if (!persisted) {
        persisted = await sessionManager.createSession(claudeSessionId, projectHash, projectPath || '');
      }
      remoteSessionId = persisted.id;
      await sessionManager.addMessage(remoteSessionId, 'user', message);
      await sessionManager.updateStatus(remoteSessionId, 'active');
      // The result may already have arrived during the awaits above.
      persistIfReady();
    }

    // Open the replay buffer for this turn, then flush anything parsed so far.
    wsManager.startTurn(chatId);
    chatIdResolved = chatId;
    for (const evt of pending) wsManager.broadcast(chatId, evt);
    pending.length = 0;

    activeChats.set(chatId, {
      ptyId,
      sessionId: claudeSessionId,
      remoteSessionId,
      projectHash,
      projectPath,
      detach,
    });

    res.json({ chatId, ptyId, sessionId: claudeSessionId });
  });

  router.delete('/:chatId', (req: Request, res: Response) => {
    const { chatId } = req.params;
    const chatSession = activeChats.get(chatId);

    if (chatSession) {
      chatSession.detach?.();
      ptyManager.kill(chatSession.ptyId);
      activeChats.delete(chatId);
    }
    wsManager.dropChat(chatId);

    res.json({ success: true });
  });

  return router;
}
