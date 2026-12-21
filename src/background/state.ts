// src/background/state.ts
// Shared mutable MV3 service worker state and broadcast/hydration utilities.

import { SUPPORTED_MEETING_URL_PATTERNS } from '../db';

export const REJOIN_ALARM_NAME = 'meet-recorder-rejoin-deadline';

export const bgState = {
  offscreenPort: null as chrome.runtime.Port | null,
  offscreenReady: false,
  lastKnownRecording: false,
  lastKnownPaused: false,
  activeRecordingTabId: null as number | null,
  activeRecordingSessionId: null as string | null,
  activeRecordingMeetingId: null as string | null,
  activeRecordingStartTime: 0,
  activeRecordingRealStartTime: 0,
  activeChunkCount: 0,
  activeTotalBytes: 0,
  isWaitingForRejoin: false,
  autoPausedForRejoin: false,
  rejoinDeadline: 0,
  enteringRejoinWait: false,
  keepAwakeTabId: null as number | null,
  isStartingRecording: false,
  stoppingRecordingPromise: null as Promise<void> | null,
  closingTabIds: new Set<number>(),
  savedSessionIds: new Set<string>(),
};

let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function bglog(...a: any[]) {
  console.log('[background]', ...a);
}

export function setBadge(recording: boolean, paused: boolean = false) {
  try {
    let badgeText = '';
    if (recording) {
      badgeText = paused ? 'PAUSE' : 'REC';
    }
    chrome.action.setBadgeText({ text: badgeText });
    chrome.action.setBadgeBackgroundColor({ color: paused ? '#F59E0B' : '#EA4335' });
  } catch {}
}

export function resetRecordingFields() {
  bgState.lastKnownRecording = false;
  bgState.lastKnownPaused = false;
  bgState.activeRecordingTabId = null;
  bgState.activeRecordingSessionId = null;
  bgState.activeRecordingMeetingId = null;
  bgState.activeRecordingStartTime = 0;
  bgState.activeRecordingRealStartTime = 0;
  bgState.activeChunkCount = 0;
  bgState.activeTotalBytes = 0;
}

export function broadcastState(recording: boolean, extra?: Record<string, any>) {
  bgState.lastKnownRecording = recording;
  if (typeof extra?.paused === 'boolean') {
    bgState.lastKnownPaused = extra.paused;
  }
  setBadge(recording, bgState.lastKnownPaused);

  // Persist authoritative recording state to chrome.storage.session from the service worker
  // (Offscreen documents do not have access to chrome.storage in MV3)
  try {
    const sessionUpdate: Record<string, any> = {
      recording,
      paused: bgState.lastKnownPaused,
      waitingForRejoin: bgState.isWaitingForRejoin,
      autoPausedForRejoin: bgState.autoPausedForRejoin,
      sessionId: bgState.activeRecordingSessionId,
      startedAt: bgState.activeRecordingStartTime,
      realStartTime: bgState.activeRecordingRealStartTime,
    };
    if (!recording) {
      sessionUpdate.tabId = null;
      sessionUpdate.meetingId = null;
    } else {
      if (typeof bgState.activeRecordingTabId === 'number') sessionUpdate.tabId = bgState.activeRecordingTabId;
      if (bgState.activeRecordingMeetingId) sessionUpdate.meetingId = bgState.activeRecordingMeetingId;
    }
    (chrome.storage as any)?.session?.set?.(sessionUpdate);
  } catch {}

  // Power & Sleep prevention: Keep display & system awake, prevent tab discarding
  try {
    if (recording) {
      chrome.power?.requestKeepAwake('display');
      if (typeof bgState.activeRecordingTabId === 'number') {
        bgState.keepAwakeTabId = bgState.activeRecordingTabId;
        chrome.tabs.update(bgState.activeRecordingTabId, { autoDiscardable: false }).catch(() => {});
      }
      if (!heartbeatTimer) {
        heartbeatTimer = setInterval(() => {
          if (bgState.lastKnownRecording && bgState.offscreenPort) {
            try {
              bgState.offscreenPort.postMessage({ type: 'HEARTBEAT' });
            } catch {}
          }
        }, 15000);
      }
    } else {
      chrome.power?.releaseKeepAwake();
      const tabToRestore =
        typeof bgState.activeRecordingTabId === 'number' ? bgState.activeRecordingTabId : bgState.keepAwakeTabId;
      if (typeof tabToRestore === 'number') {
        chrome.tabs.update(tabToRestore, { autoDiscardable: true }).catch(() => {});
      }
      bgState.keepAwakeTabId = null;
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    }
  } catch (e) {
    bglog('Power / sleep-prevention error:', e);
  }

  const payload = {
    type: 'RECORDING_STATE',
    recording,
    paused: bgState.lastKnownPaused,
    waitingForRejoin: bgState.isWaitingForRejoin,
    tabId: bgState.activeRecordingTabId,
    sessionId: bgState.activeRecordingSessionId,
    meetingId: bgState.activeRecordingMeetingId,
    startedAt: bgState.activeRecordingStartTime,
    realStartTime: bgState.activeRecordingRealStartTime,
    chunkCount: bgState.activeChunkCount,
    totalBytes: bgState.activeTotalBytes,
    ...extra,
  };

  chrome.runtime.sendMessage(payload).catch(() => {});

  chrome.tabs.query({ url: SUPPORTED_MEETING_URL_PATTERNS }, (tabs) => {
    tabs.forEach((t) => {
      if (typeof t.id === 'number') {
        chrome.tabs.sendMessage(t.id, payload).catch(() => {});
      }
    });
  });
}
