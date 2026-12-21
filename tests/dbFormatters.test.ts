import { describe, it, expect, vi, afterEach } from 'vitest';
import { recorderDB } from '../src/db';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('db caption formatters', () => {
  const sampleSession = {
    sessionId: 'sess-123',
    meetingId: 'abc-defg-hij',
    startedAt: 1700000000000,
    endedAt: 1700000120000,
    status: 'COMPLETED' as const,
    mimeType: 'video/webm',
    chunkCount: 24,
    totalBytes: 1024000,
    attendance: [
      {
        id: 'alice',
        name: 'Alice | Dev',
        firstSeen: 1700000000000,
        lastSeen: 1700000120000,
        durationMs: 120000,
        spokeCount: 2,
        lastSpokeAt: 1700000060000,
        isHost: true,
      },
    ],
  };

  const sampleCaptions = [
    { id: 1, sessionId: 'sess-123', relativeTimeMs: 5000, speaker: 'Alice <Host>', text: 'Hello --> world\nwelcome' },
    { id: 2, sessionId: 'sess-123', relativeTimeMs: 65000, speaker: 'Bob', text: 'Thanks Alice!' },
  ];

  it('generates valid WebVTT with sanitized tags and arrows', async () => {
    vi.spyOn(recorderDB, 'getCaptions').mockResolvedValue(sampleCaptions);
    const vtt = await recorderDB.generateWebVTT('sess-123');
    expect(vtt.startsWith('WEBVTT')).toBe(true);
    expect(vtt).toContain('00:00:05.000 --> ');
    expect(vtt).toContain('<v Alice Host>Hello -> world welcome');
    expect(vtt).toContain('00:01:05.000 --> ');
  });

  it('returns fallback WebVTT note when no captions exist', async () => {
    vi.spyOn(recorderDB, 'getCaptions').mockResolvedValue([]);
    const vtt = await recorderDB.generateWebVTT('empty');
    expect(vtt).toContain('NOTE No captions recorded');
  });

  it('generates valid SRT with comma milliseconds', async () => {
    vi.spyOn(recorderDB, 'getCaptions').mockResolvedValue(sampleCaptions);
    const srt = await recorderDB.generateSRT('sess-123');
    expect(srt).toContain('1\n00:00:05,000 --> ');
    expect(srt).toContain('Alice <Host>: Hello -> world welcome');
    expect(srt).toContain('2\n00:01:05,000 --> ');
  });

  it('generates Markdown notes with escaped pipe characters in attendee table', async () => {
    vi.spyOn(recorderDB, 'getCaptions').mockResolvedValue(sampleCaptions);
    vi.spyOn(recorderDB, 'getSession').mockResolvedValue(sampleSession);
    const md = await recorderDB.generateMarkdown('sess-123');
    expect(md).toContain('# Google Meet Notes — abc-defg-hij');
    expect(md).toContain('| Alice \\| Dev | 2 | Yes |');
    expect(md).toContain('- **[00:05] Alice <Host>:** Hello --> world\nwelcome');
  });

  it('generates structured JSON export', async () => {
    vi.spyOn(recorderDB, 'getCaptions').mockResolvedValue(sampleCaptions);
    vi.spyOn(recorderDB, 'getSession').mockResolvedValue(sampleSession);
    const raw = await recorderDB.generateJSON('sess-123');
    const parsed = JSON.parse(raw);
    expect(parsed.sessionId).toBe('sess-123');
    expect(parsed.durationMs).toBe(120000);
    expect(parsed.attendees).toHaveLength(1);
    expect(parsed.captions).toHaveLength(2);
    expect(parsed.captions[1]).toEqual({
      relativeTimeMs: 65000,
      speaker: 'Bob',
      text: 'Thanks Alice!',
    });
  });
});
