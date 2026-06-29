import { describe, it, expect } from 'vitest';
import { createStreamParser } from './streamParser';

// Fixtures below are real events captured from
// `claude --print --output-format stream-json --verbose --include-partial-messages`
// (CLI 2.1.186). The key regression: multi-line / list replies must NOT be
// truncated to the first line (the old AnsiParser bug).

const sid = 'decf700a-a3cf-4c8b-a02f-f6177229a8dd';
const init = { type: 'system', subtype: 'init', session_id: sid, permissionMode: 'default' };
const status = { type: 'system', subtype: 'status', status: 'requesting', session_id: sid };
const blockStart = (content_block: any) => ({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block } });
const textDelta = (text: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
const thinkingDelta = (thinking: string) => ({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking } } });
const blockStop = { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } };
const result = (text: string, isError = false) => ({ type: 'result', subtype: isError ? 'error' : 'success', is_error: isError, result: text, session_id: sid });
const richResult = (text: string) => ({
  type: 'result', subtype: 'success', is_error: false, result: text, session_id: sid,
  total_cost_usd: 0.026, duration_ms: 6952,
  usage: { input_tokens: 12, output_tokens: 34, cache_read_input_tokens: 51585, cache_creation_input_tokens: 10 },
  permission_denials: [{ tool_name: 'Bash' }, { tool_name: 'Edit' }],
});

describe('createStreamParser', () => {
  it('captures the session_id from the init event and emits nothing for it', () => {
    const p = createStreamParser();
    expect(p.parse(init)).toEqual([]);
    expect(p.sessionId).toBe(sid);
  });

  it('emits a streaming MESSAGE per text_delta and preserves multi-line content', () => {
    const p = createStreamParser();
    p.parse(init);
    p.parse(blockStart({ type: 'text', text: '' }));

    const a = p.parse(textDelta('- ap'));
    const b = p.parse(textDelta('ple\n- banana\n- cherry'));

    expect(a).toEqual([{ type: 'MESSAGE', role: 'assistant', content: '- ap', streaming: true }]);
    // The newline-bearing chunk must pass through verbatim — not split/truncated.
    expect(b).toEqual([
      { type: 'MESSAGE', role: 'assistant', content: 'ple\n- banana\n- cherry', streaming: true },
    ]);
    const joined = a.concat(b).map((e: any) => e.content).join('');
    expect(joined).toBe('- apple\n- banana\n- cherry');
  });

  it('drops empty text deltas', () => {
    const p = createStreamParser();
    expect(p.parse(textDelta(''))).toEqual([]);
  });

  it('maps a thinking block: start, delta, and stop', () => {
    const p = createStreamParser();
    expect(p.parse(blockStart({ type: 'thinking' }))).toEqual([
      { type: 'THINKING', content: '', done: false },
    ]);
    expect(p.parse(thinkingDelta('hmm'))).toEqual([
      { type: 'THINKING', content: 'hmm', done: false },
    ]);
    expect(p.parse(blockStop)).toEqual([{ type: 'THINKING', content: '', done: true }]);
  });

  it('does not emit a THINKING done for a non-thinking block stop', () => {
    const p = createStreamParser();
    p.parse(blockStart({ type: 'text', text: '' }));
    expect(p.parse(blockStop)).toEqual([]);
  });

  it('surfaces tool_use as a STATUS with the tool name', () => {
    const p = createStreamParser();
    expect(p.parse(blockStart({ type: 'tool_use', name: 'Read' }))).toEqual([
      { type: 'STATUS', label: 'Using Read', completed: false },
    ]);
    expect(p.parse(blockStart({ type: 'tool_use' }))).toEqual([
      { type: 'STATUS', label: 'Using Tool', completed: false },
    ]);
  });

  it('emits DONE with the full result text on the result event', () => {
    const p = createStreamParser();
    const [done] = p.parse(result('- apple\n- banana\n- cherry')) as any[];
    expect(done.type).toBe('DONE');
    expect(done.text).toBe('- apple\n- banana\n- cherry');
    expect(done.isError).toBe(false);
  });

  it('flags an error result', () => {
    const p = createStreamParser();
    const [done] = p.parse(result('', true)) as any[];
    expect(done.type).toBe('DONE');
    expect(done.isError).toBe(true);
  });

  it('extracts usage, cost, duration and denials from a rich result', () => {
    const p = createStreamParser();
    const [done] = p.parse(richResult('done')) as any[];
    expect(done.costUsd).toBe(0.026);
    expect(done.durationMs).toBe(6952);
    expect(done.usage).toEqual({ input: 12, output: 34, cacheRead: 51585, cacheCreation: 10 });
    expect(done.denials).toEqual(['Bash', 'Edit']);
  });

  it('ignores envelope/noise events (assistant, user, status, message_start)', () => {
    const p = createStreamParser();
    expect(p.parse(status)).toEqual([]);
    expect(p.parse({ type: 'assistant', message: { content: [{ type: 'text', text: 'x' }] } })).toEqual([]);
    expect(p.parse({ type: 'user', message: { content: [] } })).toEqual([]);
    expect(p.parse({ type: 'stream_event', event: { type: 'message_start' } })).toEqual([]);
    expect(p.parse({})).toEqual([]);
    expect(p.parse(null)).toEqual([]);
  });

  it('end-to-end: a full turn yields the complete reply, never just the first line', () => {
    const p = createStreamParser();
    const events: any[] = [];
    const feed = (e: any) => events.push(...p.parse(e));

    feed(init);
    feed(status);
    feed({ type: 'stream_event', event: { type: 'message_start' } });
    feed(blockStart({ type: 'text', text: '' }));
    feed(textDelta('你的消息有点不太清楚，我看到三个片段：\n'));
    feed(textDelta('- 检查余额\n- 继续尝试\n- realiy'));
    feed(blockStop);
    feed({ type: 'assistant', message: { content: [{ type: 'text', text: 'full' }] } });
    feed(result('你的消息有点不太清楚，我看到三个片段：\n- 检查余额\n- 继续尝试\n- realiy'));

    const streamed = events.filter((e) => e.type === 'MESSAGE').map((e) => e.content).join('');
    expect(streamed).toContain('- 检查余额');
    expect(streamed).toContain('- 继续尝试');

    const done = events.find((e) => e.type === 'DONE');
    expect(done.text.split('\n').length).toBe(4); // header + 3 bullets, not truncated
  });
});
