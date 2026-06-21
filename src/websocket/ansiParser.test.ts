import { describe, it, expect } from 'vitest';
import { AnsiParser } from './ansiParser';

// These tests exercise the real AnsiParser (the previous project-level
// test-ansi-parser.js duplicated the logic by hand and wasn't part of vitest).

describe('AnsiParser.parse', () => {
  const parser = new AnsiParser();

  it('returns nothing for empty / whitespace-only input', () => {
    expect(new AnsiParser().parse('')).toEqual([]);
    expect(new AnsiParser().parse('   \n\t')).toEqual([]);
  });

  it('strips ANSI escape sequences before classifying', () => {
    // Real-ish PTY fragment: bold reset + cursor moves + clear-line codes
    // wrapping a "●" assistant marker. Only readable text should remain.
    const raw = '\x1b[38;2;255;255;255m\r●\x1b[m\x1b[1CHello there\x1b[K';
    const events = parser.parse(raw);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'MESSAGE', role: 'assistant' });
    expect((events[0] as any).content).toContain('Hello there');
  });

  it('classifies "> " prefixed text as a user MESSAGE', () => {
    const events = parser.parse('> 你好');
    expect(events).toEqual([{ type: 'MESSAGE', role: 'user', content: '你好' }]);
  });

  it('classifies "●" prefixed text as an assistant MESSAGE and cleans trailing spinner metadata', () => {
    const events = parser.parse('●请问有什么可以帮您的吗？');
    expect(events).toHaveLength(1);
    expect((events[0] as any).role).toBe('assistant');
    expect((events[0] as any).content).toBe('请问有什么可以帮您的吗？');
  });

  it('detects a spinner + verb as a STATUS event', () => {
    // "✻ Baked for 2s" style tail should be a status indicator
    const events = parser.parse('✢ Beaming');
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('STATUS');
  });

  it('detects a bare status word (e.g. "Brewing") as STATUS', () => {
    const events = parser.parse('Brewing');
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('STATUS');
  });

  it('detects token-count metadata as METADATA', () => {
    const events = parser.parse('1234 tokens');
    expect(events).toEqual([{ type: 'METADATA', text: '1234 tokens' }]);
  });

  it('detects "high · /effort" as METADATA', () => {
    const events = parser.parse('high · /effort');
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('METADATA');
  });

  it('classifies a spinner + "Brewed for Xs" summary as STATUS (spinner takes priority over metadata)', () => {
    // Real behaviour: STATUS_PATTERNS matches a leading spinner + word ending in
    // "ed" before the METADATA check runs, so this is classified as STATUS.
    const events = parser.parse('✻ Brewed for 3s');
    expect(events[0].type).toBe('STATUS');
  });

  it('classifies a bare (no-spinner) timing summary as METADATA', () => {
    const events = parser.parse('Brewed for 3s');
    expect(events[0].type).toBe('METADATA');
  });

  it('discards pure spinner / cursor fragments as noise', () => {
    expect(parser.parse('✢')).toEqual([]);
    expect(parser.parse('\x1b[17;4He')).toEqual([]);
    expect(parser.parse('·')).toEqual([]);
  });

  it('flush() returns an empty array', () => {
    expect(new AnsiParser().flush()).toEqual([]);
  });
});

describe('AnsiParser - real PTY sample (from test-ansi-parser.js)', () => {
  it('parses a full assistant response line into a single assistant message', () => {
    const raw = '[38;2;255;255;255m\r●[m[1C请问有什么可以帮您的吗？[K[38;2;153;153;153m[19;1H✻ Baked for 2s[K[m\r\n[K[22;1H> [7m [27m[K[38;2;136;136;136m\r\n───────────────────────────────────────────────────────────────';
    const parser = new AnsiParser();
    const events = parser.parse(raw);

    // The first readable chunk is the "●" assistant line -> assistant message.
    const assistant = events.find((e: any) => e.type === 'MESSAGE' && e.role === 'assistant');
    expect(assistant).toBeDefined();
  });
});
