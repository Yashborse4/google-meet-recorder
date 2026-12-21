// src/background/saveHandler.ts
// Deduplicated multi-file downloads dispatcher, webhook dispatch/retry queueing, and safe cleanup.

import { formatDownloadFilename, getSettings } from '../settings';
import { WebhookPayload, enqueueWebhookRetry, sendWebhookRequest } from '../webhook';
import { bgState, bglog } from './state';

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

async function releaseSaveKey(saveKey: string): Promise<void> {
  bgState.savedSessionIds.delete(saveKey);
  try {
    const stored = await (chrome.storage as any)?.session?.get?.('savedSessionIds');
    const persisted: string[] = Array.isArray(stored?.savedSessionIds) ? stored.savedSessionIds : [];
    const updated = persisted.filter((k) => k !== saveKey);
    await (chrome.storage as any)?.session?.set?.({ savedSessionIds: updated });
  } catch {}
}

export async function handleOffscreenSave(msg: any): Promise<void> {
  if (!msg) return;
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
    const trackedDownloadIds = new Set<number>();
    const pendingInitPromises: Promise<void>[] = [];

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

    const cleanupSession = (deleteFromDb: boolean) => {
      const revokePayload: Record<string, any> = {
        type: 'REVOKE_BLOB_URL',
        videoBlobUrl: msg.videoBlobUrl,
        txtBlobUrl: msg.txtBlobUrl,
        vttBlobUrl: msg.vttBlobUrl,
        srtBlobUrl: msg.srtBlobUrl,
        mdBlobUrl: msg.mdBlobUrl,
        jsonBlobUrl: msg.jsonBlobUrl,
        attendanceBlobUrl: msg.attendanceBlobUrl,
      };
      if (deleteFromDb && msg.sessionId) {
        revokePayload.sessionId = msg.sessionId;
      }
      try {
        bgState.offscreenPort?.postMessage(revokePayload);
      } catch {}
      try {
        chrome.runtime.sendMessage(revokePayload).catch(() => {});
      } catch {}
    };

    if (msg.streamedToDisk) {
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
              if (typeof downloadId === 'number') trackedDownloadIds.add(downloadId);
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

    if (trackedDownloadIds.size > 0 && chrome.downloads?.onChanged) {
      const pendingIds = new Set<number>(trackedDownloadIds);
      let hadInterrupted = false;
      const downloadListener = (delta: chrome.downloads.DownloadDelta) => {
        if (!pendingIds.has(delta.id) || !delta.state) return;
        if (delta.state.current === 'complete' || delta.state.current === 'interrupted') {
          if (delta.state.current === 'interrupted') {
            hadInterrupted = true;
          }
          pendingIds.delete(delta.id);
          if (pendingIds.size === 0) {
            chrome.downloads.onChanged.removeListener(downloadListener);
            const safeToDelete = !hadInterrupted && !anyDownloadFailed;
            setTimeout(() => cleanupSession(safeToDelete), 10000);
          }
        }
      };
      chrome.downloads.onChanged.addListener(downloadListener);
    } else {
      setTimeout(() => cleanupSession(!anyDownloadFailed), 10000);
    }
  } catch (err) {
    if (saveKey) {
      await releaseSaveKey(saveKey);
    }
    throw err;
  }
}
