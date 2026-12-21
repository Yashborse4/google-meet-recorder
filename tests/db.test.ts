import { describe, it, expect } from 'vitest';
import {
  isSupportedMeetingUrl,
  isWebexUrl,
  extractMeetingIdFromUrl,
  normalizeAttendeeKey,
  recorderDB,
  type AttendeeRecord,
} from '../src/db';

describe('URL helpers', () => {
  it('detects supported Google Meet URLs strictly', () => {
    expect(isSupportedMeetingUrl('https://meet.google.com/abc-defg-hij')).toBe(true);
    expect(isSupportedMeetingUrl('https://meet.google.com/landing')).toBe(true);
    // Must reject spoofed subdomains/hosts
    expect(isSupportedMeetingUrl('https://meet.google.com.evil.com/abc-defg-hij')).toBe(false);
    expect(isSupportedMeetingUrl('https://evil-meet.google.com/abc-defg-hij')).toBe(false);
    expect(isSupportedMeetingUrl('https://example.com')).toBe(false);
    expect(isSupportedMeetingUrl('')).toBe(false);
    expect(isSupportedMeetingUrl(undefined)).toBe(false);
  });

  it('detects supported Cisco Webex URLs', () => {
    expect(isWebexUrl('https://company.webex.com/meet/room')).toBe(true);
    expect(isWebexUrl('https://webex.com/join')).toBe(true);
    expect(isSupportedMeetingUrl('https://company.webex.com/meet/room')).toBe(true);
    expect(isWebexUrl('https://meet.google.com/abc-defg-hij')).toBe(false);
    expect(isWebexUrl('https://evilwebex.com/meet/room')).toBe(false);
  });

  it('extracts meeting IDs from Meet and Webex URLs', () => {
    expect(extractMeetingIdFromUrl('https://meet.google.com/abc-defg-hij')).toBe('abc-defg-hij');
    expect(extractMeetingIdFromUrl('https://meet.google.com/')).toBeNull();
    expect(extractMeetingIdFromUrl('https://meet.google.com/landing')).toBeNull();
    expect(extractMeetingIdFromUrl('https://meet.google.com/new')).toBeNull();
    expect(extractMeetingIdFromUrl('https://meet.google.com/_meet/foo')).toBeNull();
    expect(extractMeetingIdFromUrl('https://company.webex.com/wbxmjs/joinservice?MTID=m123456')).toBe('webex-m123456');
    expect(extractMeetingIdFromUrl('https://company.webex.com/meet/standup-room')).toBe('webex-standup-room');
  });
});

describe('normalizeAttendeeKey', () => {
  it('strips localized role suffixes and normalizes whitespace/case', () => {
    expect(normalizeAttendeeKey('Alice Smith (You)')).toBe('alice smith');
    expect(normalizeAttendeeKey('Bob Jones (Presentation)')).toBe('bob jones');
    expect(normalizeAttendeeKey('  Carol   Lee  (Meeting Host) ')).toBe('carol lee');
    expect(normalizeAttendeeKey('Dave (External)')).toBe('dave');
    expect(normalizeAttendeeKey('Eva (Präsentation)')).toBe('eva');
  });
});

describe('generateAttendanceCSV', () => {
  it('includes UTF-8 BOM and escapes spreadsheet formula injection', () => {
    const attendees: AttendeeRecord[] = [
      {
        id: 'evil',
        name: '=HYPERLINK("http://evil.com","Click")',
        firstSeen: 1700000000000,
        lastSeen: 1700000060000,
        durationMs: 60000,
        spokeCount: 2,
        lastSpokeAt: 1700000030000,
      },
      {
        id: 'alice',
        name: 'Alice "A." Smith',
        firstSeen: 1700000005000,
        lastSeen: 1700000125000,
        durationMs: 120000,
        spokeCount: 0,
        lastSpokeAt: null,
      },
    ];

    const csv = recorderDB.generateAttendanceCSV(attendees, 'abc-defg-hij', 1700000000000, 1700000125000);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain(`"'=HYPERLINK(""http://evil.com"",""Click"")"`);
    expect(csv).toContain(`"Alice ""A."" Smith"`);
    expect(csv).toContain('"Yes (2)"');
    expect(csv).toContain('"No"');
  });
});
