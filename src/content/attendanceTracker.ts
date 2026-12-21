// src/content/attendanceTracker.ts
// Deduplicated participant attendance & speaking tracker for Google Meet & Cisco Webex.

import { ATTENDANCE_ABSENCE_GAP_MS, normalizeAttendeeKey, type AttendeeRecord } from '../db';

const attendanceMap = new Map<string, AttendeeRecord>();
let prevScanKeys = new Set<string>();
let currentScanKeys: Set<string> | null = null;

export function getAttendanceList(): AttendeeRecord[] {
  return Array.from(attendanceMap.values());
}

export function getAttendanceCount(): number {
  return attendanceMap.size;
}

export function resetAttendance(): void {
  attendanceMap.clear();
  prevScanKeys.clear();
}

export function registerParticipant(rawName: string, isHost?: boolean): void {
  if (!rawName) return;
  const cleanName = rawName.trim();
  const lower = cleanName.toLowerCase();

  if (
    !cleanName ||
    cleanName.length < 2 ||
    lower === 'you' ||
    lower === 'presentation' ||
    lower.startsWith('presentation (') ||
    lower.startsWith('présentation (') ||
    lower.startsWith('presentación (') ||
    lower.startsWith('präsentation (') ||
    lower.startsWith('apresentação (') ||
    lower === 'everyone' ||
    lower.includes('show everyone') ||
    lower.includes('meeting details') ||
    lower.includes('turn on') ||
    lower.includes('turn off') ||
    lower.includes('more options') ||
    lower.startsWith('pin ') ||
    lower.startsWith('unpin ') ||
    lower.startsWith('mute ') ||
    lower === 'host' ||
    lower === 'contributor' ||
    /^\d+\s+others?$/i.test(cleanName) ||
    /^\d+$/.test(cleanName)
  ) {
    return;
  }

  const canonicalKey = normalizeAttendeeKey(cleanName);
  if (!canonicalKey) return;
  if (currentScanKeys) {
    currentScanKeys.add(canonicalKey);
  }

  const displayName =
    cleanName
      .replace(
        /\s*\((you|presentation|guest|external|host|meeting host|présentation|presentación|präsentation|apresentação|tu|vous|du)\)\s*/gi,
        ''
      )
      .replace(/\s+/g, ' ')
      .trim() || cleanName;

  const now = Date.now();
  const existing = attendanceMap.get(canonicalKey);
  if (existing) {
    const gap = Math.max(0, now - existing.lastSeen);
    const wasInPrevScan = prevScanKeys.has(canonicalKey);
    if (wasInPrevScan || gap <= ATTENDANCE_ABSENCE_GAP_MS) {
      existing.durationMs += gap;
    }
    existing.lastSeen = now;
    if (isHost) existing.isHost = true;
    if (displayName.length > existing.name.length && !displayName.toLowerCase().includes('presentation')) {
      existing.name = displayName;
    }
  } else {
    attendanceMap.set(canonicalKey, {
      id: canonicalKey,
      name: displayName,
      firstSeen: now,
      lastSeen: now,
      durationMs: 0,
      spokeCount: 0,
      lastSpokeAt: null,
      isHost: !!isHost,
    });
  }
}

export function registerSpeaker(speakerName: string): void {
  if (!speakerName) return;
  const trimmed = speakerName.trim();
  if (!trimmed || trimmed.toLowerCase() === 'speaker') return;

  registerParticipant(trimmed);
  const canonicalKey = normalizeAttendeeKey(trimmed);

  const att = attendanceMap.get(canonicalKey);
  if (att) {
    att.spokeCount++;
    att.lastSpokeAt = Date.now();
  }
}

export function scanParticipants(isInCall: boolean): void {
  const scanKeys = new Set<string>();
  currentScanKeys = scanKeys;
  try {
    if (!isInCall) return;

    const selfEls = document.querySelectorAll<HTMLElement>('[data-self-name]');
    for (const el of selfEls) {
      const selfName = el.getAttribute('data-self-name');
      if (selfName) registerParticipant(selfName);
    }

    const participantTiles = document.querySelectorAll<HTMLElement>(
      '[data-participant-id], [data-requested-participant-id]'
    );
    for (const tile of participantTiles) {
      const nameEl = tile.querySelector<HTMLElement>(
        'div.notranslate, span.XEazBc, span.zWGUib, [data-self-name], [aria-label]'
      );
      const nameText =
        nameEl?.getAttribute('data-self-name') ||
        nameEl?.getAttribute('aria-label') ||
        nameEl?.textContent ||
        tile.getAttribute('aria-label');
      if (nameText) {
        registerParticipant(nameText);
      }
    }

    const listItems = document.querySelectorAll<HTMLElement>(
      'div[role="list"][aria-label*="participant" i] div[role="listitem"], ' +
        'div[role="list"][aria-label*="people" i] div[role="listitem"], ' +
        'div[role="list"][aria-label*="persona" i] div[role="listitem"], ' +
        'div[role="list"][aria-label*="teilnehmer" i] div[role="listitem"], ' +
        'div[aria-label*="Everyone" i] div[role="listitem"], ' +
        'div[role="tabpanel"] div[role="listitem"], ' +
        'aside div[role="list"] div[role="listitem"]'
    );
    for (const item of listItems) {
      const nameSpan = item.querySelector<HTMLElement>('span.zWGUib, span[aria-label], span[jsname], span');
      const nameText = nameSpan?.getAttribute('aria-label') || nameSpan?.textContent;
      if (nameText) {
        const isHost = item.textContent?.toLowerCase().includes('host') || false;
        registerParticipant(nameText, isHost);
      }
    }

    const nameBadges = document.querySelectorAll<HTMLElement>('div[data-allocation-id] span, div.poVWob');
    for (const badge of nameBadges) {
      const badgeText = badge.textContent?.trim();
      if (badgeText) registerParticipant(badgeText);
    }
  } catch (err) {
    console.warn('[MeetContentScript] scanParticipants error:', err);
  } finally {
    prevScanKeys = scanKeys;
    currentScanKeys = null;
  }
}

export function restoreAttendanceRecords(records?: AttendeeRecord[]): void {
  if (!Array.isArray(records)) return;
  for (const r of records) {
    if (!r) continue;
    const key = normalizeAttendeeKey(r.name || r.id);
    if (!key) continue;
    const existing = attendanceMap.get(key);
    if (existing) {
      const isDisjointSession =
        (r.firstSeen || 0) > (existing.lastSeen || 0) + ATTENDANCE_ABSENCE_GAP_MS ||
        (existing.firstSeen || 0) > (r.lastSeen || 0) + ATTENDANCE_ABSENCE_GAP_MS;
      existing.firstSeen = Math.min(existing.firstSeen || r.firstSeen, r.firstSeen || existing.firstSeen);
      existing.lastSeen = Math.max(existing.lastSeen || r.lastSeen, r.lastSeen || existing.lastSeen);
      existing.durationMs = isDisjointSession
        ? (existing.durationMs || 0) + (r.durationMs || 0)
        : Math.max(existing.durationMs || 0, r.durationMs || 0);
      existing.spokeCount = Math.max(existing.spokeCount || 0, r.spokeCount || 0);
      existing.lastSpokeAt = Math.max(existing.lastSpokeAt || 0, r.lastSpokeAt || 0) || null;
      if (r.isHost) existing.isHost = true;
    } else {
      attendanceMap.set(key, { ...r, id: key });
    }
  }
}
