// src/popup/settingsView.ts
// Popup Settings / Preferences view, direct-to-disk folder picker, webhook test, and cache clearing.

import { recorderDB } from '../db';
import { ExtensionSettings, getSettings, saveSettings, validateWebhookUrl } from '../settings';
import { VideoFormatPreference, VideoQuality, describeFormatSupport } from '../mediaCodec';
import {
  checkDirectoryPermission,
  clearSavedDirectoryHandle,
  getSavedDirectoryHandle,
  isFileSystemAccessSupported,
  saveDirectoryHandle,
} from '../fsStream';
import { sendTestWebhook } from '../webhook';
import {
  btnSettingsBack,
  btnSettingsToggle,
  toast,
  toggleMic,
  updateMicDescription,
  viewMain,
  viewSettings,
} from './ui';

export const settingAutoMic = document.getElementById('setting-auto-mic') as HTMLInputElement | null;

const settingSaveVideo = document.getElementById('setting-save-video') as HTMLInputElement | null;
const settingSaveTxt = document.getElementById('setting-save-txt') as HTMLInputElement | null;
const settingSaveVtt = document.getElementById('setting-save-vtt') as HTMLInputElement | null;
const settingSaveSrt = document.getElementById('setting-save-srt') as HTMLInputElement | null;
const settingSaveMd = document.getElementById('setting-save-md') as HTMLInputElement | null;
const settingSaveJson = document.getElementById('setting-save-json') as HTMLInputElement | null;
const settingSaveAttendance = document.getElementById('setting-save-attendance') as HTMLInputElement | null;
const settingDownloadSubfolder = document.getElementById('setting-download-subfolder') as HTMLInputElement | null;
const settingWebhookUrl = document.getElementById('setting-webhook-url') as HTMLInputElement | null;
const settingWebhookAuth = document.getElementById('setting-webhook-auth') as HTMLInputElement | null;
const settingWebhookSecret = document.getElementById('setting-webhook-secret') as HTMLInputElement | null;
const settingWebhookFullTranscript = document.getElementById(
  'setting-webhook-full-transcript'
) as HTMLInputElement | null;
const btnTestWebhook = document.getElementById('btn-test-webhook') as HTMLButtonElement | null;
const fsFolderStatus = document.getElementById('fs-folder-status') as HTMLDivElement | null;
const btnPickFolder = document.getElementById('btn-pick-folder') as HTMLButtonElement | null;
const btnClearFolder = document.getElementById('btn-clear-folder') as HTMLButtonElement | null;
const settingVideoQuality = document.getElementById('setting-video-quality') as HTMLSelectElement | null;
const settingVideoFormat = document.getElementById('setting-video-format') as HTMLSelectElement | null;
const formatSupportHint = document.getElementById('format-support-hint') as HTMLDivElement | null;
const settingNoiseSuppression = document.getElementById('setting-noise-suppression') as HTMLInputElement | null;
const settingAutoStop = document.getElementById('setting-auto-stop') as HTMLInputElement | null;
const btnClearCache = document.getElementById('btn-clear-cache') as HTMLButtonElement | null;

export function showSettings(show: boolean): void {
  if (show) {
    viewMain?.classList.add('hidden');
    viewSettings?.classList.remove('hidden');
    btnSettingsToggle?.setAttribute('aria-expanded', 'true');
    btnSettingsBack?.focus();
  } else {
    viewSettings?.classList.add('hidden');
    viewMain?.classList.remove('hidden');
    btnSettingsToggle?.setAttribute('aria-expanded', 'false');
    btnSettingsToggle?.focus();
  }
}

export function initSettingsNavigation(): void {
  btnSettingsToggle?.addEventListener('click', () => {
    const isSettingsVisible = !viewSettings?.classList.contains('hidden');
    showSettings(!isSettingsVisible);
  });

  btnSettingsBack?.addEventListener('click', () => {
    showSettings(false);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && viewSettings && !viewSettings.classList.contains('hidden')) {
      e.preventDefault();
      showSettings(false);
    }
  });
}

export async function initSettings(onCacheCleared: () => void): Promise<void> {
  const current = await getSettings();

  if (toggleMic) toggleMic.checked = current.autoMixMic;
  updateMicDescription(current.autoMixMic);

  if (settingSaveVideo) settingSaveVideo.checked = current.saveVideo;
  if (settingSaveTxt) settingSaveTxt.checked = current.saveTxtTranscript;
  if (settingSaveVtt) settingSaveVtt.checked = current.saveVttSubtitles;
  if (settingSaveSrt) settingSaveSrt.checked = !!current.saveSrtSubtitles;
  if (settingSaveMd) settingSaveMd.checked = !!current.saveMarkdownNotes;
  if (settingSaveJson) settingSaveJson.checked = !!current.saveJsonExport;
  if (settingSaveAttendance) settingSaveAttendance.checked = !!current.saveAttendance;
  if (settingDownloadSubfolder) settingDownloadSubfolder.value = current.downloadSubfolder || '';
  if (settingWebhookUrl) settingWebhookUrl.value = current.webhookUrl || '';
  if (settingWebhookAuth) settingWebhookAuth.value = current.webhookAuthHeader || '';
  if (settingWebhookSecret) settingWebhookSecret.value = current.webhookSecret || '';
  if (settingWebhookFullTranscript) settingWebhookFullTranscript.checked = !!current.webhookIncludeFullTranscript;
  if (settingVideoQuality) settingVideoQuality.value = current.videoQuality;
  if (settingVideoFormat) settingVideoFormat.value = current.videoFormat || 'mp4-hevc';

  const updateFormatHint = (fmt: VideoFormatPreference, quality: VideoQuality = '1080p') => {
    if (!formatSupportHint) return;
    const status = describeFormatSupport(fmt, undefined, quality);
    formatSupportHint.textContent = status.ok ? `✓ ${status.message}` : `⚠ ${status.message}`;
    formatSupportHint.style.color = status.ok ? '#81c995' : '#fcd34d';
  };
  updateFormatHint(
    (current.videoFormat || 'mp4-hevc') as VideoFormatPreference,
    (current.videoQuality || '1080p') as VideoQuality
  );
  if (settingAutoMic) settingAutoMic.checked = current.autoMixMic;
  if (settingNoiseSuppression) settingNoiseSuppression.checked = current.noiseSuppression;
  if (settingAutoStop) settingAutoStop.checked = current.autoStopOnExit;

  const updateAutoSavePill = (s: ExtensionSettings) => {
    const pillText = document.getElementById('auto-save-text');
    if (!pillText) return;
    const enabled: string[] = [];
    if (s.saveVideo) enabled.push('video');
    if (s.saveTxtTranscript) enabled.push('.txt');
    if (s.saveVttSubtitles) enabled.push('.vtt');
    if (s.saveSrtSubtitles) enabled.push('.srt');
    if (s.saveMarkdownNotes) enabled.push('.md');
    if (s.saveJsonExport) enabled.push('.json');
    if (s.saveAttendance) enabled.push('attendance');
    pillText.textContent =
      enabled.length > 0 ? `Auto-saves on stop: ${enabled.join(', ')}` : 'No automatic downloads enabled on stop';
  };
  updateAutoSavePill(current);

  const saveCurrent = async (fromTextInput = false, requestWebhookPermission = false) => {
    const rawWebhook = (settingWebhookUrl?.value || '').trim();
    let normalizedWebhook = '';
    const webhookStatusEl = document.getElementById('webhook-status');
    const setWebhookStatus = (text: string, isError = false) => {
      if (!webhookStatusEl) return;
      webhookStatusEl.textContent = text;
      webhookStatusEl.style.color = isError ? '#f28b82' : 'var(--text-muted)';
    };

    if (rawWebhook) {
      const check = validateWebhookUrl(rawWebhook);
      if (!check.ok || !check.normalized || !check.originPattern) {
        setWebhookStatus(check.error || 'Invalid webhook URL.', true);
        if (!fromTextInput) toast(check.error || 'Invalid webhook URL');
        return;
      }
      normalizedWebhook = check.normalized;
      if (!fromTextInput && requestWebhookPermission) {
        const granted = await chrome.permissions?.request?.({ origins: [check.originPattern] }).catch(() => false);
        if (!granted) {
          setWebhookStatus(`Permission denied for ${check.originPattern}. Webhook will not fire until allowed.`, true);
          toast('Webhook host permission denied');
        } else {
          setWebhookStatus(`POST JSON summary to ${new URL(normalizedWebhook).origin}`, false);
        }
      }
    } else {
      setWebhookStatus('POST JSON summary on stop (https:// or localhost)', false);
    }

    const updated: ExtensionSettings = {
      saveVideo: settingSaveVideo ? settingSaveVideo.checked : true,
      saveTxtTranscript: settingSaveTxt ? settingSaveTxt.checked : true,
      saveVttSubtitles: settingSaveVtt ? settingSaveVtt.checked : true,
      saveSrtSubtitles: settingSaveSrt ? settingSaveSrt.checked : false,
      saveMarkdownNotes: settingSaveMd ? settingSaveMd.checked : false,
      saveJsonExport: settingSaveJson ? settingSaveJson.checked : false,
      saveAttendance: settingSaveAttendance ? settingSaveAttendance.checked : false,
      downloadSubfolder: (settingDownloadSubfolder?.value || '').trim(),
      webhookUrl: normalizedWebhook,
      webhookAuthHeader: (settingWebhookAuth?.value || '').trim(),
      webhookSecret: (settingWebhookSecret?.value || '').trim(),
      webhookIncludeFullTranscript: settingWebhookFullTranscript ? settingWebhookFullTranscript.checked : false,
      videoQuality: (settingVideoQuality?.value as any) || '1080p',
      videoFormat: (settingVideoFormat?.value as VideoFormatPreference) || 'mp4-hevc',
      autoMixMic: settingAutoMic ? settingAutoMic.checked : true,
      noiseSuppression: settingNoiseSuppression ? settingNoiseSuppression.checked : true,
      autoStopOnExit: settingAutoStop ? settingAutoStop.checked : true,
    };
    await saveSettings(updated);
    updateAutoSavePill(updated);
    updateFormatHint(updated.videoFormat, updated.videoQuality);
    if (toggleMic && settingAutoMic) {
      toggleMic.checked = settingAutoMic.checked;
      updateMicDescription(settingAutoMic.checked);
      chrome.runtime.sendMessage({ type: 'MIC_SETTING_TOGGLED', enabled: settingAutoMic.checked }).catch(() => {});
    }
    if (!fromTextInput) toast('Settings saved');
  };

  [
    settingSaveVideo,
    settingSaveTxt,
    settingSaveVtt,
    settingSaveSrt,
    settingSaveMd,
    settingSaveJson,
    settingSaveAttendance,
    settingAutoMic,
    settingNoiseSuppression,
    settingAutoStop,
  ].forEach((el) =>
    el?.addEventListener('change', () => {
      void saveCurrent(false);
    })
  );

  settingVideoQuality?.addEventListener('change', () => {
    void saveCurrent(false);
  });
  settingVideoFormat?.addEventListener('change', () => {
    void saveCurrent(false);
  });
  settingDownloadSubfolder?.addEventListener('change', () => {
    void saveCurrent(false);
  });
  settingWebhookUrl?.addEventListener('change', () => {
    void saveCurrent(false, true);
  });
  settingWebhookAuth?.addEventListener('change', () => {
    void saveCurrent(false);
  });
  settingWebhookSecret?.addEventListener('change', () => {
    void saveCurrent(false);
  });
  settingWebhookFullTranscript?.addEventListener('change', () => {
    void saveCurrent(false);
  });

  btnTestWebhook?.addEventListener('click', async () => {
    const rawWebhook = (settingWebhookUrl?.value || '').trim();
    const webhookStatusEl = document.getElementById('webhook-status');
    const setStatus = (msg: string, isError = false) => {
      if (!webhookStatusEl) return;
      webhookStatusEl.textContent = msg;
      webhookStatusEl.style.color = isError ? '#f28b82' : '#81c995';
    };

    const check = validateWebhookUrl(rawWebhook);
    if (!rawWebhook || !check.ok || !check.normalized || !check.originPattern) {
      setStatus(check.error || 'Enter a webhook URL first.', true);
      toast(check.error || 'Enter a webhook URL first');
      return;
    }

    const granted = await chrome.permissions?.request?.({ origins: [check.originPattern] }).catch(() => false);
    if (!granted) {
      setStatus(`Permission denied for ${check.originPattern}.`, true);
      toast('Webhook host permission denied');
      return;
    }

    await saveCurrent(true);
    const currentSettings = await getSettings();
    btnTestWebhook.disabled = true;
    const orig = btnTestWebhook.textContent;
    btnTestWebhook.textContent = 'Sending…';
    try {
      const res = await sendTestWebhook(currentSettings);
      if (res.ok) {
        setStatus(`Test succeeded (HTTP ${res.status ?? 200})`, false);
        toast('Webhook test succeeded');
      } else {
        setStatus(`Test failed: ${res.error || 'Unknown error'}`, true);
        toast(`Webhook test failed: ${res.error || 'error'}`);
      }
    } finally {
      btnTestWebhook.disabled = false;
      btnTestWebhook.textContent = orig;
    }
  });

  let textSaveTimer: number | null = null;
  const flushPendingTextSave = () => {
    if (textSaveTimer) {
      clearTimeout(textSaveTimer);
      textSaveTimer = null;
      void saveCurrent(true);
    }
  };
  const scheduleTextSave = () => {
    if (textSaveTimer) clearTimeout(textSaveTimer);
    textSaveTimer = window.setTimeout(() => {
      textSaveTimer = null;
      void saveCurrent(true);
    }, 350);
  };
  settingDownloadSubfolder?.addEventListener('input', scheduleTextSave);
  settingWebhookUrl?.addEventListener('input', scheduleTextSave);
  settingWebhookAuth?.addEventListener('input', scheduleTextSave);
  settingWebhookSecret?.addEventListener('input', scheduleTextSave);
  window.addEventListener('pagehide', flushPendingTextSave);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushPendingTextSave();
  });

  const refreshFolderUI = async () => {
    if (!fsFolderStatus || !btnPickFolder || !btnClearFolder) return;
    if (!isFileSystemAccessSupported()) {
      fsFolderStatus.textContent = 'Not supported in this browser';
      btnPickFolder.disabled = true;
      btnClearFolder.style.display = 'none';
      return;
    }
    const handle = await getSavedDirectoryHandle();
    if (!handle) {
      fsFolderStatus.textContent = 'Not set (uses Chrome Downloads)';
      btnClearFolder.style.display = 'none';
      return;
    }
    const granted = await checkDirectoryPermission(handle, false);
    fsFolderStatus.textContent = granted
      ? `Streaming to: ${handle.name}`
      : `Folder: ${handle.name} (click Choose Folder to re-grant)`;
    btnClearFolder.style.display = 'block';
  };
  void refreshFolderUI();

  btnPickFolder?.addEventListener('click', async () => {
    try {
      const existing = await getSavedDirectoryHandle();
      if (existing) {
        const granted = await checkDirectoryPermission(existing, true);
        if (granted) {
          await refreshFolderUI();
          toast(`Streaming folder ready: ${existing.name}`);
          return;
        }
      }
      const handle = await (window as any).showDirectoryPicker({ mode: 'readwrite' });
      await saveDirectoryHandle(handle);
      await refreshFolderUI();
      toast(`Streaming folder set: ${handle.name}`);
    } catch (e: any) {
      if (e?.name !== 'AbortError') {
        toast(`Could not select folder: ${e?.message || e}`);
      }
    }
  });

  btnClearFolder?.addEventListener('click', async () => {
    await clearSavedDirectoryHandle();
    await refreshFolderUI();
    toast('Reverted to Chrome Downloads');
  });

  btnClearCache?.addEventListener('click', async () => {
    if (!confirm('Clear all cached session recordings from local storage?')) return;
    try {
      let activeSessionId: string | null = null;
      try {
        const st = await Promise.race([
          chrome.runtime.sendMessage({ type: 'GET_RECORDING_STATUS' }),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
        ]);
        if (st?.recording && st?.sessionId) activeSessionId = st.sessionId;
      } catch {}
      const allSessions = await recorderDB.getAllSessions();
      let protectedCount = 0;
      for (const s of allSessions) {
        if (s.sessionId === activeSessionId || s.status === 'RECORDING' || s.status === 'FINALIZING') {
          protectedCount++;
          continue;
        }
        await recorderDB.deleteSession(s.sessionId);
      }
      onCacheCleared();
      if (btnClearCache) {
        btnClearCache.textContent =
          protectedCount > 0 ? `✓ Cleared (${protectedCount} active protected)` : '✓ Cache Cleared';
      }
      setTimeout(() => {
        if (btnClearCache) btnClearCache.textContent = '🗑️ Clear Cached Sessions';
      }, 2000);
    } catch (e) {
      alert(`Error clearing cache: ${e}`);
    }
  });
}
