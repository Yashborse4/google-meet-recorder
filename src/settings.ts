// src/settings.ts
// Configuration schema and storage manager for Meet Recorder extension.

import type { VideoFormatPreference } from './mediaCodec';

export interface ExtensionSettings {
  saveVideo: boolean;
  saveTxtTranscript: boolean;
  saveVttSubtitles: boolean;
  saveSrtSubtitles: boolean;
  saveMarkdownNotes: boolean;
  saveJsonExport: boolean;
  saveAttendance: boolean;
  downloadSubfolder: string;
  webhookUrl: string;
  webhookAuthHeader: string;
  webhookSecret: string;
  webhookIncludeFullTranscript: boolean;
  videoQuality: '1080p' | '720p' | 'max';
  videoFormat: VideoFormatPreference;
  autoMixMic: boolean;
  noiseSuppression: boolean;
  autoStopOnExit: boolean;
}

export interface WebhookValidationResult {
  ok: boolean;
  normalized?: string;
  originPattern?: string;
  error?: string;
}

/**
 * Strictly validates an optional webhook URL.
 * Allows https:// URLs or http://localhost / http://127.0.0.1 for local testing.
 * Rejects embedded credentials and malformed URLs.
 */
export function validateWebhookUrl(raw: string): WebhookValidationResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, normalized: '' };

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Invalid webhook URL format.' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Webhook URL must not contain embedded credentials.' };
  }

  const host = parsed.hostname.toLowerCase();
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp = parsed.protocol === 'http:' && (host === 'localhost' || host === '127.0.0.1');

  if (!isHttps && !isLocalHttp) {
    return { ok: false, error: 'Webhook URL must use https:// (or http://localhost / 127.0.0.1).' };
  }

  return {
    ok: true,
    normalized: parsed.toString(),
    originPattern: `${parsed.origin}/*`,
  };
}

export function formatDownloadFilename(filename: string, subfolder?: string): string {
  const cleanFile = filename.replace(/[/\\?%*:|"<>]/g, '-').replace(/\s+/g, '_');
  if (!subfolder) return cleanFile;
  const cleanFolder = subfolder
    .split(/[/\\]+/)
    .map((seg) =>
      seg
        .replace(/[/\\?%*:|"<>]/g, '-')
        .replace(/^\.+|\.+$/g, '')
        .trim()
    )
    .filter((s) => s && s !== '.' && s !== '..')
    .join('/');
  return cleanFolder ? `${cleanFolder}/${cleanFile}` : cleanFile;
}

const DEFAULT_SETTINGS: ExtensionSettings = {
  saveVideo: true,
  saveTxtTranscript: true,
  saveVttSubtitles: true,
  saveSrtSubtitles: false,
  saveMarkdownNotes: false,
  saveJsonExport: false,
  saveAttendance: false, // Off by default to avoid unexpected extra file downloads
  downloadSubfolder: '',
  webhookUrl: '',
  webhookAuthHeader: '',
  webhookSecret: '',
  webhookIncludeFullTranscript: false,
  videoQuality: '1080p',
  videoFormat: 'mp4-hevc',
  autoMixMic: true,
  noiseSuppression: true,
  autoStopOnExit: true,
};

const STORAGE_KEY = 'meet_recorder_settings';

function readLocalStorageFallback(): Partial<ExtensionSettings> | null {
  try {
    if (typeof localStorage !== 'undefined') {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) return JSON.parse(raw);
    }
  } catch {}
  return null;
}

function writeLocalStorageCache(settings: ExtensionSettings): void {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
    }
  } catch {}
}

const VALID_VIDEO_FORMATS = new Set<VideoFormatPreference>(['mp4-hevc', 'mp4-h264', 'webm']);

function normalizeVideoFormat(value: unknown): VideoFormatPreference {
  return typeof value === 'string' && VALID_VIDEO_FORMATS.has(value as VideoFormatPreference)
    ? (value as VideoFormatPreference)
    : 'mp4-hevc';
}

export async function getSettings(): Promise<ExtensionSettings> {
  return new Promise((resolve) => {
    const fallbackTimer = setTimeout(() => {
      const merged: ExtensionSettings = { ...DEFAULT_SETTINGS, ...(readLocalStorageFallback() || {}) };
      merged.videoFormat = normalizeVideoFormat(merged.videoFormat);
      resolve(merged);
    }, 3000);

    const resolveWith = (data: any) => {
      clearTimeout(fallbackTimer);
      const merged: ExtensionSettings = {
        ...DEFAULT_SETTINGS,
        ...(readLocalStorageFallback() || {}),
        ...(data || {}),
      };
      merged.videoFormat = normalizeVideoFormat(merged.videoFormat);
      if (data) writeLocalStorageCache(merged);
      resolve(merged);
    };

    try {
      if (typeof chrome !== 'undefined' && chrome.storage?.sync?.get) {
        chrome.storage.sync.get(STORAGE_KEY, (res) => {
          if (chrome.runtime.lastError || !res?.[STORAGE_KEY]) {
            if (chrome.storage?.local?.get) {
              chrome.storage.local.get(STORAGE_KEY, (localRes) => {
                resolveWith(chrome.runtime.lastError ? null : localRes?.[STORAGE_KEY]);
              });
            } else {
              resolveWith(null);
            }
          } else {
            resolveWith(res[STORAGE_KEY]);
          }
        });
      } else if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
        chrome.storage.local.get(STORAGE_KEY, (localRes) => {
          resolveWith(chrome.runtime.lastError ? null : localRes?.[STORAGE_KEY]);
        });
      } else {
        resolveWith(null);
      }
    } catch {
      resolveWith(null);
    }
  });
}

export async function saveSettings(settings: ExtensionSettings): Promise<void> {
  writeLocalStorageCache(settings);
  return new Promise((resolve) => {
    try {
      const writeLocal = () => {
        chrome.storage?.local?.set({ [STORAGE_KEY]: settings }, () => {
          resolve();
        });
      };
      if (chrome.storage?.sync?.set) {
        chrome.storage.sync.set({ [STORAGE_KEY]: settings }, () => {
          if (chrome.runtime.lastError) {
            console.warn(
              '[settings] chrome.storage.sync.set failed, falling back to local:',
              chrome.runtime.lastError.message
            );
            // Remove any stale synced value so getSettings() prefers the newer local copy
            chrome.storage.sync?.remove?.(STORAGE_KEY, () => {
              writeLocal();
            });
            return;
          }
          writeLocal();
        });
      } else {
        writeLocal();
      }
    } catch {
      resolve();
    }
  });
}
