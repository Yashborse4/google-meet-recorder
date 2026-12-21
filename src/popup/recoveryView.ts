// src/popup/recoveryView.ts
// Orphaned session / crash recovery detection and safe download-tracked restoration.

import { SessionRecord, recorderDB } from '../db';
import { formatDownloadFilename, getSettings } from '../settings';
import { fixWebmDuration } from '../webmFix';
import { toast } from './ui';

const recoveryCard = document.getElementById('recovery-card') as HTMLDivElement | null;
const recoveryMsg = document.getElementById('recovery-msg') as HTMLParagraphElement | null;
const recoverBtn = document.getElementById('recover-btn') as HTMLButtonElement | null;
const discardBtn = document.getElementById('discard-btn') as HTMLButtonElement | null;

let pendingRecoverySession: SessionRecord | null = null;

export function clearPendingRecovery(): void {
  if (recoveryCard) recoveryCard.style.display = 'none';
  pendingRecoverySession = null;
}

export async function checkOrphanedRecordings(activeSessionId?: string | null): Promise<void> {
  try {
    const allRecordingSessions = await recorderDB.getOrphanedSessions();
    const orphaned = activeSessionId
      ? allRecordingSessions.filter((s) => s.sessionId !== activeSessionId)
      : allRecordingSessions;
    if (orphaned.length > 0) {
      pendingRecoverySession = orphaned[0];
      const dateStr = new Date(pendingRecoverySession.startedAt).toLocaleTimeString();
      const approxDurationSec = (pendingRecoverySession.chunkCount || 1) * 5;

      if (recoveryCard && recoveryMsg) {
        recoveryMsg.textContent = `Incomplete recording detected from ${dateStr} (~${approxDurationSec}s, ${pendingRecoverySession.chunkCount} chunks).`;
        recoveryCard.style.display = 'block';
      }
    }
  } catch (err) {
    console.error('[popup] Error checking orphaned recordings:', err);
  }
}

export function initRecoveryHandlers(): void {
  recoverBtn?.addEventListener('click', async () => {
    if (!pendingRecoverySession || !recoverBtn) return;
    recoverBtn.disabled = true;
    recoverBtn.textContent = 'Assembling…';

    try {
      const sess = pendingRecoverySession;
      const approxDurationMs = Math.max(1000, (sess.chunkCount || 1) * 5000);
      const mime = sess.mimeType || 'video/webm';
      const rawBlob = await recorderDB.assembleSessionBlob(sess.sessionId, mime);

      let seekableBlob = rawBlob;
      if (mime.includes('webm')) {
        seekableBlob = await fixWebmDuration(rawBlob, approxDurationMs);
      }

      const vttContent = await recorderDB.generateWebVTT(sess.sessionId);
      const vttBlob = new Blob([vttContent], { type: 'text/vtt' });
      const txtContent = await recorderDB.generatePlainText(sess.sessionId);
      const txtBlob = new Blob([txtContent], { type: 'text/plain' });

      const videoUrl = URL.createObjectURL(seekableBlob);
      const vttUrl = URL.createObjectURL(vttBlob);
      const txtUrl = URL.createObjectURL(txtBlob);

      const suffix = (sess.meetingId || 'recovered').replace(/[/\\?%*:|"<>]/g, '-');
      const timestamp = Date.now();
      const ext = mime.includes('mp4') ? 'mp4' : 'webm';

      const recoverySettings = await getSettings();
      const withFolder = (name: string) => formatDownloadFilename(name, recoverySettings.downloadSubfolder);

      const extraUrls: string[] = [];
      const trackedIds = new Set<number>();

      const startDownload = (url: string, filename: string): Promise<number | null> =>
        new Promise((resolve) => {
          chrome.downloads.download({ url, filename, saveAs: false }, (id) => {
            if (chrome.runtime.lastError || typeof id !== 'number') {
              resolve(null);
            } else {
              trackedIds.add(id);
              resolve(id);
            }
          });
        });

      if (recoverySettings.saveVideo) {
        const videoId = await startDownload(videoUrl, withFolder(`GoogleMeet-Recovered-${suffix}-${timestamp}.${ext}`));
        if (videoId === null) {
          URL.revokeObjectURL(videoUrl);
          URL.revokeObjectURL(txtUrl);
          URL.revokeObjectURL(vttUrl);
          throw new Error('Failed to start recovered video download');
        }
      }

      if (recoverySettings.saveTxtTranscript) {
        await startDownload(txtUrl, withFolder(`GoogleMeet-Recovered-Transcript-${suffix}-${timestamp}.txt`));
      }

      if (recoverySettings.saveVttSubtitles) {
        await startDownload(vttUrl, withFolder(`GoogleMeet-Recovered-Transcript-${suffix}-${timestamp}.vtt`));
      }

      if (recoverySettings.saveSrtSubtitles) {
        const srtContent = await recorderDB.generateSRT(sess.sessionId);
        if (srtContent) {
          const srtUrl = URL.createObjectURL(new Blob([srtContent], { type: 'application/x-subrip' }));
          extraUrls.push(srtUrl);
          await startDownload(srtUrl, withFolder(`GoogleMeet-Recovered-Transcript-${suffix}-${timestamp}.srt`));
        }
      }

      if (recoverySettings.saveMarkdownNotes) {
        const mdContent = await recorderDB.generateMarkdown(sess.sessionId, sess.attendance, sess.endedAt || timestamp);
        const mdUrl = URL.createObjectURL(new Blob([mdContent], { type: 'text/markdown;charset=utf-8' }));
        extraUrls.push(mdUrl);
        await startDownload(mdUrl, withFolder(`GoogleMeet-Recovered-Notes-${suffix}-${timestamp}.md`));
      }

      if (recoverySettings.saveJsonExport) {
        const jsonContent = await recorderDB.generateJSON(sess.sessionId, sess.attendance, sess.endedAt || timestamp);
        const jsonUrl = URL.createObjectURL(new Blob([jsonContent], { type: 'application/json;charset=utf-8' }));
        extraUrls.push(jsonUrl);
        await startDownload(jsonUrl, withFolder(`GoogleMeet-Recovered-Session-${suffix}-${timestamp}.json`));
      }

      if (recoverySettings.saveAttendance && sess.attendance?.length) {
        const attContent = recorderDB.generateAttendanceCSV(
          sess.attendance,
          suffix,
          sess.startedAt,
          sess.endedAt || timestamp
        );
        const attUrl = URL.createObjectURL(new Blob([attContent], { type: 'text/csv;charset=utf-8' }));
        extraUrls.push(attUrl);
        await startDownload(attUrl, withFolder(`GoogleMeet-Recovered-Attendance-${suffix}-${timestamp}.csv`));
      }

      const revokeAll = () => {
        URL.revokeObjectURL(videoUrl);
        URL.revokeObjectURL(txtUrl);
        URL.revokeObjectURL(vttUrl);
        extraUrls.forEach((u) => URL.revokeObjectURL(u));
      };

      if (trackedIds.size > 0 && chrome.downloads?.onChanged) {
        const pending = new Set<number>(trackedIds);
        let hadInterrupted = false;
        const listener = (delta: chrome.downloads.DownloadDelta) => {
          if (!pending.has(delta.id) || !delta.state) return;
          if (delta.state.current === 'complete' || delta.state.current === 'interrupted') {
            if (delta.state.current === 'interrupted') hadInterrupted = true;
            pending.delete(delta.id);
            if (pending.size === 0) {
              chrome.downloads.onChanged.removeListener(listener);
              if (!hadInterrupted) {
                void recorderDB.deleteSession(sess.sessionId).catch(() => {});
              }
              setTimeout(revokeAll, 10000);
            }
          }
        };
        chrome.downloads.onChanged.addListener(listener);
      } else {
        setTimeout(revokeAll, 10000);
      }

      clearPendingRecovery();
      toast('Orphaned recording and data successfully recovered.');
    } catch (err) {
      console.error('[popup] Recovery failed:', err);
      alert(`Could not recover recording: ${err}`);
    } finally {
      recoverBtn.disabled = false;
      recoverBtn.textContent = 'Recover & Save';
    }
  });

  discardBtn?.addEventListener('click', async () => {
    if (!pendingRecoverySession) return;
    try {
      await recorderDB.deleteSession(pendingRecoverySession.sessionId);
      clearPendingRecovery();
      toast('Orphaned recording discarded.');
    } catch (err) {
      console.error('[popup] Discard failed:', err);
    }
  });
}
