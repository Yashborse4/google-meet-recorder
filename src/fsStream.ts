// src/fsStream.ts
// Optional File System Access API helper for streaming 5s MediaRecorder chunks
// directly to a user-selected directory (prevents OOM on multi-hour 1080p/4K calls).

import { recorderDB } from './db';

export const SAVE_DIR_HANDLE_KEY = 'save_directory_handle';

export interface ActiveDiskStream {
  fileName: string;
  fileHandle: FileSystemFileHandle;
  writable: FileSystemWritableFileStream;
  bytesWritten: number;
  writeChain: Promise<void>;
  failed: boolean;
}

export function isFileSystemAccessSupported(): boolean {
  return typeof window !== 'undefined' && typeof (window as any).showDirectoryPicker === 'function';
}

export async function saveDirectoryHandle(handle: FileSystemDirectoryHandle): Promise<void> {
  await recorderDB.setHandle(SAVE_DIR_HANDLE_KEY, handle);
}

export async function getSavedDirectoryHandle(): Promise<FileSystemDirectoryHandle | null> {
  try {
    return (await recorderDB.getHandle(SAVE_DIR_HANDLE_KEY)) as FileSystemDirectoryHandle | null;
  } catch {
    return null;
  }
}

export async function clearSavedDirectoryHandle(): Promise<void> {
  await recorderDB.deleteHandle(SAVE_DIR_HANDLE_KEY);
}

/**
 * Checks whether we already have readwrite permission on a stored directory handle.
 * When `requestIfNeeded` is true (must be called from a user gesture), prompts the user.
 */
export async function checkDirectoryPermission(
  handle: FileSystemDirectoryHandle,
  requestIfNeeded = false
): Promise<boolean> {
  try {
    const anyHandle = handle as any;
    if (typeof anyHandle.queryPermission === 'function') {
      const state = await anyHandle.queryPermission({ mode: 'readwrite' });
      if (state === 'granted') return true;
      if (requestIfNeeded && typeof anyHandle.requestPermission === 'function') {
        const req = await anyHandle.requestPermission({ mode: 'readwrite' });
        return req === 'granted';
      }
      return false;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Opens a writable file stream in the saved directory if one exists and already has permission.
 * Returns null if not configured or permission is not currently granted (caller falls back to IndexedDB).
 */
export async function openDiskStreamIfReady(fileName: string): Promise<ActiveDiskStream | null> {
  try {
    const handle = await getSavedDirectoryHandle();
    if (!handle) return null;

    const granted = await checkDirectoryPermission(handle, false);
    if (!granted) return null;

    const fileHandle = await handle.getFileHandle(fileName, { create: true });
    const writable = await fileHandle.createWritable({ keepExistingData: false });

    return {
      fileName,
      fileHandle,
      writable,
      bytesWritten: 0,
      writeChain: Promise.resolve(),
      failed: false,
    };
  } catch (err) {
    console.warn('[fsStream] Could not open direct-to-disk stream, falling back to IndexedDB:', err);
    return null;
  }
}

/**
 * Queues a chunk to be written sequentially to the underlying FileSystemWritableFileStream.
 */
export function enqueueDiskChunk(stream: ActiveDiskStream, chunk: Blob): Promise<void> {
  stream.writeChain = stream.writeChain
    .then(async () => {
      if (stream.failed) return;
      await stream.writable.write(chunk);
      stream.bytesWritten += chunk.size;
    })
    .catch((err) => {
      stream.failed = true;
      console.warn('[fsStream] Chunk write failed:', err);
    });
  return stream.writeChain;
}

/**
 * Attempts a zero-copy in-place WebM Duration patch on the first 256 KB of a streamed file.
 * Only patches when an existing 4-byte or 8-byte Duration element is present (never shifts gigabytes of data).
 */
async function patchStreamedWebmDurationInPlace(fileHandle: FileSystemFileHandle, durationMs: number): Promise<void> {
  if (durationMs <= 0) return;
  try {
    const file = await fileHandle.getFile();
    const headLen = Math.min(file.size, 262144);
    if (headLen < 16) return;
    const buf = new Uint8Array(await file.slice(0, headLen).arrayBuffer());
    const dv = new DataView(buf.buffer);

    // Search for existing Duration element (0x44 0x89) followed by 0x84 (4-byte float) or 0x88 (8-byte double)
    for (let i = 0; i < buf.length - 11; i++) {
      if (buf[i] === 0x44 && buf[i + 1] === 0x89) {
        const sizeByte = buf[i + 2];
        if (sizeByte === 0x88) {
          dv.setFloat64(i + 3, durationMs, false);
          const w = await fileHandle.createWritable({ keepExistingData: true });
          await w.seek(i + 3);
          await w.write(buf.subarray(i + 3, i + 11));
          await w.close();
          return;
        }
        if (sizeByte === 0x84) {
          dv.setFloat32(i + 3, durationMs, false);
          const w = await fileHandle.createWritable({ keepExistingData: true });
          await w.seek(i + 3);
          await w.write(buf.subarray(i + 3, i + 7));
          await w.close();
          return;
        }
      }
    }
  } catch (err) {
    console.warn('[fsStream] In-place duration patch skipped:', err);
  }
}

/**
 * Flushes all queued writes and closes the file stream on disk.
 * Optionally patches an existing WebM Duration element in-place without reading the whole file.
 */
export async function closeDiskStream(stream: ActiveDiskStream, durationMs = 0): Promise<boolean> {
  try {
    await stream.writeChain;
    if (stream.failed || stream.bytesWritten === 0) {
      await stream.writable.abort().catch(() => {});
      return false;
    }
    await stream.writable.close();
    if (durationMs > 0 && stream.fileName.toLowerCase().endsWith('.webm')) {
      await patchStreamedWebmDurationInPlace(stream.fileHandle, durationMs);
    }
    return true;
  } catch (err) {
    console.warn('[fsStream] Failed to close disk stream:', err);
    await stream.writable.abort().catch(() => {});
    return false;
  }
}

export async function abortDiskStream(stream: ActiveDiskStream): Promise<void> {
  stream.failed = true;
  try {
    await stream.writable.abort();
  } catch {}
}
