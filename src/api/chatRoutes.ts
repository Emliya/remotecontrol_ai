import { Router, Request, Response } from 'express';
import * as fs from 'fs/promises';
import * as path from 'path';
import { PtyManager } from '../claude';
import { ServerConfig } from '../config';
import { WSManager } from '../websocket/server';
import { AnsiParser, ParsedEvent } from '../websocket/ansiParser';
import { SessionManager } from '../sessions';

interface ChatSession {
  ptyId: string;
  sessionId?: string;        // Claude session ID
  remoteSessionId?: string;  // Our internal remote session ID
  projectHash?: string;
  projectPath?: string;
}

// Convert stream-json events to ParsedEvent format
export function parseStreamEvent(event: any): ParsedEvent[] {
  const events: ParsedEvent[] = [];

  if (event.type === 'content_block_start') {
    const block = event.event?.block;
    if (block?.type === 'thinking') {
      events.push({ type: 'THINKING', content: '', done: false });
    } else if (block?.type === 'tool_use') {
      const toolName = block.name || 'Tool';
      events.push({ type: 'STATUS', label: `Using ${toolName}`, completed: false });
    }
  } else if (event.type === 'content_block_delta') {
    const delta = event.event?.delta;
    if (delta?.type === 'text_delta') {
      const text = delta.text || '';
      if (text.trim()) {
        events.push({ type: 'MESSAGE', role: 'assistant', content: text });
      }
    } else if (delta?.type === 'thinking_delta') {
      const text = delta.thinking || '';
      events.push({ type: 'THINKING', content: text, done: false });
    }
  } else if (event.type === 'content_block_stop') {
    // Content block completed - flush thinking if needed
    events.push({ type: 'THINKING', content: '', done: true });
  }

  return events;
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

  // Store output handlers and parsers for each chat
  const outputHandlers: Map<string, (ptyId: string, data: string) => void> = new Map();
  const streamHandlers: Map<string, (ptyId: string, event: any) => void> = new Map();
  const parsers: Map<string, AnsiParser> = new Map();

  router.post('/', async (req: Request, res: Response) => {
    const { message, sessionId, projectHash, projectPath } = req.body;

    if (!message) {
      return res.status(400).json({ error: 'Message required' });
    }

    let chatId = req.headers['x-chat-id'] as string;

    console.log(`[Chat] POST message, chatId=${chatId}, sessionId=${sessionId}, spawning new PTY in persistent mode`);

    // If sessionId is provided but doesn't exist in Claude's history, reject
    // This prevents auto-creating new sessions when user wants to resume
    if (sessionId && projectHash) {
      const exists = await sessionExists(sessionId, projectHash, config);
      if (!exists) {
        console.log(`[Chat] Session ${sessionId} not found in project ${projectHash}`);
        return res.status(404).json({ error: 'Session not found. It may have been deleted.' });
      }
    }

    // Use existing chatId if provided, otherwise create new one
    // Only generate new chatId if this is a genuinely new conversation (no sessionId)
    if (!chatId) {
      chatId = sessionId || `chat-${Date.now()}`;
    }
    console.log(`[Chat] Creating new session, chatId=${chatId}, sessionId=${sessionId}`);

    // Use persistent mode: Claude stays running waiting for input
    // Pass message as prompt only if resuming (sessionId exists)
    // For new sessions, we'll send message via sendLine after PTY is ready
    const { ptyId, ready } = await ptyManager.spawnInteractive(
      projectPath,
      sessionId || undefined,
      sessionId ? message : undefined,
      true  // persistent = true
    );

    // Wait for PTY to be ready (or reject if session is busy)
    try {
      await ready;
    } catch (err) {
      console.log(`[Chat] Session ${sessionId} busy: ${err}`);
      return res.status(409).json({ error: 'Session is already in use by another process' });
    }

    // Send message via PTY (for both new sessions and resume)
    await ptyManager.sendLine(ptyId, message);

    // Find or create a persisted session for tracking
    let remoteSessionId: string | undefined;
    if (sessionId && projectHash) {
      let persisted = await sessionManager.getSessionBySessionId(sessionId);
      if (!persisted) {
        // Create new persisted session
        persisted = await sessionManager.createSession(sessionId, projectHash, projectPath || '');
        console.log(`[Chat] Created persisted session ${persisted.id} for Claude session ${sessionId}`);
      } else {
        console.log(`[Chat] Found existing persisted session ${persisted.id} for Claude session ${sessionId}`);
      }
      remoteSessionId = persisted.id;

      // Add the user message to persisted session
      await sessionManager.addMessage(remoteSessionId, 'user', message);
    }

    // Store the chat session for stream endpoint
    activeChats.set(chatId, { ptyId, sessionId, remoteSessionId, projectPath });

    res.json({ chatId, ptyId });
  });

  router.get('/stream', (req: Request, res: Response) => {
    const chatId = req.query.chatId as string;
    const chatSession = activeChats.get(chatId);

    if (!chatSession) {
      return res.status(404).json({ error: 'Chat not found' });
    }

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    const parser = new AnsiParser();

    // Buffer for accumulating assistant responses
    let assistantBuffer = '';

    const onOutput = (ptyId: string, data: string) => {
      if (ptyId === chatSession.ptyId) {
        const events = parser.parse(data);
        for (const event of events) {
          res.write(`event: output\ndata: ${JSON.stringify(event)}\n\n`);
        }
      }
    };

    const onStreamEvent = (ptyId: string, event: any) => {
      if (ptyId !== chatSession.ptyId) return;

      const events = parseStreamEvent(event);
      for (const evt of events) {
        res.write(`event: output\ndata: ${JSON.stringify(evt)}\n\n`);

        // Persist assistant messages to SessionManager
        if (chatSession.remoteSessionId && evt.type === 'MESSAGE' && evt.role === 'assistant') {
          assistantBuffer += evt.content;
        } else if (chatSession.remoteSessionId && evt.type === 'THINKING' && evt.done && assistantBuffer) {
          // Thinking block done, save accumulated assistant response
          sessionManager.addMessage(chatSession.remoteSessionId, 'assistant', assistantBuffer.trim()).catch((err: unknown) => {
            console.error('[Chat] Failed to persist assistant message:', err);
          });
          assistantBuffer = '';
        }
      }
    };

    const onExit = (ptyId: string, code: number) => {
      if (ptyId === chatSession.ptyId) {
        // Flush any remaining buffer on exit
        if (chatSession.remoteSessionId && assistantBuffer.trim()) {
          sessionManager.addMessage(chatSession.remoteSessionId, 'assistant', assistantBuffer.trim()).catch((err: unknown) => {
            console.error('[Chat] Failed to persist final assistant message:', err);
          });
        }
        // Update session status to completed
        if (chatSession.remoteSessionId) {
          sessionManager.updateStatus(chatSession.remoteSessionId, 'completed').catch((err: unknown) => {
            console.error('[Chat] Failed to update session completed status:', err);
          });
        }
        res.write(`event: exit\ndata: ${JSON.stringify({ code })}\n\n`);
      }
    };

    ptyManager.on('output', onOutput);
    ptyManager.on('stream-event', onStreamEvent);
    ptyManager.on('exit', onExit);

    // Listen for session-busy events from PTY
    const onSessionBusy = (_ptyId: string, _sessionId?: string) => {
      if (chatSession.remoteSessionId) {
        sessionManager.updateStatus(chatSession.remoteSessionId, 'busy').catch((err: unknown) => {
          console.error('[Chat] Failed to update session busy status:', err);
        });
      }
    };
    ptyManager.on('session-busy', onSessionBusy);

    req.on('close', () => {
      ptyManager.off('output', onOutput);
      ptyManager.off('stream-event', onStreamEvent);
      ptyManager.off('exit', onExit);
      ptyManager.off('session-busy', onSessionBusy);
    });
  });

  router.delete('/:chatId', (req: Request, res: Response) => {
    const { chatId } = req.params;
    const chatSession = activeChats.get(chatId);

    if (chatSession) {
      ptyManager.kill(chatSession.ptyId);
      activeChats.delete(chatId);

      // Remove output handler and parser
      const handler = outputHandlers.get(chatId);
      if (handler) {
        ptyManager.off('output', handler);
        outputHandlers.delete(chatId);
      }

      // Remove stream handler
      const streamHandler = streamHandlers.get(chatId);
      if (streamHandler) {
        ptyManager.off('stream-event', streamHandler);
        streamHandlers.delete(chatId);
      }

      // Clean up parser
      parsers.delete(chatId);
    }

    res.json({ success: true });
  });

  return router;
}