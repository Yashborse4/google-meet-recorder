import { describe, it, expect } from 'vitest';
import { formatDownloadFilename, validateWebhookUrl } from '../src/settings';

describe('formatDownloadFilename', () => {
  it('sanitizes invalid filename characters and whitespace', () => {
    expect(formatDownloadFilename('Meet: Recording? <1>.webm')).toBe('Meet-_Recording-_-1-.webm');
    expect(formatDownloadFilename('my meeting file.txt')).toBe('my_meeting_file.txt');
  });

  it('prepends sanitized subfolder and strips traversal segments', () => {
    expect(formatDownloadFilename('recording.webm', 'MeetRecordings')).toBe('MeetRecordings/recording.webm');
    expect(formatDownloadFilename('recording.webm', 'Work/2026\\Meetings')).toBe('Work/2026/Meetings/recording.webm');
    expect(formatDownloadFilename('recording.webm', '../..//SafeDir/./')).toBe('SafeDir/recording.webm');
    expect(formatDownloadFilename('recording.webm', '   ')).toBe('recording.webm');
  });
});

describe('validateWebhookUrl', () => {
  it('allows empty, https://, http://localhost, and http://127.0.0.1 URLs', () => {
    expect(validateWebhookUrl('')).toEqual({ ok: true, normalized: '' });
    expect(validateWebhookUrl('https://hooks.example.com/meet')).toEqual({
      ok: true,
      normalized: 'https://hooks.example.com/meet',
      originPattern: 'https://hooks.example.com/*',
    });
    expect(validateWebhookUrl('http://localhost:3000/hook').ok).toBe(true);
    expect(validateWebhookUrl('http://127.0.0.1:8080/hook').ok).toBe(true);
  });

  it('rejects non-HTTPS external URLs, embedded credentials, and malformed URLs', () => {
    expect(validateWebhookUrl('http://hooks.example.com/meet').ok).toBe(false);
    expect(validateWebhookUrl('https://user:pass@hooks.example.com/meet').ok).toBe(false);
    expect(validateWebhookUrl('not-a-url').ok).toBe(false);
    expect(validateWebhookUrl('javascript:alert(1)').ok).toBe(false);
  });
});
