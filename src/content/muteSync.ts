// src/content/muteSync.ts
// Google Meet & Webex local microphone mute-state observer ("Hot Mic" privacy protection).

import { isWebexUrl } from '../db';
import { setBadgeTitle } from './floatingBadge';

let lastKnownMuteState: boolean | null = null;
let cachedMicBtn: HTMLElement | null = null;
let cachedMicBtnPriority = 99;
let observedMicBtn: HTMLElement | null = null;
let micObserver: MutationObserver | null = null;

export function findMeetMicButton(): HTMLElement | null {
  if (cachedMicBtn && cachedMicBtn.isConnected && cachedMicBtnPriority === 1) {
    return cachedMicBtn;
  }

  const allButtons = document.querySelectorAll<HTMLElement>('button, div[role="button"]');
  for (const b of allButtons) {
    const aria = (b.getAttribute('aria-label') || '').toLowerCase();
    const tooltip = (b.getAttribute('data-tooltip') || '').toLowerCase();
    const label = `${aria} ${tooltip}`;
    if (
      (label.includes('ctrl + d') || label.includes('ctrl+d') || label.includes('⌘ + d') || label.includes('⌘+d')) &&
      !label.includes('camera') &&
      !label.includes('video')
    ) {
      cachedMicBtn = b;
      cachedMicBtnPriority = 1;
      return b;
    }
  }

  const bottomBar = document.querySelector(
    'footer, div[role="region"][aria-label*="control" i], [data-unhovered-bottom-bar]'
  );
  if (bottomBar) {
    const btnsInBar = bottomBar.querySelectorAll<HTMLElement>('button[data-is-muted], [role="button"][data-is-muted]');
    for (const btn of btnsInBar) {
      const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
      if (!aria.includes('camera') && !aria.includes('video') && !aria.includes('cam')) {
        cachedMicBtn = btn;
        cachedMicBtnPriority = 2;
        return btn;
      }
    }
  }

  for (const b of allButtons) {
    const aria = (b.getAttribute('aria-label') || '').toLowerCase();
    const isWebexMic =
      isWebexUrl(window.location.href) &&
      (aria.includes('mute my microphone') ||
        aria.includes('unmute my microphone') ||
        aria === 'mute' ||
        aria === 'unmute');
    if (
      (isWebexMic ||
        aria.includes('microphone') ||
        aria.includes('micrófono') ||
        aria.includes('microfone') ||
        aria.includes('mikrofon') ||
        aria.includes('micro')) &&
      !aria.includes('setting') &&
      !aria.includes('option') &&
      !aria.includes('device') &&
      !aria.includes('more') &&
      !aria.includes('participant')
    ) {
      cachedMicBtn = b;
      cachedMicBtnPriority = 3;
      return b;
    }
  }

  return null;
}

export function getMeetMuteState(): boolean {
  const micBtn = findMeetMicButton();
  if (!micBtn) {
    return lastKnownMuteState !== null ? lastKnownMuteState : false;
  }

  const dataMuted =
    micBtn.getAttribute('data-is-muted') || micBtn.closest('[data-is-muted]')?.getAttribute('data-is-muted');
  if (dataMuted !== null && dataMuted !== undefined) {
    return dataMuted === 'true';
  }

  const aria = (micBtn.getAttribute('aria-label') || '').toLowerCase();
  const tooltip = (micBtn.getAttribute('data-tooltip') || '').toLowerCase();
  const combined = `${aria} ${tooltip}`;

  if (
    combined.includes('turn on') ||
    combined.includes('unmute') ||
    combined.includes('activar') ||
    combined.includes('ativar') ||
    combined.includes('activer') ||
    combined.includes('einschalten') ||
    combined.includes('stummschaltung aufheben')
  ) {
    return true;
  }
  if (
    combined.includes('turn off') ||
    combined.includes('mute') ||
    combined.includes('desactivar') ||
    combined.includes('désactiver') ||
    combined.includes('ausschalten') ||
    combined.includes('stummschalten')
  ) {
    return false;
  }

  return lastKnownMuteState !== null ? lastKnownMuteState : false;
}

function attachMicButtonObserver(btn: HTMLElement) {
  if (micObserver) {
    try {
      micObserver.disconnect();
    } catch {}
  }
  observedMicBtn = btn;
  micObserver = new MutationObserver(() => {
    checkMeetMuteState();
  });
  micObserver.observe(btn, { attributes: true, attributeFilter: ['data-is-muted', 'aria-label', 'data-tooltip'] });
}

export function checkMeetMuteState(force = false): void {
  const micBtn = findMeetMicButton();
  if (micBtn && (!micObserver || observedMicBtn !== micBtn)) {
    attachMicButtonObserver(micBtn);
  }

  const isMuted = getMeetMuteState();
  if (force || lastKnownMuteState !== isMuted) {
    lastKnownMuteState = isMuted;
    chrome.runtime.sendMessage({ type: 'MEET_MUTE_TOGGLED', isMuted }).catch(() => {});
    setBadgeTitle(isMuted ? 'Meet Mic: Muted' : 'Meet Mic: Open / Recording voice');
    console.log(`[MeetContentScript] Detected Google Meet mute state change: isMuted=${isMuted} (forced=${force})`);
  }
}
