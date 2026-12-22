// src/db.ts
// MeetRecorderDB: Local-first IndexedDB engine for crash-proof chunking, WebVTT captions, and session recovery.

export const ATTENDANCE_ABSENCE_GAP_MS = 15000;

export const SUPPORTED_MEETING_URL_PATTERNS = ['https://meet.google.com/*', 'https://*.webex.com/*'];

export function isWebexUrl(urlStr?: string): boolean {
  if (!urlStr) return false;
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return host === 'webex.com' || host.endsWith('.webex.com');
  } catch {
    return false;
  }
}

export function isSupportedMeetingUrl(urlStr?: string): boolean {
  if (!urlStr) return false;
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    return host === 'meet.google.com' || host === 'webex.com' || host.endsWith('.webex.com');
  } catch {
    return false;
  }
}

export function extractMeetingIdFromUrl(urlStr?: string): string | null {
  if (!urlStr) return null;
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    if (host === 'meet.google.com') {
      const path = u.pathname.replace(/^\/+|\/+$/g, '');
      if (!path || path === 'landing' || path === 'new' || path.startsWith('_meet')) {
        return null;
      }
      const parts = path.split('/');
      const code = parts[parts.length - 1];
      if (code && code.length >= 3 && code !== 'landing') {
        return code;
      }
      return null;
    }
    if (host === 'webex.com' || host.endsWith('.webex.com')) {
      const mtid = u.searchParams.get('MTID') || u.searchParams.get('meetingId');
      if (mtid && mtid.trim().length >= 3) {
        return `webex-${mtid.trim().slice(0, 24)}`;
      }
      const parts = u.pathname
        .replace(/^\/+|\/+$/g, '')
        .split('/')
        .filter(Boolean);
      const last = parts[parts.length - 1];
      if (last && last.length >= 3 && !['wbxmjs', 'join', 'meet', 'webappng'].includes(last.toLowerCase())) {
        return `webex-${last.slice(0, 32)}`;
      }
      return 'cisco-webex';
    }
    return null;
  } catch {
    return null;
  }
}

export function normalizeAttendeeKey(name: string): string {
  return name
    .toLowerCase()
    .replace(
      /\s*\((you|presentation|guest|external|host|meeting host|présentation|presentación|präsentation|apresentação|tu|vous|du)\)\s*/gi,
      ''
    )
    .replace(/\s+/g, ' ')
    .trim();
}

export interface AttendeeRecord {
  id: string;
  name: string;
  firstSeen: number;
  lastSeen: number;
  durationMs: number;
  spokeCount: number;
  lastSpokeAt: number | null;
  isHost?: boolean;
}

export interface SessionRecord {
  sessionId: string;
  meetingId: string;
  startedAt: number;
  endedAt: number | null;
  status: 'RECORDING' | 'FINALIZING' | 'DOWNLOAD_FAILED' | 'COMPLETED' | 'PURGED';
  mimeType: string;
  chunkCount: number;
  totalBytes: number;
  attendance?: AttendeeRecord[];
}

interface ChunkRecord {
  id?: number;
  sessionId: string;
  sequence: number;
  timestamp: number;
  data: Blob;
  byteSize: number;
}

interface CaptionRecord {
  id?: number;
  sessionId: string;
  relativeTimeMs: number;
  speaker: string;
  text: string;
}

const DB_NAME = 'MeetRecorderDB';
const DB_VERSION = 3;

class RecorderDatabase {
  private dbPromise: Promise<IDBDatabase> | null = null;

  public getDB(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;

    this.dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);

      req.onupgradeneeded = () => {
        const db = req.result;

        // Sessions store
        if (!db.objectStoreNames.contains('sessions')) {
          const sessionsStore = db.createObjectStore('sessions', { keyPath: 'sessionId' });
          sessionsStore.createIndex('by_status', 'status', { unique: false });
        }

        // Chunks store
        if (!db.objectStoreNames.contains('chunks')) {
          const chunksStore = db.createObjectStore('chunks', { keyPath: 'id', autoIncrement: true });
          chunksStore.createIndex('by_session', 'sessionId', { unique: false });
          chunksStore.createIndex('by_session_seq', ['sessionId', 'sequence'], { unique: true });
        }

        // Captions store
        if (!db.objectStoreNames.contains('captions')) {
          const captionsStore = db.createObjectStore('captions', { keyPath: 'id', autoIncrement: true });
          captionsStore.createIndex('by_session', 'sessionId', { unique: false });
        }

        // File System Access API directory handles store (v3)
        if (!db.objectStoreNames.contains('handles')) {
          db.createObjectStore('handles', { keyPath: 'key' });
        }
      };

      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          try {
            db.close();
          } catch {}
          this.dbPromise = null;
        };
        db.onclose = () => {
          this.dbPromise = null;
        };
        resolve(db);
      };
      req.onblocked = () => {
        console.warn(
          '[MeetRecorderDB] Database upgrade blocked by another open extension page/tab. Close other extension views to continue.'
        );
      };
      req.onerror = () => {
        this.dbPromise = null;
        reject(req.error);
      };
    });

    return this.dbPromise;
  }

  // --- Session Management ---

  public async createSession(sessionId: string, meetingId: string, mimeType: string): Promise<SessionRecord> {
    const db = await this.getDB();
    const session: SessionRecord = {
      sessionId,
      meetingId,
      startedAt: Date.now(),
      endedAt: null,
      status: 'RECORDING',
      mimeType,
      chunkCount: 0,
      totalBytes: 0,
    };

    return new Promise((resolve, reject) => {
      const tx = db.transaction('sessions', 'readwrite', { durability: 'strict' });
      const store = tx.objectStore('sessions');
      store.put(session);
      tx.oncomplete = () => resolve(session);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  public async getSession(sessionId: string): Promise<SessionRecord | null> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('sessions', 'readonly');
      const req = tx.objectStore('sessions').get(sessionId);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  public async updateSessionStatus(
    sessionId: string,
    status: SessionRecord['status'],
    endedAt: number | null = null
  ): Promise<void> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('sessions', 'readwrite', { durability: 'strict' });
      const store = tx.objectStore('sessions');
      const req = store.get(sessionId);

      req.onsuccess = () => {
        const session = req.result as SessionRecord | undefined;
        if (!session) return;
        session.status = status;
        if (endedAt) session.endedAt = endedAt;
        store.put(session);
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  public async getOrphanedSessions(): Promise<SessionRecord[]> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('sessions', 'readonly');
      const store = tx.objectStore('sessions');
      const req = store.getAll();
      req.onsuccess = () => {
        const all: SessionRecord[] = req.result || [];
        resolve(
          all
            .filter((s) => s.status === 'RECORDING' || s.status === 'FINALIZING' || s.status === 'DOWNLOAD_FAILED')
            .sort((a, b) => b.startedAt - a.startedAt)
        );
      };
      req.onerror = () => reject(req.error);
    });
  }

  public async getRecentSessions(limit = 10): Promise<SessionRecord[]> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('sessions', 'readonly');
      const store = tx.objectStore('sessions');
      const req = store.getAll();
      req.onsuccess = () => {
        const all: SessionRecord[] = req.result || [];
        resolve(
          all
            .filter((s) => s.status !== 'PURGED')
            .sort((a, b) => b.startedAt - a.startedAt)
            .slice(0, limit)
        );
      };
      req.onerror = () => reject(req.error);
    });
  }

  public async getAllSessions(): Promise<SessionRecord[]> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('sessions', 'readonly');
      const req = tx.objectStore('sessions').getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  // --- Chunk Management ---

  public async writeChunk(sessionId: string, sequence: number, chunkBlob: Blob): Promise<void> {
    const db = await this.getDB();
    const record: ChunkRecord = {
      sessionId,
      sequence,
      timestamp: Date.now(),
      data: chunkBlob,
      byteSize: chunkBlob.size,
    };

    return new Promise((resolve, reject) => {
      const tx = db.transaction(['chunks', 'sessions'], 'readwrite', { durability: 'strict' });
      const chunkStore = tx.objectStore('chunks');
      const sessionStore = tx.objectStore('sessions');

      chunkStore.put(record);

      const sessReq = sessionStore.get(sessionId);
      sessReq.onsuccess = () => {
        const session = sessReq.result as SessionRecord | undefined;
        if (session) {
          session.chunkCount = Math.max(session.chunkCount, sequence + 1);
          session.totalBytes += chunkBlob.size;
          sessionStore.put(session);
        }
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  /**
   * Assembles all recorded chunks for a session sequentially using an IDBCursor
   * ordered by sequence index into a single Blob.
   */
  public async assembleSessionBlob(sessionId: string, mimeType = 'video/webm'): Promise<Blob> {
    const db = await this.getDB();

    return new Promise((resolve, reject) => {
      const tx = db.transaction('chunks', 'readonly');
      const store = tx.objectStore('chunks');
      const index = store.index('by_session_seq');
      // Bound to this sessionId
      const range = IDBKeyRange.bound([sessionId, 0], [sessionId, Number.MAX_SAFE_INTEGER]);

      const parts: Blob[] = [];
      const req = index.openCursor(range, 'next');

      req.onsuccess = () => {
        const cursor = req.result;
        if (cursor) {
          const val = cursor.value as ChunkRecord;
          if (val && val.data) {
            parts.push(val.data);
          }
          cursor.continue();
        } else {
          // Finished cursor iteration
          try {
            const assembled = new Blob(parts, { type: mimeType });
            resolve(assembled);
          } catch (err) {
            reject(err);
          }
        }
      };

      req.onerror = () => reject(req.error);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted while assembling session blob'));
    });
  }

  // --- Caption Management ---

  public async writeCaption(sessionId: string, relativeTimeMs: number, speaker: string, text: string): Promise<void> {
    return this.writeCaptionsBatch([{ sessionId, relativeTimeMs, speaker, text }]);
  }

  /**
   * Writes multiple captions in a single IndexedDB transaction to reduce write overhead during fast speech.
   */
  public async writeCaptionsBatch(
    records: Array<{ sessionId: string; relativeTimeMs: number; speaker: string; text: string }>
  ): Promise<void> {
    if (!records.length) return;
    const db = await this.getDB();

    return new Promise((resolve, reject) => {
      const tx = db.transaction('captions', 'readwrite');
      const store = tx.objectStore('captions');
      for (const r of records) {
        const record: CaptionRecord = {
          sessionId: r.sessionId,
          relativeTimeMs: r.relativeTimeMs,
          speaker: r.speaker.trim(),
          text: r.text.trim(),
        };
        store.put(record);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  public async getCaptions(sessionId: string): Promise<CaptionRecord[]> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('captions', 'readonly');
      const store = tx.objectStore('captions');
      const index = store.index('by_session');
      const req = index.getAll(sessionId);
      req.onsuccess = () => {
        const records: CaptionRecord[] = req.result || [];
        records.sort((a, b) => a.relativeTimeMs - b.relativeTimeMs);
        resolve(records);
      };
      req.onerror = () => reject(req.error);
    });
  }

  /**
   * Generates a standard WebVTT formatted string from stored captions.
   */
  public async generateWebVTT(sessionId: string): Promise<string> {
    const captions = await this.getCaptions(sessionId);
    if (!captions.length) return 'WEBVTT\n\nNOTE No captions recorded\n';

    let vtt = 'WEBVTT - Google Meet Transcript\n\n';

    const formatVttTime = (ms: number): string => {
      const totalSec = Math.floor(ms / 1000);
      const hours = Math.floor(totalSec / 3600);
      const mins = Math.floor((totalSec % 3600) / 60);
      const secs = totalSec % 60;
      const millis = ms % 1000;
      return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
    };

    for (let i = 0; i < captions.length; i++) {
      const c = captions[i];
      const startMs = Math.max(0, c.relativeTimeMs);
      // If there's a next caption, estimate end time up to 5s max, or default duration of 3s
      const nextTime = i + 1 < captions.length ? captions[i + 1].relativeTimeMs : startMs + 3000;
      const endMs = Math.min(startMs + 7000, Math.max(startMs + 1500, nextTime));

      const safeSpeaker = c.speaker
        .replace(/[<>]/g, '')
        .replace(/-->/g, '->')
        .replace(/[\r\n]+/g, ' ')
        .trim();
      const safeText = c.text
        .replace(/-->/g, '->')
        .replace(/[\r\n]+/g, ' ')
        .trim();
      vtt += `${i + 1}\n`;
      vtt += `${formatVttTime(startMs)} --> ${formatVttTime(endMs)}\n`;
      vtt += `<v ${safeSpeaker}>${safeText}\n\n`;
    }

    return vtt;
  }

  /**
   * Generates a human-readable timestamped plain text transcript from stored captions.
   */
  public async generatePlainText(sessionId: string): Promise<string> {
    const captions = await this.getCaptions(sessionId);
    if (!captions.length) return 'No captions recorded for this session.\n';

    const session = await this.getSession(sessionId);
    const dateStr = session ? new Date(session.startedAt).toLocaleString() : new Date().toLocaleString();
    const meetingTitle = session?.meetingId || 'Google Meet';

    let txt = `Google Meet Transcript - ${meetingTitle}\n`;
    txt += `Date: ${dateStr}\n`;
    txt += `Session: ${sessionId}\n`;
    txt += '------------------------------------------------------------\n\n';

    const formatTime = (ms: number): string => {
      const totalSec = Math.floor(ms / 1000);
      const hours = Math.floor(totalSec / 3600);
      const mins = Math.floor((totalSec % 3600) / 60);
      const secs = totalSec % 60;
      if (hours > 0) {
        return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
      }
      return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
    };

    for (const c of captions) {
      txt += `[${formatTime(c.relativeTimeMs)}] ${c.speaker}: ${c.text}\n`;
    }

    return txt;
  }

  /**
   * Generates a standard SubRip (.srt) subtitle file from stored captions.
   */
  public async generateSRT(sessionId: string): Promise<string> {
    const captions = await this.getCaptions(sessionId);
    if (!captions.length) return '';

    const formatSrtTime = (ms: number): string => {
      const totalSec = Math.floor(ms / 1000);
      const hours = Math.floor(totalSec / 3600);
      const mins = Math.floor((totalSec % 3600) / 60);
      const secs = totalSec % 60;
      const millis = ms % 1000;
      return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(millis).padStart(3, '0')}`;
    };

    let srt = '';
    for (let i = 0; i < captions.length; i++) {
      const c = captions[i];
      const startMs = Math.max(0, c.relativeTimeMs);
      const nextTime = i + 1 < captions.length ? captions[i + 1].relativeTimeMs : startMs + 3000;
      const endMs = Math.min(startMs + 7000, Math.max(startMs + 1500, nextTime));

      const safeSpeaker = c.speaker
        .replace(/-->/g, '->')
        .replace(/[\r\n]+/g, ' ')
        .trim();
      const safeText = c.text
        .replace(/-->/g, '->')
        .replace(/[\r\n]+/g, ' ')
        .trim();
      srt += `${i + 1}\n`;
      srt += `${formatSrtTime(startMs)} --> ${formatSrtTime(endMs)}\n`;
      srt += `${safeSpeaker}: ${safeText}\n\n`;
    }
    return srt;
  }

  /**
   * Generates structured Markdown meeting notes (.md) with metadata, attendance, and transcript.
   */
  public async generateMarkdown(
    sessionId: string,
    attendance?: AttendeeRecord[],
    sessionEnd?: number
  ): Promise<string> {
    const [captions, session] = await Promise.all([this.getCaptions(sessionId), this.getSession(sessionId)]);

    const startedAt = session?.startedAt || Date.now();
    const endedAt = sessionEnd || session?.endedAt || Date.now();
    const meetingTitle = session?.meetingId || 'Google Meet';
    const attList = attendance && attendance.length > 0 ? attendance : session?.attendance || [];

    const formatShort = (ms: number): string => {
      const totalSec = Math.max(0, Math.floor(ms / 1000));
      const h = Math.floor(totalSec / 3600);
      const m = Math.floor((totalSec % 3600) / 60);
      const s = totalSec % 60;
      return h > 0
        ? `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
        : `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
    };

    let md = `# Google Meet Notes — ${meetingTitle}\n\n`;
    md += `- **Date:** ${new Date(startedAt).toLocaleString()}\n`;
    md += `- **Duration:** ${formatShort(Math.max(0, endedAt - startedAt))}\n`;
    md += `- **Session ID:** \`${sessionId}\`\n`;
    md += `- **Attendees:** ${attList.length}\n\n`;

    if (attList.length > 0) {
      md += `## Attendees\n\n`;
      md += `| Name | Spoke Count | Host |\n| --- | ---: | :---: |\n`;
      for (const a of attList) {
        const safeName = a.name.replace(/\|/g, '\\|');
        md += `| ${safeName} | ${a.spokeCount || 0} | ${a.isHost ? 'Yes' : ''} |\n`;
      }
      md += `\n`;
    }

    md += `## Transcript\n\n`;
    if (!captions.length) {
      md += `_No captions recorded for this session._\n`;
    } else {
      for (const c of captions) {
        md += `- **[${formatShort(c.relativeTimeMs)}] ${c.speaker}:** ${c.text}\n`;
      }
    }
    return md;
  }

  /**
   * Generates a structured JSON export with session metadata, attendees, and captions.
   */
  public async generateJSON(sessionId: string, attendance?: AttendeeRecord[], sessionEnd?: number): Promise<string> {
    const [captions, session] = await Promise.all([this.getCaptions(sessionId), this.getSession(sessionId)]);

    const startedAt = session?.startedAt || Date.now();
    const endedAt = sessionEnd || session?.endedAt || Date.now();
    const attList = attendance && attendance.length > 0 ? attendance : session?.attendance || [];

    return JSON.stringify(
      {
        sessionId,
        meetingId: session?.meetingId || 'google-meet',
        startedAt,
        endedAt,
        durationMs: Math.max(0, endedAt - startedAt),
        mimeType: session?.mimeType || 'video/webm',
        attendees: attList,
        captions: captions.map((c) => ({
          relativeTimeMs: c.relativeTimeMs,
          speaker: c.speaker,
          text: c.text,
        })),
      },
      null,
      2
    );
  }

  // --- Attendance Management ---

  public async saveAttendance(sessionId: string, attendance: AttendeeRecord[]): Promise<void> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('sessions', 'readwrite');
      const store = tx.objectStore('sessions');
      const getReq = store.get(sessionId);
      getReq.onsuccess = () => {
        const session: SessionRecord | undefined = getReq.result;
        if (session) {
          session.attendance = attendance;
          store.put(session);
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted while saving attendance'));
    });
  }

  public async getAttendance(sessionId: string): Promise<AttendeeRecord[]> {
    const session = await this.getSession(sessionId);
    return session?.attendance || [];
  }

  /**
   * Generates a fully formatted, Excel-compatible CSV string with UTF-8 BOM.
   * Microsoft Excel opens UTF-8 BOM files seamlessly with full unicode character support.
   */
  public generateAttendanceCSV(
    attendance: AttendeeRecord[],
    meetingTitle: string,
    sessionStart?: number,
    sessionEnd?: number
  ): string {
    const escapeCSV = (val: any): string => {
      let raw = String(val ?? '');
      // Prevent spreadsheet formula injection (=, +, -, @, tab, CR)
      if (/^[=+\-@\t\r]/.test(raw)) {
        raw = `'${raw}`;
      }
      const str = raw.replace(/"/g, '""');
      return `"${str}"`;
    };

    const formatDurationStr = (ms: number): string => {
      const totalSec = Math.max(0, Math.floor(ms / 1000));
      const hours = Math.floor(totalSec / 3600);
      const mins = Math.floor((totalSec % 3600) / 60);
      const secs = totalSec % 60;
      if (hours > 0) {
        return `${hours}h ${mins}m ${secs}s`;
      }
      if (mins > 0) {
        return `${mins}m ${secs}s`;
      }
      return `${secs}s`;
    };

    const startDate = sessionStart ? new Date(sessionStart) : new Date();
    const endDate = sessionEnd ? new Date(sessionEnd) : new Date();
    const totalDurationMs = sessionStart && sessionEnd && sessionEnd >= sessionStart ? sessionEnd - sessionStart : 0;

    // \uFEFF is UTF-8 Byte Order Mark for native Excel UTF-8 recognition
    let csv = '\uFEFF';

    // Summary header section
    csv += `${escapeCSV('Google Meet Attendance Report')}\n`;
    csv += `${escapeCSV('Meeting ID / Subject')},${escapeCSV(meetingTitle || 'Google Meet')}\n`;
    csv += `${escapeCSV('Date')},${escapeCSV(startDate.toLocaleDateString())}\n`;
    csv += `${escapeCSV('Started At')},${escapeCSV(sessionStart ? startDate.toLocaleTimeString() : '--:--')}\n`;
    csv += `${escapeCSV('Ended At')},${escapeCSV(sessionEnd ? endDate.toLocaleTimeString() : '--:--')}\n`;
    csv += `${escapeCSV('Total Duration')},${escapeCSV(totalDurationMs > 0 ? formatDurationStr(totalDurationMs) : '--')}\n`;
    csv += `${escapeCSV('Total Attendees')},${escapeCSV(attendance.length)}\n`;
    csv += `${escapeCSV('Report Generated At')},${escapeCSV(new Date().toLocaleString())}\n`;
    csv += '\n';

    // Data table columns
    const headers = [
      'No.',
      'Attendee Name',
      'First Joined',
      'Last Seen',
      'Duration Attended',
      'Spoke in Meeting?',
      'Caption Entries',
      'Status',
    ];
    csv += headers.map(escapeCSV).join(',') + '\n';

    // Sort attendees: earliest join time first, then alphabetically
    const sorted = [...attendance].sort((a, b) => {
      if (a.firstSeen !== b.firstSeen) return a.firstSeen - b.firstSeen;
      return a.name.localeCompare(b.name);
    });

    sorted.forEach((att, idx) => {
      const joinStr = att.firstSeen ? new Date(att.firstSeen).toLocaleTimeString() : '--:--';
      const lastStr = att.lastSeen ? new Date(att.lastSeen).toLocaleTimeString() : '--:--';
      const durMs = Math.max(0, att.durationMs || 0);
      const durationStr = durMs > 0 ? formatDurationStr(durMs) : '< 1 min';
      const spoke = att.spokeCount > 0 ? `Yes (${att.spokeCount})` : 'No';
      const status = 'Present';

      const row = [idx + 1, att.name, joinStr, lastStr, durationStr, spoke, att.spokeCount, status];
      csv += row.map(escapeCSV).join(',') + '\n';
    });

    return csv;
  }

  // --- File System Access Handles (v3) ---

  public async setHandle(key: string, handle: any): Promise<void> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('handles', 'readwrite');
      tx.objectStore('handles').put({ key, handle, updatedAt: Date.now() });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  public async getHandle(key: string): Promise<any | null> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('handles', 'readonly');
      const req = tx.objectStore('handles').get(key);
      req.onsuccess = () => resolve(req.result?.handle ?? null);
      req.onerror = () => reject(req.error);
    });
  }

  public async deleteHandle(key: string): Promise<void> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('handles', 'readwrite');
      tx.objectStore('handles').delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
  }

  // --- Storage Cleanup ---

  public async deleteSession(sessionId: string): Promise<void> {
    const db = await this.getDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['sessions', 'chunks', 'captions'], 'readwrite');
      tx.objectStore('sessions').delete(sessionId);

      // Delete associated chunks
      const chunkStore = tx.objectStore('chunks');
      const chunkIndex = chunkStore.index('by_session');
      const chunkReq = chunkIndex.openKeyCursor(IDBKeyRange.only(sessionId));
      chunkReq.onsuccess = () => {
        const cursor = chunkReq.result;
        if (cursor) {
          chunkStore.delete(cursor.primaryKey);
          cursor.continue();
        }
      };

      // Delete associated captions
      const captionStore = tx.objectStore('captions');
      const captionIndex = captionStore.index('by_session');
      const captionReq = captionIndex.openKeyCursor(IDBKeyRange.only(sessionId));
      captionReq.onsuccess = () => {
        const cursor = captionReq.result;
        if (cursor) {
          captionStore.delete(cursor.primaryKey);
          cursor.continue();
        }
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted while deleting session'));
    });
  }
}

export const recorderDB = new RecorderDatabase();
