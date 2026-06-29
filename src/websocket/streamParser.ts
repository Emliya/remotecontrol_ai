// Single source of truth for turning Claude Code `--output-format stream-json`
// events into the UI-facing ParsedEvent shape.
//
// Replaces the old TUI-scraping AnsiParser and the two duplicated
// `parseStreamEvent` copies (chatRoutes.ts + websocket/server.ts). The event
// shapes below were captured from real `claude --print --output-format
// stream-json --verbose --include-partial-messages` output (CLI 2.1.186):
//
//   {"type":"system","subtype":"init","session_id":"..."}
//   {"type":"system","subtype":"status","status":"requesting"}
//   {"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"text"|"thinking"|"tool_use","name":"..."}}}
//   {"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"..."}}}
//   {"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"..."}}}
//   {"type":"stream_event","event":{"type":"content_block_stop","index":0}}
//   {"type":"assistant","message":{"content":[{"type":"text","text":"<full text>"}]}}
//   {"type":"result","subtype":"success","is_error":false,"result":"<full text>"}

export interface TurnUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheCreation: number;
}

export type ParsedEvent =
  | { type: 'STATUS'; label: string; completed: boolean }
  | { type: 'MESSAGE'; role: 'user' | 'assistant'; content: string; streaming?: boolean }
  | { type: 'THINKING'; content: string; done: boolean }
  | { type: 'METADATA'; text: string }
  | {
      type: 'DONE';
      text: string;
      isError: boolean;
      costUsd?: number;
      durationMs?: number;
      usage?: TurnUsage;
      denials?: string[];
    };

export interface StreamParser {
  /** Map one stream-json event to zero or more UI events. */
  parse(event: any): ParsedEvent[];
  /** The session_id captured from the `system/init` event, if seen. */
  sessionId?: string;
}

export function createStreamParser(): StreamParser {
  // Whether the currently-open content block is a thinking block, so that
  // `content_block_stop` only finalizes the thinking UI when appropriate.
  let thinkingOpen = false;

  const parser: StreamParser = {
    sessionId: undefined,
    parse(event: any): ParsedEvent[] {
      if (!event || typeof event !== 'object') return [];

      // Top-level envelope types -------------------------------------------
      switch (event.type) {
        case 'system':
          if (event.subtype === 'init' && event.session_id) {
            parser.sessionId = event.session_id;
          }
          return [];

        case 'assistant':
          // The consolidated assistant message. We rely on streamed deltas for
          // live rendering, so this carries no incremental UI value; the final
          // authoritative text comes from the `result` event below.
          return [];

        case 'user':
          // Tool results echoed back into the transcript — not shown.
          return [];

        case 'result': {
          const text = typeof event.result === 'string' ? event.result : '';
          const u = event.usage || {};
          const denials = Array.isArray(event.permission_denials)
            ? event.permission_denials.map((d: any) => d?.tool_name || d?.tool || 'tool')
            : [];
          return [
            {
              type: 'DONE',
              text,
              isError: !!event.is_error,
              costUsd: typeof event.total_cost_usd === 'number' ? event.total_cost_usd : undefined,
              durationMs: typeof event.duration_ms === 'number' ? event.duration_ms : undefined,
              usage: {
                input: u.input_tokens || 0,
                output: u.output_tokens || 0,
                cacheRead: u.cache_read_input_tokens || 0,
                cacheCreation: u.cache_creation_input_tokens || 0,
              },
              denials,
            },
          ];
        }

        case 'stream_event':
          return parseStreamSubEvent(event.event);

        default:
          return [];
      }
    },
  };

  function parseStreamSubEvent(inner: any): ParsedEvent[] {
    if (!inner || typeof inner !== 'object') return [];

    switch (inner.type) {
      case 'content_block_start': {
        const block = inner.content_block;
        if (block?.type === 'thinking') {
          thinkingOpen = true;
          return [{ type: 'THINKING', content: '', done: false }];
        }
        if (block?.type === 'tool_use') {
          const toolName = block.name || 'Tool';
          return [{ type: 'STATUS', label: `Using ${toolName}`, completed: false }];
        }
        return [];
      }

      case 'content_block_delta': {
        const delta = inner.delta;
        if (delta?.type === 'text_delta') {
          const text = delta.text || '';
          if (!text) return [];
          return [{ type: 'MESSAGE', role: 'assistant', content: text, streaming: true }];
        }
        if (delta?.type === 'thinking_delta') {
          const text = delta.thinking || '';
          if (!text) return [];
          return [{ type: 'THINKING', content: text, done: false }];
        }
        return [];
      }

      case 'content_block_stop':
        if (thinkingOpen) {
          thinkingOpen = false;
          return [{ type: 'THINKING', content: '', done: true }];
        }
        return [];

      default:
        return [];
    }
  }

  return parser;
}
