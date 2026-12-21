import { describe, it, expect } from 'vitest';
import { fixWebmDuration } from '../src/webmFix';

/** Helper to construct a minimal EBML + Segment + Info buffer for testing. */
function buildMinimalWebm(
  options: { includeDuration?: boolean; durationBytes?: 4 | 8; unknownSegSize?: boolean } = {}
): Blob {
  const { includeDuration = false, durationBytes = 8, unknownSegSize = false } = options;

  // TimecodeScale element: 0x2AD7B1, size 4 (0x84), value 1,000,000 (0x000F4240)
  const timecodeScale = [0x2a, 0xd7, 0xb1, 0x84, 0x00, 0x0f, 0x42, 0x40];

  const durationEl: number[] = [];
  if (includeDuration) {
    durationEl.push(0x44, 0x89, 0x80 | durationBytes, ...new Array(durationBytes).fill(0));
  }

  const infoBody = [...timecodeScale, ...durationEl];
  const infoEl = [0x15, 0x49, 0xa9, 0x66, 0x80 | infoBody.length, ...infoBody];

  // EBML header (minimal): 0x1A45DFA3, size 1 (0x81), payload 0x00
  const ebmlHeader = [0x1a, 0x45, 0xdf, 0xa3, 0x81, 0x00];

  // Segment header: 0x18538067 + size (either unknown 0xFF or 1-byte VINT)
  const segSizeByte = unknownSegSize ? 0xff : 0x80 | infoEl.length;
  const segment = [0x18, 0x53, 0x80, 0x67, segSizeByte, ...infoEl];

  return new Blob([new Uint8Array([...ebmlHeader, ...segment])], { type: 'video/webm' });
}

describe('fixWebmDuration', () => {
  it('returns the original blob when durationMs <= 0', async () => {
    const blob = buildMinimalWebm();
    expect(await fixWebmDuration(blob, 0)).toBe(blob);
    expect(await fixWebmDuration(blob, -500)).toBe(blob);
  });

  it('injects an 8-byte Duration element when missing and updates Info/Segment sizes', async () => {
    const blob = buildMinimalWebm({ includeDuration: false });
    const fixed = await fixWebmDuration(blob, 12345);
    const bytes = new Uint8Array(await fixed.arrayBuffer());

    // Should grow by 11 bytes (2-byte ID + 1-byte size + 8-byte float64)
    expect(bytes.length).toBe(blob.size + 11);

    // Find 0x44 0x89 0x88
    let pos = -1;
    for (let i = 0; i < bytes.length - 10; i++) {
      if (bytes[i] === 0x44 && bytes[i + 1] === 0x89 && bytes[i + 2] === 0x88) {
        pos = i;
        break;
      }
    }
    expect(pos).toBeGreaterThan(-1);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(dv.getFloat64(pos + 3, false)).toBeCloseTo(12345, 3);
  });

  it('overwrites an existing 8-byte Duration element in place', async () => {
    const blob = buildMinimalWebm({ includeDuration: true, durationBytes: 8 });
    const fixed = await fixWebmDuration(blob, 98765);
    const bytes = new Uint8Array(await fixed.arrayBuffer());

    expect(bytes.length).toBe(blob.size);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(dv.getFloat64(bytes.length - 8, false)).toBeCloseTo(98765, 3);
  });

  it('overwrites an existing 4-byte Duration element in place', async () => {
    const blob = buildMinimalWebm({ includeDuration: true, durationBytes: 4 });
    const fixed = await fixWebmDuration(blob, 4500);
    const bytes = new Uint8Array(await fixed.arrayBuffer());

    expect(bytes.length).toBe(blob.size);
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    expect(dv.getFloat32(bytes.length - 4, false)).toBeCloseTo(4500, 1);
  });

  it('preserves unknown-size Segment header when injecting Duration', async () => {
    const blob = buildMinimalWebm({ includeDuration: false, unknownSegSize: true });
    const fixed = await fixWebmDuration(blob, 5000);
    const bytes = new Uint8Array(await fixed.arrayBuffer());

    // Segment size byte at offset 6 (ebml=6 bytes) + 4 (seg ID) = index 10 should remain 0xFF
    expect(bytes[10]).toBe(0xff);
    expect(bytes.length).toBe(blob.size + 11);
  });

  it('generates SeekHead and Cues index for multi-cluster WebM', async () => {
    const ebmlHeader = [0x1a, 0x45, 0xdf, 0xa3, 0x81, 0x00];
    const timecodeScale = [0x2a, 0xd7, 0xb1, 0x84, 0x00, 0x0f, 0x42, 0x40];
    const infoEl = [0x15, 0x49, 0xa9, 0x66, 0x80 | timecodeScale.length, ...timecodeScale];
    // Minimal Tracks element with TrackEntry (TrackNumber=1, TrackType=1 [video])
    const trackEntryBody = [0xd7, 0x81, 0x01, 0x83, 0x81, 0x01];
    const trackEntry = [0xae, 0x80 | trackEntryBody.length, ...trackEntryBody];
    const tracksEl = [0x16, 0x54, 0xae, 0x6b, 0x80 | trackEntry.length, ...trackEntry];

    // Cluster 1 at timecode 0ms
    const c1Body = [0xe7, 0x81, 0x00, 0x00, 0x00];
    const cluster1 = [0x1f, 0x43, 0xb6, 0x75, 0x80 | c1Body.length, ...c1Body];
    // Cluster 2 at timecode 5000ms (0x1388)
    const c2Body = [0xe7, 0x82, 0x13, 0x88, 0x00, 0x00];
    const cluster2 = [0x1f, 0x43, 0xb6, 0x75, 0x80 | c2Body.length, ...c2Body];

    const segBody = [...infoEl, ...tracksEl, ...cluster1, ...cluster2];
    const segment = [0x18, 0x53, 0x80, 0x67, 0x80 | segBody.length, ...segBody];
    const blob = new Blob([new Uint8Array([...ebmlHeader, ...segment])], { type: 'video/webm' });

    const fixed = await fixWebmDuration(blob, 10000);
    const bytes = new Uint8Array(await fixed.arrayBuffer());

    const findSeq = (seq: number[]) => {
      for (let i = 0; i <= bytes.length - seq.length; i++) {
        if (seq.every((b, j) => bytes[i + j] === b)) return i;
      }
      return -1;
    };

    // SeekHead (0x114D9B74) should be present
    expect(findSeq([0x11, 0x4d, 0x9b, 0x74])).toBeGreaterThan(-1);
    // Cues (0x1C53BB6B) should be appended
    expect(findSeq([0x1c, 0x53, 0xbb, 0x6b])).toBeGreaterThan(-1);
    // Duration (0x4489) should be injected
    expect(findSeq([0x44, 0x89, 0x88])).toBeGreaterThan(-1);
    // Two CuePoint entries (0xBB) should exist inside Cues (skip 4-byte ID + 1-byte size)
    const cuesIdx = findSeq([0x1c, 0x53, 0xbb, 0x6b]);
    let cuePoints = 0;
    for (let i = cuesIdx + 5; i < bytes.length; i++) {
      if (bytes[i] === 0xbb) cuePoints++;
    }
    expect(cuePoints).toBe(2);
  });
});
