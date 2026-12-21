// src/popup/healthCheck.ts
// Pre-flight storage, microphone, meeting tab, and captions diagnostics chips.

import { isSupportedMeetingUrl, isWebexUrl } from '../db';
import { sendTabMessageWithTimeout } from '../messaging';
import { lowDiskBanner, lowDiskMb, openMicSetupTab } from './ui';

const hcMeet = document.getElementById('hc-meet') as HTMLDivElement | null;
const hcMeetVal = document.getElementById('hc-meet-val') as HTMLSpanElement | null;
const hcMic = document.getElementById('hc-mic') as HTMLDivElement | null;
const hcMicVal = document.getElementById('hc-mic-val') as HTMLSpanElement | null;
const hcCaptions = document.getElementById('hc-captions') as HTMLDivElement | null;
const hcCaptionsVal = document.getElementById('hc-captions-val') as HTMLSpanElement | null;
const hcStorage = document.getElementById('hc-storage') as HTMLDivElement | null;
const hcStorageVal = document.getElementById('hc-storage-val') as HTMLSpanElement | null;

function setChip(
  chip: HTMLDivElement | null,
  valEl: HTMLSpanElement | null,
  text: string,
  state: 'ok' | 'warn' | 'idle'
): void {
  if (valEl) valEl.textContent = text;
  if (chip) {
    chip.classList.remove('ok', 'warn');
    if (state !== 'idle') chip.classList.add(state);
  }
}

export async function runHealthCheck(): Promise<void> {
  // 1. Storage quota check
  try {
    if (navigator.storage?.estimate) {
      const est = await navigator.storage.estimate();
      if (typeof est.quota === 'number' && typeof est.usage === 'number') {
        const freeBytes = Math.max(0, est.quota - est.usage);
        const freeMB = Math.round(freeBytes / (1024 * 1024));
        const freeLabel = freeMB >= 1024 ? `${(freeMB / 1024).toFixed(1)} GB` : `${freeMB} MB`;
        const isLow = freeBytes < 500 * 1024 * 1024;
        setChip(hcStorage, hcStorageVal, freeLabel, isLow ? 'warn' : 'ok');
        if (isLow && lowDiskBanner && lowDiskMb) {
          lowDiskMb.textContent = String(freeMB);
          lowDiskBanner.style.display = 'block';
        }
      } else {
        setChip(hcStorage, hcStorageVal, 'OK', 'ok');
      }
    }
  } catch {
    setChip(hcStorage, hcStorageVal, 'Unknown', 'idle');
  }

  // 2. Mic permission check
  try {
    let micGranted = false;
    if ('permissions' in navigator) {
      // @ts-ignore
      const p = await (navigator as any).permissions.query({ name: 'microphone' });
      micGranted = p.state === 'granted';
    }
    if (!micGranted) {
      const stored = await chrome.storage.local.get('micPermissionGranted');
      micGranted = !!stored?.micPermissionGranted;
    }
    setChip(hcMic, hcMicVal, micGranted ? 'Ready' : 'Prompt', micGranted ? 'ok' : 'warn');
    if (hcMic) {
      hcMic.style.cursor = micGranted ? 'default' : 'pointer';
      hcMic.title = micGranted ? 'Microphone permission granted' : 'Click to grant microphone permission';
      hcMic.onclick = micGranted
        ? null
        : () => {
            void openMicSetupTab();
          };
    }
  } catch {
    setChip(hcMic, hcMicVal, 'Unknown', 'idle');
  }

  // 3. Meeting tab & Captions check
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTab?.id && isSupportedMeetingUrl(activeTab.url)) {
      const platformLabel = isWebexUrl(activeTab.url) ? 'Webex Tab' : 'Meet Tab';
      const diag = await sendTabMessageWithTimeout<any>(activeTab.id!, { type: 'GET_DIAGNOSTICS' }, 800);
      if (diag?.ok) {
        setChip(hcMeet, hcMeetVal, diag.inCall ? 'In Call' : 'Lobby', diag.inCall ? 'ok' : 'warn');
        setChip(hcCaptions, hcCaptionsVal, diag.captionsEnabled ? 'On' : 'Off', diag.captionsEnabled ? 'ok' : 'warn');
      } else {
        setChip(hcMeet, hcMeetVal, platformLabel, 'ok');
        setChip(hcCaptions, hcCaptionsVal, 'Unknown', 'idle');
      }
    } else {
      setChip(hcMeet, hcMeetVal, 'No Call', 'warn');
      setChip(hcCaptions, hcCaptionsVal, '--', 'idle');
    }
  } catch {
    setChip(hcMeet, hcMeetVal, 'Unknown', 'idle');
    setChip(hcCaptions, hcCaptionsVal, '--', 'idle');
  }
}
