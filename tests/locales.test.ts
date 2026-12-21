import { describe, it, expect } from 'vitest';
import {
  ALL_CAPTION_REGION_LABELS,
  ALL_LEAVE_CALL_LABELS,
  ALL_LEFT_MEETING_PHRASES,
  ALL_LEFT_MEETING_PHRASES_LOWER,
  ALL_PERMANENT_EXIT_PHRASES,
  ALL_PERMANENT_EXIT_PHRASES_LOWER,
  ALL_RETURN_HOME_PHRASES,
  ALL_RETURN_HOME_PHRASES_LOWER,
} from '../src/locales';

describe('locales phrase lists', () => {
  it('pre-lowercases all exit, left-meeting, and return-home phrase lists', () => {
    expect(ALL_PERMANENT_EXIT_PHRASES_LOWER).toEqual(ALL_PERMANENT_EXIT_PHRASES.map((p) => p.toLowerCase()));
    expect(ALL_LEFT_MEETING_PHRASES_LOWER).toEqual(ALL_LEFT_MEETING_PHRASES.map((p) => p.toLowerCase()));
    expect(ALL_RETURN_HOME_PHRASES_LOWER).toEqual(ALL_RETURN_HOME_PHRASES.map((p) => p.toLowerCase()));
  });

  it('includes multilingual labels for captions and leave call buttons', () => {
    expect(ALL_CAPTION_REGION_LABELS).toContain('caption');
    expect(ALL_CAPTION_REGION_LABELS).toContain('字幕');
    expect(ALL_CAPTION_REGION_LABELS).toContain('ondertiteling');
    expect(ALL_LEAVE_CALL_LABELS).toContain('leave call');
    expect(ALL_LEAVE_CALL_LABELS).toContain('salir de la llamada');
    expect(ALL_LEAVE_CALL_LABELS).toContain('gesprek verlaten');
  });

  it('matches common meeting-end phrases case-insensitively', () => {
    const sample = 'THE MEETING HAS ENDED FOR EVERYONE';
    expect(ALL_PERMANENT_EXIT_PHRASES_LOWER.some((p) => sample.toLowerCase().includes(p))).toBe(true);
    const leftSample = "You've left the meeting — Rejoin";
    expect(ALL_LEFT_MEETING_PHRASES_LOWER.some((p) => leftSample.toLowerCase().includes(p))).toBe(true);
  });
});
