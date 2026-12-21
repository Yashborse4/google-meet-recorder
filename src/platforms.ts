// src/platforms.ts
// Extensible Meeting Platform Adapter interface so adding Microsoft Teams or Zoom Web
// only requires registering a new adapter instead of scattering URL/DOM conditionals.

import { extractMeetingIdFromUrl, isWebexUrl } from './db';
import {
  ALL_CAPTION_REGION_LABELS,
  ALL_LEAVE_CALL_LABELS,
  ALL_LEFT_MEETING_PHRASES_LOWER,
  ALL_PERMANENT_EXIT_PHRASES_LOWER,
  ALL_RETURN_HOME_PHRASES_LOWER,
} from './locales';

export interface MeetingPlatformAdapter {
  id: 'google-meet' | 'cisco-webex' | string;
  displayName: string;
  matches(urlStr?: string): boolean;
  extractMeetingId(urlStr?: string): string | null;
  findMicButton(): HTMLElement | null;
  findCaptionRegion(): HTMLElement | null;
  isInCall(): boolean;
  exitPhrases: {
    permanent: string[];
    recoverableLeft: string[];
    returnHome: string[];
  };
}

function defaultFindCaptionRegion(): HTMLElement | null {
  for (const label of ALL_CAPTION_REGION_LABELS) {
    const el = document.querySelector<HTMLElement>(`div[role="region"][aria-label*="${label}" i]`);
    if (el) return el;
  }
  return null;
}

export const googleMeetAdapter: MeetingPlatformAdapter = {
  id: 'google-meet',
  displayName: 'Google Meet',
  matches(urlStr?: string): boolean {
    if (!urlStr) return false;
    try {
      return new URL(urlStr).hostname.toLowerCase() === 'meet.google.com';
    } catch {
      return false;
    }
  },
  extractMeetingId: extractMeetingIdFromUrl,
  findMicButton(): HTMLElement | null {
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
        return b;
      }
    }
    return null;
  },
  findCaptionRegion: defaultFindCaptionRegion,
  isInCall(): boolean {
    const buttons = document.querySelectorAll<HTMLElement>('button, [role="button"]');
    for (const btn of buttons) {
      const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
      const tooltip = (btn.getAttribute('data-tooltip') || '').toLowerCase();
      const label = `${aria} ${tooltip}`;
      if (ALL_LEAVE_CALL_LABELS.some((phrase) => label.includes(phrase))) return true;
      const icons = btn.querySelectorAll('i, span');
      for (const icon of icons) {
        if (icon.childElementCount === 0 && icon.textContent?.trim() === 'call_end') return true;
      }
    }
    return false;
  },
  exitPhrases: {
    permanent: ALL_PERMANENT_EXIT_PHRASES_LOWER,
    recoverableLeft: ALL_LEFT_MEETING_PHRASES_LOWER,
    returnHome: ALL_RETURN_HOME_PHRASES_LOWER,
  },
};

export const ciscoWebexAdapter: MeetingPlatformAdapter = {
  id: 'cisco-webex',
  displayName: 'Cisco Webex',
  matches: isWebexUrl,
  extractMeetingId: extractMeetingIdFromUrl,
  findMicButton(): HTMLElement | null {
    const allButtons = document.querySelectorAll<HTMLElement>('button, div[role="button"]');
    for (const b of allButtons) {
      const aria = (b.getAttribute('aria-label') || '').toLowerCase();
      if (
        (aria.includes('mute my microphone') ||
          aria.includes('unmute my microphone') ||
          aria === 'mute' ||
          aria === 'unmute') &&
        !aria.includes('setting') &&
        !aria.includes('participant')
      ) {
        return b;
      }
    }
    return null;
  },
  findCaptionRegion: defaultFindCaptionRegion,
  isInCall(): boolean {
    if (document.querySelector('[data-test="leave-button"], [data-test="end-meeting-button"]')) {
      return true;
    }
    const buttons = document.querySelectorAll<HTMLElement>('button, [role="button"]');
    for (const btn of buttons) {
      const aria = (btn.getAttribute('aria-label') || '').toLowerCase();
      const tooltip = (btn.getAttribute('data-tooltip') || '').toLowerCase();
      const label = `${aria} ${tooltip}`;
      if (label.includes('leave meeting') || label.includes('end meeting') || label.includes('end call')) {
        return true;
      }
    }
    return googleMeetAdapter.isInCall();
  },
  exitPhrases: {
    permanent: ALL_PERMANENT_EXIT_PHRASES_LOWER,
    recoverableLeft: ALL_LEFT_MEETING_PHRASES_LOWER,
    returnHome: ALL_RETURN_HOME_PHRASES_LOWER,
  },
};

const REGISTERED_ADAPTERS: MeetingPlatformAdapter[] = [googleMeetAdapter, ciscoWebexAdapter];

export function getAllPlatformAdapters(): MeetingPlatformAdapter[] {
  return [...REGISTERED_ADAPTERS];
}

export function getPlatformAdapter(urlStr?: string): MeetingPlatformAdapter | null {
  if (!urlStr) return null;
  for (const adapter of REGISTERED_ADAPTERS) {
    if (adapter.matches(urlStr)) return adapter;
  }
  return null;
}
