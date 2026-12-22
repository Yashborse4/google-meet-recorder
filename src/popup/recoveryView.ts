// src/popup/recoveryView.ts
// Orphaned session / crash recovery detection, multi-session recovery UI,
// Recent Recordings library, and non-destructive download restoration.

import { SessionRecord, recorderDB } from '../db';
import { formatDownloadFilename, getSettings } from '../settings';
import { fixWebmDuration } from '../webmFix';
import { formatBytes, toast } from './ui';

const recoveryCard = document.getElementById('recovery-card') as HTMLDivElement | null;
const recoveryList = document.getElementById('recovery-list') as HTMLDivElement | null;
const recentSection = document.getElementById('recent-recordings-section') as HTMLDetailsElement | null;
const recentCount = document.getElementById('recent-recordings-count') as HTMLSpanElement | null;
const recentList = document.getElementById('recent-recordings-list') as HTMLDivElement | null;

let lastActiveSessionId: string | null = null;
const inFlightSessions = new Set<string>();

export function clearPendingRecovery(): void {
  if (recoveryCard) recoveryCard.style.display = 'none';
  if (recoveryList) recoveryList.innerHTML = '';
  void loadRecentRecordings(lastActiveSessionId);
}

function getStatusBadgeInfo(status: SessionRecord['status']): { label: string; bg: string; color: string } {
  if (status === 'DOWNLOAD_FAILED') {
    return { label: 'Download Failed', bg: 'rgba(234, 67, 53, 0.2)', color: '#ff9e94' };
  }
  if (status === 'COMPLETED') {
    return { label: 'Saved', bg: 'rgba(35, 165, 90, 0.18)', color: '#81c995' };
  }
  return { label: 'Incomplete', bg: 'rgba(245, 158, 11, 0.18)', color: '#fcd34d' };
}

function formatSessionTimestamp(ts: number): string {
  try {
    return new Date(ts).toLocaleString([], {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return 'Unknown time';
  }
}

async function downloadSessionFiles(sess: SessionRecord, triggerBtn: HTMLButtonElement): Promise<void> {
  if (inFlightSessions.has(sess.sessionId)) return;
  inFlightSessions.add(sess.sessionId);

  const originalLabel = triggerBtn.textContent || 'Recover & Save';
  triggerBtn.disabled = true;
  triggerBtn.textContent = 'Assembling…';

  const urlsToRevoke: string[] = [];
  const revokeAll = () => {
    urlsToRevoke.forEach((u) => {
      try {
        URL.revokeObjectURL(u);
      } catch {}
    });
  };

  try {
    const approxDurationMs = Math.max(
      1000,
      sess.endedAt && sess.endedAt > sess.startedAt ? sess.endedAt - sess.startedAt : (sess.chunkCount || 1) * 2000
    );
    const mime = sess.mimeType || 'video/webm';
    const rawBlob = await recorderDB.assembleSessionBlob(sess.sessionId, mime);

    if (!rawBlob || rawBlob.size === 0) {
      throw new Error('No recorded video bytes found in local storage for this session.');
    }

    let seekableBlob = rawBlob;
    if (mime.includes('webm')) {
      try {
        seekableBlob = await fixWebmDuration(rawBlob, approxDurationMs);
      } catch {
        seekableBlob = rawBlob;
      }
    }

    const vttContent = await recorderDB.generateWebVTT(sess.sessionId);
    const vttBlob = new Blob([vttContent], { type: 'text/vtt' });
    const txtContent = await recorderDB.generatePlainText(sess.sessionId);
    const txtBlob = new Blob([txtContent], { type: 'text/plain' });

    const videoUrl = URL.createObjectURL(seekableBlob);
    const vttUrl = URL.createObjectURL(vttBlob);
    const txtUrl = URL.createObjectURL(txtBlob);
    urlsToRevoke.push(videoUrl, vttUrl, txtUrl);

    const suffix = (sess.meetingId || 'recovered').replace(/[/\\?%*:|"<>]/g, '-');
    const timestamp = Date.now();
    const ext = mime.includes('mp4') ? 'mp4' : 'webm';

    const recoverySettings = await getSettings();
    const withFolder = (name: string) => formatDownloadFilename(name, recoverySettings.downloadSubfolder);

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
        urlsToRevoke.push(srtUrl);
        await startDownload(srtUrl, withFolder(`GoogleMeet-Recovered-Transcript-${suffix}-${timestamp}.srt`));
      }
    }

    if (recoverySettings.saveMarkdownNotes) {
      const mdContent = await recorderDB.generateMarkdown(sess.sessionId, sess.attendance, sess.endedAt || timestamp);
      const mdUrl = URL.createObjectURL(new Blob([mdContent], { type: 'text/markdown;charset=utf-8' }));
      urlsToRevoke.push(mdUrl);
      await startDownload(mdUrl, withFolder(`GoogleMeet-Recovered-Notes-${suffix}-${timestamp}.md`));
    }

    if (recoverySettings.saveJsonExport) {
      const jsonContent = await recorderDB.generateJSON(sess.sessionId, sess.attendance, sess.endedAt || timestamp);
      const jsonUrl = URL.createObjectURL(new Blob([jsonContent], { type: 'application/json;charset=utf-8' }));
      urlsToRevoke.push(jsonUrl);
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
      urlsToRevoke.push(attUrl);
      await startDownload(attUrl, withFolder(`GoogleMeet-Recovered-Attendance-${suffix}-${timestamp}.csv`));
    }

    // Never auto-delete the IndexedDB session after download initiation or completion.
    // Only revoke temporary object URLs once Chrome finishes or interrupts the downloads.
    if (trackedIds.size > 0 && chrome.downloads?.onChanged) {
      const pending = new Set<number>(trackedIds);
      const listener = (delta: chrome.downloads.DownloadDelta) => {
        if (!pending.has(delta.id) || !delta.state) return;
        if (delta.state.current === 'complete' || delta.state.current === 'interrupted') {
          pending.delete(delta.id);
          if (pending.size === 0) {
            chrome.downloads.onChanged.removeListener(listener);
            setTimeout(revokeAll, 10000);
          }
        }
      };
      chrome.downloads.onChanged.addListener(listener);
    } else {
      setTimeout(revokeAll, 10000);
    }

    toast('Download started. Session kept in Recent Recordings until you delete it.');
  } catch (err) {
    revokeAll();
    console.error('[popup] Recovery failed:', err);
    alert(`Could not recover recording: ${err}`);
  } finally {
    inFlightSessions.delete(sess.sessionId);
    triggerBtn.disabled = false;
    triggerBtn.textContent = originalLabel;
  }
}

async function deleteSessionAndRefresh(sessionId: string, label: string): Promise<void> {
  try {
    await recorderDB.deleteSession(sessionId);
    toast(label);
    await checkOrphanedRecordings(lastActiveSessionId);
  } catch (err) {
    console.error('[popup] Delete failed:', err);
    toast('Failed to delete session.');
  }
}

function createBadgeEl(status: SessionRecord['status']): HTMLSpanElement {
  const info = getStatusBadgeInfo(status);
  const badge = document.createElement('span');
  badge.textContent = info.label;
  badge.style.fontSize = '9px';
  badge.style.fontWeight = '700';
  badge.style.padding = '2px 6px';
  badge.style.borderRadius = '10px';
  badge.style.background = info.bg;
  badge.style.color = info.color;
  badge.style.whiteSpace = 'nowrap';
  return badge;
}

function renderOrphanedSessions(orphaned: SessionRecord[]): void {
  if (!recoveryCard || !recoveryList) return;
  recoveryList.innerHTML = '';

  if (orphaned.length === 0) {
    recoveryCard.style.display = 'none';
    return;
  }

  orphaned.forEach((sess) => {
    const item = document.createElement('div');
    item.style.padding = '6px 0';
    item.style.borderBottom = '1px solid rgba(255, 255, 255, 0.08)';

    const header = document.createElement('div');
    header.style.display = 'flex';
    header.style.alignItems = 'center';
    header.style.justifyContent = 'space-between';
    header.style.gap = '6px';
    header.style.marginBottom = '4px';

    const title = document.createElement('span');
    title.textContent = `${formatSessionTimestamp(sess.startedAt)}`;
    title.style.fontSize = '11px';
    title.style.fontWeight = '600';
    title.style.color = '#ff9e94';

    header.appendChild(title);
    header.appendChild(createBadgeEl(sess.status));

    const meta = document.createElement('p');
    meta.style.margin = '0 0 6px';
    meta.style.fontSize = '10px';
    meta.style.color = 'var(--text-secondary)';
    meta.textContent = `${sess.meetingId || 'meeting'} • ${sess.chunkCount || 0} chunks • ${formatBytes(sess.totalBytes || 0)}`;

    const actions = document.createElement('div');
    actions.className = 'card-actions';

    const recoverBtn = document.createElement('button');
    recoverBtn.type = 'button';
    recoverBtn.textContent = 'Recover & Save';
    recoverBtn.style.background = 'var(--primary)';
    recoverBtn.style.color = '#ffffff';
    recoverBtn.addEventListener('click', () => {
      void downloadSessionFiles(sess, recoverBtn);
    });

    const discardBtn = document.createElement('button');
    discardBtn.type = 'button';
    discardBtn.textContent = 'Discard';
    discardBtn.style.background = 'var(--surface)';
    discardBtn.style.color = 'var(--text-muted)';
    discardBtn.addEventListener('click', () => {
      if (!confirm('Permanently delete this cached recording from local storage?')) return;
      void deleteSessionAndRefresh(sess.sessionId, 'Recording discarded.');
    });

    actions.appendChild(recoverBtn);
    actions.appendChild(discardBtn);

    item.appendChild(header);
    item.appendChild(meta);
    item.appendChild(actions);
    recoveryList.appendChild(item);
  });

  // Remove bottom border from last item
  const last = recoveryList.lastElementChild as HTMLElement | null;
  if (last) last.style.borderBottom = 'none';

  recoveryCard.style.display = 'block';
}

export async function loadRecentRecordings(activeSessionId?: string | null): Promise<void> {
  if (!recentSection || !recentList) return;
  try {
    const recent = await recorderDB.getRecentSessions(10);
    const filtered = activeSessionId ? recent.filter((s) => s.sessionId !== activeSessionId) : recent;

    recentList.innerHTML = '';
    if (recentCount) {
      recentCount.textContent = filtered.length > 0 ? `(${filtered.length})` : '';
    }

    if (filtered.length === 0) {
      recentSection.style.display = 'none';
      return;
    }

    filtered.forEach((sess) => {
      const row = document.createElement('div');
      row.style.background = 'var(--surface-card)';
      row.style.border = '1px solid var(--border-subtle)';
      row.style.borderRadius = '6px';
      row.style.padding = '7px 8px';

      const top = document.createElement('div');
      top.style.display = 'flex';
      top.style.alignItems = 'center';
      top.style.justifyContent = 'space-between';
      top.style.gap = '6px';

      const timeEl = document.createElement('span');
      timeEl.textContent = formatSessionTimestamp(sess.startedAt);
      timeEl.style.fontSize = '11px';
      timeEl.style.fontWeight = '600';
      timeEl.style.color = 'var(--text)';

      top.appendChild(timeEl);
      top.appendChild(createBadgeEl(sess.status));

      const meta = document.createElement('div');
      meta.textContent = `${sess.meetingId || 'meeting'} • ${formatBytes(sess.totalBytes || 0)} • ${sess.chunkCount || 0} chunks`;
      meta.style.fontSize = '10px';
      meta.style.color = 'var(--text-muted)';
      meta.style.margin = '3px 0 6px';

      const actions = document.createElement('div');
      actions.className = 'card-actions';

      const redownloadBtn = document.createElement('button');
      redownloadBtn.type = 'button';
      redownloadBtn.textContent = 'Re-download';
      redownloadBtn.style.background = 'var(--surface-hover)';
      redownloadBtn.style.color = 'var(--text)';
      redownloadBtn.style.border = '1px solid var(--border)';
      redownloadBtn.addEventListener('click', () => {
        void downloadSessionFiles(sess, redownloadBtn);
      });

      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.textContent = 'Delete';
      deleteBtn.style.background = 'transparent';
      deleteBtn.style.color = '#ff9e94';
      deleteBtn.style.border = '1px solid rgba(234, 67, 53, 0.35)';
      deleteBtn.addEventListener('click', () => {
        if (!confirm('Permanently delete this recording from local storage?')) return;
        void deleteSessionAndRefresh(sess.sessionId, 'Recording deleted.');
      });

      actions.appendChild(redownloadBtn);
      actions.appendChild(deleteBtn);

      row.appendChild(top);
      row.appendChild(meta);
      row.appendChild(actions);
      recentList.appendChild(row);
    });

    recentSection.style.display = 'block';
  } catch (err) {
    console.error('[popup] Error loading recent recordings:', err);
  }
}

export async function checkOrphanedRecordings(activeSessionId?: string | null): Promise<void> {
  lastActiveSessionId = activeSessionId ?? null;
  try {
    const allRecordingSessions = await recorderDB.getOrphanedSessions();
    const orphaned = activeSessionId
      ? allRecordingSessions.filter((s) => s.sessionId !== activeSessionId)
      : allRecordingSessions;
    renderOrphanedSessions(orphaned);
  } catch (err) {
    console.error('[popup] Error checking orphaned recordings:', err);
  }
  await loadRecentRecordings(activeSessionId);
}

export function initRecoveryHandlers(): void {
  recentSection?.addEventListener('toggle', () => {
    if (recentSection.open) {
      void loadRecentRecordings(lastActiveSessionId);
    }
  });
}
