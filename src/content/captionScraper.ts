// src/content/captionScraper.ts
// Resilient multi-tier live caption MutationObserver scraper.

import { ALL_CAPTION_REGION_LABELS } from '../locales';
import { registerParticipant, registerSpeaker } from './attendanceTracker';

interface OpenChunk {
  speaker: string;
  text: string;
  timer: number;
}

const CHUNK_GRACE_MS = 2000;
const prior = new Map<string, OpenChunk>();
const lastSeen = new Map<string, string>();
let captionsPaused = false;

export function setCaptionPaused(paused: boolean): void {
  captionsPaused = paused;
}

const normalize = (pre: string) =>
  pre
    .toLowerCase()
    .replace(/[.,?!'"\u2019]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

function commit(key: string) {
  const entry = prior.get(key);
  if (!entry) return;

  registerSpeaker(entry.speaker);

  chrome.runtime
    .sendMessage({
      type: 'CAPTION_RECORD',
      speaker: entry.speaker,
      text: entry.text,
    })
    .catch(() => {});

  clearTimeout(entry.timer);
  prior.delete(key);
  lastSeen.delete(key);
}

function handleCaption(speakerKey: string, speakerName: string, rawText: string) {
  if (captionsPaused) return;
  const text = rawText.trim();
  if (!text) return;

  registerParticipant(speakerName);

  const norm = normalize(text);
  const prev = lastSeen.get(speakerKey);
  if (prev === norm) return;
  lastSeen.set(speakerKey, norm);

  const existing = prior.get(speakerKey);
  if (!existing) {
    const timer = window.setTimeout(() => commit(speakerKey), CHUNK_GRACE_MS);
    prior.set(speakerKey, { speaker: speakerName, text, timer });
    return;
  }

  existing.text = text;
  existing.speaker = speakerName;
  clearTimeout(existing.timer);
  existing.timer = window.setTimeout(() => commit(speakerKey), CHUNK_GRACE_MS);
}

export function flushPendingCaptions(): void {
  [...prior.keys()].forEach(commit);
}

export function resetCaptions(): void {
  prior.forEach((entry) => clearTimeout(entry.timer));
  prior.clear();
  lastSeen.clear();
}

const KNOWN_CAPTION_TEXT_CLASSES = ['.ygicle', '.nMcdL .ygicle'];
const KNOWN_SPEAKER_CLASSES = ['.NWpY1d'];
const KNOWN_CAPTION_CONTAINER_CLASSES = ['.nMcdL'];

const captionNodeObservers = new Map<HTMLElement, MutationObserver>();
let captionNodeSeq = 0;
let captionRegionObserver: MutationObserver | null = null;

function resolveSpeakerName(cl: HTMLElement): string {
  for (const sel of KNOWN_SPEAKER_CLASSES) {
    const s = cl.querySelector<HTMLElement>(sel);
    if (s?.textContent?.trim()) return s.textContent.trim();
  }
  const partId = cl.getAttribute('data-participant-id');
  const avatarImg = cl.querySelector<HTMLImageElement>('img[alt]');
  return avatarImg?.alt?.trim() || partId || 'Speaker';
}

function scanCaptionNode(cl: HTMLElement) {
  let txtNode: HTMLElement | null = null;

  for (const sel of KNOWN_CAPTION_TEXT_CLASSES) {
    const found = cl.querySelector<HTMLElement>(sel);
    if (found) {
      txtNode = found;
      break;
    }
  }

  let speakerName = resolveSpeakerName(cl);

  if (!txtNode) {
    txtNode =
      cl.querySelector<HTMLElement>('[data-participant-id] + div') ||
      cl.querySelector<HTMLElement>('div[jsname]') ||
      (cl.childElementCount > 0 ? (cl.lastElementChild as HTMLElement) : null);
  }

  if (!txtNode) {
    console.warn('[MeetCaptionScraper] Warning: Caption container found but text node could not be resolved.');
    return;
  }

  if (txtNode.dataset.gmeetRecObserved === 'true') return;
  txtNode.dataset.gmeetRecObserved = 'true';

  const key =
    cl.getAttribute('data-participant-id') || (speakerName !== 'Speaker' ? speakerName : `node-${++captionNodeSeq}`);

  const push = () => {
    if (speakerName === 'Speaker') {
      const updated = resolveSpeakerName(cl);
      if (updated !== 'Speaker') speakerName = updated;
    }
    const trimmed = txtNode?.textContent?.trim() ?? '';
    if (trimmed) handleCaption(key, speakerName, trimmed);
  };

  push();
  const obs = new MutationObserver(push);
  obs.observe(txtNode, { childList: true, subtree: true, characterData: true });
  captionNodeObservers.set(txtNode, obs);
}

export function findCaptionRegion(): HTMLElement | null {
  for (const label of ALL_CAPTION_REGION_LABELS) {
    const el = document.querySelector<HTMLElement>(`div[role="region"][aria-label*="${label}" i]`);
    if (el) return el;
  }
  return null;
}

export function launchCaptionRegionObserver(region: HTMLElement): void {
  captionRegionObserver?.disconnect();

  captionNodeObservers.forEach((obs, node) => {
    try {
      obs.disconnect();
    } catch {}
    delete node.dataset.gmeetRecObserved;
  });
  captionNodeObservers.clear();

  captionRegionObserver = new MutationObserver((mutations) => {
    mutations.forEach((mutation) => {
      mutation.removedNodes.forEach((node) => {
        if (node instanceof HTMLElement) {
          for (const [observedNode, obs] of captionNodeObservers.entries()) {
            if (node === observedNode || node.contains(observedNode)) {
              try {
                obs.disconnect();
              } catch {}
              delete observedNode.dataset.gmeetRecObserved;
              captionNodeObservers.delete(observedNode);
            }
          }
        }
      });

      mutation.addedNodes.forEach((node) => {
        if (node instanceof HTMLElement) {
          let matched = false;
          for (const sel of KNOWN_CAPTION_CONTAINER_CLASSES) {
            if (node.matches(sel)) {
              scanCaptionNode(node);
              matched = true;
            }
            const nested = node.querySelectorAll<HTMLElement>(sel);
            if (nested.length > 0) {
              nested.forEach(scanCaptionNode);
              matched = true;
            }
            if (matched) break;
          }
          if (!matched && node.hasAttribute('data-participant-id') && node.childElementCount > 0) {
            scanCaptionNode(node);
          }
        }
      });
    });
  });

  captionRegionObserver.observe(region, { childList: true, subtree: true });
  console.log('[MeetCaptionScraper] Caption region observer attached successfully.');
  region.querySelectorAll<HTMLElement>('.nMcdL').forEach(scanCaptionNode);
}
