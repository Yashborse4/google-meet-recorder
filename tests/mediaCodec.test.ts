import { describe, it, expect } from 'vitest';
import {
  describeFormatSupport,
  getOrderedCodecCandidates,
  getRecommendedAudioBitrate,
  getRecommendedVideoBitrate,
  selectRecordingMimeType,
} from '../src/mediaCodec';

describe('selectRecordingMimeType', () => {
  it('picks H.265/HEVC + AAC when supported', () => {
    const sel = selectRecordingMimeType('mp4-hevc', true, (m) => m === 'video/mp4;codecs=hvc1,mp4a.40.2');
    expect(sel.mime).toBe('video/mp4;codecs=hvc1,mp4a.40.2');
    expect(sel.container).toBe('mp4');
    expect(sel.codecLabel).toBe('H.265/HEVC + AAC');
    expect(sel.tier).toBe('hevc');
    expect(sel.fellBack).toBe(false);
  });

  it('picks hev1 HEVC profile when hvc1 is unavailable', () => {
    const sel = selectRecordingMimeType('mp4-hevc', true, (m) => m === 'video/mp4;codecs=hev1.1.6.L120.B0,mp4a.40.2');
    expect(sel.mime).toBe('video/mp4;codecs=hev1.1.6.L120.B0,mp4a.40.2');
    expect(sel.container).toBe('mp4');
    expect(sel.tier).toBe('hevc');
    expect(sel.fellBack).toBe(false);
  });

  it('matches HEVC and H.264 codec levels to requested videoQuality', () => {
    expect(
      selectRecordingMimeType('mp4-hevc', true, (m) => m === 'video/mp4;codecs=hvc1.1.6.L93.B0,mp4a.40.2', '720p').mime
    ).toBe('video/mp4;codecs=hvc1.1.6.L93.B0,mp4a.40.2');
    expect(
      selectRecordingMimeType('mp4-hevc', true, (m) => m === 'video/mp4;codecs=hvc1.1.6.L120.B0,mp4a.40.2', '1080p')
        .mime
    ).toBe('video/mp4;codecs=hvc1.1.6.L120.B0,mp4a.40.2');
    expect(
      selectRecordingMimeType('mp4-hevc', true, (m) => m === 'video/mp4;codecs=hvc1.1.6.L153.B0,mp4a.40.2', 'max').mime
    ).toBe('video/mp4;codecs=hvc1.1.6.L153.B0,mp4a.40.2');

    expect(
      selectRecordingMimeType('mp4-h264', true, (m) => m === 'video/mp4;codecs=avc1.42E01F,mp4a.40.2', '720p').mime
    ).toBe('video/mp4;codecs=avc1.42E01F,mp4a.40.2');
    expect(
      selectRecordingMimeType('mp4-h264', true, (m) => m === 'video/mp4;codecs=avc1.42E028,mp4a.40.2', '1080p').mime
    ).toBe('video/mp4;codecs=avc1.42E028,mp4a.40.2');
    expect(
      selectRecordingMimeType('mp4-h264', true, (m) => m === 'video/mp4;codecs=avc1.42E033,mp4a.40.2', 'max').mime
    ).toBe('video/mp4;codecs=avc1.42E033,mp4a.40.2');
  });

  it('falls back to H.264 + AAC when HEVC is unsupported', () => {
    const sel = selectRecordingMimeType('mp4-hevc', true, (m) => m === 'video/mp4;codecs=avc1,mp4a.40.2');
    expect(sel.mime).toBe('video/mp4;codecs=avc1,mp4a.40.2');
    expect(sel.container).toBe('mp4');
    expect(sel.codecLabel).toBe('H.264 + AAC');
    expect(sel.tier).toBe('h264');
    expect(sel.fellBack).toBe(true);
    expect(sel.reason).toContain('mp4-hevc');
  });

  it('falls back to WebM VP9 + Opus when no MP4 codec is supported', () => {
    const sel = selectRecordingMimeType('mp4-hevc', true, (m) => m === 'video/webm;codecs=vp9,opus');
    expect(sel.mime).toBe('video/webm;codecs=vp9,opus');
    expect(sel.container).toBe('webm');
    expect(sel.tier).toBe('vp9');
    expect(sel.fellBack).toBe(true);
  });

  it('selects video-only HEVC when stream has no audio tracks', () => {
    const sel = selectRecordingMimeType('mp4-hevc', false, (m) => m === 'video/mp4;codecs=hvc1');
    expect(sel.mime).toBe('video/mp4;codecs=hvc1');
    expect(sel.container).toBe('mp4');
    expect(sel.codecLabel).toBe('H.265/HEVC');
    expect(sel.fellBack).toBe(false);
  });

  it('respects explicit webm preference without falling back', () => {
    const sel = selectRecordingMimeType('webm', true, (m) => m === 'video/webm;codecs=vp9,opus');
    expect(sel.mime).toBe('video/webm;codecs=vp9,opus');
    expect(sel.fellBack).toBe(false);
  });
});

describe('getOrderedCodecCandidates', () => {
  it('returns HEVC -> H.264 -> WebM in priority order with fallback flags', () => {
    const supported = new Set([
      'video/mp4;codecs=hvc1.1.6.L120.B0,mp4a.40.2',
      'video/mp4;codecs=avc1.42E028,mp4a.40.2',
      'video/webm;codecs=vp9,opus',
    ]);
    const ordered = getOrderedCodecCandidates('mp4-hevc', true, '1080p', (m) => supported.has(m));
    expect(ordered.map((c) => c.mime)).toEqual([
      'video/mp4;codecs=hvc1.1.6.L120.B0,mp4a.40.2',
      'video/mp4;codecs=avc1.42E028,mp4a.40.2',
      'video/webm;codecs=vp9,opus',
    ]);
    expect(ordered[0].fellBack).toBe(false);
    expect(ordered[1].fellBack).toBe(true);
    expect(ordered[2].fellBack).toBe(true);
  });

  it('returns WebM default fallback when nothing is reported supported', () => {
    const ordered = getOrderedCodecCandidates('mp4-hevc', true, '1080p', () => false);
    expect(ordered).toHaveLength(1);
    expect(ordered[0].mime).toBe('video/webm');
    expect(ordered[0].tier).toBe('webm-auto');
    expect(ordered[0].fellBack).toBe(true);
  });
});

describe('bitrate helpers', () => {
  it('returns HEVC-scaled video bitrates and standard bitrates for other codecs', () => {
    expect(getRecommendedVideoBitrate('720p', 'hevc')).toBe(1_500_000);
    expect(getRecommendedVideoBitrate('1080p', 'hevc')).toBe(4_800_000);
    expect(getRecommendedVideoBitrate('max', 'hevc')).toBe(8_500_000);

    expect(getRecommendedVideoBitrate('720p', 'h264')).toBe(2_500_000);
    expect(getRecommendedVideoBitrate('1080p', 'vp9')).toBe(8_000_000);
    expect(getRecommendedVideoBitrate('max', 'vp8')).toBe(14_000_000);
  });

  it('returns safe audio bitrates for MP4/AAC and WebM/Opus', () => {
    expect(getRecommendedAudioBitrate('mp4')).toBe(128_000);
    expect(getRecommendedAudioBitrate('webm')).toBe(192_000);
  });
});

describe('describeFormatSupport', () => {
  it('reports ok=true when HEVC is supported and ok=false when falling back', () => {
    const okRes = describeFormatSupport('mp4-hevc', (m) => m.includes('hvc1'));
    expect(okRes.ok).toBe(true);
    expect(okRes.message).toContain('H.265/HEVC');

    const fbRes = describeFormatSupport('mp4-hevc', (m) => m.includes('avc1'));
    expect(fbRes.ok).toBe(false);
    expect(fbRes.message).toContain('H.264');
  });

  it('passes quality through when checking support', () => {
    const okRes = describeFormatSupport('mp4-hevc', (m) => m === 'video/mp4;codecs=hvc1.1.6.L153.B0,mp4a.40.2', 'max');
    expect(okRes.ok).toBe(true);
    expect(okRes.message).toContain('H.265/HEVC');
  });
});
