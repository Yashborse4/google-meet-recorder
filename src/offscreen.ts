// src/offscreen.ts
// Production-Ready Offscreen Recording Engine:
// - Direct IndexedDB 2s chunk streaming (MeetRecorderDB) with mirroring & retry queue
// - Strict Web Audio routing topology (no sidetone, tab audio to local speakers)
// - Google Meet mute sync via GainNode
// - Zero-dependency EBML duration patching (scrubbable WebM)
// - WebVTT subtitle export alongside video
// - AudioContext autoplay suspension protection

import { recorderDB, AttendeeRecord, ATTENDANCE_ABSENCE_GAP_MS, normalizeAttendeeKey } from './db';
import { fixWebmDuration } from './webmFix';
import { getSettings, ExtensionSettings } from './settings';
import {
  CodecSelection,
  getOrderedCodecCandidates,
  getRecommendedAudioBitrate,
  getRecommendedVideoBitrate,
} from './mediaCodec';
import {
  ActiveDiskStream,
  abortDiskStream,
  closeDiskStream,
  enqueueDiskChunk,
  openDiskStreamIfReady,
} from './fsStream';

window.addEventListener('error', (e) => {
  console.error('[offscreen] window.onerror', e?.message, e?.error);
});
window.addEventListener('unhandledrejection', (e: any) => {
  console.error('[offscreen] unhandledrejection', e?.reason || e);
});
window.addEventListener('beforeunload', () => {
  void flushCaptionBuffer();
  if (mediaRecorder && (mediaRecorder.state === 'recording' || mediaRecorder.state === 'paused')) {
    try {
      if (mediaRecorder.state === 'recording') {
        mediaRecorder.requestData();
      }
    } catch {}
    try {
      mediaRecorder.stop();
    } catch {}
  }
  cleanupStreams();
});
console.log('[offscreen] script loaded');

// Port plumbing
let portRef: chrome.runtime.Port | null = null;
function log(...a: any[]) {
  console.log('[offscreen]', ...a);
}

let portReconnectTimer: ReturnType<typeof setTimeout> | null = null;

function connectPort(): chrome.runtime.Port {
  try {
    portRef?.disconnect();
  } catch {}
  const p: chrome.runtime.Port = chrome.runtime.connect({ name: 'offscreen' });
  p.onDisconnect.addListener(() => {
    log('Port disconnected');
    portRef = null;
    // Auto-reconnect after a short delay if still active
    if (capturing && !portReconnectTimer) {
      portReconnectTimer = setTimeout(() => {
        portReconnectTimer = null;
        log('Auto-reconnecting port after disconnect...');
        try {
          connectPort();
        } catch (e) {
          log('Port auto-reconnect failed:', e);
        }
      }, 1000);
    }
  });
  // Small delay to let background's onConnect listener attach its message handler
  // before we send OFFSCREEN_READY
  setTimeout(() => {
    try {
      p.postMessage({ type: 'OFFSCREEN_READY' });
      log('READY signaled via Port');
      if (capturing) {
        pushState(true, {
          sessionId: activeSessionId,
          tabId: activeTabId,
          meetingId: activeMeetingId,
          startedAt: getEffectiveStartTime(),
          realStartTime: sessionStartTime,
          paused: isPaused,
        });
      }
    } catch (e) {
      log('Failed to signal READY:', e);
    }
  }, 50);
  portRef = p;
  attachRpcListener(p);
  return p;
}

function getPort(): chrome.runtime.Port {
  return portRef ?? connectPort();
}

function respond(req: any, payload: any) {
  getPort().postMessage({ __respFor: req?.__id, payload });
}

function pushState(recording: boolean, extra?: Record<string, any>) {
  getPort().postMessage({
    type: 'RECORDING_STATE',
    recording,
    tabId: activeTabId,
    meetingId: activeMeetingId,
    ...extra,
  });
}

// Active recording state variables
let mediaRecorder: MediaRecorder | null = null;
let activeSessionId: string | null = null;
let activeTabId: number | null = null;
let activeMeetingId: string = 'google-meet';
let sessionStartTime = 0;
let chunkSequence = 0;
let recordedBytes = 0;
let recordedChunks = 0;
let failedChunkCount = 0;
let persistentStorageRequested = false;
let capturing = false;
let isPaused = false;
let totalPausedTime = 0;
let lastPauseTime = 0;
let finalizePromise: Promise<void> | null = null;
let sessionDonePromise: Promise<void> | null = null;
let resolveSessionDone: (() => void) | null = null;
let lastSavePayload: any = null;
let activeDiskStream: ActiveDiskStream | null = null;

function getEffectiveStartTime() {
  if (!sessionStartTime) return 0;
  const currentPause = isPaused && lastPauseTime > 0 ? Date.now() - lastPauseTime : 0;
  return sessionStartTime + totalPausedTime + currentPause;
}

function getActiveDuration() {
  return Math.max(0, Date.now() - getEffectiveStartTime());
}

const LOW_DISK_THRESHOLD_BYTES = 500 * 1024 * 1024; // 500 MB
const CHUNK_TIMESLICE_MS = 2000;
const CHUNK_WRITE_MAX_RETRIES = 3;
let lowDiskWarnedForSession = false;

function emitEvent(payload: Record<string, any>): void {
  try {
    getPort().postMessage(payload);
  } catch {}
  try {
    chrome.runtime.sendMessage(payload).catch(() => {});
  } catch {}
}

function safeResolveSessionDone(): void {
  if (resolveSessionDone) {
    const done = resolveSessionDone;
    resolveSessionDone = null;
    done();
  }
}

async function requestPersistentStorageOnce(): Promise<void> {
  if (persistentStorageRequested) return;
  persistentStorageRequested = true;
  try {
    if (!navigator.storage?.persist) return;
    const granted = await navigator.storage.persist();
    log(`Persistent storage request result: ${granted}`);
  } catch (err) {
    log('Persistent storage request failed (non-fatal):', err);
  }
}

async function writeChunkWithRetry(sessionId: string, seq: number, data: Blob): Promise<boolean> {
  let lastErr: any = null;
  for (let attempt = 0; attempt <= CHUNK_WRITE_MAX_RETRIES; attempt++) {
    try {
      await recorderDB.writeChunk(sessionId, seq, data);
      return true;
    } catch (err: any) {
      lastErr = err;
      const errName = err?.name || '';
      const errMsg = String(err?.message || err || '');
      if (errName === 'QuotaExceededError' || errMsg.includes('QuotaExceeded')) {
        lowDiskWarnedForSession = true;
        log(`QuotaExceededError writing chunk seq=${seq}`);
        emitEvent({
          type: 'LOW_DISK_WARNING',
          availableMB: 0,
          reason: 'quota_exceeded',
          tabId: activeTabId,
        });
      }
      if (attempt < CHUNK_WRITE_MAX_RETRIES) {
        const delayMs = 200 * Math.pow(2, attempt);
        log(
          `Retrying chunk seq=${seq} write (attempt ${attempt + 1}/${CHUNK_WRITE_MAX_RETRIES}) in ${delayMs}ms:`,
          err
        );
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  }
  failedChunkCount++;
  log(`Failed to write chunk seq=${seq} to IndexedDB after ${CHUNK_WRITE_MAX_RETRIES} retries:`, lastErr);
  emitEvent({
    type: 'RECORDING_ERROR',
    code: 'CHUNK_WRITE_FAILED',
    sessionId,
    seq,
    failedChunkCount,
    error: String(lastErr?.message || lastErr),
    tabId: activeTabId,
  });
  return false;
}

async function checkDiskQuota(): Promise<void> {
  if (lowDiskWarnedForSession) return;
  try {
    if (!navigator.storage?.estimate) return;
    const est = await navigator.storage.estimate();
    if (typeof est.quota === 'number' && typeof est.usage === 'number') {
      const availableBytes = Math.max(0, est.quota - est.usage);
      if (availableBytes < LOW_DISK_THRESHOLD_BYTES) {
        lowDiskWarnedForSession = true;
        const availableMB = Math.round(availableBytes / (1024 * 1024));
        log(`Low disk space warning: ${availableMB} MB available`);
        emitEvent({ type: 'LOW_DISK_WARNING', availableMB, tabId: activeTabId });
      }
    }
  } catch {}
}

// Keep MV3 Service Worker awake while recording or paused waiting for rejoin
let keepaliveTick = 0;
setInterval(() => {
  if (capturing) {
    keepaliveTick++;
    try {
      getPort().postMessage({
        type: 'OFFSCREEN_KEEPALIVE',
        recording: capturing,
        paused: isPaused,
        sessionId: activeSessionId,
        tabId: activeTabId,
        meetingId: activeMeetingId,
        startedAt: getEffectiveStartTime(),
        realStartTime: sessionStartTime,
        chunkCount: recordedChunks,
        totalBytes: recordedBytes,
        failedChunkCount,
      });
    } catch {}
    if (keepaliveTick % 3 === 0) {
      void checkDiskQuota();
    }
  }
}, 20000);

let audioContext: AudioContext | null = null;
let micGainNode: GainNode | null = null;
let currentMicTrack: MediaStreamTrack | null = null;
let currentMixedStream: MediaStream | null = null;
let currentTabStream: MediaStream | null = null;
let currentMicStream: MediaStream | null = null;
let tabAudioMediaStream: MediaStream | null = null;
let micAudioMediaStream: MediaStream | null = null;
let tabAudioSourceNode: MediaStreamAudioSourceNode | null = null;
let micAudioSourceNode: MediaStreamAudioSourceNode | null = null;
let mixedDestNode: MediaStreamAudioDestinationNode | null = null;

// Active capture audio nodes (cleaned up fully on stop so Chrome un-mutes native tab audio)

// Default to unmuted so speech onset is never clipped at recording start
let isMeetMuted = false;
let isMicEnabledBySetting = true;

let isMicStateUpdating = false;
let pendingMicStateUpdate = false;

async function updateMicState() {
  if (isMicStateUpdating) {
    pendingMicStateUpdate = true;
    return;
  }
  isMicStateUpdating = true;

  try {
    const shouldRecordMic = isMicEnabledBySetting && !isMeetMuted;

    if (shouldRecordMic) {
      if (!currentMicStream && audioContext && audioContext.state !== 'closed') {
        log('Mic needed. Acquiring microphone hardware dynamically...');
        const stream = await maybeGetMicStream();
        if (stream) {
          // Re-read module-level audioContext after await (cleanupStreams may have closed/cleared it)
          const ctx = audioContext as AudioContext | null;
          if (!ctx || ctx.state === 'closed' || !(isMicEnabledBySetting && !isMeetMuted)) {
            stream.getTracks().forEach((t) => t.stop());
          } else {
            const micTrack = stream.getAudioTracks()[0];
            if (!micTrack) {
              stream.getTracks().forEach((t) => t.stop());
            } else {
              try {
                micAudioMediaStream = new MediaStream([micTrack]);
                micAudioSourceNode = ctx.createMediaStreamSource(micAudioMediaStream);
                micGainNode = ctx.createGain();
                micGainNode.gain.value = 1.0;
                micAudioSourceNode.connect(micGainNode);
                if (mixedDestNode) {
                  micGainNode.connect(mixedDestNode);
                }
                currentMicStream = stream;
                currentMicTrack = micTrack;
                log('Mic audio connected dynamically');
              } catch (err) {
                log('Mic audio routing failed:', err);
                try {
                  stream.getTracks().forEach((t) => t.stop());
                } catch {}
                try {
                  micAudioSourceNode?.disconnect();
                } catch {}
                try {
                  micGainNode?.disconnect();
                } catch {}
                micAudioMediaStream = null;
                micAudioSourceNode = null;
                micGainNode = null;
              }
            }
          }
        }
      } else if (micGainNode && audioContext && audioContext.state !== 'closed') {
        try {
          const now = audioContext.currentTime;
          micGainNode.gain.cancelScheduledValues(now);
          micGainNode.gain.setTargetAtTime(1.0, now, 0.015);
        } catch {}
      }
    } else {
      if (currentMicStream) {
        log('Mic not needed. Releasing microphone hardware...');
        if (micGainNode && audioContext) {
          try {
            const now = audioContext.currentTime;
            micGainNode.gain.cancelScheduledValues(now);
            micGainNode.gain.setTargetAtTime(0.0, now, 0.015);
          } catch {}
        }
        // Give a tiny delay for gain node to fade out before destroying to avoid pop
        await new Promise((r) => setTimeout(r, 50));
        try {
          currentMicStream?.getTracks().forEach((t) => t.stop());
        } catch {}
        try {
          currentMicTrack?.stop();
        } catch {}
        try {
          micAudioSourceNode?.disconnect();
        } catch {}
        try {
          micGainNode?.disconnect();
        } catch {}

        currentMicStream = null;
        currentMicTrack = null;
        micAudioMediaStream = null;
        micAudioSourceNode = null;
        micGainNode = null;
        log('Microphone hardware released');
      }
    }
  } finally {
    isMicStateUpdating = false;
    if (pendingMicStateUpdate) {
      pendingMicStateUpdate = false;
      updateMicState();
    }
  }
}

// Microphone capture
async function maybeGetMicStream(resolvedSettings?: ExtensionSettings): Promise<MediaStream | null> {
  const settings = resolvedSettings || (await getSettings());
  if (!settings.autoMixMic) return null;

  try {
    const mic = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: { ideal: 1 },
        sampleRate: { ideal: 48000 },
        // CRITICAL FOR VOICE CLARITY & PREVENTING DROPOUTS:
        // 1. echoCancellation: false — Google Meet's tab already performs full AEC. A second AEC in offscreen
        //    mistakenly ducks and chops vocal frequencies against tab audio.
        // 2. autoGainControl: false — Browser AGC aggressively clamps initial speech syllables ("breaks" voice onset).
        echoCancellation: false,
        autoGainControl: false,
        noiseSuppression: !!settings.noiseSuppression,
      },
    });
    const t = mic.getAudioTracks()[0];
    if (t) {
      t.enabled = true;
    }
    log('Mic stream acquired:', !!t, 'muted:', t?.muted, 'enabled:', t?.enabled);
    return mic;
  } catch (e) {
    log('Mic getUserMedia failed (continuing tab-only):', e);
    return null;
  }
}

/**
 * Strict Web Audio routing topology:
 * Tab Audio -> audioContext.destination (Speakers, so user hears remote participants)
 * Tab Audio -> MediaStreamAudioDestinationNode (Recorder mixed destination)
 * Mic Audio -> GainNode -> MediaStreamAudioDestinationNode (Recorder ONLY)
 *
 * CRITICAL PRIVACY & COMFORT CONSTRAINT:
 * Mic audio is NEVER connected to audioContext.destination to prevent sidetone feedback loops.
 *
 * ECHO PREVENTION:
 * When source is 'desktop', Chrome does NOT mute the tab's native audio output,
 * so we must NOT route tab audio to audioContext.destination (speakers) — only to the recorder.
 * When source is 'tab', Chrome auto-mutes the tab, so we route to speakers so user can hear.
 */
async function setupAudioMixing(
  tabStream: MediaStream,
  micStream: MediaStream | null,
  source: 'tab' | 'desktop' = 'tab',
  resolvedSettings?: ExtensionSettings
): Promise<MediaStream> {
  const tabAudio = tabStream.getAudioTracks()[0];
  const videoTracks = tabStream.getVideoTracks();
  const settings = resolvedSettings || (await getSettings());

  if (!tabAudio && !micStream && !settings.autoMixMic) {
    return tabStream;
  }

  const AC = (window.AudioContext || (window as any).webkitAudioContext) as typeof AudioContext;
  // Explicitly specify 48000 Hz and interactive latency to eliminate real-time sample-rate conversion jitter
  audioContext = new AC({ sampleRate: 48000, latencyHint: 'interactive' });

  // Autoplay Policy & Suspension Protection
  if (audioContext.state === 'suspended') {
    log('AudioContext suspended on init; attempting resume...');
    await audioContext.resume().catch((err) => log('AudioContext resume failed:', err));
  }
  audioContext.onstatechange = () => {
    if (audioContext && audioContext.state === 'suspended') {
      // Resume if currently recording OR if tab audio passthrough is still active
      if (capturing || tabAudioSourceNode) {
        log('AudioContext auto-resuming from suspended state');
        audioContext.resume().catch(() => {});
      }
    }
  };

  currentTabStream = tabStream;
  currentMicStream = micStream;

  mixedDestNode = audioContext.createMediaStreamDestination();

  // 1. Route Tab Audio IMMEDIATELY
  if (tabAudio) {
    try {
      tabAudioMediaStream = new MediaStream([tabAudio]);
      tabAudioSourceNode = audioContext.createMediaStreamSource(tabAudioMediaStream);
      // Only route to local speakers when using tabCapture (Chrome auto-mutes the tab).
      // With desktopCapture, the tab still plays audio natively — routing to speakers would echo.
      if (source === 'tab') {
        tabAudioSourceNode.connect(audioContext.destination);
        log('Tab audio connected to speakers (tabCapture: tab is auto-muted by Chrome)');
      } else {
        log('Tab audio NOT connected to speakers (desktopCapture: tab still plays natively, would echo)');
      }
      // Always route to recorder destination
      tabAudioSourceNode.connect(mixedDestNode);
      log('Tab audio connected to recorder destination');
    } catch (err) {
      log('Tab audio source connection failed; using raw tab audio', err);
      try {
        tabAudioSourceNode?.disconnect();
      } catch {}
      try {
        audioContext?.close().catch?.(() => {});
      } catch {}
      tabAudioSourceNode = null;
      tabAudioMediaStream = null;
      mixedDestNode = null;
      audioContext = null;
      return tabStream;
    }
  }

  // 2. Route Mic Audio through dedicated GainNode for Mute Sync
  if (micStream) {
    const micTrack = micStream.getAudioTracks()[0];
    if (micTrack) {
      currentMicTrack = micTrack;
      try {
        micAudioMediaStream = new MediaStream([micTrack]);
        micAudioSourceNode = audioContext.createMediaStreamSource(micAudioMediaStream);
        micGainNode = audioContext.createGain();
        micGainNode.gain.value = 1.0;
        micAudioSourceNode.connect(micGainNode);
        micGainNode.connect(mixedDestNode);
        log('Initial mic audio connected');
      } catch (err) {
        log('Mic audio routing failed:', err);
      }
    }
  }

  // Enforce settings and Google Meet mute status
  isMicEnabledBySetting = !!settings.autoMixMic;
  await updateMicState();

  return new MediaStream([...videoTracks, ...mixedDestNode.stream.getAudioTracks()]);
}

function makeConstraints(
  streamId: string,
  source: 'tab' | 'desktop',
  quality: ExtensionSettings['videoQuality'] = '1080p'
): MediaStreamConstraints {
  const mandatory = { chromeMediaSource: source, chromeMediaSourceId: streamId } as any;
  let maxWidth = 1920;
  let maxHeight = 1080;
  let maxFrameRate = 30;

  if (quality === '720p') {
    maxWidth = 1280;
    maxHeight = 720;
    maxFrameRate = 30;
  } else if (quality === 'max') {
    maxWidth = 3840;
    maxHeight = 2160;
    maxFrameRate = 60;
  }

  return {
    audio: {
      mandatory,
    } as any,
    video: {
      mandatory: {
        ...mandatory,
        maxWidth,
        maxHeight,
        maxFrameRate,
      },
    } as any,
  };
}

async function captureWithStreamId(
  streamId: string,
  source: 'tab' | 'desktop',
  videoQuality: ExtensionSettings['videoQuality'] = '1080p'
): Promise<MediaStream> {
  log(`Capturing getUserMedia with streamId=${streamId} source=${source} quality=${videoQuality}`);
  try {
    return await navigator.mediaDevices.getUserMedia(makeConstraints(streamId, source, videoQuality));
  } catch (err: any) {
    log(`[gUM] Primary capture failed:`, err?.message || err);
    log(`[gUM] Retrying without audio constraints (user may have forgotten to check 'Share tab audio')...`);
    try {
      const videoOnlyConstraints = makeConstraints(streamId, source, videoQuality);
      videoOnlyConstraints.audio = false;
      const fallbackStream = await navigator.mediaDevices.getUserMedia(videoOnlyConstraints);
      emitEvent({
        type: 'RECORDING_WARNING',
        code: 'VIDEO_ONLY_FALLBACK',
        message: 'Tab audio capture failed; recording video only without tab audio.',
        error: String(err?.message || err),
        tabId: activeTabId,
      });
      return fallbackStream;
    } catch (err2: any) {
      throw new Error(`Capture failed. Primary: ${err.message}. Video-only fallback: ${err2.message}.`);
    }
  }
}

async function prepareAndRecord(
  streamId: string,
  source: 'tab' | 'desktop' = 'tab',
  meetingId: string = 'google-meet',
  initialSettings?: ExtensionSettings
): Promise<void> {
  // Clean up any lingering tab audio passthrough from a previous recording session
  cleanupTabPassthrough();

  const settings = initialSettings || (await getSettings());

  // Parallel capture: tabCapture and mic getUserMedia in parallel eliminates the 1-2s audio dropout
  const shouldInitialRecordMic = settings.autoMixMic && !isMeetMuted;
  const [baseStream, micStream] = await Promise.all([
    captureWithStreamId(streamId, source, settings.videoQuality),
    shouldInitialRecordMic
      ? maybeGetMicStream(settings).catch((e) => {
          log('Mic stream capture error (continuing tab-only):', e);
          return null;
        })
      : Promise.resolve(null),
  ]);

  const videoTracks = baseStream.getVideoTracks();
  if (!videoTracks.length) throw new Error('No video track found in captured stream');

  // CRITICAL: Set contentHint = 'detail' on all video tracks so that Chrome's
  // video encoder prioritizes text, fine lines, and slide presentations over motion smoothing
  for (const track of videoTracks) {
    if ('contentHint' in track) {
      (track as any).contentHint = 'detail';
      log('Video track contentHint set to "detail" (presentation and text clarity optimized)');
    }
  }

  const mixedStream = await setupAudioMixing(baseStream, micStream, source, settings);
  currentMixedStream = mixedStream;

  // Final check on AudioContext
  if (audioContext && audioContext.state === 'suspended') {
    await audioContext.resume().catch(() => {});
  }

  // Audio-aware Codec Selection (defaults to MP4 H.265/HEVC + AAC with runtime fallback probing).
  // We probe new MediaRecorder() + start() BEFORE creating the IDB session or opening the disk stream
  // so a failed codec candidate never leaves an orphaned empty RECORDING session behind.
  const hasAudio = mixedStream.getAudioTracks().length > 0;
  const preferredFormat = settings.videoFormat || 'mp4-hevc';
  const candidates = getOrderedCodecCandidates(preferredFormat, hasAudio, settings.videoQuality);

  let chosen: CodecSelection | null = null;
  let activeRecorder: MediaRecorder | null = null;
  let earlyProbeChunks: Blob[] = [];
  let lastCodecError: unknown = null;

  for (const candidate of candidates) {
    const videoBitsPerSecond = getRecommendedVideoBitrate(settings.videoQuality, candidate.tier);
    const recorderOptions: MediaRecorderOptions = {
      mimeType: candidate.mime,
      videoBitsPerSecond,
    };
    if (hasAudio) {
      recorderOptions.audioBitsPerSecond = getRecommendedAudioBitrate(candidate.container);
    }

    const probeChunks: Blob[] = [];
    let candidateRecorder: MediaRecorder | null = null;

    try {
      log(
        `Probing recording codec: ${candidate.codecLabel} (${candidate.mime}, hasAudio=${hasAudio}, vBps=${videoBitsPerSecond}, aBps=${recorderOptions.audioBitsPerSecond ?? 'none'})`
      );
      candidateRecorder = new MediaRecorder(mixedStream, recorderOptions);
      const recorderRef = candidateRecorder;

      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (err?: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(startTimeout);
          if (err !== undefined) {
            reject(err);
          } else {
            resolve();
          }
        };

        const startTimeout = setTimeout(() => {
          finish(new Error(`MediaRecorder did not start for ${candidate.mime} (timeout)`));
        }, 5000);

        recorderRef.onstart = () => finish();
        recorderRef.onerror = (e: any) => {
          const errName = e?.error?.name || e?.name || 'MediaRecorder error';
          const errMsg = e?.error?.message || e?.message || String(errName);
          finish(new Error(errMsg));
        };
        recorderRef.ondataavailable = (e: BlobEvent) => {
          if (e.data && e.data.size > 0) {
            probeChunks.push(e.data);
          }
        };

        // Start with 2-second interval (2s max loss window on sudden power loss)
        recorderRef.start(CHUNK_TIMESLICE_MS);
      });

      chosen = candidate;
      activeRecorder = recorderRef;
      earlyProbeChunks = probeChunks;
      break;
    } catch (err: any) {
      lastCodecError = err;
      log(`Codec candidate failed (${candidate.mime}):`, err?.message || err);
      if (candidateRecorder) {
        candidateRecorder.onstart = null;
        candidateRecorder.onerror = null;
        candidateRecorder.ondataavailable = null;
        candidateRecorder.onstop = null;
        try {
          if (candidateRecorder.state === 'recording' || candidateRecorder.state === 'paused') {
            candidateRecorder.stop();
          }
        } catch {}
      }
      probeChunks.length = 0;
    }
  }

  if (!chosen || !activeRecorder) {
    const errMsg = (lastCodecError as any)?.message || String(lastCodecError || 'No supported MediaRecorder codec');
    throw new Error(`Failed to start MediaRecorder with any supported codec: ${errMsg}`);
  }

  const mime = chosen.mime;
  mediaRecorder = activeRecorder;
  capturing = true;
  isPaused = false;
  log(`Selected recording codec: ${chosen.codecLabel} (${mime}, hasAudio=${hasAudio})`);
  if (chosen.fellBack && chosen.reason) {
    emitEvent({
      type: 'RECORDING_WARNING',
      code: 'CODEC_FALLBACK',
      message: chosen.reason,
      tabId: activeTabId,
    });
  }

  // Resolves only after mediaRecorder.onstop finishes compiling & dispatching OFFSCREEN_SAVE,
  // avoiding the race where OFFSCREEN_STOP checks finalizePromise before onstop fires asynchronously.
  sessionDonePromise = new Promise<void>((resolve) => {
    resolveSessionDone = resolve;
  });

  // Track pending IndexedDB chunk write promises to guarantee 100% data integrity on stop
  const pendingChunkWrites = new Set<Promise<void>>();
  let initReady = false;

  // FR-MEM-1 & FR-MEM-2: Mirror chunks directly to IndexedDB (and disk stream if configured) every 2 seconds.
  // Chunks are NOT retained in heap memory!
  const handleDataAvailable = (data: Blob) => {
    if (!data || data.size <= 0 || !activeSessionId) return;
    const currentId = activeSessionId;
    const seq = chunkSequence++;
    const chunkSize = data.size;

    // If direct-to-disk streaming is enabled, write to disk stream in parallel
    if (activeDiskStream && !activeDiskStream.failed) {
      const diskPromise = enqueueDiskChunk(activeDiskStream, data).catch((err) => {
        log(`Direct-to-disk chunk write failed (seq=${seq}); IndexedDB mirror remains intact:`, err);
      });
      pendingChunkWrites.add(diskPromise);
      diskPromise.finally(() => {
        pendingChunkWrites.delete(diskPromise);
      });
    }

    // Always mirror chunks 0..N to IndexedDB so disk-stream failure never loses earlier chunks
    const idbPromise = (async () => {
      const committed = await writeChunkWithRetry(currentId, seq, data);
      if (committed) {
        recordedChunks++;
        recordedBytes += chunkSize;
      }
      pushState(capturing, {
        sessionId: activeSessionId,
        startedAt: getEffectiveStartTime(),
        realStartTime: sessionStartTime,
        paused: isPaused,
        chunkCount: recordedChunks,
        totalBytes: recordedBytes,
        failedChunkCount,
      });
    })();
    pendingChunkWrites.add(idbPromise);
    idbPromise.finally(() => {
      pendingChunkWrites.delete(idbPromise);
    });
  };

  mediaRecorder.ondataavailable = (e: BlobEvent) => {
    if (e.data && e.data.size > 0) {
      if (!initReady) {
        earlyProbeChunks.push(e.data);
      } else {
        handleDataAvailable(e.data);
      }
    }
  };

  mediaRecorder.onerror = (e: any) => {
    const errName = e?.error?.name || e?.name || 'MediaRecorder error';
    const errMsg = e?.error?.message || e?.message || String(errName);
    log('MediaRecorder error (non-destructive recovery):', errName, errMsg, e);
    emitEvent({
      type: 'RECORDING_ERROR',
      code: 'MEDIA_RECORDER_ERROR',
      sessionId: activeSessionId,
      error: errMsg,
      tabId: activeTabId,
    });

    const failedSessionId = activeSessionId;
    void flushCaptionBuffer();
    if (failedSessionId) {
      void recorderDB
        .updateSessionStatus(failedSessionId, 'FINALIZING', Date.now())
        .catch((dbErr) => log('Failed to mark session FINALIZING after error:', dbErr));
    }

    if (!capturing) {
      safeResolveSessionDone();
      return;
    }

    // Preserve committed chunks and attempt graceful stop so onstop finalizes whatever exists in IDB
    if (mediaRecorder && (mediaRecorder.state === 'recording' || mediaRecorder.state === 'paused')) {
      try {
        if (mediaRecorder.state === 'recording') {
          mediaRecorder.requestData();
        }
      } catch {}
      try {
        mediaRecorder.stop();
      } catch {}
      // Safety fallback in case onstop never fires after an encoder error
      setTimeout(() => {
        safeResolveSessionDone();
      }, 3000);
    } else {
      safeResolveSessionDone();
    }
  };

  // Initialize unique session in MeetRecorderDB and optional direct-to-disk stream
  const initPromise = (async () => {
    activeSessionId = crypto.randomUUID();
    sessionStartTime = Date.now();
    totalPausedTime = 0;
    lastPauseTime = 0;
    chunkSequence = 0;
    recordedBytes = 0;
    recordedChunks = 0;
    failedChunkCount = 0;
    lowDiskWarnedForSession = false;
    void requestPersistentStorageOnce();
    void checkDiskQuota();

    await recorderDB.createSession(activeSessionId, meetingId, mime);
    log(`Created recording session in IndexedDB: ${activeSessionId} (${mime}, hasAudio=${hasAudio})`);

    // Optional direct-to-disk streaming via File System Access API (zero-OOM for multi-hour calls)
    const suffixForStream = (meetingId || 'google-meet').replace(/[/\\?%*:|"<>]/g, '-');
    const extForStream = chosen.container === 'mp4' ? 'mp4' : 'webm';
    const diskFilename = `GoogleMeet-Recording-${suffixForStream}-${sessionStartTime}.${extForStream}`;
    activeDiskStream = settings.saveVideo ? await openDiskStreamIfReady(diskFilename) : null;
    if (activeDiskStream) {
      log(`Direct-to-disk streaming enabled: ${activeDiskStream.fileName}`);
    }

    initReady = true;
    const buffered = earlyProbeChunks;
    earlyProbeChunks = [];
    for (const chunk of buffered) {
      handleDataAvailable(chunk);
    }

    pushState(true, {
      sessionId: activeSessionId,
      startedAt: getEffectiveStartTime(),
      realStartTime: sessionStartTime,
      paused: false,
    });
    log(`MediaRecorder started with ${CHUNK_TIMESLICE_MS / 1000}s timeslice chunking`);
  })();

  mediaRecorder.onstop = () => {
    log('MediaRecorder stopped. Finalizing session...');
    const durationMs = Math.max(1000, getActiveDuration());

    finalizePromise = (async () => {
      let finishedSessionId = activeSessionId;
      try {
        try {
          await initPromise;
        } catch (initErr) {
          log('Session initialization failed before stop finalization:', initErr);
        }
        finishedSessionId = activeSessionId;
        if (!finishedSessionId) throw new Error('No active session ID on stop');

        // CRITICAL: Await all in-flight chunk writes so final seconds are never truncated
        if (pendingChunkWrites.size > 0) {
          log(`Flushing ${pendingChunkWrites.size} in-flight chunk write(s) before assembly...`);
          await Promise.all(Array.from(pendingChunkWrites));
          log('All chunk writes committed to IndexedDB');
        }

        // Flush any debounced caption writes before compiling transcript files
        await flushCaptionBuffer();

        await recorderDB.updateSessionStatus(finishedSessionId, 'FINALIZING', Date.now());

        // 1 & 2. If direct-to-disk streaming was active, finalize stream directly with zero heap buffering
        let streamedToDisk = false;
        let bytesWritten = 0;
        let videoBlobUrl: string | undefined;
        let streamedFilename: string | undefined;

        if (activeDiskStream) {
          const diskStream = activeDiskStream;
          activeDiskStream = null;
          streamedToDisk = await closeDiskStream(diskStream, durationMs);
          if (streamedToDisk) {
            streamedFilename = diskStream.fileName;
            bytesWritten = diskStream.bytesWritten;
            log(`Direct-to-disk recording saved: ${diskStream.fileName} (${diskStream.bytesWritten} bytes)`);
          } else {
            log('Direct-to-disk stream failed; checking IndexedDB fallback chunks');
          }
        }

        if (!streamedToDisk) {
          // Memory-safe chunk assembly from IndexedDB
          log('Assembling video blob via IndexedDB cursor...');
          const rawBlob = await recorderDB.assembleSessionBlob(finishedSessionId, mime);

          // Format-aware duration + SeekHead + Cues handling
          let finalVideoBlob = rawBlob;
          const isWebm = mime.includes('webm');
          if (isWebm) {
            log(`Patching EBML duration/SeekHead/Cues for WebM (${durationMs}ms)...`);
            finalVideoBlob = await fixWebmDuration(rawBlob, durationMs);
            log(`EBML patched: seekable blob size=${finalVideoBlob.size} bytes`);
          } else {
            log(`MP4 container assembled: size=${finalVideoBlob.size} bytes`);
          }
          bytesWritten = finalVideoBlob.size;
          videoBlobUrl = URL.createObjectURL(finalVideoBlob);
        }

        // 3. Subtitle, Plain Text, SRT, Markdown, and JSON compilation
        const vttContent = await recorderDB.generateWebVTT(finishedSessionId);
        const vttBlob = new Blob([vttContent], { type: 'text/vtt' });

        const txtContent = await recorderDB.generatePlainText(finishedSessionId);
        const txtBlob = new Blob([txtContent], { type: 'text/plain' });

        const srtContent = await recorderDB.generateSRT(finishedSessionId);
        const srtBlob = new Blob([srtContent || ''], { type: 'application/x-subrip' });

        // 4. Attendance Sheet compilation
        const sessionAttendance =
          pendingAttendance.length > 0 ? pendingAttendance : await recorderDB.getAttendance(finishedSessionId);

        if (pendingAttendance.length > 0) {
          await recorderDB.saveAttendance(finishedSessionId, pendingAttendance).catch(() => {});
        }

        const endedAt = Date.now();
        const attendanceCsv = recorderDB.generateAttendanceCSV(
          sessionAttendance,
          meetingId || 'google-meet',
          sessionStartTime,
          endedAt
        );
        const attendanceBlob = new Blob([attendanceCsv], { type: 'text/csv;charset=utf-8' });

        const mdContent = await recorderDB.generateMarkdown(finishedSessionId, sessionAttendance, endedAt);
        const mdBlob = new Blob([mdContent], { type: 'text/markdown;charset=utf-8' });

        const jsonContent = await recorderDB.generateJSON(finishedSessionId, sessionAttendance, endedAt);
        const jsonBlob = new Blob([jsonContent], { type: 'application/json;charset=utf-8' });

        // Filenames
        const suffix = (meetingId || 'google-meet').replace(/[/\\?%*:|"<>]/g, '-');

        const timestamp = endedAt;
        const ext = chosen.container === 'mp4' ? 'mp4' : 'webm';
        const videoFilename = streamedFilename || `GoogleMeet-Recording-${suffix}-${timestamp}.${ext}`;
        const txtFilename = `GoogleMeet-Transcript-${suffix}-${timestamp}.txt`;
        const vttFilename = `GoogleMeet-Transcript-${suffix}-${timestamp}.vtt`;
        const srtFilename = `GoogleMeet-Transcript-${suffix}-${timestamp}.srt`;
        const mdFilename = `GoogleMeet-Notes-${suffix}-${timestamp}.md`;
        const jsonFilename = `GoogleMeet-Session-${suffix}-${timestamp}.json`;
        const attendanceFilename = `GoogleMeet-Attendance-${suffix}-${timestamp}.csv`;

        const txtBlobUrl = URL.createObjectURL(txtBlob);
        const vttBlobUrl = URL.createObjectURL(vttBlob);
        const srtBlobUrl = URL.createObjectURL(srtBlob);
        const mdBlobUrl = URL.createObjectURL(mdBlob);
        const jsonBlobUrl = URL.createObjectURL(jsonBlob);
        const attendanceBlobUrl = URL.createObjectURL(attendanceBlob);

        // Data URLs as bulletproof fallback that survives context isolation
        const txtDataUrl = `data:text/plain;charset=utf-8,${encodeURIComponent(txtContent)}`;
        const vttDataUrl = `data:text/vtt;charset=utf-8,${encodeURIComponent(vttContent)}`;
        const srtDataUrl = `data:text/plain;charset=utf-8,${encodeURIComponent(srtContent)}`;
        const mdDataUrl = `data:text/markdown;charset=utf-8,${encodeURIComponent(mdContent)}`;
        const jsonDataUrl = `data:application/json;charset=utf-8,${encodeURIComponent(jsonContent)}`;
        const attendanceDataUrl = `data:text/csv;charset=utf-8,${encodeURIComponent(attendanceCsv)}`;

        // Keep status as FINALIZING until background confirms download completion
        await recorderDB.updateSessionStatus(finishedSessionId, 'FINALIZING', endedAt);

        const savePayload = {
          type: 'OFFSCREEN_SAVE',
          sessionId: finishedSessionId,
          meetingId: meetingId || 'google-meet',
          startedAt: sessionStartTime,
          endedAt,
          durationMs,
          attendeeCount: sessionAttendance.length,
          transcriptPreview: txtContent.slice(0, 4000),
          fullTranscript: txtContent,
          streamedToDisk,
          bytesWritten,
          videoBlobUrl,
          videoFilename,
          txtBlobUrl,
          txtDataUrl,
          txtFilename,
          vttBlobUrl,
          vttDataUrl,
          vttFilename,
          srtBlobUrl,
          srtDataUrl,
          srtFilename,
          mdBlobUrl,
          mdDataUrl,
          mdFilename,
          jsonBlobUrl,
          jsonDataUrl,
          jsonFilename,
          attendanceBlobUrl,
          attendanceDataUrl,
          attendanceFilename,
        };

        lastSavePayload = savePayload;

        // Transmit save instructions to background via runtime.sendMessage (reliably wakes suspended MV3 SW),
        // falling back to port only if sendMessage wasn't acknowledged.
        for (let attempt = 0; attempt < 4; attempt++) {
          let acked = false;
          try {
            const res = await chrome.runtime.sendMessage(savePayload);
            if (res?.ok) acked = true;
          } catch {}
          if (acked) break;
          try {
            getPort().postMessage(savePayload);
          } catch {}
          await new Promise((r) => setTimeout(r, 250));
        }

        log('OFFSCREEN_SAVE dispatched for video, text transcript, subtitles, and attendance sheet');
      } catch (err: any) {
        log('Finalization error:', err);
        emitEvent({
          type: 'RECORDING_ERROR',
          code: 'FINALIZATION_FAILED',
          sessionId: finishedSessionId,
          error: String(err?.message || err),
          tabId: activeTabId,
        });
      } finally {
        pendingChunkWrites.clear();
        pendingAttendance = [];
        // Completely release all capture tracks so Chrome immediately un-mutes
        // native tab audio and clears active capture state for subsequent recordings.
        cleanupStreams();
        clearCaptionBuffer();
        if (activeDiskStream) {
          void abortDiskStream(activeDiskStream);
          activeDiskStream = null;
        }
        capturing = false;
        isPaused = false;
        activeSessionId = null;
        activeTabId = null;
        activeMeetingId = 'google-meet';
        sessionStartTime = 0;
        totalPausedTime = 0;
        lastPauseTime = 0;
        pushState(false, { startedAt: 0, realStartTime: 0 });
        safeResolveSessionDone();
      }
    })();
  };

  // Auto-stop if video track ends (tab navigated / closed)
  videoTracks[0]?.addEventListener('ended', () => {
    log('Captured tab video track ended');
    if (mediaRecorder && capturing) {
      try {
        if (mediaRecorder.state === 'recording' || mediaRecorder.state === 'paused') {
          if (mediaRecorder.state === 'recording') {
            try {
              mediaRecorder.requestData();
            } catch {}
          }
          mediaRecorder.stop();
        }
      } catch {}
    }
  });

  await initPromise;
}

/**
 * Clean up lingering tab audio passthrough resources.
 * Called when the tab audio track ends naturally (tab closed / navigated) or when starting a new recording.
 */
function cleanupTabPassthrough() {
  try {
    currentTabStream?.getTracks().forEach((t) => t.stop());
  } catch {}
  try {
    tabAudioMediaStream?.getTracks().forEach((t) => t.stop());
  } catch {}
  try {
    tabAudioSourceNode?.disconnect();
  } catch {}
  try {
    audioContext?.close().catch?.(() => {});
  } catch {}
  currentTabStream = null;
  tabAudioMediaStream = null;
  tabAudioSourceNode = null;
  audioContext = null;
  log('Tab audio passthrough cleaned up');
}

/**
 * Cleanly stops all capture tracks and disconnects Web Audio nodes so Chrome
 * immediately restores native tab audio and clears active capture state.
 */
function cleanupStreams() {
  try {
    currentMixedStream?.getTracks().forEach((t) => t.stop());
  } catch {}
  try {
    currentTabStream?.getTracks().forEach((t) => t.stop());
  } catch {}
  try {
    tabAudioMediaStream?.getTracks().forEach((t) => t.stop());
  } catch {}
  try {
    currentMicStream?.getTracks().forEach((t) => t.stop());
  } catch {}
  try {
    micAudioMediaStream?.getTracks().forEach((t) => t.stop());
  } catch {}
  try {
    currentMicTrack?.stop();
  } catch {}

  try {
    tabAudioSourceNode?.disconnect();
  } catch {}
  try {
    micAudioSourceNode?.disconnect();
  } catch {}
  try {
    micGainNode?.disconnect();
  } catch {}
  try {
    audioContext?.close().catch?.(() => {});
  } catch {}

  currentTabStream = null;
  tabAudioMediaStream = null;
  tabAudioSourceNode = null;
  audioContext = null;
  currentMicStream = null;
  micAudioMediaStream = null;
  micAudioSourceNode = null;
  mixedDestNode = null;
  currentMixedStream = null;
  currentMicTrack = null;
  micGainNode = null;
  mediaRecorder = null;
  isMeetMuted = false;
}

let pendingAttendance: AttendeeRecord[] = [];
let pendingCaptionBatch: Array<{ sessionId: string; relativeTimeMs: number; speaker: string; text: string }> = [];
let captionFlushTimer: ReturnType<typeof setTimeout> | null = null;

function clearCaptionBuffer(): void {
  if (captionFlushTimer) {
    clearTimeout(captionFlushTimer);
    captionFlushTimer = null;
  }
  pendingCaptionBatch = [];
}

async function flushCaptionBuffer(): Promise<void> {
  if (captionFlushTimer) {
    clearTimeout(captionFlushTimer);
    captionFlushTimer = null;
  }
  if (!pendingCaptionBatch.length) return;
  const batch = pendingCaptionBatch;
  pendingCaptionBatch = [];
  try {
    await recorderDB.writeCaptionsBatch(batch);
  } catch (err) {
    log('Caption batch write failed, retrying once:', err);
    try {
      await new Promise((r) => setTimeout(r, 250));
      await recorderDB.writeCaptionsBatch(batch);
    } catch (err2) {
      log('Caption batch write retry failed:', err2);
    }
  }
}

function mergeAttendance(existing: AttendeeRecord[], incoming: AttendeeRecord[]): AttendeeRecord[] {
  const map = new Map<string, AttendeeRecord>();
  const mergeRecord = (inc: AttendeeRecord) => {
    if (!inc) return;
    const key = normalizeAttendeeKey(inc.name || inc.id);
    if (!key) return;
    const prev = map.get(key);
    if (prev) {
      const firstSeen = Math.min(prev.firstSeen || inc.firstSeen, inc.firstSeen || prev.firstSeen);
      const lastSeen = Math.max(prev.lastSeen || inc.lastSeen, inc.lastSeen || prev.lastSeen);
      const spokeCount = Math.max(prev.spokeCount || 0, inc.spokeCount || 0);
      const lastSpokeAt = Math.max(prev.lastSpokeAt || 0, inc.lastSpokeAt || 0) || null;
      // Only sum durations when the incoming record is a disjoint session after an absence gap;
      // otherwise incoming is a newer snapshot of the same session so take the max.
      const isDisjointSession =
        (inc.firstSeen || 0) > (prev.lastSeen || 0) + ATTENDANCE_ABSENCE_GAP_MS ||
        (prev.firstSeen || 0) > (inc.lastSeen || 0) + ATTENDANCE_ABSENCE_GAP_MS;
      const durationMs = isDisjointSession
        ? (prev.durationMs || 0) + (inc.durationMs || 0)
        : Math.max(prev.durationMs || 0, inc.durationMs || 0);
      const name = inc.name && inc.name.length >= (prev.name?.length || 0) ? inc.name : prev.name;
      map.set(key, {
        id: key,
        name,
        firstSeen,
        lastSeen,
        durationMs,
        spokeCount,
        lastSpokeAt,
        isHost: !!(prev.isHost || inc.isHost),
      });
    } else {
      map.set(key, { ...inc, id: key });
    }
  };

  for (const a of existing) {
    mergeRecord(a);
  }
  for (const inc of incoming) {
    mergeRecord(inc);
  }
  return Array.from(map.values());
}

function stopRecording(attendance?: AttendeeRecord[]) {
  if (Array.isArray(attendance) && attendance.length > 0) {
    pendingAttendance = mergeAttendance(pendingAttendance, attendance);
  }
  if (!mediaRecorder) {
    log('Stop called but no mediaRecorder instance exists');
    return;
  }
  try {
    if (mediaRecorder.state === 'recording' || mediaRecorder.state === 'paused') {
      if (mediaRecorder.state === 'recording') {
        try {
          mediaRecorder.requestData();
        } catch {}
      }
      mediaRecorder.stop();
      log('mediaRecorder.stop() successfully executed');
    } else {
      log(`stopRecording called but mediaRecorder state is already ${mediaRecorder.state}`);
    }
  } catch (e) {
    log('Error stopping mediaRecorder', e);
    throw e;
  }
}

function revokeSessionResources(msg: any): void {
  for (const key of [
    'videoBlobUrl',
    'txtBlobUrl',
    'vttBlobUrl',
    'srtBlobUrl',
    'mdBlobUrl',
    'jsonBlobUrl',
    'attendanceBlobUrl',
  ]) {
    if (typeof msg?.[key] === 'string') {
      try {
        URL.revokeObjectURL(msg[key]);
      } catch {}
    }
  }
  if (typeof msg?.sessionId === 'string') {
    if (lastSavePayload?.sessionId === msg.sessionId) {
      lastSavePayload = null;
    }
    log(`Revoked in-memory object URLs for session ${msg.sessionId} (preserved in IndexedDB)`);
  }
}

async function handleUpdateSessionStatus(msg: any): Promise<{ ok: boolean; error?: string }> {
  const sessionId = msg?.sessionId;
  const status = msg?.status;
  if (typeof sessionId !== 'string' || !sessionId) {
    return { ok: false, error: 'Missing sessionId' };
  }
  if (typeof status !== 'string' || !status) {
    return { ok: false, error: 'Missing status' };
  }
  const endedAt = typeof msg?.endedAt === 'number' ? msg.endedAt : undefined;
  try {
    await recorderDB.updateSessionStatus(sessionId, status as any, endedAt);
    log(`Updated session ${sessionId} status -> ${status}`);
    return { ok: true };
  } catch (err: any) {
    log(`Failed to update session ${sessionId} status -> ${status}:`, err);
    return { ok: false, error: String(err?.message || err) };
  }
}

// Port RPC listener — attached to every new port (including reconnections)
function attachRpcListener(port: chrome.runtime.Port): void {
  port.onMessage.addListener(async (msg: any) => {
    try {
      if (msg?.type === 'OFFSCREEN_START') {
        const streamId = msg.streamId as string | undefined;
        const source = msg.source as 'tab' | 'desktop' | undefined;
        const meetingId = (msg.meetingId as string | undefined) || 'google-meet';
        const initialMuted = typeof msg.initialMuted === 'boolean' ? msg.initialMuted : false;
        if (!streamId || !source) return respond(msg, { ok: false, error: 'Missing streamId or source' });

        try {
          if (capturing) {
            return respond(msg, { ok: false, error: 'Already recording' });
          }
          pendingAttendance = [];
          lastSavePayload = null;
          finalizePromise = null;
          sessionDonePromise = null;
          resolveSessionDone = null;
          activeTabId = typeof msg.tabId === 'number' ? msg.tabId : null;
          activeMeetingId = meetingId;
          isMeetMuted = initialMuted;
          log(`OFFSCREEN_START initialized with isMeetMuted=${isMeetMuted}, tabId=${activeTabId}`);
          await prepareAndRecord(streamId, source, meetingId, msg.settings);
          return respond(msg, {
            ok: true,
            sessionId: activeSessionId,
            startedAt: getEffectiveStartTime(),
            realStartTime: sessionStartTime,
          });
        } catch (e: any) {
          cleanupStreams();
          clearCaptionBuffer();
          if (activeDiskStream) {
            void abortDiskStream(activeDiskStream);
            activeDiskStream = null;
          }
          capturing = false;
          isPaused = false;
          activeSessionId = null;
          activeTabId = null;
          activeMeetingId = 'google-meet';
          sessionStartTime = 0;
          totalPausedTime = 0;
          lastPauseTime = 0;
          pushState(false, { startedAt: 0, realStartTime: 0 });
          return respond(msg, { ok: false, error: `${e?.name || 'Error'}: ${e?.message || e}` });
        }
      }

      if (msg?.type === 'OFFSCREEN_STOP') {
        try {
          const hadActiveRecorder = !!mediaRecorder;
          stopRecording(msg?.attendance);
          if (finalizePromise) {
            await finalizePromise.catch(() => {});
          } else if (hadActiveRecorder && sessionDonePromise) {
            // mediaRecorder.stop() triggers onstop asynchronously; wait for it to finish saving
            await Promise.race([
              sessionDonePromise.catch(() => {}),
              new Promise<void>((resolve) => setTimeout(resolve, 25000)),
            ]);
          }
          return respond(msg, { ok: true, savePayload: lastSavePayload });
        } catch (e: any) {
          return respond(msg, { ok: false, error: String(e?.message || e) });
        }
      }

      if (msg?.type === 'OFFSCREEN_PAUSE') {
        try {
          if (!mediaRecorder) throw new Error('Not recording');
          if (mediaRecorder.state === 'paused') {
            return respond(msg, { ok: true });
          }
          if (mediaRecorder.state !== 'recording') throw new Error('Not recording');
          try {
            mediaRecorder.requestData();
          } catch {}
          mediaRecorder.pause();
          isPaused = true;
          lastPauseTime = Date.now();
          pushState(true, {
            sessionId: activeSessionId,
            startedAt: getEffectiveStartTime(),
            realStartTime: sessionStartTime,
            paused: true,
          });
          log('mediaRecorder.pause() executed');
          return respond(msg, { ok: true });
        } catch (e: any) {
          return respond(msg, { ok: false, error: String(e?.message || e) });
        }
      }

      if (msg?.type === 'OFFSCREEN_RESUME') {
        try {
          if (!mediaRecorder) throw new Error('Not recording');
          if (audioContext && audioContext.state === 'suspended') {
            audioContext.resume().catch(() => {});
          }
          if (mediaRecorder.state === 'recording') {
            return respond(msg, { ok: true });
          }
          if (mediaRecorder.state !== 'paused') throw new Error('Not paused');
          mediaRecorder.resume();
          if (lastPauseTime > 0) {
            totalPausedTime += Date.now() - lastPauseTime;
            lastPauseTime = 0;
          }
          isPaused = false;
          pushState(true, {
            sessionId: activeSessionId,
            startedAt: getEffectiveStartTime(),
            realStartTime: sessionStartTime,
            paused: false,
          });
          log('mediaRecorder.resume() executed');
          return respond(msg, { ok: true });
        } catch (e: any) {
          return respond(msg, { ok: false, error: String(e?.message || e) });
        }
      }

      if (msg?.type === 'OFFSCREEN_STATUS') {
        return respond(msg, {
          recording: capturing,
          paused: isPaused,
          sessionId: activeSessionId,
          tabId: activeTabId,
          meetingId: activeMeetingId,
          startedAt: getEffectiveStartTime(),
          realStartTime: sessionStartTime,
          chunkCount: recordedChunks,
          totalBytes: recordedBytes,
          failedChunkCount,
          attendance: pendingAttendance,
        });
      }

      if (msg?.type === 'OFFSCREEN_SYNC_ATTENDANCE') {
        if (Array.isArray(msg.attendance) && msg.attendance.length > 0) {
          pendingAttendance = mergeAttendance(pendingAttendance, msg.attendance);
          if (activeSessionId) {
            recorderDB.saveAttendance(activeSessionId, pendingAttendance).catch(() => {});
          }
        }
        return;
      }

      // FR-AV-3: Google Meet Mute Sync
      if (msg?.type === 'MEET_MUTE_TOGGLED') {
        const isMuted = !!msg.isMuted;
        isMeetMuted = isMuted;
        log(`Meet mute event received: ${isMuted ? 'MUTED' : 'UNMUTED'}`);
        updateMicState();
        return;
      }

      if (msg?.type === 'MIC_SETTING_TOGGLED') {
        isMicEnabledBySetting = !!msg.enabled;
        log(`Mic setting event received: enabled=${isMicEnabledBySetting}`);
        updateMicState();
        return;
      }

      // FR-CAP-2: Scraped Caption Ingestion (batched in a single IDB transaction every 500ms)
      if (msg?.type === 'CAPTION_RECORD' && activeSessionId) {
        const relativeTimeMs = getActiveDuration();
        pendingCaptionBatch.push({
          sessionId: activeSessionId,
          relativeTimeMs,
          speaker: msg.speaker || 'Speaker',
          text: msg.text || '',
        });
        if (!captionFlushTimer) {
          captionFlushTimer = setTimeout(() => {
            void flushCaptionBuffer();
          }, 500);
        }
        return;
      }

      // In-memory Blob URL revocation (sessions remain recoverable in IndexedDB)
      if (msg?.type === 'REVOKE_BLOB_URL') {
        revokeSessionResources(msg);
        return;
      }

      if (msg?.type === 'UPDATE_SESSION_STATUS') {
        const result = await handleUpdateSessionStatus(msg);
        return respond(msg, result);
      }

      if (msg?.type === 'OFFSCREEN_CLEANUP_STREAMS') {
        cleanupStreams();
        clearCaptionBuffer();
        if (activeDiskStream) {
          void abortDiskStream(activeDiskStream);
          activeDiskStream = null;
        }
        capturing = false;
        isPaused = false;
        activeSessionId = null;
        activeTabId = null;
        activeMeetingId = 'google-meet';
        sessionStartTime = 0;
        totalPausedTime = 0;
        lastPauseTime = 0;
        pushState(false, { startedAt: 0, realStartTime: 0 });
        safeResolveSessionDone();
        return respond(msg, { ok: true });
      }

      if (msg?.type === 'HEARTBEAT') {
        if (audioContext && audioContext.state === 'suspended') {
          audioContext.resume().catch(() => {});
        }
        return;
      }
    } catch (e) {
      console.error('[offscreen] Port message handler error', e);
      respond(msg, { ok: false, error: String(e) });
    }
  });
}

// Establish initial port (attachRpcListener is called inside connectPort)
getPort();

// Broadcast listener
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  try {
    if (msg?.type === 'OFFSCREEN_PING') {
      sendResponse({ ok: true, via: 'onMessage' });
      return false;
    }
    if (msg?.type === 'OFFSCREEN_CONNECT') {
      connectPort();
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === 'REVOKE_BLOB_URL') {
      revokeSessionResources(msg);
      sendResponse({ ok: true });
      return false;
    }
    if (msg?.type === 'UPDATE_SESSION_STATUS') {
      handleUpdateSessionStatus(msg)
        .then((res) => sendResponse(res))
        .catch((e) => sendResponse({ ok: false, error: String(e) }));
      return true;
    }
  } catch (e) {
    sendResponse({ ok: false, error: String(e) });
    return false;
  }
  return false;
});
