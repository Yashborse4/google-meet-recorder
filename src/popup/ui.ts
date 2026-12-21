// src/popup/ui.ts
// Shared popup DOM references, toast helper, timer/stats UI, and mic helpers.

export const toggleMic = document.getElementById('toggle-mic-enable') as HTMLInputElement | null;
export const micDesc = document.getElementById('mic-desc') as HTMLDivElement | null;
export const startBtn = document.getElementById('start-rec') as HTMLButtonElement | null;
export const pauseBtn = document.getElementById('pause-rec') as HTMLButtonElement | null;
export const resumeBtn = document.getElementById('resume-rec') as HTMLButtonElement | null;
export const stopBtn = document.getElementById('stop-rec') as HTMLButtonElement | null;
export const btnDownloadAttendance = document.getElementById('btn-download-attendance') as HTMLButtonElement | null;

export const statusPill = document.getElementById('status-pill') as HTMLDivElement | null;
export const statusText = document.getElementById('status-text') as HTMLSpanElement | null;
export const timerCard = document.getElementById('timer-card') as HTMLDivElement | null;
export const timerDigits = document.getElementById('timer-digits') as HTMLDivElement | null;
export const startTimeInfo = document.getElementById('start-time-info') as HTMLDivElement | null;
export const recordingStats = document.getElementById('recording-stats') as HTMLDivElement | null;

export const viewMain = document.getElementById('view-main') as HTMLDivElement | null;
export const viewSettings = document.getElementById('view-settings') as HTMLDivElement | null;
export const btnSettingsToggle = document.getElementById('btn-settings-toggle') as HTMLButtonElement | null;
export const btnSettingsBack = document.getElementById('btn-settings-back') as HTMLButtonElement | null;

export const lowDiskBanner = document.getElementById('low-disk-banner') as HTMLDivElement | null;
export const lowDiskMb = document.getElementById('low-disk-mb') as HTMLSpanElement | null;

const toastEl = document.getElementById('toast') as HTMLDivElement | null;
let toastTimeout: number | null = null;
let liveTimerInterval: number | null = null;
let statsPollInterval: number | null = null;
let currentEffectiveStart = 0;

export function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hrs = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hrs > 0) {
    return `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

export function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0.0 MB';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`;
  return `${mb.toFixed(1)} MB`;
}

export function updateRecordingStats(chunkCount?: number, totalBytes?: number): void {
  if (!recordingStats) return;
  const chunks = Math.max(0, Math.floor(chunkCount || 0));
  const label = chunks === 1 ? 'chunk' : 'chunks';
  recordingStats.textContent = `${chunks} ${label} • ${formatBytes(totalBytes || 0)}`;
}

export function toast(msg: string): void {
  console.log('[popup]', msg);
  if (toastEl) {
    toastEl.textContent = msg;
    toastEl.classList.add('visible');
    if (toastTimeout) clearTimeout(toastTimeout);
    toastTimeout = window.setTimeout(() => {
      toastEl.classList.remove('visible');
    }, 2500);
  }
}

export function updateMicDescription(enabled: boolean): void {
  if (!micDesc) return;
  if (!enabled) {
    micDesc.textContent = 'Microphone disabled (not recorded)';
    micDesc.style.color = 'var(--text-muted)';
  } else {
    micDesc.textContent = 'Only records when mic is open in Meet';
    micDesc.style.color = '#81c995';
  }
}

export async function openMicSetupTab(): Promise<void> {
  await chrome.tabs.create({ url: chrome.runtime.getURL('micsetup.html') });
}

export function stopAllPopupTimers(): void {
  if (liveTimerInterval) {
    clearInterval(liveTimerInterval);
    liveTimerInterval = null;
  }
  if (statsPollInterval) {
    clearInterval(statsPollInterval);
    statsPollInterval = null;
  }
}

window.addEventListener('pagehide', stopAllPopupTimers);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') stopAllPopupTimers();
});

export function setUI(
  recording: boolean,
  startedAt?: number,
  paused = false,
  realStart?: number,
  waitingForRejoin = false
): void {
  if (!startBtn || !stopBtn) return;
  startBtn.disabled = recording;
  stopBtn.disabled = !recording;
  if (pauseBtn) pauseBtn.disabled = !recording || paused;
  if (resumeBtn) resumeBtn.disabled = !recording || !paused;

  if (recording) {
    startBtn.style.display = 'none';
    stopBtn.style.display = 'flex';
    if (pauseBtn) pauseBtn.style.display = paused ? 'none' : 'flex';
    if (resumeBtn) resumeBtn.style.display = paused ? 'flex' : 'none';

    if (statusPill) {
      statusPill.classList.add('recording');
      statusPill.style.opacity = paused || waitingForRejoin ? '0.7' : '1';
    }
    if (statusText) {
      statusText.textContent = waitingForRejoin ? 'WAITING REJOIN' : paused ? 'PAUSED' : 'REC LIVE';
    }
    if (timerCard) timerCard.classList.add('active');

    currentEffectiveStart = startedAt && startedAt > 0 ? startedAt : currentEffectiveStart || Date.now();
    const resolvedRealStart = realStart && realStart > 0 ? realStart : currentEffectiveStart;
    if (startTimeInfo) {
      const timeStr = new Date(resolvedRealStart).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      startTimeInfo.innerHTML = `Started at: <strong>${timeStr}</strong>`;
    }

    if (timerDigits) timerDigits.textContent = formatDuration(Date.now() - currentEffectiveStart);

    if (!paused) {
      if (!liveTimerInterval) {
        liveTimerInterval = window.setInterval(() => {
          if (timerDigits) timerDigits.textContent = formatDuration(Date.now() - currentEffectiveStart);
        }, 1000);
      }
      if (!statsPollInterval) {
        statsPollInterval = window.setInterval(() => {
          chrome.runtime.sendMessage({ type: 'GET_RECORDING_STATUS' }, (st) => {
            if (chrome.runtime.lastError || !st?.recording) return;
            updateRecordingStats(st.chunkCount, st.totalBytes);
          });
        }, 5000);
      }
    } else {
      stopAllPopupTimers();
    }
  } else {
    startBtn.style.display = 'flex';
    stopBtn.style.display = 'none';
    if (pauseBtn) pauseBtn.style.display = 'none';
    if (resumeBtn) resumeBtn.style.display = 'none';

    if (statusPill) {
      statusPill.classList.remove('recording');
      statusPill.style.opacity = '1';
    }
    if (statusText) statusText.textContent = 'Idle';
    if (timerCard) timerCard.classList.remove('active');
    if (timerDigits) timerDigits.textContent = '00:00';
    if (startTimeInfo) startTimeInfo.innerHTML = 'Started at: <strong>--:--</strong>';
    updateRecordingStats(0, 0);
    stopAllPopupTimers();
    currentEffectiveStart = 0;
  }
}
