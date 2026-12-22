// src/background/saveHandler.ts
// Deduplicated multi-file downloads dispatcher, persistent download tracking,
// webhook dispatch/retry queueing, and non-destructive cleanup.

import { recorderDB } from '../db';
import { formatDownloadFilename, getSettings } from '../settings';
import { WebhookPayload, enqueueWebhookRetry, sendWebhookRequest } from '../webhook';
import { bgState, bglog } from './state';
import { postToOffscreen } from './offscreenClient';

export const ACTIVE_DOWNLOAD_TRACKER_KEY = 'active_download_tracker';

export interface TrackedDownloadEntry {
  sessionId: string;
  downloadIds: number[];
  videoDownloadId: number | null;
  hasFailure: boolean;
  completedIds: number[];
  updatedAt: number;
  blobUrls?: Record<string, string | undefined>;
}

type DownloadTrackerMap = Record<string, TrackedDownloadEntry>;

function setWarningBadge(): void {
  try {
    chrome.action.setBadgeText({ text: '!' });
    chrome.action.setBadgeBackgroundColor({ color: '#EA4335' });
  } catch {}
}

function notifyDownloadFailed(sessionId: string, reason?: string): void {
  const payload = {
    type: 'DOWNLOAD_FAILED',
    sessionId,
    error: reason || 'Download failed or was interrupted. Open the extension popup to recover from local storage.',
  };
  chrome.runtime.sendMessage(payload).catch(() => {});
  if (typeof bgState.activeRecordingTabId === 'number') {
    chrome.tabs.sendMessage(bgState.activeRecordingTabId, payload).catch(() => {});
  }
}

export async function loadDownloadTracker(): Promise<DownloadTrackerMap> {
  try {
    const res = await chrome.storage.local.get(ACTIVE_DOWNLOAD_TRACKER_KEY);
    const raw = res?.[ACTIVE_DOWNLOAD_TRACKER_KEY];
    if (raw && typeof raw === 'object') {
      return raw as DownloadTrackerMap;
    }
  } catch (e) {
    bglog('Failed to load active_download_tracker:', e);
  }
  return {};
}

export async function saveDownloadTracker(map: DownloadTrackerMap): Promise<void> {
  try {
    await chrome.storage.local.set({ [ACTIVE_DOWNLOAD_TRACKER_KEY]: map });
  } catch (e) {
    bglog('Failed to save active_download_tracker:', e);
  }
}

export function revokeBlobUrlsOnly(blobUrls?: Record<string, string | undefined>): void {
  if (!blobUrls) return;
  const hasAny = Object.values(blobUrls).some(Boolean);
  if (!hasAny) return;
  // Never include sessionId in REVOKE_BLOB_URL so sessions are never auto-deleted from IndexedDB.
  const revokePayload: Record<string, any> = {
    type: 'REVOKE_BLOB_URL',
    videoBlobUrl: blobUrls.videoBlobUrl,
    txtBlobUrl: blobUrls.txtBlobUrl,
    vttBlobUrl: blobUrls.vttBlobUrl,
    srtBlobUrl: blobUrls.srtBlobUrl,
    mdBlobUrl: blobUrls.mdBlobUrl,
    jsonBlobUrl: blobUrls.jsonBlobUrl,
    attendanceBlobUrl: blobUrls.attendanceBlobUrl,
  };
  try {
    bgState.offscreenPort?.postMessage(revokePayload);
  } catch {}
  try {
    chrome.runtime.sendMessage(revokePayload).catch(() => {});
  } catch {}
}

export async function updateSessionStatusViaOffscreenOrDb(
  sessionId: string,
  status: 'COMPLETED' | 'DOWNLOAD_FAILED' | 'FINALIZING',
  endedAt?: number | null
): Promise<void> {
  if (!sessionId) return;
  if (bgState.offscreenPort) {
    try {
      const resp = await Promise.race([
        postToOffscreen({
          type: 'UPDATE_SESSION_STATUS',
          sessionId,
          status,
          endedAt: endedAt ?? undefined,
        }),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 2500)),
      ]);
      if (resp?.ok) return;
    } catch {}
  }
  try {
    await recorderDB.updateSessionStatus(sessionId, status, endedAt ?? null);
  } catch (e) {
    bglog(`Failed to update session ${sessionId} to ${status}:`, e);
  }
}

async function claimSaveKey(saveKey: string): Promise<boolean> {
  if (bgState.savedSessionIds.has(saveKey)) {
    return false;
  }
  bgState.savedSessionIds.add(saveKey);

  try {
    const stored = await (chrome.storage as any)?.session?.get?.('savedSessionIds');
    const persisted: string[] = Array.isArray(stored?.savedSessionIds) ? stored.savedSessionIds : [];
    if (persisted.includes(saveKey)) {
      return false;
    }
    const updated = [...persisted, saveKey].slice(-50);
    await (chrome.storage as any)?.session?.set?.({ savedSessionIds: updated });
  } catch {}

  return true;
}

export async function releaseSaveKey(saveKey: string): Promise<void> {
  bgState.savedSessionIds.delete(saveKey);
  try {
    const stored = await (chrome.storage as any)?.session?.get?.('savedSessionIds');
    const persisted: string[] = Array.isArray(stored?.savedSessionIds) ? stored.savedSessionIds : [];
    const updated = persisted.filter((k) => k !== saveKey);
    await (chrome.storage as any)?.session?.set?.({ savedSessionIds: updated });
  } catch {}
}

async function finalizeTrackedEntry(entry: TrackedDownloadEntry): Promise<void> {
  if (entry.hasFailure) {
    await releaseSaveKey(entry.sessionId);
    await updateSessionStatusViaOffscreenOrDb(entry.sessionId, 'DOWNLOAD_FAILED');
    setWarningBadge();
    notifyDownloadFailed(entry.sessionId);
    return;
  }
  await updateSessionStatusViaOffscreenOrDb(entry.sessionId, 'COMPLETED', Date.now());
  revokeBlobUrlsOnly(entry.blobUrls);
}

let reconcileRunning: Promise<void> | null = null;

export async function reconcilePendingDownloads(): Promise<void> {
  if (reconcileRunning) return reconcileRunning;
  reconcileRunning = (async () => {
    try {
      if (!chrome.downloads?.search) return;
      const tracker = await loadDownloadTracker();
      const sessionIds = Object.keys(tracker);
      if (sessionIds.length === 0) return;

      let dirty = false;
      for (const sessionId of sessionIds) {
        const entry = tracker[sessionId];
        if (!entry || !Array.isArray(entry.downloadIds) || entry.downloadIds.length === 0) {
          delete tracker[sessionId];
          dirty = true;
          continue;
        }

        const completed = new Set<number>(Array.isArray(entry.completedIds) ? entry.completedIds : []);

        for (const id of entry.downloadIds) {
          if (completed.has(id)) continue;
          try {
            const items = await new Promise<chrome.downloads.DownloadItem[]>((resolve) => {
              chrome.downloads.search({ id }, (results) => {
                if (chrome.runtime.lastError) {
                  resolve([]);
                  return;
                }
                resolve(results || []);
              });
            });
            const item = items[0];
            if (!item) {
              entry.hasFailure = true;
              dirty = true;
              continue;
            }
            if (item.state === 'complete') {
              completed.add(id);
              dirty = true;
            } else if (item.state === 'interrupted') {
              entry.hasFailure = true;
              dirty = true;
            }
          } catch {}
        }

        entry.completedIds = Array.from(completed);
        entry.updatedAt = Date.now();

        if (entry.hasFailure) {
          delete tracker[sessionId];
          dirty = true;
          await finalizeTrackedEntry(entry);
        } else if (entry.downloadIds.every((id) => completed.has(id))) {
          delete tracker[sessionId];
          dirty = true;
          await finalizeTrackedEntry(entry);
        }
      }

      if (dirty) {
        await saveDownloadTracker(tracker);
      }
    } catch (e) {
      bglog('reconcilePendingDownloads error:', e);
    }
  })();

  try {
    await reconcileRunning;
  } finally {
    reconcileRunning = null;
  }
}

export async function handleDownloadChanged(delta: chrome.downloads.DownloadDelta): Promise<void> {
  if (!delta?.state?.current) return;
  const currentState = delta.state.current;
  if (currentState !== 'complete' && currentState !== 'interrupted') return;

  try {
    const tracker = await loadDownloadTracker();
    const sessionIds = Object.keys(tracker);
    if (sessionIds.length === 0) return;

    let dirty = false;
    const toFinalize: TrackedDownloadEntry[] = [];

    for (const sessionId of sessionIds) {
      const entry = tracker[sessionId];
      if (!entry || !Array.isArray(entry.downloadIds) || !entry.downloadIds.includes(delta.id)) {
        continue;
      }

      const completed = new Set<number>(Array.isArray(entry.completedIds) ? entry.completedIds : []);
      if (currentState === 'complete') {
        completed.add(delta.id);
      } else if (currentState === 'interrupted') {
        entry.hasFailure = true;
      }
      entry.completedIds = Array.from(completed);
      entry.updatedAt = Date.now();
      dirty = true;

      if (entry.hasFailure) {
        delete tracker[sessionId];
        toFinalize.push(entry);
      } else if (entry.downloadIds.every((id) => completed.has(id))) {
        delete tracker[sessionId];
        toFinalize.push(entry);
      }
    }

    if (dirty) {
      await saveDownloadTracker(tracker);
    }
    for (const entry of toFinalize) {
      await finalizeTrackedEntry(entry);
    }
  } catch (e) {
    bglog('handleDownloadChanged error:', e);
  }
}

export async function handleOffscreenSave(msg: any): Promise<void> {
  if (!msg) return;
  void reconcilePendingDownloads();

  const saveKey = msg?.sessionId || msg?.videoFilename;
  if (saveKey && !(await claimSaveKey(saveKey))) {
    bglog('Duplicate OFFSCREEN_SAVE ignored for', saveKey);
    return;
  }

  try {
    const settings = await getSettings();
    const sanitize = (name: string) => formatDownloadFilename(name, settings.downloadSubfolder);
    const videoFilename = sanitize(msg.videoFilename || `GoogleMeet-Recording-${Date.now()}.webm`);
    const txtFilename = sanitize(msg.txtFilename || `GoogleMeet-Transcript-${Date.now()}.txt`);
    const vttFilename = sanitize(msg.vttFilename || `GoogleMeet-Transcript-${Date.now()}.vtt`);
    const srtFilename = sanitize(msg.srtFilename || `GoogleMeet-Transcript-${Date.now()}.srt`);
    const mdFilename = sanitize(msg.mdFilename || `GoogleMeet-Notes-${Date.now()}.md`);
    const jsonFilename = sanitize(msg.jsonFilename || `GoogleMeet-Session-${Date.now()}.json`);
    const attendanceFilename = sanitize(msg.attendanceFilename || `GoogleMeet-Attendance-${Date.now()}.csv`);

    bglog(
      'OFFSCREEN_SAVE received: video =',
      videoFilename,
      ', transcript =',
      txtFilename,
      ', attendance =',
      attendanceFilename
    );

    let anyDownloadFailed = false;
    let videoDownloadId: number | null = null;
    const trackedDownloadIds = new Set<number>();
    const pendingInitPromises: Promise<void>[] = [];

    const blobUrls: Record<string, string | undefined> = {
      videoBlobUrl: msg.videoBlobUrl,
      txtBlobUrl: msg.txtBlobUrl,
      vttBlobUrl: msg.vttBlobUrl,
      srtBlobUrl: msg.srtBlobUrl,
      mdBlobUrl: msg.mdBlobUrl,
      jsonBlobUrl: msg.jsonBlobUrl,
      attendanceBlobUrl: msg.attendanceBlobUrl,
    };

    const downloadWithFallback = (
      primaryUrl: string | undefined,
      fallbackUrl: string | undefined,
      filename: string,
      label: string,
      notifyType?: string
    ) => {
      const url = primaryUrl || fallbackUrl;
      if (!url) return;
      const p = new Promise<void>((resolve) => {
        chrome.downloads.download({ url, filename, saveAs: false }, (id) => {
          if (chrome.runtime.lastError) {
            bglog(`${label} download error:`, chrome.runtime.lastError.message);
            if (fallbackUrl && url !== fallbackUrl) {
              chrome.downloads.download({ url: fallbackUrl, filename, saveAs: false }, (retryId) => {
                if (chrome.runtime.lastError) {
                  anyDownloadFailed = true;
                  bglog(`${label} data URL fallback also failed:`, chrome.runtime.lastError.message);
                } else {
                  if (typeof retryId === 'number') trackedDownloadIds.add(retryId);
                  bglog(`${label} download (fallback) initiated, id=${retryId}`);
                  if (notifyType) chrome.runtime.sendMessage({ type: notifyType, filename }).catch(() => {});
                }
                resolve();
              });
              return;
            }
            anyDownloadFailed = true;
          } else {
            if (typeof id === 'number') trackedDownloadIds.add(id);
            bglog(`${label} download initiated, id=${id}`);
            if (notifyType) chrome.runtime.sendMessage({ type: notifyType, filename }).catch(() => {});
          }
          resolve();
        });
      });
      pendingInitPromises.push(p);
    };

    const downloadTranscripts = () => {
      if (settings.saveTxtTranscript) {
        downloadWithFallback(msg.txtBlobUrl, msg.txtDataUrl, txtFilename, 'TXT transcript', 'TRANSCRIPT_SAVED');
      }
      if (settings.saveVttSubtitles) {
        downloadWithFallback(msg.vttBlobUrl, msg.vttDataUrl, vttFilename, 'VTT subtitle');
      }
      if (settings.saveSrtSubtitles) {
        downloadWithFallback(msg.srtBlobUrl, msg.srtDataUrl, srtFilename, 'SRT subtitle');
      }
      if (settings.saveMarkdownNotes) {
        downloadWithFallback(msg.mdBlobUrl, msg.mdDataUrl, mdFilename, 'Markdown notes');
      }
      if (settings.saveJsonExport) {
        downloadWithFallback(msg.jsonBlobUrl, msg.jsonDataUrl, jsonFilename, 'JSON export');
      }
      if (settings.saveAttendance) {
        downloadWithFallback(
          msg.attendanceBlobUrl,
          msg.attendanceDataUrl,
          attendanceFilename,
          'Attendance sheet',
          'ATTENDANCE_SAVED'
        );
      }
    };

    // Optional Webhook Notification (strictly validated + auth + HMAC + persistent retry queue)
    if (settings.webhookUrl) {
      const webhookPayload: WebhookPayload = {
        event: 'meeting_recorded',
        sessionId: msg.sessionId,
        meetingId: msg.meetingId || 'google-meet',
        startedAt: msg.startedAt,
        endedAt: msg.endedAt,
        durationMs: msg.durationMs,
        attendeeCount: msg.attendeeCount ?? 0,
        transcriptPreview: msg.transcriptPreview || '',
      };
      if (settings.webhookIncludeFullTranscript && typeof msg.fullTranscript === 'string') {
        webhookPayload.transcript = msg.fullTranscript;
      }

      void (async () => {
        const res = await sendWebhookRequest(settings, webhookPayload);
        if (!res.ok) {
          const errMsg = res.error || 'Webhook delivery failed';
          bglog('Webhook delivery failed:', errMsg);
          if (res.retryable) {
            await enqueueWebhookRetry(webhookPayload, errMsg);
          }
          chrome.runtime
            .sendMessage({
              type: 'WEBHOOK_ERROR',
              error: res.retryable ? `${errMsg} (queued for retry)` : errMsg,
            })
            .catch(() => {});
        }
      })();
    }

    const diskStreamEmpty = msg.streamedToDisk && typeof msg.bytesWritten === 'number' && msg.bytesWritten <= 0;
    if (diskStreamEmpty) {
      bglog(`Direct-to-disk stream reported 0 bytes written for ${videoFilename}; not treating as saved.`);
      anyDownloadFailed = true;
    }

    if (msg.streamedToDisk && !diskStreamEmpty) {
      bglog(`Video streamed directly to disk: ${videoFilename}`);
      chrome.runtime.sendMessage({ type: 'RECORDING_SAVED', filename: videoFilename }).catch(() => {});
      downloadTranscripts();
    } else if (msg.videoBlobUrl && settings.saveVideo) {
      await new Promise<void>((resolve) => {
        chrome.downloads.download(
          {
            url: msg.videoBlobUrl,
            filename: videoFilename,
            saveAs: false,
          },
          (downloadId) => {
            if (chrome.runtime.lastError) {
              anyDownloadFailed = true;
              bglog('Video download error:', chrome.runtime.lastError.message);
            } else {
              if (typeof downloadId === 'number') {
                videoDownloadId = downloadId;
                trackedDownloadIds.add(downloadId);
              }
              bglog(`Video download initiated, id=${downloadId}`);
              chrome.runtime.sendMessage({ type: 'RECORDING_SAVED', filename: videoFilename }).catch(() => {});
            }
            downloadTranscripts();
            resolve();
          }
        );
      });
    } else {
      downloadTranscripts();
    }

    if (pendingInitPromises.length > 0) {
      await Promise.all(pendingInitPromises);
    }

    if (trackedDownloadIds.size > 0) {
      const trackerKey = msg.sessionId || saveKey || `session-${Date.now()}`;
      const tracker = await loadDownloadTracker();
      tracker[trackerKey] = {
        sessionId: msg.sessionId || trackerKey,
        downloadIds: Array.from(trackedDownloadIds),
        videoDownloadId,
        hasFailure: anyDownloadFailed,
        completedIds: [],
        updatedAt: Date.now(),
        blobUrls,
      };
      await saveDownloadTracker(tracker);

      if (anyDownloadFailed) {
        if (saveKey) await releaseSaveKey(saveKey);
        if (msg.sessionId) {
          await updateSessionStatusViaOffscreenOrDb(msg.sessionId, 'DOWNLOAD_FAILED');
          setWarningBadge();
          notifyDownloadFailed(msg.sessionId);
        }
      }

      // Reconcile immediately in case any small download completed before storage write.
      await reconcilePendingDownloads();
    } else if (anyDownloadFailed) {
      if (saveKey) await releaseSaveKey(saveKey);
      if (msg.sessionId) {
        await updateSessionStatusViaOffscreenOrDb(msg.sessionId, 'DOWNLOAD_FAILED');
        setWarningBadge();
        notifyDownloadFailed(msg.sessionId);
      }
    } else {
      if (msg.sessionId) {
        await updateSessionStatusViaOffscreenOrDb(msg.sessionId, 'COMPLETED', msg.endedAt || Date.now());
      }
      revokeBlobUrlsOnly(blobUrls);
    }
  } catch (err) {
    if (saveKey) {
      await releaseSaveKey(saveKey);
    }
    throw err;
  }
}
