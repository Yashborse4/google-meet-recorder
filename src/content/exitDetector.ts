// src/content/exitDetector.ts
// Detects active call state, permanent exits, recoverable leave screens, and rejoins
// using the registered MeetingPlatformAdapter.

import { getPlatformAdapter, googleMeetAdapter } from '../platforms';
import { getAttendanceList } from './attendanceTracker';
import { flushPendingCaptions } from './captionScraper';

function currentAdapter() {
  return getPlatformAdapter(window.location.href) || googleMeetAdapter;
}

export function getMeetingIdFromUrl(): string {
  const adapter = currentAdapter();
  return adapter.extractMeetingId(window.location.href) || adapter.id;
}

export function hasLeaveCallButton(): boolean {
  return currentAdapter().isInCall();
}

export interface ExitCheckCallbacks {
  isRecording: () => boolean;
  isWaitingForRejoin: () => boolean;
  setWaitingForRejoin: (val: boolean) => void;
  hasJoinedCall: () => boolean;
  setHasJoinedCall: (val: boolean) => void;
  hasNotifiedRejoin: () => boolean;
  setNotifiedRejoin: (val: boolean) => void;
  onPermanentExit: () => void;
  onRejoined: () => void;
}

function attachReturnHomeButtonListener(cb: ExitCheckCallbacks): void {
  const { returnHome } = currentAdapter().exitPhrases;
  const buttons = document.querySelectorAll<HTMLElement>('button, a, [role="button"]');
  for (const btn of buttons) {
    if (btn.dataset.gmeetRecHomeBound === 'true') continue;
    const text = (btn.textContent || '').trim().toLowerCase();
    const aria = (btn.getAttribute('aria-label') || '').trim().toLowerCase();
    if (returnHome.some((phrase) => text.includes(phrase) || aria.includes(phrase))) {
      btn.dataset.gmeetRecHomeBound = 'true';
      btn.addEventListener('click', () => {
        if (cb.isRecording()) {
          console.log('[MeetContentScript] User clicked "Return to home screen". Finalizing recording...');
          flushPendingCaptions();
          chrome.runtime.sendMessage({ type: 'FINALIZE_RECORDING' }).catch(() => {});
          cb.onPermanentExit();
        }
      });
    }
  }
}

export function checkForMeetingExit(cb: ExitCheckCallbacks): void {
  const inActiveCall = hasLeaveCallButton();

  if (inActiveCall) {
    cb.setHasJoinedCall(true);

    if (cb.isRecording() && (cb.isWaitingForRejoin() || !cb.hasNotifiedRejoin())) {
      cb.setWaitingForRejoin(false);
      cb.setNotifiedRejoin(true);
      console.log('[MeetContentScript] Active call detected after refresh/rejoin! Continuing recording...');
      chrome.runtime
        .sendMessage({
          type: 'MEETING_REJOINED',
          meetingId: getMeetingIdFromUrl(),
        })
        .catch(() => {});
      cb.onRejoined();
    }
    return;
  }

  if (!cb.isRecording()) return;

  const { permanent, recoverableLeft, returnHome } = currentAdapter().exitPhrases;

  // Prefer lightweight visible heading/dialog containers first to avoid serializing document.body
  let candidateLower = '';
  const focusedContainers = document.querySelectorAll<HTMLElement>(
    '[role="dialog"], [role="alertdialog"], main h1, main h2, h1, h2'
  );
  if (focusedContainers.length > 0) {
    const parts: string[] = [];
    for (const el of focusedContainers) {
      if (el.textContent) parts.push(el.textContent);
    }
    candidateLower = parts.join(' ').toLowerCase();
  }

  const checkExitAgainst = (lowerText: string): boolean => {
    for (const phrase of permanent) {
      if (lowerText.includes(phrase)) {
        console.log(`[MeetContentScript] Detected permanent exit phrase: "${phrase}". Auto-finalizing recording...`);
        flushPendingCaptions();
        chrome.runtime.sendMessage({ type: 'FINALIZE_RECORDING' }).catch(() => {});
        cb.onPermanentExit();
        return true;
      }
    }

    const isOnLeftScreen =
      recoverableLeft.some((p) => lowerText.includes(p)) ||
      (cb.hasJoinedCall() && !inActiveCall && returnHome.some((p) => lowerText.includes(p)));

    if (isOnLeftScreen) {
      attachReturnHomeButtonListener(cb);
      cb.setNotifiedRejoin(false);
      if (!cb.isWaitingForRejoin()) {
        cb.setWaitingForRejoin(true);
        console.log('[MeetContentScript] User left the meeting (Rejoin available). Pausing and waiting for rejoin...');
        flushPendingCaptions();
        chrome.runtime
          .sendMessage({
            type: 'MEETING_LEFT_WAITING_REJOIN',
            meetingId: getMeetingIdFromUrl(),
            attendance: getAttendanceList(),
          })
          .catch(() => {});
      }
      return true;
    }
    return false;
  };

  if (candidateLower && checkExitAgainst(candidateLower)) {
    return;
  }

  const bodyLower = (document.body.textContent || '').toLowerCase();
  checkExitAgainst(bodyLower);
}
