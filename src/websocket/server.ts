import { Server as HttpServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { PtyManager } from '../claude';
import { AnsiParser, ParsedEvent } from './ansiParser';

interface WSClient {
  id: string;
  ws: WebSocket;
  chatId?: string;
  ptyId?: string;  // PTY ID for this client's chat session
}

export class WSManager {
  private wss: WebSocketServer;
  private clients: Map<string, WSClient> = new Map();
  private ptyManager: PtyManager;
  private authToken: string;

  constructor(server: HttpServer, ptyManager: PtyManager, authToken: string) {
    this.ptyManager = ptyManager;
    this.authToken = authToken;
    this.wss = new WebSocketServer({ server });

    this.wss.on('connection', (ws) => {
      const clientId = `ws-${Date.now()}`;
      const client: WSClient = { id: clientId, ws };
      this.clients.set(clientId, client);

      console.log(`[WS] Client connected: ${clientId}, total: ${this.clients.size}`);

      // Set up PTY event forwarding
      this.setupPtyForwarding(clientId);

      ws.on('message', (data) => {
        try {
          const msg = JSON.parse(data.toString());
          this.handleMessage(clientId, msg);
        } catch (err) {
          console.error('[WS] Invalid message:', err);
        }
      });

      ws.on('close', () => {
        console.log(`[WS] Client disconnected: ${clientId}, total: ${this.clients.size}`);
        this.cleanupPtyForwarding(clientId);
        this.clients.delete(clientId);
      });
    });
  }

  private setupPtyForwarding(clientId: string): void {
    const client = this.clients.get(clientId);
    if (!client || !client.ptyId) return;

    const parser = new AnsiParser();
    const clientPtyId = client.ptyId;

    const onOutput = (ptyId: string, data: string) => {
      if (ptyId !== clientPtyId) return;

      const events = parser.parse(data);
      for (const evt of events) {
        this.sendToClient(clientId, evt);
      }
    };

    const onStreamEvent = (ptyId: string, event: any) => {
      if (ptyId !== clientPtyId) return;

      // Convert stream-json event to ParsedEvent format
      const events = this.parseStreamEvent(event);
      for (const evt of events) {
        this.sendToClient(clientId, evt);
      }
    };

    const onExit = (ptyId: string, code: number) => {
      if (ptyId !== clientPtyId) return;
      this.sendToClient(clientId, { type: 'exit', code });
    };

    // Store handlers for cleanup
    (client as any).ptyHandlers = { onOutput, onStreamEvent, onExit };
    this.ptyManager.on('output', onOutput);
    this.ptyManager.on('stream-event', onStreamEvent);
    this.ptyManager.on('exit', onExit);
  }

  private parseStreamEvent(event: any): ParsedEvent[] {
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
        if (text.trim() && !this.isMetadata(text)) {
          events.push({ type: 'MESSAGE', role: 'assistant', content: text });
        }
      } else if (delta?.type === 'thinking_delta') {
        const text = delta.thinking || '';
        // Filter out metadata from thinking content
        if (text.trim() && !this.isMetadata(text)) {
          events.push({ type: 'THINKING', content: text, done: false });
        }
      }
    } else if (event.type === 'content_block_stop') {
      events.push({ type: 'THINKING', content: '', done: true });
    }

    return events;
  }

  private isMetadata(text: string): boolean {
    const trimmed = text.trim();
    // Metadata patterns
    const metaPatterns = [
      /high\s*[·-]\s*\/effort/i,
      /shortcuts.*\d+\s*tokens/i,
      /^\d+\s*tokens?$/i,
      /^Brewed|Crunched|Processed|Worked|Elucidating|Cogitated|Churned/i,
    ];
    return metaPatterns.some(p => p.test(trimmed));
  }

  private cleanupPtyForwarding(clientId: string): void {
    const client = this.clients.get(clientId);
    if (!client || !(client as any).ptyHandlers) return;

    const { onOutput, onStreamEvent, onExit } = (client as any).ptyHandlers;
    this.ptyManager.off('output', onOutput);
    this.ptyManager.off('stream-event', onStreamEvent);
    this.ptyManager.off('exit', onExit);
    delete (client as any).ptyHandlers;
  }

  private handleMessage(clientId: string, msg: any): void {
    const client = this.clients.get(clientId);
    if (!client) return;

    switch (msg.type) {
      case 'auth':
        // Authenticate client with token
        if (msg.token === this.authToken) {
          client.ws.send(JSON.stringify({ type: 'auth', success: true }));
        } else {
          client.ws.send(JSON.stringify({ type: 'auth', success: false, error: 'Invalid token' }));
        }
        break;

      case 'subscribe':
        // Subscribe to chat session updates
        this.cleanupPtyForwarding(clientId);
        client.chatId = msg.chatId;
        client.ptyId = msg.ptyId;  // Store PTY ID directly
        this.setupPtyForwarding(clientId);
        break;

      case 'input':
        // Send input to PTY
        if (client.chatId && msg.ptyId) {
          this.ptyManager.sendLine(msg.ptyId, msg.text);
        }
        break;

      case 'ping':
        client.ws.send(JSON.stringify({ type: 'pong' }));
        break;
    }
  }

  broadcast(chatId: string, data: any): void {
    const msg = JSON.stringify(data);
    for (const client of this.clients.values()) {
      if (client.chatId === chatId && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(msg);
      }
    }
  }

  sendToClient(clientId: string, data: any): void {
    const client = this.clients.get(clientId);
    if (client && client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(JSON.stringify(data));
    }
  }

  getClientCount(): number {
    return this.clients.size;
  }
}