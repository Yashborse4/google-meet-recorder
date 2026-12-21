// src/background/rejoinManager.ts
// Rejoin grace-period state management (backed by chrome.alarms) and stop-and-save orchestration.

import { REJOIN_ALARM_NAME, bgState, bglog, broadcastState, resetRecordingFields } from './state';
import { ensureOffscreen, hydrateStateIfNeeded, postToOffscreen } from './offscreenClient';
import { handleOffscreenSave } from './saveHandler';

export async function clearRejoinWaitState(resumeIfAutoPaused = false) {
  await hydrateStateIfNeeded();

  void chrome.alarms?.clear?.(REJOIN_ALARM_NAME).catch(() => {});
  const wasWaiting = bgState.isWaitingForRejoin;
  const shouldResume = resumeIfAutoPaused && (bgState.autoPausedForRejoin || bgState.isWaitingForRejoin);
  bgState.isWaitingForRejoin = false;
  bgState.autoPausedForRejoin = false;
  bgState.rejoinDeadline = 0;

  try {
    (chrome.storage as any)?.session?.set?.({
      waitingForRejoin: false,
      autoPausedForRejoin: false,
      rejoinDeadline: 0,
    });
  } catch {}

  if (shouldResume && bgState.lastKnownRecording && bgState.offscreenPort) {
    bglog('Meeting rejoined! Auto-resuming recording...');
    try {
      await postToOffscreen({ type: 'OFFSCREEN_RESUME' });
      bgState.lastKnownPaused = false;
    } catch (e) {
      bglog('Auto-resume on rejoin failed:', e);
    }
  }

  if (wasWaiting || shouldResume) {
    broadcastState(bgState.lastKnownRecording, {
      paused: bgState.lastKnownPaused,
      waitingForRejoin: false,
    });
  }
}

export async function stopAndSaveRecording(attendance?: any[]): Promise<void> {
  if (bgState.stoppingRecordingPromise) {
    return bgState.stoppingRecordingPromise;
  }
  bgState.stoppingRecordingPromise = (async () => {
    await clearRejoinWaitState(false);
    try {
      if (!bgState.offscreenPort) {
        await ensureOffscreen();
      }
      if (bgState.offscreenPort) {
        const r = await postToOffscreen({ type: 'OFFSCREEN_STOP', attendance });
        bglog('OFFSCREEN_STOP response', r);
        if (r?.savePayload) {
          await handleOffscreenSave(r.savePayload);
        }
      }
    } catch (e) {
      bglog('stopAndSaveRecording error:', e);
    }
  })();
  try {
    await bgState.stoppingRecordingPromise;
  } finally {
    const tabToRestore = bgState.activeRecordingTabId;
    if (typeof tabToRestore === 'number' && bgState.keepAwakeTabId === null) {
      bgState.keepAwakeTabId = tabToRestore;
    }
    bgState.stoppingRecordingPromise = null;
    resetRecordingFields();
    broadcastState(false, { waitingForRejoin: false });
  }
}

export async function enterRejoinWaitState(reason: string, graceMs = 120000) {
  if (bgState.enteringRejoinWait || bgState.isWaitingForRejoin) return;
  bgState.enteringRejoinWait = true;
  try {
    await hydrateStateIfNeeded();
    if (!bgState.lastKnownRecording || bgState.isWaitingForRejoin) return;
    if (typeof bgState.activeRecordingTabId === 'number') {
      if (bgState.closingTabIds.has(bgState.activeRecordingTabId)) {
        bglog(`Skipping rejoin wait state because tab ${bgState.activeRecordingTabId} is closing`);
        return;
      }
      try {
        await chrome.tabs.get(bgState.activeRecordingTabId);
      } catch {
        bglog(`Skipping rejoin wait state because tab ${bgState.activeRecordingTabId} no longer exists`);
        return;
      }
    }

    bglog(`Entering rejoin wait state (reason=${reason}, graceMs=${graceMs}ms)`);
    bgState.isWaitingForRejoin = true;
    bgState.rejoinDeadline = Date.now() + graceMs;

    if (!bgState.lastKnownPaused && bgState.offscreenPort) {
      bgState.autoPausedForRejoin = true;
      try {
        await postToOffscreen({ type: 'OFFSCREEN_PAUSE' });
        bgState.lastKnownPaused = true;
      } catch (e) {
        bglog('Auto-pause for rejoin failed:', e);
      }
    }

    if (typeof bgState.activeRecordingTabId === 'number' && bgState.closingTabIds.has(bgState.activeRecordingTabId)) {
      bgState.isWaitingForRejoin = false;
      bgState.autoPausedForRejoin = false;
      bgState.rejoinDeadline = 0;
      return;
    }

    try {
      (chrome.storage as any)?.session?.set?.({
        waitingForRejoin: true,
        autoPausedForRejoin: bgState.autoPausedForRejoin,
        rejoinDeadline: bgState.rejoinDeadline,
      });
    } catch {}

    try {
      chrome.alarms?.create?.(REJOIN_ALARM_NAME, { when: bgState.rejoinDeadline });
    } catch (e) {
      bglog('Failed to schedule rejoin alarm:', e);
    }

    broadcastState(bgState.lastKnownRecording, {
      paused: bgState.lastKnownPaused,
      waitingForRejoin: true,
    });
  } finally {
    bgState.enteringRejoinWait = false;
  }
}
