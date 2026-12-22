// src/popup.ts
// Extension Popup entrypoint: coordinates recording controls, mic toggle, and modular sub-views.

import { isSupportedMeetingUrl } from './db';
import { getSettings, saveSettings } from './settings';
import {
  lowDiskBanner,
  lowDiskMb,
  openMicSetupTab,
  pauseBtn,
  resumeBtn,
  setUI,
  startBtn,
  stopBtn,
  toast,
  toggleMic,
  updateMicDescription,
  updateRecordingStats,
} from './popup/ui';
import { initSettings, initSettingsNavigation, settingAutoMic } from './popup/settingsView';
import { checkOrphanedRecordings, clearPendingRecovery, initRecoveryHandlers } from './popup/recoveryView';
import { runHealthCheck } from './popup/healthCheck';
import { initAttendanceExport } from './popup/attendanceExport';

let inFlight = false;

initSettingsNavigation();
initRecoveryHandlers();
initAttendanceExport(() => inFlight);

// Init: sync recording state, check mic, settings, health, and check for crashes
void (async () => {
  let activeSessionId: string | null = null;
  try {
    const st = await chrome.runtime.sendMessage({ type: 'GET_RECORDING_STATUS' });
    if (st?.recording && st?.sessionId) {
      activeSessionId = st.sessionId;
    }
    setUI(!!st?.recording, st?.startedAt, !!st?.paused, st?.realStartTime, !!st?.waitingForRejoin);
    if (st?.recording) {
      updateRecordingStats(st.chunkCount, st.totalBytes);
    }
  } catch {
    setUI(false);
  }
  getSettings()
    .then((current) => {
      if (toggleMic) toggleMic.checked = current.autoMixMic;
      updateMicDescription(current.autoMixMic);
    })
    .catch(() => {});
  checkOrphanedRecordings(activeSessionId).catch(() => {});
  initSettings(clearPendingRecovery).catch(() => {});
  runHealthCheck().catch(() => {});
})();

// Listen for background state broadcasts
chrome.runtime.onMessage.addListener((msg) => {
  if (msg?.type === 'RECORDING_STATE') {
    setUI(!!msg.recording, msg.startedAt, !!msg.paused, msg.realStartTime, !!msg.waitingForRejoin);
    if (msg.recording && (typeof msg.chunkCount === 'number' || typeof msg.totalBytes === 'number')) {
      updateRecordingStats(msg.chunkCount, msg.totalBytes);
    }
  }
  if (msg?.type === 'RECORDING_SAVED') toast(`Video saved: ${msg.filename || 'recording'}`);
  if (msg?.type === 'TRANSCRIPT_SAVED') toast(`Transcript saved: ${msg.filename || 'transcript.txt'}`);
  if (msg?.type === 'ATTENDANCE_SAVED') toast(`Attendance saved: ${msg.filename || 'attendance.csv'}`);
  if (msg?.type === 'RECORDING_WARNING') toast(msg.message || 'Recording warning');
  if (msg?.type === 'RECORDING_ERROR') toast(`Recording error: ${msg.error || msg.message || 'unknown error'}`);
  if (msg?.type === 'WEBHOOK_ERROR') toast(`Webhook failed: ${msg.error || 'unknown error'}`);
  if (msg?.type === 'LOW_DISK_WARNING') {
    if (lowDiskBanner && lowDiskMb) {
      lowDiskMb.textContent = String(msg.availableMB ?? 0);
      lowDiskBanner.style.display = 'block';
    }
    toast(`Low disk space: ${msg.availableMB ?? 0} MB free`);
  }
  if (msg?.type === 'MIC_PERMISSION_GRANTED') {
    if (toggleMic) toggleMic.checked = true;
    if (settingAutoMic) settingAutoMic.checked = true;
    updateMicDescription(true);
    void (async () => {
      const cur = await getSettings();
      cur.autoMixMic = true;
      await saveSettings(cur);
      chrome.runtime.sendMessage({ type: 'MIC_SETTING_TOGGLED', enabled: true }).catch(() => {});
    })();
  }
});

// Microphone toggle switch handler
toggleMic?.addEventListener('change', async () => {
  if (!toggleMic) return;
  const micInput = toggleMic;
  const shouldEnable = !!micInput.checked;
  if (shouldEnable) {
    let hasPermission = false;
    try {
      if ('permissions' in navigator) {
        // @ts-ignore
        const p = await (navigator as any).permissions.query({ name: 'microphone' });
        hasPermission = p.state === 'granted';
      }
    } catch {}

    if (!hasPermission) {
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: true });
        s.getTracks().forEach((t) => t.stop());
        hasPermission = true;
        await chrome.storage.local.set({ micPermissionGranted: true });
      } catch {
        await openMicSetupTab();
        micInput.checked = false;
        updateMicDescription(false);
        return;
      }
    }
  }

  const currentSettings = await getSettings();
  currentSettings.autoMixMic = shouldEnable;
  await saveSettings(currentSettings);
  if (settingAutoMic) settingAutoMic.checked = shouldEnable;
  updateMicDescription(shouldEnable);
  chrome.runtime.sendMessage({ type: 'MIC_SETTING_TOGGLED', enabled: shouldEnable }).catch(() => {});
  toast(shouldEnable ? 'Microphone enabled' : 'Microphone disabled');
});

// Start recording button
startBtn?.addEventListener('click', async () => {
  if (!startBtn || !stopBtn || inFlight) return;
  inFlight = true;
  startBtn.disabled = true;

  try {
    try {
      const preCheck = await chrome.runtime.sendMessage({ type: 'GET_RECORDING_STATUS' });
      if (preCheck?.recording) {
        setUI(true, preCheck.startedAt, !!preCheck.paused, preCheck.realStartTime, !!preCheck.waitingForRejoin);
        return;
      }
    } catch {}

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('No active tab found.');
    const activeTabId = tab.id;

    if (tab.url && !isSupportedMeetingUrl(tab.url)) {
      throw new Error('Please switch to your Google Meet or Cisco Webex tab before starting recording.');
    }

    await chrome.tabs.sendMessage(activeTabId, { type: 'RESET_TRANSCRIPT' }).catch(() => {});

    let streamId: string | undefined;
    let source: 'tab' | 'desktop' = 'tab';
    let preferDesktop = false;

    try {
      streamId = await new Promise<string>((resolve, reject) => {
        chrome.tabCapture.getMediaStreamId({ targetTabId: activeTabId }, (id?: string) => {
          const err = chrome.runtime.lastError;
          if (err || !id) {
            return reject(err ? new Error(err.message) : new Error('No streamId returned by tabCapture'));
          }
          resolve(id);
        });
      });
      source = 'tab';
    } catch (tabErr: any) {
      const errMsg: string = tabErr?.message || String(tabErr);
      if (errMsg.toLowerCase().includes('active stream')) {
        try {
          const recheck = await chrome.runtime.sendMessage({ type: 'GET_RECORDING_STATUS' });
          if (recheck?.recording) {
            setUI(true, recheck.startedAt, !!recheck.paused, recheck.realStartTime, !!recheck.waitingForRejoin);
            return;
          }
          await chrome.runtime.sendMessage({ type: 'CLEANUP_ORPHANED_STREAM' });
          await new Promise((r) => setTimeout(r, 150));
          streamId = await new Promise<string>((resolve, reject) => {
            chrome.tabCapture.getMediaStreamId({ targetTabId: activeTabId }, (id?: string) => {
              const err = chrome.runtime.lastError;
              if (err || !id)
                return reject(err ? new Error(err.message) : new Error('No streamId returned by tabCapture retry'));
              resolve(id);
            });
          });
          source = 'tab';
        } catch {
          preferDesktop = true;
        }
      } else {
        preferDesktop = true;
      }
    }

    const resp = await chrome.runtime.sendMessage({
      type: 'START_RECORDING',
      tabId: activeTabId,
      streamId,
      source,
      preferDesktop,
    });

    if (!resp) throw new Error('No response from background service worker');
    if (resp.alreadyRecording) {
      setUI(true, resp.startedAt, !!resp.paused, resp.realStartTime, !!resp.waitingForRejoin);
      return;
    }
    if (resp.ok === false) throw new Error(resp.error || 'Failed to start recording');

    const startedAt = typeof resp.startedAt === 'number' && resp.startedAt > 0 ? resp.startedAt : Date.now();
    const realStart = typeof resp.realStartTime === 'number' && resp.realStartTime > 0 ? resp.realStartTime : startedAt;
    setUI(true, startedAt, false, realStart, false);
    toast('Recording started');
  } catch (e: any) {
    console.error('[popup] START_RECORDING error', e);
    setUI(false);
    alert(`Failed to start recording:\n${e?.message || e}`);
  } finally {
    inFlight = false;
  }
});

// Stop recording button
stopBtn?.addEventListener('click', async () => {
  if (!startBtn || !stopBtn || inFlight) return;
  inFlight = true;
  stopBtn.disabled = true;

  try {
    const resp = await chrome.runtime.sendMessage({ type: 'STOP_RECORDING' });
    if (!resp) throw new Error('No response from background service worker');
    if (resp.ok === false) throw new Error(resp.error || 'Failed to stop recording');
    setUI(false);
    toast('Stopping and compiling recording…');
  } catch (e: any) {
    console.error('[popup] STOP_RECORDING error', e);
    stopBtn.disabled = false;
    alert(`Failed to stop recording:\n${e?.message || e}`);
  } finally {
    inFlight = false;
  }
});

pauseBtn?.addEventListener('click', async () => {
  if (inFlight) return;
  inFlight = true;
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'PAUSE_RECORDING' });
    if (!resp?.ok) throw new Error(resp?.error || 'Failed to pause');
  } catch (e: any) {
    toast(e?.message || 'Failed to pause recording');
  } finally {
    inFlight = false;
  }
});

resumeBtn?.addEventListener('click', async () => {
  if (inFlight) return;
  inFlight = true;
  try {
    const resp = await chrome.runtime.sendMessage({ type: 'RESUME_RECORDING' });
    if (!resp?.ok) throw new Error(resp?.error || 'Failed to resume');
  } catch (e: any) {
    toast(e?.message || 'Failed to resume recording');
  } finally {
    inFlight = false;
  }
});
