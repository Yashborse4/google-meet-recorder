// src/background.ts
// Manifest V3 Service Worker entrypoint:
// Coordinates offscreen port keep-alive, message routing, Alt+R command, alarms, and tab watchers.

import { getSettings } from './settings';
import { SUPPORTED_MEETING_URL_PATTERNS, extractMeetingIdFromUrl, isSupportedMeetingUrl } from './db';
import { WEBHOOK_RETRY_ALARM_NAME, processWebhookRetryQueue } from './webhook';
import { sendTabMessageWithTimeout } from './messaging';
import { REJOIN_ALARM_NAME, bgState, bglog, broadcastState, resetRecordingFields, wait } from './background/state';
import {
  ensureOffscreen,
  hasOffscreenContext,
  hydrateStateIfNeeded,
  postToOffscreen,
} from './background/offscreenClient';
import { handleDownloadChanged, handleOffscreenSave, reconcilePendingDownloads } from './background/saveHandler';
import { clearRejoinWaitState, enterRejoinWaitState, stopAndSaveRecording } from './background/rejoinManager';
import { checkRecordingTabMatch, registerTabWatchers } from './background/tabWatcher';

// Top-level persistent download state listener (survives MV3 service worker suspension)
chrome.downloads?.onChanged?.addListener((delta) => {
  void handleDownloadChanged(delta);
});

// Reconcile any pending downloads from before browser restart / SW crash
chrome.runtime?.onStartup?.addListener(() => {
  void reconcilePendingDownloads();
});

// Service Worker Port Keep-Alive
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'offscreen') return;
  bglog('Offscreen connected via port');
  bgState.offscreenPort = port;
  bgState.offscreenReady = false;

  port.onMessage.addListener((msg: any) => {
    if (msg?.type === 'OFFSCREEN_READY') {
      bgState.offscreenReady = true;
      bglog('Offscreen is READY (Port)');
    }

    if (msg?.type === 'RECORDING_STATE') {
      void (async () => {
        if (!msg.recording) {
          resetRecordingFields();
          bgState.isWaitingForRejoin = false;
          bgState.autoPausedForRejoin = false;
          bgState.rejoinDeadline = 0;
          void chrome.alarms?.clear?.(REJOIN_ALARM_NAME).catch(() => {});
          broadcastState(false, { ...msg, waitingForRejoin: false });
          return;
        }

        if (bgState.activeRecordingTabId === null) {
          await hydrateStateIfNeeded();
        }

        bgState.lastKnownRecording = true;
        if (typeof msg.paused === 'boolean') bgState.lastKnownPaused = msg.paused;
        if (msg.sessionId) bgState.activeRecordingSessionId = msg.sessionId;
        if (typeof msg.tabId === 'number') bgState.activeRecordingTabId = msg.tabId;
        if (msg.meetingId) bgState.activeRecordingMeetingId = msg.meetingId;
        if (msg.startedAt) bgState.activeRecordingStartTime = msg.startedAt;
        if (msg.realStartTime) bgState.activeRecordingRealStartTime = msg.realStartTime;
        if (typeof msg.chunkCount === 'number') bgState.activeChunkCount = msg.chunkCount;
        if (typeof msg.totalBytes === 'number') bgState.activeTotalBytes = msg.totalBytes;

        broadcastState(true, {
          ...msg,
          tabId: bgState.activeRecordingTabId,
          meetingId: bgState.activeRecordingMeetingId,
          chunkCount: bgState.activeChunkCount,
          totalBytes: bgState.activeTotalBytes,
          waitingForRejoin: bgState.isWaitingForRejoin,
        });
      })();
    }

    if (msg?.type === 'OFFSCREEN_KEEPALIVE') {
      void (async () => {
        if (!bgState.isWaitingForRejoin || bgState.activeRecordingTabId === null) {
          await hydrateStateIfNeeded();
        }
        bgState.lastKnownRecording = !!msg.recording;
        if (typeof msg.paused === 'boolean') bgState.lastKnownPaused = msg.paused;
        if (msg.sessionId) bgState.activeRecordingSessionId = msg.sessionId;
        if (typeof msg.tabId === 'number') bgState.activeRecordingTabId = msg.tabId;
        if (msg.meetingId) bgState.activeRecordingMeetingId = msg.meetingId;
        if (msg.startedAt) bgState.activeRecordingStartTime = msg.startedAt;
        if (msg.realStartTime) bgState.activeRecordingRealStartTime = msg.realStartTime;
        if (typeof msg.chunkCount === 'number') bgState.activeChunkCount = msg.chunkCount;
        if (typeof msg.totalBytes === 'number') bgState.activeTotalBytes = msg.totalBytes;
        if (
          bgState.isWaitingForRejoin &&
          bgState.rejoinDeadline > 0 &&
          Date.now() >= bgState.rejoinDeadline &&
          !bgState.stoppingRecordingPromise
        ) {
          const settings = await getSettings();
          if (settings.autoStopOnExit) {
            bglog('Rejoin deadline elapsed during keepalive; finalizing recording...');
            await stopAndSaveRecording();
          }
        }
      })();
      return;
    }

    if (msg?.type === 'OFFSCREEN_SAVE') {
      void handleOffscreenSave(msg);
    }

    if (msg?.type === 'LOW_DISK_WARNING' || msg?.type === 'RECORDING_ERROR' || msg?.type === 'RECORDING_WARNING') {
      const targetTab = typeof msg.tabId === 'number' ? msg.tabId : bgState.activeRecordingTabId;
      if (typeof targetTab === 'number') {
        chrome.tabs.sendMessage(targetTab, msg).catch(() => {});
      }
      chrome.runtime.sendMessage(msg).catch(() => {});
    }
  });

  port.onDisconnect.addListener(() => {
    bglog('Offscreen disconnected');
    if (bgState.offscreenPort === port) {
      bgState.offscreenPort = null;
      bgState.offscreenReady = false;
    }
    if (bgState.lastKnownRecording && !bgState.stoppingRecordingPromise) {
      const crashedSessionId = bgState.activeRecordingSessionId;
      const crashedTabId = bgState.activeRecordingTabId;
      setTimeout(() => {
        void (async () => {
          if (!bgState.lastKnownRecording || bgState.stoppingRecordingPromise) return;
          const stillAlive = await hasOffscreenContext();
          if (!stillAlive) {
            bglog('Offscreen context disappeared unexpectedly while recording!');
            try {
              chrome.action.setBadgeText({ text: '!' });
              chrome.action.setBadgeBackgroundColor({ color: '#EA4335' });
            } catch {}
            const notice = {
              sessionId: crashedSessionId,
              tabId: crashedTabId,
              timestamp: Date.now(),
              message: 'Recorder stopped unexpectedly. Your captured chunks are safe in recovery.',
            };
            chrome.storage.local.set({ offscreen_crash_notice: notice }).catch(() => {});
            const errMsg = {
              type: 'RECORDING_ERROR',
              code: 'OFFSCREEN_DISCONNECTED',
              sessionId: crashedSessionId,
              error: notice.message,
            };
            chrome.runtime.sendMessage(errMsg).catch(() => {});
            if (typeof crashedTabId === 'number') {
              chrome.tabs.sendMessage(crashedTabId, errMsg).catch(() => {});
            }
          }
        })();
      }, 500);
    }
  });
});

async function getStreamIdForTab(
  tabId: number,
  preferDesktop: boolean = false
): Promise<{ streamId: string; source: 'tab' | 'desktop' }> {
  if (!preferDesktop) {
    try {
      const directId = await new Promise<string>((resolve, reject) => {
        chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, (id?: string) => {
          const err = chrome.runtime.lastError;
          if (err || !id) {
            return reject(err ? new Error(err.message) : new Error('Empty streamId'));
          }
          resolve(id);
        });
      });
      return { streamId: directId, source: 'tab' };
    } catch (err: any) {
      bglog('tabCapture.getMediaStreamId failed; falling back to desktopCapture:', err?.message || err);
    }
  }

  const tab = await chrome.tabs.get(tabId);
  return new Promise<{ streamId: string; source: 'tab' | 'desktop' }>((resolve, reject) => {
    try {
      chrome.desktopCapture.chooseDesktopMedia(['tab', 'audio'], tab, (streamId?: string) => {
        const err = chrome.runtime.lastError;
        if (err) return reject(new Error(err.message));
        if (!streamId) return reject(new Error('Tab sharing was cancelled'));
        resolve({ streamId, source: 'desktop' });
      });
    } catch (e) {
      reject(e as any);
    }
  });
}

async function handleStartRecording(msg: any, sender: chrome.runtime.MessageSender, sendResponse: (res: any) => void) {
  if (bgState.isStartingRecording) {
    sendResponse({ ok: false, error: 'Recording start already in progress' });
    return;
  }
  bgState.isStartingRecording = true;
  try {
    const targetTabId = typeof msg.tabId === 'number' ? msg.tabId : sender.tab?.id;
    if (typeof targetTabId !== 'number') {
      sendResponse({ ok: false, error: 'Target tabId not provided' });
      return;
    }

    await hydrateStateIfNeeded();

    if (bgState.lastKnownRecording || bgState.activeRecordingTabId !== null) {
      bglog('START_RECORDING rejected: already recording tabId', bgState.activeRecordingTabId);
      sendResponse({
        ok: false,
        error: 'Already recording',
        alreadyRecording: true,
        recording: bgState.lastKnownRecording,
        paused: bgState.lastKnownPaused,
        waitingForRejoin: bgState.isWaitingForRejoin,
        tabId: bgState.activeRecordingTabId,
        startedAt: bgState.activeRecordingStartTime,
        realStartTime: bgState.activeRecordingRealStartTime,
      });
      return;
    }

    bglog('START_RECORDING requested for tabId', targetTabId);
    try {
      await ensureOffscreen();
    } catch (e: any) {
      sendResponse({ ok: false, error: `Offscreen document setup failed: ${e?.message || e}` });
      return;
    }

    try {
      let streamId = msg.streamId as string | undefined;
      let source = (msg.source as 'tab' | 'desktop') || 'tab';

      if (!streamId) {
        const isFromInPage = typeof sender.tab?.id === 'number';
        const captureInfo = await getStreamIdForTab(targetTabId, isFromInPage || !!msg.preferDesktop);
        streamId = captureInfo.streamId;
        source = captureInfo.source;
      }

      chrome.tabs.sendMessage(targetTabId, { type: 'RESET_TRANSCRIPT' }).catch(() => {});

      let meetingId = 'google-meet';
      try {
        const tab = await chrome.tabs.get(targetTabId);
        if (tab.url) {
          meetingId = extractMeetingIdFromUrl(tab.url) || 'google-meet';
        }
      } catch {}

      let initialMuted = false;
      const muteCheck = await sendTabMessageWithTimeout<{ isMuted?: boolean }>(
        targetTabId,
        { type: 'QUERY_MUTE_STATE' },
        250
      );
      if (typeof muteCheck?.isMuted === 'boolean') initialMuted = muteCheck.isMuted;

      const settings = await getSettings();
      const r = await postToOffscreen({
        type: 'OFFSCREEN_START',
        tabId: targetTabId,
        streamId,
        source,
        meetingId,
        initialMuted,
        settings,
      });
      if (r?.ok) {
        bgState.activeRecordingTabId = targetTabId;
        bgState.activeRecordingSessionId = r.sessionId;
        bgState.activeRecordingMeetingId = meetingId;
        bgState.activeRecordingStartTime =
          typeof r.startedAt === 'number' && r.startedAt > 0 ? r.startedAt : Date.now();
        bgState.activeRecordingRealStartTime =
          typeof r.realStartTime === 'number' && r.realStartTime > 0
            ? r.realStartTime
            : bgState.activeRecordingStartTime;
        bgState.isWaitingForRejoin = false;
        bgState.autoPausedForRejoin = false;

        try {
          (chrome.storage as any)?.session?.set?.({
            tabId: targetTabId,
            meetingId,
            waitingForRejoin: false,
            autoPausedForRejoin: false,
          });
        } catch {}

        broadcastState(true);

        chrome.tabs.sendMessage(targetTabId, { type: 'QUERY_MUTE_STATE' }, (res) => {
          if (chrome.runtime.lastError) return;
          if (res && typeof res.isMuted === 'boolean') {
            try {
              bgState.offscreenPort?.postMessage({ type: 'MEET_MUTE_TOGGLED', isMuted: res.isMuted });
              bglog(`Queried Meet mute state on start: isMuted=${res.isMuted}`);
            } catch {}
          }
        });

        sendResponse({
          ok: true,
          startedAt: bgState.activeRecordingStartTime,
          realStartTime: bgState.activeRecordingRealStartTime,
        });
      } else {
        sendResponse({ ok: false, error: r?.error || 'Failed to start in offscreen' });
      }
    } catch (e: any) {
      bglog('START_RECORDING failed:', e);
      sendResponse({ ok: false, error: `START_RECORDING failed: ${e?.message || e}` });
    }
  } catch (err: any) {
    console.error('[background] Error handling START_RECORDING', err);
    sendResponse({ ok: false, error: String(err) });
  } finally {
    bgState.isStartingRecording = false;
  }
}

async function handleStopRecording(msg: any, sendResponse: (res: any) => void) {
  try {
    bglog('STOP_RECORDING / FINALIZE requested:', msg.type);
    await hydrateStateIfNeeded();

    if (msg.type === 'FINALIZE_RECORDING') {
      const settings = await getSettings();
      if (!settings.autoStopOnExit) {
        bglog('FINALIZE_RECORDING ignored as autoStopOnExit is false in settings');
        sendResponse({ ok: true });
        return;
      }
    }

    let attendanceData: any[] = [];
    if (typeof bgState.activeRecordingTabId === 'number') {
      const recTabId = bgState.activeRecordingTabId;
      try {
        await chrome.tabs.sendMessage(recTabId, { type: 'FLUSH_CAPTIONS' });
      } catch {}
      const attResp = await sendTabMessageWithTimeout<{ attendance?: any[] }>(
        recTabId,
        { type: 'GET_ATTENDANCE' },
        300
      );
      if (attResp?.attendance && Array.isArray(attResp.attendance)) {
        attendanceData = attResp.attendance;
      }
      await wait(100);
    }

    await stopAndSaveRecording(attendanceData);
    sendResponse({ ok: true });
  } catch (e: any) {
    console.error('[background] Error handling STOP_RECORDING', e);
    sendResponse({ ok: false, error: `Stop failed: ${e?.message || e}` });
  }
}

// Keyboard shortcut (Alt+R)
chrome.commands?.onCommand.addListener(async (command) => {
  if (command !== 'toggle-recording') return;
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id || !isSupportedMeetingUrl(tab.url)) return;
  await hydrateStateIfNeeded();
  if (bgState.lastKnownRecording) {
    await handleStopRecording({ type: 'STOP_RECORDING' }, () => {});
  } else {
    await handleStartRecording({ type: 'START_RECORDING', tabId: tab.id }, {}, () => {});
  }
});

// Runtime message router
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'OFFSCREEN_SAVE') {
    handleOffscreenSave(msg)
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }

  if (msg?.type === 'GET_RECORDING_STATUS') {
    (async () => {
      let currentAttendance: any[] = [];
      await hydrateStateIfNeeded();

      try {
        if (bgState.offscreenPort) {
          const st = await Promise.race([
            postToOffscreen({ type: 'OFFSCREEN_STATUS' }),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
          ]);
          if (st) {
            bgState.lastKnownRecording = !!st.recording;
            bgState.lastKnownPaused = !!st.paused;
            if (st.sessionId) bgState.activeRecordingSessionId = st.sessionId;
            if (typeof st.tabId === 'number') bgState.activeRecordingTabId = st.tabId;
            if (st.meetingId) bgState.activeRecordingMeetingId = st.meetingId;
            if (st.startedAt) bgState.activeRecordingStartTime = st.startedAt;
            if (st.realStartTime) bgState.activeRecordingRealStartTime = st.realStartTime;
            if (typeof st.chunkCount === 'number') bgState.activeChunkCount = st.chunkCount;
            if (typeof st.totalBytes === 'number') bgState.activeTotalBytes = st.totalBytes;
            if (Array.isArray(st.attendance)) currentAttendance = st.attendance;
          }
        }
      } catch (e) {
        bglog('Error in GET_RECORDING_STATUS offscreen query:', e);
      }

      sendResponse({
        recording: bgState.lastKnownRecording,
        paused: bgState.lastKnownPaused,
        waitingForRejoin: bgState.isWaitingForRejoin,
        tabId: bgState.activeRecordingTabId,
        sessionId: bgState.activeRecordingSessionId,
        meetingId: bgState.activeRecordingMeetingId,
        startedAt: bgState.activeRecordingStartTime,
        realStartTime: bgState.activeRecordingRealStartTime,
        chunkCount: bgState.activeChunkCount,
        totalBytes: bgState.activeTotalBytes,
        attendance: currentAttendance,
      });
    })();
    return true;
  }

  if (msg?.type === 'MEET_MUTE_TOGGLED' || msg?.type === 'MIC_SETTING_TOGGLED' || msg?.type === 'CAPTION_RECORD') {
    if (bgState.offscreenPort) {
      bgState.offscreenPort.postMessage(msg);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'SYNC_ATTENDANCE') {
    if (bgState.offscreenPort && Array.isArray(msg.attendance) && msg.attendance.length > 0) {
      try {
        bgState.offscreenPort.postMessage({ type: 'OFFSCREEN_SYNC_ATTENDANCE', attendance: msg.attendance });
      } catch {}
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'PAGE_UNLOADING') {
    if (bgState.offscreenPort && Array.isArray(msg.attendance) && msg.attendance.length > 0) {
      try {
        bgState.offscreenPort.postMessage({ type: 'OFFSCREEN_SYNC_ATTENDANCE', attendance: msg.attendance });
      } catch {}
    }
    void (async () => {
      await hydrateStateIfNeeded();
      if (bgState.offscreenPort && Array.isArray(msg.attendance) && msg.attendance.length > 0) {
        try {
          bgState.offscreenPort.postMessage({ type: 'OFFSCREEN_SYNC_ATTENDANCE', attendance: msg.attendance });
        } catch {}
      }
      const unloadingTabId = sender.tab?.id ?? bgState.activeRecordingTabId;
      if (typeof unloadingTabId === 'number' && bgState.closingTabIds.has(unloadingTabId)) return;

      if (bgState.lastKnownRecording && (!unloadingTabId || unloadingTabId === bgState.activeRecordingTabId)) {
        if (msg.meetingId && typeof msg.meetingId === 'string') {
          bgState.activeRecordingMeetingId = msg.meetingId;
        }
        await enterRejoinWaitState('page_refresh', 120000);
      }

      await wait(150);
      if (typeof unloadingTabId === 'number') {
        if (bgState.closingTabIds.has(unloadingTabId)) return;
        try {
          await chrome.tabs.get(unloadingTabId);
        } catch {
          const match = await checkRecordingTabMatch(unloadingTabId);
          if (match.isMatch && match.isRecording) {
            // Tab no longer exists: always stop and save regardless of autoStopOnExit
            // (consistent with tabWatcher.ts).
            await stopAndSaveRecording(msg.attendance);
          }
        }
      }
    })();
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'MEETING_LEFT_WAITING_REJOIN') {
    if (bgState.offscreenPort && Array.isArray(msg.attendance) && msg.attendance.length > 0) {
      try {
        bgState.offscreenPort.postMessage({ type: 'OFFSCREEN_SYNC_ATTENDANCE', attendance: msg.attendance });
      } catch {}
    }
    void (async () => {
      await hydrateStateIfNeeded();
      if (bgState.lastKnownRecording && (!sender.tab?.id || sender.tab.id === bgState.activeRecordingTabId)) {
        if (msg.meetingId && typeof msg.meetingId === 'string') {
          bgState.activeRecordingMeetingId = msg.meetingId;
        }
        await enterRejoinWaitState('left_meeting_screen', 90000);
      }
    })();
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'MEETING_REJOINED') {
    void (async () => {
      await hydrateStateIfNeeded();
      if (bgState.lastKnownRecording && (!sender.tab?.id || sender.tab.id === bgState.activeRecordingTabId)) {
        if (msg.meetingId && typeof msg.meetingId === 'string') {
          bgState.activeRecordingMeetingId = msg.meetingId;
        }
        await clearRejoinWaitState(true);
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg?.type === 'CHECK_MIC_PERMISSION') {
    chrome.storage.local.get('micPermissionGranted', (res) => {
      sendResponse({ granted: !!res?.micPermissionGranted });
    });
    return true;
  }

  if (msg?.type === 'REQUEST_MIC_PERMISSION') {
    const setupUrl = chrome.runtime.getURL('micsetup.html');
    try {
      chrome.windows.create({ url: setupUrl, type: 'popup', width: 440, height: 380, focused: true });
    } catch {
      chrome.tabs.create({ url: setupUrl });
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'MIC_PERMISSION_GRANTED') {
    chrome.storage.local.set({ micPermissionGranted: true }).catch(() => {});
    chrome.tabs.query({ url: SUPPORTED_MEETING_URL_PATTERNS }, (tabs) => {
      tabs.forEach((t) => {
        if (typeof t.id === 'number') {
          chrome.tabs.sendMessage(t.id, { type: 'MIC_PERMISSION_GRANTED' }).catch(() => {});
        }
      });
    });
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'START_RECORDING') {
    handleStartRecording(msg, sender, sendResponse);
    return true;
  }

  if (msg?.type === 'STOP_RECORDING' || msg?.type === 'FINALIZE_RECORDING') {
    handleStopRecording(msg, sendResponse);
    return true;
  }

  if (msg?.type === 'PAUSE_RECORDING') {
    void (async () => {
      await hydrateStateIfNeeded();
      bgState.autoPausedForRejoin = false;
      if (bgState.offscreenPort && bgState.lastKnownRecording) {
        try {
          await postToOffscreen({ type: 'OFFSCREEN_PAUSE' });
          sendResponse({ ok: true });
        } catch (err) {
          sendResponse({ ok: false, error: String(err) });
        }
      } else {
        sendResponse({ ok: false, error: 'Not recording' });
      }
    })();
    return true;
  }

  if (msg?.type === 'RESUME_RECORDING') {
    void (async () => {
      await hydrateStateIfNeeded();
      await clearRejoinWaitState(false);
      if (bgState.offscreenPort && bgState.lastKnownRecording) {
        try {
          await postToOffscreen({ type: 'OFFSCREEN_RESUME' });
          sendResponse({ ok: true });
        } catch (err) {
          sendResponse({ ok: false, error: String(err) });
        }
      } else {
        sendResponse({ ok: false, error: 'Not recording' });
      }
    })();
    return true;
  }

  if (msg?.type === 'CLEANUP_ORPHANED_STREAM') {
    void (async () => {
      try {
        if (bgState.offscreenPort) {
          await postToOffscreen({ type: 'OFFSCREEN_CLEANUP_STREAMS' });
        }
      } catch {}
      sendResponse({ ok: true });
    })();
    return true;
  }

  return false;
});

registerTabWatchers();

chrome.alarms?.onAlarm?.addListener(async (alarm) => {
  if (alarm.name === WEBHOOK_RETRY_ALARM_NAME) {
    await processWebhookRetryQueue();
    return;
  }
  if (alarm.name !== REJOIN_ALARM_NAME) return;
  await hydrateStateIfNeeded();
  if (bgState.isWaitingForRejoin && bgState.lastKnownRecording && !bgState.stoppingRecordingPromise) {
    const settings = await getSettings();
    if (!settings.autoStopOnExit) {
      bglog('Rejoin alarm fired, but autoStopOnExit is disabled. Staying paused.');
      return;
    }
    bglog('Rejoin grace alarm fired without rejoin. Auto-finalizing recording...');
    await stopAndSaveRecording();
  }
});
