// src/background/offscreenClient.ts
// Offscreen document lifecycle, Port RPC client, and state hydration from chrome.storage.session.

import { bgState, bglog, wait } from './state';

export async function hasOffscreenContext(): Promise<boolean> {
  try {
    const getContexts = (chrome.runtime as any).getContexts as
      ((q: { contextTypes: ('OFFSCREEN_DOCUMENT' | string)[] }) => Promise<any[]>) | undefined;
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

export async function ensureOffscreen(): Promise<void> {
  if (bgState.offscreenPort && bgState.offscreenReady) return;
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

    for (let i = 0; i < 30 && !(bgState.offscreenPort && bgState.offscreenReady); i++) {
      try {
        const res = await chrome.runtime.sendMessage({ type: 'OFFSCREEN_PING' });
        if (res?.ok) {
          bglog('Offscreen responded to PING');
          break;
        }
      } catch {}
      await wait(100);
    }

    if (!(bgState.offscreenPort && bgState.offscreenReady)) {
      try {
        await chrome.runtime.sendMessage({ type: 'OFFSCREEN_CONNECT' });
      } catch {}
    }

    for (let i = 0; i < 100; i++) {
      if (bgState.offscreenPort && bgState.offscreenReady) return;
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

export function postToOffscreen(msg: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const port = bgState.offscreenPort;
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

    timeoutId = setTimeout(() => {
      if (settled) return;
      cleanup();
      reject(new Error('Offscreen response timeout'));
    }, 30000);
  });
}

export async function hydrateStateIfNeeded(): Promise<void> {
  if (bgState.lastKnownRecording && bgState.activeRecordingTabId !== null && bgState.offscreenPort) {
    return;
  }
  try {
    const sessionStorage = (chrome.storage as any)?.session;
    if (!sessionStorage?.get) return;
    const stored: any = await new Promise((resolve) => {
      sessionStorage.get(
        [
          'recording',
          'paused',
          'sessionId',
          'startedAt',
          'realStartTime',
          'tabId',
          'meetingId',
          'waitingForRejoin',
          'autoPausedForRejoin',
          'rejoinDeadline',
        ],
        (r: any) => resolve(r || {})
      );
    });
    if (stored?.recording) {
      bgState.lastKnownRecording = true;
      if (typeof stored.paused === 'boolean') bgState.lastKnownPaused = stored.paused;
      if (stored.sessionId) bgState.activeRecordingSessionId = stored.sessionId;
      if (stored.startedAt) bgState.activeRecordingStartTime = stored.startedAt;
      if (stored.realStartTime) bgState.activeRecordingRealStartTime = stored.realStartTime;
      if (typeof stored.tabId === 'number') bgState.activeRecordingTabId = stored.tabId;
      if (stored.meetingId) bgState.activeRecordingMeetingId = stored.meetingId;
      if (typeof stored.waitingForRejoin === 'boolean') bgState.isWaitingForRejoin = stored.waitingForRejoin;
      if (typeof stored.autoPausedForRejoin === 'boolean') bgState.autoPausedForRejoin = stored.autoPausedForRejoin;
      if (typeof stored.rejoinDeadline === 'number') bgState.rejoinDeadline = stored.rejoinDeadline;
    }
  } catch {}

  if (!bgState.offscreenPort) {
    try {
      const hasOff = await hasOffscreenContext();
      if (hasOff) {
        await Promise.race([
          ensureOffscreen(),
          new Promise<void>((_, reject) => setTimeout(() => reject(new Error('ensureOffscreen timeout')), 3000)),
        ]);
        if (bgState.offscreenPort && (!bgState.lastKnownRecording || bgState.activeRecordingTabId === null)) {
          const st = await Promise.race([
            postToOffscreen({ type: 'OFFSCREEN_STATUS' }),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 2000)),
          ]);
          if (st?.recording) {
            bgState.lastKnownRecording = true;
            bgState.lastKnownPaused = !!st.paused;
            if (st.sessionId) bgState.activeRecordingSessionId = st.sessionId;
            if (typeof st.tabId === 'number') bgState.activeRecordingTabId = st.tabId;
            if (st.meetingId) bgState.activeRecordingMeetingId = st.meetingId;
            if (st.startedAt) bgState.activeRecordingStartTime = st.startedAt;
            if (st.realStartTime) bgState.activeRecordingRealStartTime = st.realStartTime;
            if (typeof st.chunkCount === 'number') bgState.activeChunkCount = st.chunkCount;
            if (typeof st.totalBytes === 'number') bgState.activeTotalBytes = st.totalBytes;
          }
        }
      }
    } catch {}
  }
}
