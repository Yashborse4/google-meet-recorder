// src/background.ts
// Manifest V3 Service Worker:
// - Keep-Alive connection port with offscreen document
// - Tab capture streamId coordination
// - Dual file downloads (WebM video + WebVTT subtitles)
// - Google Meet state forwarding (Mute Sync, Captions, Disconnect)
// - Auto-finalization when recorded tab closes

import { formatDownloadFilename, getSettings } from './settings';
import {
  SUPPORTED_MEETING_URL_PATTERNS,
  isSupportedMeetingUrl,
  isWebexUrl,
  extractMeetingIdFromUrl,
} from './db';

let offscreenPort: chrome.runtime.Port | null = null;
let offscreenReady = false;
let lastKnownRecording = false;
let lastKnownPaused = false;
let activeRecordingTabId: number | null = null;
let activeRecordingSessionId: string | null = null;
let activeRecordingMeetingId: string | null = null;
let activeRecordingStartTime = 0;
let activeRecordingRealStartTime = 0;
let isWaitingForRejoin = false;
let autoPausedForRejoin = false;
let rejoinDeadline = 0;
let enteringRejoinWait = false;
let rejoinGraceTimer: ReturnType<typeof setTimeout> | null = null;
let keepAwakeTabId: number | null = null;
const closingTabIds = new Set<number>();
const savedSessionIds = new Set<string>();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
function bglog(...a: any[]) {
  console.log('[background]', ...a);
}

function extractMeetingId(urlStr?: string): string | null {
  return extractMeetingIdFromUrl(urlStr);
}

function setBadge(recording: boolean, paused: boolean = false) {
  try {
    let badgeText = '';
    if (recording) {
      badgeText = paused ? 'PAUSE' : 'REC';
    }
    chrome.action.setBadgeText({ text: badgeText });
    chrome.action.setBadgeBackgroundColor({ color: paused ? '#F59E0B' : '#EA4335' });
  } catch {}
}

let heartbeatTimer: any = null;

function broadcastState(recording: boolean, extra?: Record<string, any>) {
  lastKnownRecording = recording;
  if (typeof extra?.paused === 'boolean') {
    lastKnownPaused = extra.paused;
  }
  setBadge(recording, lastKnownPaused);

  // Persist authoritative recording state to chrome.storage.session from the service worker
  // (Offscreen documents do not have access to chrome.storage in MV3)
  try {
    const sessionUpdate: Record<string, any> = {
      recording,
      paused: lastKnownPaused,
      waitingForRejoin: isWaitingForRejoin,
      autoPausedForRejoin,
      sessionId: activeRecordingSessionId,
      startedAt: activeRecordingStartTime,
      realStartTime: activeRecordingRealStartTime,
    };
    if (!recording) {
      sessionUpdate.tabId = null;
      sessionUpdate.meetingId = null;
    } else {
      if (typeof activeRecordingTabId === 'number') sessionUpdate.tabId = activeRecordingTabId;
      if (activeRecordingMeetingId) sessionUpdate.meetingId = activeRecordingMeetingId;
    }
    (chrome.storage as any)?.session?.set?.(sessionUpdate);
  } catch {}

  // Power & Sleep prevention: Keep display & system awake, prevent tab discarding
  try {
    if (recording) {
      chrome.power?.requestKeepAwake('display');
      if (typeof activeRecordingTabId === 'number') {
        keepAwakeTabId = activeRecordingTabId;
        chrome.tabs.update(activeRecordingTabId, { autoDiscardable: false }).catch(() => {});
      }
      if (!heartbeatTimer) {
        heartbeatTimer = setInterval(() => {
          if (lastKnownRecording && offscreenPort) {
            try { offscreenPort.postMessage({ type: 'HEARTBEAT' }); } catch {}
          }
        }, 15000);
      }
    } else {
      chrome.power?.releaseKeepAwake();
      const tabToRestore = typeof activeRecordingTabId === 'number' ? activeRecordingTabId : keepAwakeTabId;
      if (typeof tabToRestore === 'number') {
        chrome.tabs.update(tabToRestore, { autoDiscardable: true }).catch(() => {});
      }
      keepAwakeTabId = null;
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
    paused: lastKnownPaused,
    waitingForRejoin: isWaitingForRejoin,
    tabId: activeRecordingTabId,
    sessionId: activeRecordingSessionId,
    meetingId: activeRecordingMeetingId,
    startedAt: activeRecordingStartTime,
    realStartTime: activeRecordingRealStartTime,
    ...extra,
  };

  // Broadcast to popup / extension contexts
  chrome.runtime.sendMessage(payload).catch(() => {});

  // Broadcast to all supported meeting tabs (Google Meet & Cisco Webex) for native UI feedback
  chrome.tabs.query({ url: SUPPORTED_MEETING_URL_PATTERNS }, (tabs) => {
    tabs.forEach((t) => {
      if (typeof t.id === 'number') {
        const tabId = t.id;
        chrome.tabs.sendMessage(tabId, payload).catch(() => {});
      }
    });
  });
}

async function hasOffscreenContext(): Promise<boolean> {
  try {
    const getContexts = (chrome.runtime as any).getContexts as
      | ((q: { contextTypes: ('OFFSCREEN_DOCUMENT' | string)[] }) => Promise<any[]>)
      | undefined;
    if (getContexts) {
      const ctx = await getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] }).catch(() => []);
      return Array.isArray(ctx) && ctx.length > 0;
    }
  } catch {}
  try {
    return !!(await (chrome.offscreen as any).hasDocument?.());
  } catch {
    return false;
  }
}

let ensuringOffscreenPromise: Promise<void> | null = null;

async function ensureOffscreen(): Promise<void> {
  if (offscreenPort && offscreenReady) return;
  if (ensuringOffscreenPromise) return ensuringOffscreenPromise;

  ensuringOffscreenPromise = (async () => {
    const have = await hasOffscreenContext();
    if (!have) {
      bglog('Creating offscreen document…');
      await chrome.offscreen.createDocument({
        url: chrome.runtime.getURL('offscreen.html'),
        reasons: ['BLOBS', 'AUDIO_PLAYBACK', 'USER_MEDIA'] as any[],
        justification: 'Record tab audio+video in offscreen using MediaRecorder and Web Audio API',
      });
    }

    for (let i = 0; i < 30 && !(offscreenPort && offscreenReady); i++) {
      try {
        const res = await chrome.runtime.sendMessage({ type: 'OFFSCREEN_PING' });
        if (res?.ok) {
          bglog('Offscreen responded to PING');
          break;
        }
      } catch {}
      await wait(100);
    }

    if (!(offscreenPort && offscreenReady)) {
      try {
        await chrome.runtime.sendMessage({ type: 'OFFSCREEN_CONNECT' });
      } catch {}
    }

    for (let i = 0; i < 100; i++) {
      if (offscreenPort && offscreenReady) return;
      await wait(100);
    }
    throw new Error('Offscreen document did not become ready in time');
  })();

  try {
    await ensuringOffscreenPromise;
  } finally {
    ensuringOffscreenPromise = null;
  }
}

async function claimSaveKey(saveKey: string): Promise<boolean> {
  if (savedSessionIds.has(saveKey)) {
    return false;
  }
  // Claim synchronously before awaiting storage to prevent concurrent in-memory races
  savedSessionIds.add(saveKey);

  try {
    const stored = await (chrome.storage as any)?.session?.get?.('savedSessionIds');
    const persisted: string[] = Array.isArray(stored?.savedSessionIds) ? stored.savedSessionIds : [];
    if (persisted.includes(saveKey)) {
      return false;
    }
    const updated = [...persisted, saveKey].slice(-50);
    await (chrome.storage as any)?.session?.set?.({ savedSessionIds: updated });
  } catch {}

  return true;
}

async function handleOffscreenSave(msg: any): Promise<void> {
  if (!msg) return;
  const saveKey = msg?.sessionId || msg?.videoFilename;
  if (saveKey && !(await claimSaveKey(saveKey))) {
    bglog('Duplicate OFFSCREEN_SAVE ignored for', saveKey);
    return;
  }

  const settings = await getSettings();
  const sanitize = (name: string) => formatDownloadFilename(name, settings.downloadSubfolder);
  const videoFilename = sanitize(msg.videoFilename || `GoogleMeet-Recording-${Date.now()}.webm`);
  const txtFilename = sanitize(msg.txtFilename || `GoogleMeet-Transcript-${Date.now()}.txt`);
  const vttFilename = sanitize(msg.vttFilename || `GoogleMeet-Transcript-${Date.now()}.vtt`);
  const srtFilename = sanitize(msg.srtFilename || `GoogleMeet-Transcript-${Date.now()}.srt`);
  const mdFilename = sanitize(msg.mdFilename || `GoogleMeet-Notes-${Date.now()}.md`);
  const jsonFilename = sanitize(msg.jsonFilename || `GoogleMeet-Session-${Date.now()}.json`);
  const attendanceFilename = sanitize(msg.attendanceFilename || `GoogleMeet-Attendance-${Date.now()}.csv`);

  bglog('OFFSCREEN_SAVE received: video =', videoFilename, ', transcript =', txtFilename, ', attendance =', attendanceFilename);

  const downloadWithFallback = (
    primaryUrl: string | undefined,
    fallbackUrl: string | undefined,
    filename: string,
    label: string,
    notifyType?: string
  ) => {
    const url = primaryUrl || fallbackUrl;
    if (!url) return;
    chrome.downloads.download({ url, filename, saveAs: false }, (id) => {
      if (chrome.runtime.lastError) {
        bglog(`${label} download error:`, chrome.runtime.lastError.message);
        if (fallbackUrl && url !== fallbackUrl) {
          chrome.downloads.download({ url: fallbackUrl, filename, saveAs: false }, (retryId) => {
            if (chrome.runtime.lastError) {
              bglog(`${label} data URL fallback also failed:`, chrome.runtime.lastError.message);
            } else {
              bglog(`${label} download (fallback) initiated, id=${retryId}`);
              if (notifyType) chrome.runtime.sendMessage({ type: notifyType, filename }).catch(() => {});
            }
          });
        }
      } else {
        bglog(`${label} download initiated, id=${id}`);
        if (notifyType) chrome.runtime.sendMessage({ type: notifyType, filename }).catch(() => {});
      }
    });
  };

  const downloadTranscripts = () => {
    if (settings.saveTxtTranscript) {
      downloadWithFallback(msg.txtBlobUrl, msg.txtDataUrl, txtFilename, 'TXT transcript', 'TRANSCRIPT_SAVED');
    }
    if (settings.saveVttSubtitles) {
      downloadWithFallback(msg.vttBlobUrl, msg.vttDataUrl, vttFilename, 'VTT subtitle');
    }
    if (settings.saveSrtSubtitles) {
      downloadWithFallback(msg.srtBlobUrl, msg.srtDataUrl, srtFilename, 'SRT subtitle');
    }
    if (settings.saveMarkdownNotes) {
      downloadWithFallback(msg.mdBlobUrl, msg.mdDataUrl, mdFilename, 'Markdown notes');
    }
    if (settings.saveJsonExport) {
      downloadWithFallback(msg.jsonBlobUrl, msg.jsonDataUrl, jsonFilename, 'JSON export');
    }
    if (settings.saveAttendance) {
      downloadWithFallback(
        msg.attendanceBlobUrl,
        msg.attendanceDataUrl,
        attendanceFilename,
        'Attendance sheet',
        'ATTENDANCE_SAVED'
      );
    }
  };

  // Optional Webhook Notification
  if (settings.webhookUrl) {
    try {
      const parsed = new URL(settings.webhookUrl.trim());
      if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && parsed.hostname === 'localhost')) {
        void fetch(parsed.toString(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            event: 'meeting_recorded',
            sessionId: msg.sessionId,
            meetingId: msg.meetingId || 'google-meet',
            startedAt: msg.startedAt,
            endedAt: msg.endedAt,
            durationMs: msg.durationMs,
            attendeeCount: msg.attendeeCount ?? 0,
            transcriptPreview: msg.transcriptPreview || '',
          }),
        }).catch((err) => bglog('Webhook POST failed:', err));
      }
    } catch {}
  }

  let activeDownloadId: number | null = null;
  const cleanupSession = (deleteFromDb: boolean) => {
    const revokePayload: Record<string, any> = {
      type: 'REVOKE_BLOB_URL',
      videoBlobUrl: msg.videoBlobUrl,
      txtBlobUrl: msg.txtBlobUrl,
      vttBlobUrl: msg.vttBlobUrl,
      srtBlobUrl: msg.srtBlobUrl,
      mdBlobUrl: msg.mdBlobUrl,
      jsonBlobUrl: msg.jsonBlobUrl,
      attendanceBlobUrl: msg.attendanceBlobUrl,
    };
    if (deleteFromDb && msg.sessionId) {
      revokePayload.sessionId = msg.sessionId;
    }
    try {
      offscreenPort?.postMessage(revokePayload);
    } catch {}
    try {
      chrome.runtime.sendMessage(revokePayload).catch(() => {});
    } catch {}
  };

  let videoDownloadFailed = false;
  if (msg.videoBlobUrl && settings.saveVideo) {
    await new Promise<void>((resolve) => {
      chrome.downloads.download(
        {
          url: msg.videoBlobUrl,
          filename: videoFilename,
          saveAs: false,
        },
        (downloadId) => {
          if (chrome.runtime.lastError) {
            videoDownloadFailed = true;
            bglog('Video download error:', chrome.runtime.lastError.message);
          } else {
            activeDownloadId = downloadId ?? null;
            bglog(`Video download initiated, id=${downloadId}`);
            chrome.runtime.sendMessage({ type: 'RECORDING_SAVED', filename: videoFilename }).catch(() => {});
          }
          downloadTranscripts();
          resolve();
        }
      );
    });
  } else {
    downloadTranscripts();
  }

  // Track completion for safe memory and IndexedDB cleanup
  if (activeDownloadId !== null && chrome.downloads?.onChanged) {
    const targetId = activeDownloadId;
    const downloadListener = (delta: chrome.downloads.DownloadDelta) => {
      if (delta.id === targetId && delta.state) {
        if (delta.state.current === 'complete') {
          chrome.downloads.onChanged.removeListener(downloadListener);
          setTimeout(() => cleanupSession(true), 10000);
        } else if (delta.state.current === 'interrupted') {
          chrome.downloads.onChanged.removeListener(downloadListener);
          // Keep IndexedDB session intact on interrupted download so user can recover it
          setTimeout(() => cleanupSession(false), 10000);
        }
      }
    };
    chrome.downloads.onChanged.addListener(downloadListener);
  } else {
    // If video download failed, revoke blob URLs but preserve IndexedDB session for recovery
    setTimeout(() => cleanupSession(!videoDownloadFailed), 10000);
  }
}

// Service Worker Port Keep-Alive
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'offscreen') return;
  bglog('Offscreen connected via port');
  offscreenPort = port;
  offscreenReady = false;

  port.onMessage.addListener((msg: any) => {
    if (msg?.type === 'OFFSCREEN_READY') {
      offscreenReady = true;
      bglog('Offscreen is READY (Port)');
    }

    if (msg?.type === 'RECORDING_STATE') {
      void (async () => {
        const isRec = !!msg.recording;
        if (!isRec) {
          lastKnownRecording = false;
          lastKnownPaused = false;
          activeRecordingTabId = null;
          activeRecordingSessionId = null;
          activeRecordingMeetingId = null;
          activeRecordingStartTime = 0;
          activeRecordingRealStartTime = 0;
          isWaitingForRejoin = false;
          autoPausedForRejoin = false;
          rejoinDeadline = 0;
          if (rejoinGraceTimer) {
            clearTimeout(rejoinGraceTimer);
            rejoinGraceTimer = null;
          }
          broadcastState(false, { ...msg, waitingForRejoin: false });
          return;
        }

        // If service worker restarted and lost in-memory state, hydrate from session storage first
        // BEFORE calling broadcastState so we never overwrite waitingForRejoin/tabId in storage!
        if (activeRecordingTabId === null) {
          await hydrateStateIfNeeded();
        }

        lastKnownRecording = true;
        if (typeof msg.paused === 'boolean') lastKnownPaused = msg.paused;
        if (msg.sessionId) activeRecordingSessionId = msg.sessionId;
        if (typeof msg.tabId === 'number') activeRecordingTabId = msg.tabId;
        if (msg.meetingId) activeRecordingMeetingId = msg.meetingId;
        if (msg.startedAt) activeRecordingStartTime = msg.startedAt;
        if (msg.realStartTime) activeRecordingRealStartTime = msg.realStartTime;

        broadcastState(true, {
          ...msg,
          tabId: activeRecordingTabId,
          meetingId: activeRecordingMeetingId,
          waitingForRejoin: isWaitingForRejoin,
        });
      })();
    }

    if (msg?.type === 'OFFSCREEN_KEEPALIVE') {
      lastKnownRecording = !!msg.recording;
      if (typeof msg.paused === 'boolean') lastKnownPaused = msg.paused;
      if (msg.sessionId) activeRecordingSessionId = msg.sessionId;
      if (typeof msg.tabId === 'number') activeRecordingTabId = msg.tabId;
      if (msg.meetingId) activeRecordingMeetingId = msg.meetingId;
      if (msg.startedAt) activeRecordingStartTime = msg.startedAt;
      if (msg.realStartTime) activeRecordingRealStartTime = msg.realStartTime;
      if (isWaitingForRejoin && rejoinDeadline > 0 && Date.now() >= rejoinDeadline && !stoppingRecordingPromise) {
        void (async () => {
          const settings = await getSettings();
          if (settings.autoStopOnExit) {
            bglog('Rejoin deadline elapsed during keepalive; finalizing recording...');
            await stopAndSaveRecording();
          }
        })();
      }
      return;
    }

    // Multi-file downloads (Video WebM/MP4 + Plain Text .txt + WebVTT + SRT + Markdown + JSON + Attendance .csv)
    if (msg?.type === 'OFFSCREEN_SAVE') {
      void handleOffscreenSave(msg);
    }

    if (msg?.type === 'LOW_DISK_WARNING') {
      const targetTab = typeof msg.tabId === 'number' ? msg.tabId : activeRecordingTabId;
      if (typeof targetTab === 'number') {
        chrome.tabs.sendMessage(targetTab, msg).catch(() => {});
      }
      chrome.runtime.sendMessage(msg).catch(() => {});
    }
  });

  port.onDisconnect.addListener(() => {
    bglog('Offscreen disconnected');
    if (offscreenPort === port) {
      offscreenPort = null;
      offscreenReady = false;
    }
  });
});

function postToOffscreen(msg: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const port = offscreenPort;
    if (!port) return reject(new Error('Offscreen port not connected'));
    const id = Math.random().toString(36).slice(2);
    msg.__id = id;

    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      try {
        port.onMessage.removeListener(listener);
        port.onDisconnect.removeListener(disconnectListener);
      } catch {}
    };

    const listener = (m: any) => {
      if (m && m.__respFor === id) {
        cleanup();
        resolve(m.payload);
      }
    };

    const disconnectListener = () => {
      cleanup();
      reject(new Error('Offscreen port disconnected'));
    };

    port.onMessage.addListener(listener);
    port.onDisconnect.addListener(disconnectListener);

    try {
      port.postMessage(msg);
    } catch (e) {
      cleanup();
      reject(new Error(`Failed to post to offscreen: ${e}`));
      return;
    }

    // 30s timeout: getUserMedia + AudioContext + MediaRecorder.start() can take
    // a while on first use or slower machines (permission dialogs, cold start)
    timeoutId = setTimeout(() => {
      if (settled) return;
      cleanup();
      reject(new Error('Offscreen response timeout'));
    }, 30000);
  });
}

async function hydrateStateIfNeeded(): Promise<void> {
  if (lastKnownRecording && activeRecordingTabId !== null && offscreenPort) {
    return;
  }
  try {
    const sessionStorage = (chrome.storage as any)?.session;
    if (!sessionStorage?.get) return;
    const stored: any = await new Promise((resolve) => {
      sessionStorage.get(
        ['recording', 'paused', 'sessionId', 'startedAt', 'realStartTime', 'tabId', 'meetingId', 'waitingForRejoin', 'autoPausedForRejoin', 'rejoinDeadline'],
        (r: any) => resolve(r || {})
      );
    });
    if (stored?.recording) {
      lastKnownRecording = true;
      if (typeof stored.paused === 'boolean') lastKnownPaused = stored.paused;
      if (stored.sessionId) activeRecordingSessionId = stored.sessionId;
      if (stored.startedAt) activeRecordingStartTime = stored.startedAt;
      if (stored.realStartTime) activeRecordingRealStartTime = stored.realStartTime;
      if (typeof stored.tabId === 'number') activeRecordingTabId = stored.tabId;
      if (stored.meetingId) activeRecordingMeetingId = stored.meetingId;
      if (typeof stored.waitingForRejoin === 'boolean') isWaitingForRejoin = stored.waitingForRejoin;
      if (typeof stored.autoPausedForRejoin === 'boolean') autoPausedForRejoin = stored.autoPausedForRejoin;
      if (typeof stored.rejoinDeadline === 'number') rejoinDeadline = stored.rejoinDeadline;
    }
  } catch {}

  if (!offscreenPort) {
    try {
      const hasOff = await hasOffscreenContext();
      if (hasOff) {
        await Promise.race([
          ensureOffscreen(),
          new Promise<void>((_, reject) => setTimeout(() => reject(new Error('ensureOffscreen timeout')), 3000)),
        ]);
        if (offscreenPort && (!lastKnownRecording || activeRecordingTabId === null)) {
          const st = await Promise.race([
            postToOffscreen({ type: 'OFFSCREEN_STATUS' }),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
          ]);
          if (st?.recording) {
            lastKnownRecording = true;
            lastKnownPaused = !!st.paused;
            if (st.sessionId) activeRecordingSessionId = st.sessionId;
            if (typeof st.tabId === 'number') activeRecordingTabId = st.tabId;
            if (st.meetingId) activeRecordingMeetingId = st.meetingId;
            if (st.startedAt) activeRecordingStartTime = st.startedAt;
            if (st.realStartTime) activeRecordingRealStartTime = st.realStartTime;
          }
        }
      }
    } catch {}
  }
}

async function getStreamIdForTab(tabId: number, preferDesktop: boolean = false): Promise<{ streamId: string, source: 'tab' | 'desktop' }> {
  // 1. Try direct tabCapture.getMediaStreamId (ONLY valid when initiated via extension gesture like popup or command)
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
      bglog('tabCapture.getMediaStreamId not invoked via extension gesture; falling back to desktopCapture:', err?.message || err);
    }
  }

  // 2. Fallback / in-page button initiator: desktopCapture.chooseDesktopMedia(['tab', 'audio'])
  // Works cleanly when initiated from in-page buttons without activeTab restrictions!
  const tab = await chrome.tabs.get(tabId);
  return new Promise<{ streamId: string, source: 'tab' | 'desktop' }>((resolve, reject) => {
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

// Keyboard shortcut (Alt+R) invokes activeTab directly
chrome.commands?.onCommand.addListener(async (command) => {
  if (command === 'toggle-recording') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !isSupportedMeetingUrl(tab.url)) return;
    const tabId = tab.id;

    await hydrateStateIfNeeded();

    if (lastKnownRecording) {
      await handleStopRecording({ type: 'STOP_RECORDING' }, () => {});
    } else {
      await handleStartRecording({ type: 'START_RECORDING', tabId }, {}, () => {});
    }
  }
});

async function clearRejoinWaitState(resumeIfAutoPaused = false) {
  await hydrateStateIfNeeded();

  if (rejoinGraceTimer) {
    clearTimeout(rejoinGraceTimer);
    rejoinGraceTimer = null;
  }
  const wasWaiting = isWaitingForRejoin;
  const shouldResume = resumeIfAutoPaused && (autoPausedForRejoin || isWaitingForRejoin);
  isWaitingForRejoin = false;
  autoPausedForRejoin = false;
  rejoinDeadline = 0;

  try {
    (chrome.storage as any)?.session?.set?.({
      waitingForRejoin: false,
      autoPausedForRejoin: false,
      rejoinDeadline: 0,
    });
  } catch {}

  if (shouldResume && lastKnownRecording && offscreenPort) {
    bglog('Meeting rejoined! Auto-resuming recording...');
    try {
      await postToOffscreen({ type: 'OFFSCREEN_RESUME' });
      lastKnownPaused = false;
    } catch (e) {
      bglog('Auto-resume on rejoin failed:', e);
    }
  }

  if (wasWaiting || shouldResume) {
    broadcastState(lastKnownRecording, { paused: lastKnownPaused, waitingForRejoin: false });
  }
}

let isStartingRecording = false;
let stoppingRecordingPromise: Promise<void> | null = null;

async function stopAndSaveRecording(attendance?: any[]): Promise<void> {
  if (stoppingRecordingPromise) {
    return stoppingRecordingPromise;
  }
  stoppingRecordingPromise = (async () => {
    await clearRejoinWaitState(false);
    try {
      if (!offscreenPort) {
        await ensureOffscreen();
      }
      if (offscreenPort) {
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
    await stoppingRecordingPromise;
  } finally {
    stoppingRecordingPromise = null;
    lastKnownRecording = false;
    lastKnownPaused = false;
    activeRecordingTabId = null;
    activeRecordingSessionId = null;
    activeRecordingMeetingId = null;
    activeRecordingStartTime = 0;
    activeRecordingRealStartTime = 0;
    broadcastState(false, { waitingForRejoin: false });
  }
}

async function enterRejoinWaitState(reason: string, graceMs = 120000) {
  if (enteringRejoinWait || isWaitingForRejoin) return;
  enteringRejoinWait = true;
  try {
    await hydrateStateIfNeeded();
    if (!lastKnownRecording || isWaitingForRejoin) return;
    if (typeof activeRecordingTabId === 'number') {
      if (closingTabIds.has(activeRecordingTabId)) {
        bglog(`Skipping rejoin wait state because tab ${activeRecordingTabId} is closing`);
        return;
      }
      try {
        await chrome.tabs.get(activeRecordingTabId);
      } catch {
        bglog(`Skipping rejoin wait state because tab ${activeRecordingTabId} no longer exists`);
        return;
      }
    }

    bglog(`Entering rejoin wait state (reason=${reason}, graceMs=${graceMs}ms)`);
    isWaitingForRejoin = true;
    rejoinDeadline = Date.now() + graceMs;

    // Auto-pause recording while refreshing / waiting to rejoin so dead lobby time isn't recorded
    if (!lastKnownPaused && offscreenPort) {
      autoPausedForRejoin = true;
      try {
        await postToOffscreen({ type: 'OFFSCREEN_PAUSE' });
        lastKnownPaused = true;
      } catch (e) {
        bglog('Auto-pause for rejoin failed:', e);
      }
    }

    // Re-verify tab did not close while awaiting OFFSCREEN_PAUSE
    if (typeof activeRecordingTabId === 'number' && closingTabIds.has(activeRecordingTabId)) {
      isWaitingForRejoin = false;
      autoPausedForRejoin = false;
      rejoinDeadline = 0;
      return;
    }

    try {
      (chrome.storage as any)?.session?.set?.({
        waitingForRejoin: true,
        autoPausedForRejoin,
        rejoinDeadline,
      });
    } catch {}

    if (rejoinGraceTimer) {
      clearTimeout(rejoinGraceTimer);
    }
    rejoinGraceTimer = setTimeout(async () => {
      rejoinGraceTimer = null;
      await hydrateStateIfNeeded();
      if (isWaitingForRejoin && lastKnownRecording) {
        const settings = await getSettings();
        if (!settings.autoStopOnExit) {
          bglog('Rejoin grace period expired, but autoStopOnExit is disabled. Staying paused.');
          return;
        }
        bglog('Rejoin grace period expired without rejoin. Auto-finalizing recording...');
        await stopAndSaveRecording();
      }
    }, graceMs);

    broadcastState(lastKnownRecording, { paused: lastKnownPaused, waitingForRejoin: true });
  } finally {
    enteringRejoinWait = false;
  }
}

// Runtime message router
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // 0. Offscreen save fallback via runtime.sendMessage (reliably wakes suspended MV3 service worker on tab close)
  if (msg?.type === 'OFFSCREEN_SAVE') {
    handleOffscreenSave(msg)
      .then(() => sendResponse({ ok: true }))
      .catch((e) => sendResponse({ ok: false, error: String(e) }));
    return true;
  }

  // 1. Synchronous / Fast handlers
  if (msg?.type === 'GET_RECORDING_STATUS') {
    (async () => {
      let currentAttendance: any[] = [];
      await hydrateStateIfNeeded();

      try {
        if (offscreenPort) {
          const st = await Promise.race([
            postToOffscreen({ type: 'OFFSCREEN_STATUS' }),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 3000)),
          ]);
          if (st) {
            lastKnownRecording = !!st.recording;
            lastKnownPaused = !!st.paused;
            if (st.sessionId) activeRecordingSessionId = st.sessionId;
            if (typeof st.tabId === 'number') activeRecordingTabId = st.tabId;
            if (st.meetingId) activeRecordingMeetingId = st.meetingId;
            if (st.startedAt) activeRecordingStartTime = st.startedAt;
            if (st.realStartTime) activeRecordingRealStartTime = st.realStartTime;
            if (Array.isArray(st.attendance)) currentAttendance = st.attendance;
          }
        }
      } catch (e) {
        bglog('Error in GET_RECORDING_STATUS offscreen query:', e);
      }

      sendResponse({
        recording: lastKnownRecording,
        paused: lastKnownPaused,
        waitingForRejoin: isWaitingForRejoin,
        tabId: activeRecordingTabId,
        sessionId: activeRecordingSessionId,
        meetingId: activeRecordingMeetingId,
        startedAt: activeRecordingStartTime,
        realStartTime: activeRecordingRealStartTime,
        attendance: currentAttendance,
      });
    })();
    return true;
  }

  if (msg?.type === 'MEET_MUTE_TOGGLED') {
    if (offscreenPort) {
      offscreenPort.postMessage(msg);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'MIC_SETTING_TOGGLED') {
    if (offscreenPort) {
      offscreenPort.postMessage(msg);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'CAPTION_RECORD') {
    if (offscreenPort) {
      offscreenPort.postMessage(msg);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'SYNC_ATTENDANCE') {
    if (offscreenPort && Array.isArray(msg.attendance) && msg.attendance.length > 0) {
      try {
        offscreenPort.postMessage({ type: 'OFFSCREEN_SYNC_ATTENDANCE', attendance: msg.attendance });
      } catch {}
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'PAGE_UNLOADING') {
    if (offscreenPort && Array.isArray(msg.attendance) && msg.attendance.length > 0) {
      try {
        offscreenPort.postMessage({ type: 'OFFSCREEN_SYNC_ATTENDANCE', attendance: msg.attendance });
      } catch {}
    }
    void (async () => {
      await hydrateStateIfNeeded();
      if (offscreenPort && Array.isArray(msg.attendance) && msg.attendance.length > 0) {
        try {
          offscreenPort.postMessage({ type: 'OFFSCREEN_SYNC_ATTENDANCE', attendance: msg.attendance });
        } catch {}
      }
      const unloadingTabId = sender.tab?.id ?? activeRecordingTabId;
      if (typeof unloadingTabId === 'number' && closingTabIds.has(unloadingTabId)) {
        return;
      }

      // Immediately pause and enter rejoin wait state so final frames are flushed before unload
      // and fast page reloads immediately see waitingForRejoin = true
      if (lastKnownRecording && (!unloadingTabId || unloadingTabId === activeRecordingTabId)) {
        if (msg.meetingId && typeof msg.meetingId === 'string') {
          activeRecordingMeetingId = msg.meetingId;
        }
        await enterRejoinWaitState('page_refresh', 120000);
      }

      // Check after a short delay whether the tab was actually closed rather than refreshed
      await wait(150);
      if (typeof unloadingTabId === 'number') {
        if (closingTabIds.has(unloadingTabId)) return;
        try {
          await chrome.tabs.get(unloadingTabId);
        } catch {
          // Tab no longer exists (user closed the tab). Ensure recording is finalized and saved.
          const match = await checkRecordingTabMatch(unloadingTabId);
          if (match.isMatch && match.isRecording) {
            const settings = await getSettings();
            if (settings.autoStopOnExit) {
              await stopAndSaveRecording(msg.attendance);
            }
          }
        }
      }
    })();
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === 'MEETING_LEFT_WAITING_REJOIN') {
    if (offscreenPort && Array.isArray(msg.attendance) && msg.attendance.length > 0) {
      try {
        offscreenPort.postMessage({ type: 'OFFSCREEN_SYNC_ATTENDANCE', attendance: msg.attendance });
      } catch {}
    }
    void (async () => {
      await hydrateStateIfNeeded();
      if (lastKnownRecording && (!sender.tab?.id || sender.tab.id === activeRecordingTabId)) {
        if (msg.meetingId && typeof msg.meetingId === 'string') {
          activeRecordingMeetingId = msg.meetingId;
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
      if (lastKnownRecording && (!sender.tab?.id || sender.tab.id === activeRecordingTabId)) {
        if (msg.meetingId && typeof msg.meetingId === 'string') {
          activeRecordingMeetingId = msg.meetingId;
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
      chrome.windows.create({
        url: setupUrl,
        type: 'popup',
        width: 440,
        height: 380,
        focused: true,
      });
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
          const tabId = t.id;
          chrome.tabs.sendMessage(tabId, { type: 'MIC_PERMISSION_GRANTED' }).catch(() => {});
        }
      });
    });
    sendResponse({ ok: true });
    return false;
  }

  // 2. Asynchronous handlers (return true to keep message port open)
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
      autoPausedForRejoin = false;
      if (offscreenPort && lastKnownRecording) {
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
      if (offscreenPort && lastKnownRecording) {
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
        if (offscreenPort) {
          await postToOffscreen({ type: 'OFFSCREEN_CLEANUP_STREAMS' });
        }
      } catch {}
      sendResponse({ ok: true });
    })();
    return true;
  }

  // 3. Fallthrough: not handled by background, return false immediately so port is not held open
  return false;
});

async function handleStartRecording(msg: any, sender: chrome.runtime.MessageSender, sendResponse: (res: any) => void) {
  if (isStartingRecording) {
    sendResponse({ ok: false, error: 'Recording start already in progress' });
    return;
  }
  isStartingRecording = true;
  try {
    const targetTabId = typeof msg.tabId === 'number' ? msg.tabId : sender.tab?.id;
    if (typeof targetTabId !== 'number') {
      sendResponse({ ok: false, error: 'Target tabId not provided' });
      return;
    }

    await hydrateStateIfNeeded();

    // Guard: If we already have an active recording, reject immediately and report actual state
    if (lastKnownRecording || activeRecordingTabId !== null) {
      bglog('START_RECORDING rejected: already recording tabId', activeRecordingTabId);
      sendResponse({
        ok: false,
        error: 'Already recording',
        alreadyRecording: true,
        recording: lastKnownRecording,
        paused: lastKnownPaused,
        waitingForRejoin: isWaitingForRejoin,
        tabId: activeRecordingTabId,
        startedAt: activeRecordingStartTime,
        realStartTime: activeRecordingRealStartTime,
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

      // Reset content script transcript/attendance buffers for both popup and Alt+R starts
      chrome.tabs.sendMessage(targetTabId, { type: 'RESET_TRANSCRIPT' }).catch(() => {});

      let meetingId = 'google-meet';
      try {
        const tab = await chrome.tabs.get(targetTabId);
        if (tab.url) {
          meetingId = extractMeetingId(tab.url) || 'google-meet';
        }
      } catch {}

      // Query current Meet mute state beforehand so offscreen starts with zero audio clipping
      let initialMuted = false;
      try {
        const muteCheck = await new Promise<{ isMuted?: boolean }>((resolve) => {
          chrome.tabs.sendMessage(targetTabId, { type: 'QUERY_MUTE_STATE' }, (res) => {
            if (chrome.runtime.lastError || !res) resolve({});
            else resolve(res);
          });
          setTimeout(() => resolve({}), 250);
        });
        if (typeof muteCheck.isMuted === 'boolean') initialMuted = muteCheck.isMuted;
      } catch {}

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
        activeRecordingTabId = targetTabId;
        activeRecordingSessionId = r.sessionId;
        activeRecordingMeetingId = meetingId;
        activeRecordingStartTime = typeof r.startedAt === 'number' && r.startedAt > 0 ? r.startedAt : Date.now();
        activeRecordingRealStartTime =
          typeof r.realStartTime === 'number' && r.realStartTime > 0 ? r.realStartTime : activeRecordingStartTime;
        isWaitingForRejoin = false;
        autoPausedForRejoin = false;
        
        try {
          (chrome.storage as any)?.session?.set?.({
            tabId: targetTabId,
            meetingId,
            waitingForRejoin: false,
            autoPausedForRejoin: false,
          });
        } catch {}

        broadcastState(true);

        // Follow-up query in case of late UI load
        chrome.tabs.sendMessage(targetTabId, { type: 'QUERY_MUTE_STATE' }, (res) => {
          if (chrome.runtime.lastError) return;
          if (res && typeof res.isMuted === 'boolean') {
            try {
              offscreenPort?.postMessage({ type: 'MEET_MUTE_TOGGLED', isMuted: res.isMuted });
              bglog(`Queried Meet mute state on start: isMuted=${res.isMuted}`);
            } catch {}
          }
        });

        sendResponse({
          ok: true,
          startedAt: activeRecordingStartTime,
          realStartTime: activeRecordingRealStartTime,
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
    isStartingRecording = false;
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
    if (typeof activeRecordingTabId === 'number') {
      const recTabId = activeRecordingTabId;
      try {
        await chrome.tabs.sendMessage(recTabId, { type: 'FLUSH_CAPTIONS' });
      } catch {}
      try {
        const attResp = await new Promise<any>((resolve) => {
          chrome.tabs.sendMessage(recTabId, { type: 'GET_ATTENDANCE' }, (res) => {
            if (chrome.runtime.lastError || !res) resolve(null);
            else resolve(res);
          });
          setTimeout(() => resolve(null), 300);
        });
        if (attResp?.attendance && Array.isArray(attResp.attendance)) {
          attendanceData = attResp.attendance;
        }
      } catch {}
      await wait(100);
    }

    await stopAndSaveRecording(attendanceData);
    sendResponse({ ok: true });
  } catch (e: any) {
    console.error('[background] Error handling STOP_RECORDING', e);
    sendResponse({ ok: false, error: `Stop failed: ${e?.message || e}` });
  }
}

// Helper to check memory state or fallback to session storage / offscreen for critical tab events
async function checkRecordingTabMatch(tabId: number, currentUrl?: string): Promise<{ isMatch: boolean, isRecording: boolean }> {
  if (!lastKnownRecording || activeRecordingTabId === null) {
    await hydrateStateIfNeeded();
  }
  const isRecording = lastKnownRecording || (await hasOffscreenContext());
  if (!isRecording) {
    return { isMatch: false, isRecording: false };
  }
  if (typeof activeRecordingTabId === 'number') {
    return { isMatch: tabId === activeRecordingTabId, isRecording: true };
  }
  // If activeRecordingTabId was lost, check if current tab URL matches the meeting
  if (currentUrl) {
    const meetId = extractMeetingId(currentUrl);
    if (meetId && (!activeRecordingMeetingId || activeRecordingMeetingId === 'google-meet' || meetId === activeRecordingMeetingId)) {
      activeRecordingTabId = tabId;
      return { isMatch: true, isRecording: true };
    }
    return { isMatch: false, isRecording: true };
  }
  // For tab close (onRemoved) where URL cannot be queried: only match if no supported meeting tabs remain
  try {
    const meetTabs = await chrome.tabs.query({ url: SUPPORTED_MEETING_URL_PATTERNS });
    if (meetTabs.length === 0) {
      return { isMatch: true, isRecording: true };
    }
  } catch {}
  return { isMatch: false, isRecording: true };
}

// Auto-finalize recording if user closes the active recorded Meet tab
chrome.tabs.onRemoved.addListener(async (tabId) => {
  closingTabIds.add(tabId);
  setTimeout(() => closingTabIds.delete(tabId), 10000);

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

// Auto-finalize recording if recorded tab navigates away from the meeting, or pause & wait if refreshing same meeting
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const match = await checkRecordingTabMatch(tabId, changeInfo.url || tab?.url);
  if (!match.isMatch || !match.isRecording) return;

  if (changeInfo.url) {
    const isSupportedDomain = isSupportedMeetingUrl(changeInfo.url);
    const isMeetDomain = changeInfo.url.includes('meet.google.com');
    const newMeetingId = extractMeetingId(changeInfo.url);
    let pathname = '';
    try {
      pathname = new URL(changeInfo.url).pathname.replace(/^\/+|\/+$/g, '');
    } catch {}

    // User left supported meeting domain, OR returned to the Google Meet home/landing page,
    // OR switched to a completely different Google Meet code
    const leftToHomePage = isMeetDomain && (pathname === '' || pathname === 'landing');
    const switchedDifferentMeeting =
      isMeetDomain &&
      !isWebexUrl(changeInfo.url) &&
      !!newMeetingId &&
      !!activeRecordingMeetingId &&
      activeRecordingMeetingId !== 'google-meet' &&
      newMeetingId !== activeRecordingMeetingId;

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

  // If the same meeting tab is reloading, enter rejoin wait state instead of stopping
  if (changeInfo.status === 'loading') {
    const currentUrl = changeInfo.url || tab?.url;
    const currentMeetingId = extractMeetingId(currentUrl);
    if (
      currentMeetingId &&
      (!activeRecordingMeetingId || activeRecordingMeetingId === 'google-meet' || currentMeetingId === activeRecordingMeetingId)
    ) {
      if (!isWaitingForRejoin) {
        await enterRejoinWaitState('tab_loading', 120000);
      }
    }
  }
});

// Service worker suspension: do not stop an active recording on SW idle;
// offscreen keepalives and chrome.storage.session preserve state across restarts.
