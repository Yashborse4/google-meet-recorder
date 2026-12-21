import { describe, it, expect } from 'vitest';
import { getAllPlatformAdapters, getPlatformAdapter } from '../src/platforms';

describe('MeetingPlatformAdapter registry', () => {
  it('registers Google Meet and Cisco Webex adapters', () => {
    const ids = getAllPlatformAdapters().map((a) => a.id);
    expect(ids).toContain('google-meet');
    expect(ids).toContain('cisco-webex');
  });

  it('resolves the right adapter by URL', () => {
    expect(getPlatformAdapter('https://meet.google.com/abc-defg-hij')?.id).toBe('google-meet');
    expect(getPlatformAdapter('https://company.webex.com/meet/standup')?.id).toBe('cisco-webex');
    expect(getPlatformAdapter('https://meet.google.com.evil.com/abc')).toBeNull();
    expect(getPlatformAdapter('https://example.com')).toBeNull();
  });

  it('extracts meeting IDs through the adapter', () => {
    const meet = getPlatformAdapter('https://meet.google.com/abc-defg-hij')!;
    expect(meet.extractMeetingId('https://meet.google.com/abc-defg-hij')).toBe('abc-defg-hij');

    const webex = getPlatformAdapter('https://company.webex.com/meet/room123')!;
    expect(webex.extractMeetingId('https://company.webex.com/meet/room123')).toBe('webex-room123');
  });
});
