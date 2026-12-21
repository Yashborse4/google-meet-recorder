// src/scrapingScript.ts
// Google Meet / Cisco Webex Content Script entrypoint:
// Coordinates floating badge, wake lock, mute sync, caption scraping, attendance tracking, and exit detection.

import { extractMeetingIdFromUrl } from './db';
import {
  createFloatingBadge,
  formatDuration,
  getFloatingBadge,
  setBadgeBorderColor,
  setBadgeTimerText,
  setBadgeTitle,
  updateBadgeVisualState,
} from './content/floatingBadge';
import { checkMeetMuteState, getMeetMuteState } from './content/muteSync';
import {
  getAttendanceCount,
  getAttendanceList,
  resetAttendance,
  restoreAttendanceRecords,
  scanParticipants,
} from './content/attendanceTracker';
import {
  findCaptionRegion,
  flushPendingCaptions,
  launchCaptionRegionObserver,
  resetCaptions,
  setCaptionPaused,
} from './content/captionScraper';
import {
  ExitCheckCallbacks,
  checkForMeetingExit,
  getMeetingIdFromUrl,
  hasLeaveCallButton,
} from './content/exitDetector';

// --- State ---
let isRecording = false;
let isWaitingForRejoin = false;
let hasJoinedCallInThisPageLoad = false;
let rejoinedNotifiedForCurrentCall = false;
let recordingStartTime = 0;
let timerInterval: number | null = null;
let screenWakeLock: any = null;

// --- Screen Wake Lock ---
async function requestScreenWakeLock() {
  try {
    if ('wakeLock' in navigator && (navigator as any).wakeLock) {
      screenWakeLock = await (navigator as any).wakeLock.request('screen');
      screenWakeLock.addEventListener('release', () => {
        screenWakeLock = null;
        if (isRecording) requestScreenWakeLock().catch(() => {});
      });
    }
  } catch {}
}

function releaseScreenWakeLock() {
  try {
    if (screenWakeLock) {
      screenWakeLock.release().catch(() => {});
      screenWakeLock = null;
    }
  } catch {}
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && isRecording && !screenWakeLock) {
    requestScreenWakeLock().catch(() => {});
  }
});

// --- Recording UI & Timer Sync ---
function updateRecordingUI(recording: boolean, paused: boolean = false, waitingForRejoin: boolean = false) {
  isRecording = recording;
  isWaitingForRejoin = waitingForRejoin;
  setCaptionPaused(paused);
  if (waitingForRejoin || !recording) {
    rejoinedNotifiedForCurrentCall = false;
  }

  if (recording && !paused) {
    requestScreenWakeLock().catch(() => {});
  } else {
    releaseScreenWakeLock();
  }

  updateBadgeVisualState(recording, paused, waitingForRejoin);

  if (recording) {
    if (!recordingStartTime) recordingStartTime = Date.now();
    setBadgeTimerText(formatDuration(Date.now() - recordingStartTime));

    if (!paused) {
      if (!timerInterval) {
        timerInterval = window.setInterval(() => {
          setBadgeTimerText(formatDuration(Date.now() - recordingStartTime));
        }, 1000);
      }
    } else if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
  } else {
    if (timerInterval) {
      clearInterval(timerInterval);
      timerInterval = null;
    }
    recordingStartTime = 0;
    setBadgeTimerText('00:00');
    isWaitingForRejoin = false;
  }
}

const exitCallbacks: ExitCheckCallbacks = {
  isRecording: () => isRecording,
  isWaitingForRejoin: () => isWaitingForRejoin,
  setWaitingForRejoin: (val) => {
    isWaitingForRejoin = val;
  },
  hasJoinedCall: () => hasJoinedCallInThisPageLoad,
  setHasJoinedCall: (val) => {
    hasJoinedCallInThisPageLoad = val;
  },
  hasNotifiedRejoin: () => rejoinedNotifiedForCurrentCall,
  setNotifiedRejoin: (val) => {
    rejoinedNotifiedForCurrentCall = val;
  },
  onPermanentExit: () => updateRecordingUI(false),
  onRejoined: () => {
    setTimeout(() => checkMeetMuteState(true), 150);
    setTimeout(() => scanParticipants(hasLeaveCallButton()), 250);
  },
};

// --- Tab Unload & Offline Listeners ---
window.addEventListener('beforeunload', () => {
  if (isRecording) {
    flushPendingCaptions();
    chrome.runtime
      .sendMessage({
        type: 'PAGE_UNLOADING',
        meetingId: getMeetingIdFromUrl(),
        attendance: getAttendanceList(),
      })
      .catch(() => {});
  }
});

window.addEventListener('offline', () => {
  setBadgeBorderColor('#F59E0B');
  setBadgeTitle('Offline - Recording locally');
});
window.addEventListener('online', () => {
  setBadgeBorderColor('rgba(234, 67, 53, 0.6)');
  setBadgeTitle('');
});

// --- Master DOM Observer ---
let _throttleMute: number | null = null;
let _throttleCaption: number | null = null;
let _throttleExit: number | null = null;

const rootObserver = new MutationObserver((mutations) => {
  const floatingBadge = getFloatingBadge();
  const allOurs = mutations.every((m) => {
    const target = m.target as Node;
    return (
      target === floatingBadge ||
      floatingBadge?.contains(target) ||
      Array.from(m.addedNodes).every((n) => n === floatingBadge)
    );
  });
  if (allOurs) return;

  if (!_throttleMute) {
    _throttleMute = window.setTimeout(() => {
      _throttleMute = null;
      checkMeetMuteState();
    }, 300);
  }

  if (!_throttleCaption) {
    _throttleCaption = window.setTimeout(() => {
      _throttleCaption = null;
      const captionRegion = findCaptionRegion();
      if (captionRegion && !captionRegion.dataset.observerAttached) {
        captionRegion.dataset.observerAttached = 'true';
        launchCaptionRegionObserver(captionRegion);
      }
    }, 300);
  }

  if (!_throttleExit) {
    _throttleExit = window.setTimeout(() => {
      _throttleExit = null;
      checkForMeetingExit(exitCallbacks);
    }, 300);
  }
});

// --- Mic Permission Guidance Banner ---
let micBannerDismissed = false;

function showMicPermissionBanner() {
  if (micBannerDismissed || document.getElementById('gmeet-rec-mic-prompt')) return;

  const banner = document.createElement('div');
  banner.id = 'gmeet-rec-mic-prompt';
  banner.style.cssText = `
    position: fixed;
    top: 18px;
    right: 20px;
    z-index: 2147483647;
    display: flex;
    align-items: center;
    gap: 12px;
    background: #202124;
    border: 1px solid rgba(234, 67, 53, 0.7);
    color: #ffffff;
    padding: 10px 16px;
    border-radius: 10px;
    font-family: 'Google Sans', Roboto, Arial, sans-serif;
    font-size: 13px;
    box-shadow: 0 4px 20px rgba(0, 0, 0, 0.5);
    animation: gmeet-rec-slide-in 0.25s ease-out;
  `;

  banner.innerHTML = `
    <span style="font-size: 18px;">🎙️</span>
    <div style="display: flex; flex-direction: column; gap: 2px;">
      <span style="font-weight: 600; color: #ffffff;">Record your voice</span>
      <span style="font-size: 11px; color: #9aa0a6;">Allow microphone access for Meet Recorder</span>
    </div>
    <button id="gmeet-rec-btn-allow-mic" style="
      background: #ea4335;
      color: #ffffff;
      border: none;
      padding: 6px 14px;
      font-size: 12px;
      font-weight: 600;
      border-radius: 6px;
      cursor: pointer;
      white-space: nowrap;
      margin-left: 4px;
    ">Allow Mic</button>
    <button id="gmeet-rec-btn-dismiss-mic" style="
      background: transparent;
      color: #9aa0a6;
      border: none;
      font-size: 16px;
      cursor: pointer;
      padding: 2px 6px;
      line-height: 1;
    " title="Dismiss">✕</button>
  `;

  document.body.appendChild(banner);

  document.getElementById('gmeet-rec-btn-allow-mic')?.addEventListener('click', () => {
    chrome.runtime.sendMessage({ type: 'REQUEST_MIC_PERMISSION' }).catch(() => {});
  });
  document.getElementById('gmeet-rec-btn-dismiss-mic')?.addEventListener('click', () => {
    micBannerDismissed = true;
    banner.remove();
  });
}

function removeMicPermissionBanner() {
  const b = document.getElementById('gmeet-rec-mic-prompt');
  if (b) {
    b.style.transition = 'opacity 0.3s ease, transform 0.3s ease';
    b.style.opacity = '0';
    b.style.transform = 'translateY(-10px)';
    setTimeout(() => b.remove(), 300);
  }
}

function checkAndPromptMicPermission() {
  if (!extractMeetingIdFromUrl(window.location.href)) return;
  chrome.runtime.sendMessage({ type: 'CHECK_MIC_PERMISSION' }, (res) => {
    if (chrome.runtime.lastError) return;
    if (!res?.granted) showMicPermissionBanner();
  });
}

// --- Initialization ---
function init() {
  createFloatingBadge(() => {
    if (isRecording) {
      flushPendingCaptions();
      chrome.runtime.sendMessage({ type: 'STOP_RECORDING' }).catch(() => {});
    }
  });

  if (hasLeaveCallButton()) {
    hasJoinedCallInThisPageLoad = true;
  }

  rootObserver.observe(document.body, { childList: true, subtree: true });
  checkMeetMuteState();
  checkAndPromptMicPermission();

  try {
    chrome.runtime.sendMessage({ type: 'GET_RECORDING_STATUS' }, (res) => {
      if (chrome.runtime.lastError) return;
      if (res?.attendance) restoreAttendanceRecords(res.attendance);
      if (res?.recording) {
        if (res.startedAt) recordingStartTime = res.startedAt;
        updateRecordingUI(true, !!res.paused, !!res.waitingForRejoin);
        checkForMeetingExit(exitCallbacks);
      }
    });
  } catch {}

  let clickCheckTimer: number | null = null;
  document.addEventListener('click', () => {
    if (clickCheckTimer) return;
    clickCheckTimer = window.setTimeout(() => {
      clickCheckTimer = null;
      checkMeetMuteState();
      scanParticipants(hasLeaveCallButton());
      checkForMeetingExit(exitCallbacks);
    }, 150);
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'd') {
      setTimeout(() => checkMeetMuteState(), 80);
    }
  });

  scanParticipants(hasLeaveCallButton());
  let syncTick = 0;
  setInterval(() => {
    scanParticipants(hasLeaveCallButton());
    checkForMeetingExit(exitCallbacks);
    syncTick++;
    if (isRecording && getAttendanceCount() > 0 && syncTick % 4 === 0) {
      chrome.runtime
        .sendMessage({
          type: 'SYNC_ATTENDANCE',
          attendance: getAttendanceList(),
        })
        .catch(() => {});
    }
  }, 2500);

  console.log('[MeetContentScript] Content script initialized.');
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', init);
} else {
  init();
}

// --- Runtime Messaging ---
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'RECORDING_STATE') {
    const nextRecording = !!msg.recording;
    if (nextRecording) {
      if (typeof msg.startedAt === 'number' && msg.startedAt > 0) {
        recordingStartTime = msg.startedAt;
      } else if (!isRecording || !recordingStartTime) {
        recordingStartTime = Date.now();
      }
    }
    updateRecordingUI(nextRecording, !!msg.paused, !!msg.waitingForRejoin);
    if (msg.recording) {
      if (hasLeaveCallButton()) hasJoinedCallInThisPageLoad = true;
      setTimeout(() => checkMeetMuteState(true), 100);
      scanParticipants(hasLeaveCallButton());
      checkForMeetingExit(exitCallbacks);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'QUERY_MUTE_STATE') {
    sendResponse({ ok: true, isMuted: getMeetMuteState() });
    return false;
  }

  if (msg?.type === 'MIC_PERMISSION_GRANTED') {
    removeMicPermissionBanner();
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'FLUSH_CAPTIONS') {
    flushPendingCaptions();
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'RESET_TRANSCRIPT') {
    resetCaptions();
    resetAttendance();
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'GET_ATTENDANCE') {
    scanParticipants(hasLeaveCallButton());
    sendResponse({
      ok: true,
      attendance: getAttendanceList(),
      meetingId: getMeetingIdFromUrl(),
      timestamp: Date.now(),
    });
    return false;
  }

  if (msg?.type === 'GET_DIAGNOSTICS') {
    sendResponse({
      ok: true,
      inCall: hasLeaveCallButton(),
      captionsEnabled: !!findCaptionRegion(),
      isMuted: getMeetMuteState(),
      attendeeCount: getAttendanceCount(),
      meetingId: getMeetingIdFromUrl(),
    });
    return false;
  }

  if (msg?.type === 'LOW_DISK_WARNING') {
    setBadgeBorderColor('#F59E0B');
    setBadgeTitle(`Low disk space (${msg.availableMB ?? '?'} MB free) — consider stopping soon`);
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
