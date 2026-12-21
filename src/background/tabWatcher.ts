// src/background/tabWatcher.ts
// Tracks tab close/navigation/reload events to auto-stop or pause-and-wait for rejoin.

import { SUPPORTED_MEETING_URL_PATTERNS, extractMeetingIdFromUrl, isSupportedMeetingUrl, isWebexUrl } from '../db';
import { getSettings } from '../settings';
import { bgState, bglog } from './state';
import { hasOffscreenContext, hydrateStateIfNeeded } from './offscreenClient';
import { clearRejoinWaitState, enterRejoinWaitState, stopAndSaveRecording } from './rejoinManager';

export async function checkRecordingTabMatch(
  tabId: number,
  currentUrl?: string
): Promise<{ isMatch: boolean; isRecording: boolean }> {
  if (!bgState.lastKnownRecording || bgState.activeRecordingTabId === null) {
    await hydrateStateIfNeeded();
  }
  const isRecording = bgState.lastKnownRecording || (await hasOffscreenContext());
  if (!isRecording) {
    return { isMatch: false, isRecording: false };
  }
  if (typeof bgState.activeRecordingTabId === 'number') {
    return { isMatch: tabId === bgState.activeRecordingTabId, isRecording: true };
  }
  if (currentUrl) {
    const meetId = extractMeetingIdFromUrl(currentUrl);
    if (
      meetId &&
      (!bgState.activeRecordingMeetingId ||
        bgState.activeRecordingMeetingId === 'google-meet' ||
        meetId === bgState.activeRecordingMeetingId)
    ) {
      bgState.activeRecordingTabId = tabId;
      return { isMatch: true, isRecording: true };
    }
    return { isMatch: false, isRecording: true };
  }
  try {
    const meetTabs = await chrome.tabs.query({ url: SUPPORTED_MEETING_URL_PATTERNS });
    if (meetTabs.length === 0) {
      return { isMatch: true, isRecording: true };
    }
  } catch {}
  return { isMatch: false, isRecording: true };
}

export function registerTabWatchers(): void {
  chrome.tabs.onRemoved.addListener(async (tabId) => {
    bgState.closingTabIds.add(tabId);
    setTimeout(() => bgState.closingTabIds.delete(tabId), 10000);

    const match = await checkRecordingTabMatch(tabId);
    if (match.isMatch && match.isRecording) {
      const settings = await getSettings();
      if (!settings.autoStopOnExit) {
        await clearRejoinWaitState(false);
        bglog(`Recorded tab ${tabId} was closed, but autoStopOnExit is disabled in settings.`);
        return;
      }
      bglog(`Recorded tab ${tabId} was closed. Auto-stopping and saving recording...`);
      await stopAndSaveRecording();
    }
  });

  chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
    const match = await checkRecordingTabMatch(tabId, changeInfo.url || tab?.url);
    if (!match.isMatch || !match.isRecording) return;

    if (changeInfo.url) {
      const isSupportedDomain = isSupportedMeetingUrl(changeInfo.url);
      let hostname = '';
      let pathname = '';
      try {
        const parsed = new URL(changeInfo.url);
        hostname = parsed.hostname.toLowerCase();
        pathname = parsed.pathname.replace(/^\/+|\/+$/g, '');
      } catch {}
      const isMeetDomain = hostname === 'meet.google.com';
      const isWebexDomain = isWebexUrl(changeInfo.url);
      const newMeetingId = extractMeetingIdFromUrl(changeInfo.url);

      const leftToHomePage =
        (isMeetDomain && (pathname === '' || pathname === 'landing' || pathname === 'new')) ||
        (isWebexDomain && (pathname === '' || pathname === 'join' || pathname === 'webappng'));
      const switchedDifferentMeeting =
        (isMeetDomain || isWebexDomain) &&
        !!newMeetingId &&
        !!bgState.activeRecordingMeetingId &&
        bgState.activeRecordingMeetingId !== 'google-meet' &&
        bgState.activeRecordingMeetingId !== 'cisco-webex' &&
        newMeetingId !== bgState.activeRecordingMeetingId;

      if (!isSupportedDomain || leftToHomePage || switchedDifferentMeeting) {
        const settings = await getSettings();
        if (!settings.autoStopOnExit && isSupportedDomain) {
          bglog(`Recorded tab ${tabId} navigated to ${changeInfo.url}, but autoStopOnExit is disabled.`);
          return;
        }
        bglog(`Recorded tab ${tabId} navigated away from meeting (${changeInfo.url}). Auto-stopping...`);
        await stopAndSaveRecording();
        return;
      }
    }

    if (changeInfo.status === 'loading') {
      const currentUrl = changeInfo.url || tab?.url;
      const currentMeetingId = extractMeetingIdFromUrl(currentUrl);
      if (
        currentMeetingId &&
        (!bgState.activeRecordingMeetingId ||
          bgState.activeRecordingMeetingId === 'google-meet' ||
          currentMeetingId === bgState.activeRecordingMeetingId)
      ) {
        if (!bgState.isWaitingForRejoin) {
          await enterRejoinWaitState('tab_loading', 120000);
        }
      }
    }
  });
}
