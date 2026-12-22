// src/webmFix.ts
// Lightweight, zero-dependency EBML Duration + SeekHead + Cues patcher for MediaRecorder WebM outputs.
// MediaRecorder leaves WebM 'Duration', 'SeekHead', and 'Cues' empty/missing; this utility:
// 1. Injects or updates the 0x4489 Duration element in the Segment Info block.
// 2. Scans Cluster elements in chunked slices to build a true Cues index (0x1C53BB6B).
// 3. Prepends a SeekHead element (0x114D9B74) referencing Info, Tracks, and Cues when Clusters exist.

interface Vint {
  length: number;
  value: number;
}

function readVint(buffer: Uint8Array, start: number): Vint | null {
  if (start >= buffer.length) return null;
  const firstByte = buffer[start];
  let length = 0;
  let mask = 0x80;

  for (let i = 1; i <= 8; i++) {
    if ((firstByte & mask) !== 0) {
      length = i;
      break;
    }
    mask >>= 1;
  }

  if (length === 0 || start + length > buffer.length) return null;

  let value = firstByte & (mask - 1);
  for (let i = 1; i < length; i++) {
    // Use multiplication instead of bitwise << 8 to prevent 32-bit signed integer overflow
    value = value * 256 + buffer[start + i];
  }

  return { length, value };
}

function isUnknownVint(vint: Vint): boolean {
  return vint.value === Math.pow(2, 7 * vint.length) - 1;
}

function writeVint(value: number, minLength = 1): Uint8Array {
  let length = minLength;
  for (let i = 1; i <= 8; i++) {
    // Use Math.pow instead of bitwise shift: `1 << (7 * i)` wraps at i >= 5
    const maxVal = Math.pow(2, 7 * i) - 2;
    if (value <= maxVal) {
      length = Math.max(i, minLength);
      break;
    }
  }

  const bytes = new Uint8Array(length);
  let val = value;
  for (let i = length - 1; i >= 0; i--) {
    bytes[i] = val % 256;
    val = Math.floor(val / 256);
  }
  bytes[0] |= 0x80 >> (length - 1);
  return bytes;
}

function writeUintBE(value: number): Uint8Array {
  if (value <= 0) return new Uint8Array([0]);
  const bytes: number[] = [];
  let v = Math.floor(value);
  while (v > 0) {
    bytes.unshift(v % 256);
    v = Math.floor(v / 256);
  }
  return new Uint8Array(bytes);
}

function encodeIdBytes(id: number): Uint8Array {
  const out: number[] = [];
  let v = id >>> 0;
  while (v > 0) {
    out.unshift(v & 0xff);
    v = Math.floor(v / 256);
  }
  return new Uint8Array(out);
}

function encodeElement(id: number, payload: Uint8Array): Uint8Array {
  const idBytes = encodeIdBytes(id);
  const sizeBytes = writeVint(payload.length);
  const out = new Uint8Array(idBytes.length + sizeBytes.length + payload.length);
  out.set(idBytes, 0);
  out.set(sizeBytes, idBytes.length);
  out.set(payload, idBytes.length + sizeBytes.length);
  return out;
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function readElementId(buffer: Uint8Array, start: number): { id: number; length: number } | null {
  if (start >= buffer.length) return null;
  const firstByte = buffer[start];
  let length = 0;
  let mask = 0x80;

  for (let i = 1; i <= 4; i++) {
    if ((firstByte & mask) !== 0) {
      length = i;
      break;
    }
    mask >>= 1;
  }

  if (length === 0 || start + length > buffer.length) return null;

  let id = 0;
  for (let i = 0; i < length; i++) {
    id = (id << 8) | buffer[start + i];
  }

  return { id: id >>> 0, length };
}

function readUintBE(buffer: Uint8Array, start: number, len: number): number {
  let val = 0;
  for (let i = 0; i < len; i++) {
    val = val * 256 + buffer[start + i];
  }
  return val;
}

const ID_SEEKHEAD = 0x114d9b74;
const ID_SEEK = 0x4dbb;
const ID_SEEKID = 0x53ab;
const ID_SEEKPOSITION = 0x53ac;

const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549a966;
const ID_TIMECODESCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;

const ID_TRACKS = 0x1654ae6b;
const ID_TRACKENTRY = 0xae;
const ID_TRACKNUMBER = 0xd7;
const ID_TRACKTYPE = 0x83;

const ID_CUES = 0x1c53bb6b;
const ID_CUEPOINT = 0xbb;
const ID_CUETIME = 0xb3;
const ID_CUETRACKPOSITIONS = 0xb7;
const ID_CUETRACK = 0xf7;
const ID_CUECLUSTERPOSITION = 0xf1;

const ID_CLUSTER = 0x1f43b675;
const ID_TIMECODE = 0xe7;

interface ClusterCue {
  timecode: number;
  segmentRelPos: number;
}

function parseVideoTrackNumber(buffer: Uint8Array, tracksStart: number, tracksEnd: number): number {
  let offset = tracksStart;
  let fallbackTrack = 1;
  while (offset < tracksEnd) {
    const elId = readElementId(buffer, offset);
    if (!elId) break;
    offset += elId.length;
    const elSize = readVint(buffer, offset);
    if (!elSize || isUnknownVint(elSize)) break;
    offset += elSize.length;

    if (elId.id === ID_TRACKENTRY) {
      let inner = offset;
      const entryEnd = Math.min(tracksEnd, offset + elSize.value);
      let trackNum = 0;
      let trackType = 0;
      while (inner < entryEnd) {
        const innerId = readElementId(buffer, inner);
        if (!innerId) break;
        inner += innerId.length;
        const innerSize = readVint(buffer, inner);
        if (!innerSize || isUnknownVint(innerSize)) break;
        inner += innerSize.length;
        if (innerId.id === ID_TRACKNUMBER && innerSize.value > 0 && innerSize.value <= 8) {
          trackNum = readUintBE(buffer, inner, innerSize.value);
        } else if (innerId.id === ID_TRACKTYPE && innerSize.value > 0 && innerSize.value <= 4) {
          trackType = readUintBE(buffer, inner, innerSize.value);
        }
        inner += innerSize.value;
      }
      if (trackNum > 0) {
        fallbackTrack = trackNum;
        if (trackType === 1) return trackNum; // Video track
      }
    }
    offset += elSize.value;
  }
  return fallbackTrack;
}

function buildCuesElement(cues: ClusterCue[], trackNumber: number): Uint8Array {
  const trackBytes = encodeElement(ID_CUETRACK, writeUintBE(trackNumber));
  const cuePoints: Uint8Array[] = cues.map((cue) => {
    const cueTime = encodeElement(ID_CUETIME, writeUintBE(cue.timecode));
    const cueClusterPos = encodeElement(ID_CUECLUSTERPOSITION, writeUintBE(cue.segmentRelPos));
    const cueTrackPositions = encodeElement(ID_CUETRACKPOSITIONS, concatBytes([trackBytes, cueClusterPos]));
    return encodeElement(ID_CUEPOINT, concatBytes([cueTime, cueTrackPositions]));
  });
  return encodeElement(ID_CUES, concatBytes(cuePoints));
}

function buildSeekEntry(targetId: number, position: number): Uint8Array {
  const seekId = encodeElement(ID_SEEKID, encodeIdBytes(targetId));
  const seekPos = encodeElement(ID_SEEKPOSITION, writeUintBE(position));
  return encodeElement(ID_SEEK, concatBytes([seekId, seekPos]));
}

function buildSeekHeadElement(entries: Array<{ id: number; pos: number }>): Uint8Array {
  return encodeElement(ID_SEEKHEAD, concatBytes(entries.map((e) => buildSeekEntry(e.id, e.pos))));
}

/**
 * Scans Cluster elements inside a WebM Blob starting at `scanStart` without loading
 * the entire Blob into memory. Returns Cluster byte positions relative to `segmentOffset`.
 */
async function scanClusters(blob: Blob, scanStart: number, segmentOffset: number): Promise<ClusterCue[]> {
  const cues: ClusterCue[] = [];
  const totalSize = blob.size;
  if (scanStart >= totalSize) return cues;

  // For typical WebM files, read in 2 MB chunks; fall back to linear byte scan for Cluster ID
  // if a Cluster has unknown size (common in MediaRecorder streaming output).
  const CHUNK_SIZE = 2 * 1024 * 1024;
  let pos = scanStart;

  while (pos < totalSize) {
    const readEnd = Math.min(totalSize, pos + CHUNK_SIZE);
    const buf = new Uint8Array(await blob.slice(pos, readEnd).arrayBuffer());

    let local = 0;
    let advanced = false;

    while (local + 12 <= buf.length) {
      const elId = readElementId(buf, local);
      if (elId && elId.id === ID_CLUSTER) {
        const sizePos = local + elId.length;
        const elSize = readVint(buf, sizePos);
        if (elSize) {
          const clusterDataStart = sizePos + elSize.length;
          // Parse optional Timecode (0xE7) right at the start of Cluster
          let timecode = cues.length > 0 ? cues[cues.length - 1].timecode : 0;
          if (clusterDataStart + 2 < buf.length) {
            const firstChild = readElementId(buf, clusterDataStart);
            if (firstChild && firstChild.id === ID_TIMECODE) {
              const tcSize = readVint(buf, clusterDataStart + firstChild.length);
              if (
                tcSize &&
                !isUnknownVint(tcSize) &&
                clusterDataStart + firstChild.length + tcSize.length + tcSize.value <= buf.length
              ) {
                timecode = readUintBE(buf, clusterDataStart + firstChild.length + tcSize.length, tcSize.value);
              }
            }
          }

          cues.push({
            timecode,
            segmentRelPos: pos + local - segmentOffset,
          });

          if (!isUnknownVint(elSize) && elSize.value > 0) {
            const nextAbs = pos + clusterDataStart + elSize.value;
            if (nextAbs > pos && nextAbs < readEnd) {
              local = nextAbs - pos;
              continue;
            } else if (nextAbs >= readEnd) {
              pos = nextAbs;
              advanced = true;
              break;
            }
          }
          // Unknown-size Cluster: scan forward byte-by-byte for the next Cluster ID (0x1F 0x43 0xB6 0x75)
          local = clusterDataStart;
          while (local + 4 <= buf.length) {
            if (buf[local] === 0x1f && buf[local + 1] === 0x43 && buf[local + 2] === 0xb6 && buf[local + 3] === 0x75) {
              break;
            }
            local++;
          }
          continue;
        }
      }

      // If we are not aligned on a Cluster ID yet, scan forward to the next 0x1F 0x43 0xB6 0x75
      if (buf[local] === 0x1f && buf[local + 1] === 0x43 && buf[local + 2] === 0xb6 && buf[local + 3] === 0x75) {
        // Handled on next iteration
        continue;
      }
      local++;
    }

    if (!advanced) {
      if (readEnd >= totalSize) break;
      // Overlap slightly so a 4-byte Cluster ID straddling a chunk boundary is never missed
      pos = readEnd - 16;
    }
  }

  return cues;
}

/**
 * Patches the WebM EBML Duration header and (when Clusters are present) generates
 * a true SeekHead + Cues index so the output is instantly scrubbable across players.
 *
 * @param blob The assembled WebM recording blob
 * @param durationMs The total duration in milliseconds
 * @returns A promise resolving to the patched seekable Blob
 */
export async function fixWebmDuration(blob: Blob, durationMs: number): Promise<Blob> {
  if (durationMs <= 0) return blob;

  try {
    // Read the first 256 KB which contains the EBML header, Segment Info, and Tracks blocks
    const sliceSize = Math.min(blob.size, 262144);
    const headBuffer = new Uint8Array(await blob.slice(0, sliceSize).arrayBuffer());
    const view = new DataView(headBuffer.buffer);

    let offset = 0;
    let segmentOffset = -1;
    let segmentSizeVint: Vint | null = null;
    let segmentSizePos = -1;

    let infoOffset = -1;
    let infoSizeVint: Vint | null = null;
    let infoSizePos = -1;
    let infoDataStart = -1;
    let infoDataEnd = -1;

    let tracksOffset = -1;
    let tracksDataStart = -1;
    let tracksDataEnd = -1;

    let existingSeekHeadOffset = -1;
    let existingCuesOffset = -1;
    let firstClusterOffset = -1;

    let timecodeScale = 1000000; // default 1,000,000 ns = 1 ms
    let durationOffset = -1;
    let durationDataSize = -1;

    // Scan top-level elements: EBML and Segment
    while (offset < headBuffer.length) {
      const elId = readElementId(headBuffer, offset);
      if (!elId) break;
      offset += elId.length;

      const elSize = readVint(headBuffer, offset);
      if (!elSize) break;
      const sizeOffset = offset;
      offset += elSize.length;

      if (elId.id === ID_SEGMENT) {
        segmentOffset = offset;
        segmentSizeVint = elSize;
        segmentSizePos = sizeOffset;
        break;
      } else {
        offset += elSize.value;
      }
    }

    if (segmentOffset === -1 || !segmentSizeVint || segmentSizePos === -1) {
      console.warn('[webmFix] Segment element not found; returning original blob.');
      return blob;
    }

    // Inside Segment: locate Info, Tracks, SeekHead, Cues, and first Cluster
    offset = segmentOffset;
    while (offset < headBuffer.length) {
      const elStart = offset;
      const elId = readElementId(headBuffer, offset);
      if (!elId) break;
      offset += elId.length;

      const elSize = readVint(headBuffer, offset);
      if (!elSize) break;
      const sizeOffset = offset;
      offset += elSize.length;

      if (elId.id === ID_INFO) {
        infoOffset = elStart;
        infoSizeVint = elSize;
        infoSizePos = sizeOffset;
        infoDataStart = offset;
        infoDataEnd = offset + elSize.value;
      } else if (elId.id === ID_TRACKS) {
        tracksOffset = elStart;
        tracksDataStart = offset;
        tracksDataEnd = offset + elSize.value;
      } else if (elId.id === ID_SEEKHEAD) {
        existingSeekHeadOffset = elStart;
      } else if (elId.id === ID_CUES) {
        existingCuesOffset = elStart;
      } else if (elId.id === ID_CLUSTER) {
        firstClusterOffset = elStart;
        break;
      }

      if (isUnknownVint(elSize)) {
        break;
      }
      offset += elSize.value;
    }

    if (infoOffset === -1 || !infoSizeVint || infoSizePos === -1 || infoDataEnd > headBuffer.length) {
      console.warn('[webmFix] Info element not found or incomplete; returning original blob.');
      return blob;
    }

    // Inside Info: inspect TimecodeScale and Duration
    offset = infoDataStart;
    while (offset < infoDataEnd) {
      const elId = readElementId(headBuffer, offset);
      if (!elId) break;
      offset += elId.length;

      const elSize = readVint(headBuffer, offset);
      if (!elSize) break;
      offset += elSize.length;

      if (elId.id === ID_TIMECODESCALE) {
        let tc = 0;
        for (let i = 0; i < elSize.value; i++) {
          tc = tc * 256 + headBuffer[offset + i];
        }
        if (tc > 0) timecodeScale = tc;
        offset += elSize.value;
      } else if (elId.id === ID_DURATION) {
        durationOffset = offset;
        durationDataSize = elSize.value;
        offset += elSize.value;
      } else {
        offset += elSize.value;
      }
    }

    // Calculate duration in timecode ticks
    const durationTicks = (durationMs * 1000000) / timecodeScale;

    // Step 1: Patch or inject Duration inside headBuffer
    let patchedHeadParts: Uint8Array[];
    let infoDelta = 0;

    if (durationOffset !== -1) {
      if (durationDataSize === 4) {
        view.setFloat32(durationOffset, durationTicks, false); // big-endian
      } else if (durationDataSize === 8) {
        view.setFloat64(durationOffset, durationTicks, false);
      }
      patchedHeadParts = [headBuffer];
    } else {
      const durationElement = new Uint8Array(11);
      durationElement[0] = 0x44;
      durationElement[1] = 0x89;
      durationElement[2] = 0x88;
      const dv = new DataView(durationElement.buffer);
      dv.setFloat64(3, durationTicks, false);

      const newInfoSize = infoSizeVint.value + 11;
      const newInfoVint = writeVint(newInfoSize, infoSizeVint.length);
      infoDelta = 11 + (newInfoVint.length - infoSizeVint.length);

      if (newInfoVint.length === infoSizeVint.length) {
        headBuffer.set(newInfoVint, infoSizePos);
        patchedHeadParts = [headBuffer.subarray(0, infoDataEnd), durationElement, headBuffer.subarray(infoDataEnd)];
      } else {
        patchedHeadParts = [
          headBuffer.subarray(0, infoSizePos),
          newInfoVint,
          headBuffer.subarray(infoSizePos + infoSizeVint.length, infoDataEnd),
          durationElement,
          headBuffer.subarray(infoDataEnd),
        ];
      }
    }

    // Step 2: Scan Clusters (if any) and build Cues + SeekHead
    const tailBlob = blob.slice(sliceSize);
    let seekHeadBytes: Uint8Array | null = null;
    let cuesBytes: Uint8Array | null = null;

    if (firstClusterOffset !== -1 && existingCuesOffset === -1) {
      const videoTrackNum =
        tracksDataStart !== -1 && tracksDataEnd <= headBuffer.length
          ? parseVideoTrackNumber(headBuffer, tracksDataStart, tracksDataEnd)
          : 1;

      const rawCues = await scanClusters(blob, firstClusterOffset, segmentOffset);
      if (rawCues.length > 0) {
        const shouldInsertSeekHead = existingSeekHeadOffset === -1;

        // Iteratively stabilize SeekHead size (its own length shifts relative positions of Info/Tracks/Clusters/Cues)
        let seekHeadLen = 0;
        const baseSegmentDataSize = blob.size - segmentOffset + infoDelta;

        const buildWithSeekHeadLen = (shLen: number) => {
          const shiftFromInfo = (pos: number) => (pos > infoOffset ? pos + infoDelta : pos);
          const adjustedCues: ClusterCue[] = rawCues.map((c) => ({
            timecode: c.timecode,
            segmentRelPos: shLen + c.segmentRelPos + infoDelta,
          }));
          const cues = buildCuesElement(adjustedCues, videoTrackNum);

          if (!shouldInsertSeekHead) {
            return { seekHead: null as Uint8Array | null, cues };
          }

          const infoRelPos = shLen + (infoOffset - segmentOffset);
          const entries: Array<{ id: number; pos: number }> = [{ id: ID_INFO, pos: infoRelPos }];
          if (tracksOffset !== -1) {
            entries.push({ id: ID_TRACKS, pos: shLen + shiftFromInfo(tracksOffset - segmentOffset) });
          }
          const cuesRelPos = shLen + baseSegmentDataSize;
          entries.push({ id: ID_CUES, pos: cuesRelPos });

          return { seekHead: buildSeekHeadElement(entries), cues };
        };

        if (shouldInsertSeekHead) {
          for (let iter = 0; iter < 5; iter++) {
            const built = buildWithSeekHeadLen(seekHeadLen);
            const nextLen = built.seekHead ? built.seekHead.length : 0;
            seekHeadBytes = built.seekHead;
            cuesBytes = built.cues;
            if (nextLen === seekHeadLen) break;
            seekHeadLen = nextLen;
          }
        } else {
          const built = buildWithSeekHeadLen(0);
          cuesBytes = built.cues;
        }
      }
    }

    // Step 3: Update Segment size header if not unknown size
    const totalDelta = infoDelta + (seekHeadBytes ? seekHeadBytes.length : 0) + (cuesBytes ? cuesBytes.length : 0);

    let updatedHeadBuffer = concatBytes(patchedHeadParts);
    if (totalDelta > 0 && segmentSizeVint.value > 0 && segmentSizeVint.length <= 8 && !isUnknownVint(segmentSizeVint)) {
      const newSegSize = segmentSizeVint.value + totalDelta;
      const newSegVint = writeVint(newSegSize, segmentSizeVint.length);
      if (newSegVint.length === segmentSizeVint.length) {
        updatedHeadBuffer.set(newSegVint, segmentSizePos);
      } else {
        updatedHeadBuffer = concatBytes([
          updatedHeadBuffer.subarray(0, segmentSizePos),
          newSegVint,
          updatedHeadBuffer.subarray(segmentSizePos + segmentSizeVint.length),
        ]);
        // Shift segmentOffset accordingly
        segmentOffset += newSegVint.length - segmentSizeVint.length;
      }
    }

    const finalParts: BlobPart[] = [];
    if (seekHeadBytes) {
      finalParts.push(updatedHeadBuffer.subarray(0, segmentOffset) as BlobPart);
      finalParts.push(seekHeadBytes as BlobPart);
      finalParts.push(updatedHeadBuffer.subarray(segmentOffset) as BlobPart);
    } else {
      finalParts.push(updatedHeadBuffer as BlobPart);
    }
    finalParts.push(tailBlob);
    if (cuesBytes) {
      finalParts.push(cuesBytes as BlobPart);
    }

    return new Blob(finalParts, { type: blob.type });
  } catch (err) {
    console.warn('[webmFix] Failed to parse or patch WebM; returning original blob:', err);
    return blob;
  }
}
