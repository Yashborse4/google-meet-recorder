// src/content/floatingBadge.ts
// Draggable, viewport-clamped in-meeting floating REC badge with live timer and stop control.

let floatingBadge: HTMLDivElement | null = null;
let floatingTimerEl: HTMLSpanElement | null = null;
let floatingLabelEl: HTMLSpanElement | null = null;
let floatingDotEl: HTMLSpanElement | null = null;

export function formatDuration(elapsedMs: number): string {
  const totalSec = Math.floor(elapsedMs / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function getFloatingBadge(): HTMLDivElement | null {
  return floatingBadge;
}

export function setBadgeTitle(title: string): void {
  if (floatingBadge) floatingBadge.title = title;
}

export function setBadgeBorderColor(color: string): void {
  if (floatingBadge) floatingBadge.style.borderColor = color;
}

export function setBadgeTimerText(text: string): void {
  if (floatingTimerEl) floatingTimerEl.textContent = text;
}

export function updateBadgeVisualState(recording: boolean, paused: boolean, waitingForRejoin: boolean): void {
  if (!floatingBadge) return;
  floatingBadge.style.display = recording ? 'flex' : 'none';
  if (paused || waitingForRejoin) {
    floatingBadge.style.opacity = '0.85';
    if (floatingLabelEl) {
      floatingLabelEl.textContent = waitingForRejoin ? 'REJOIN' : 'PAUSED';
      floatingLabelEl.style.color = '#f59e0b';
    }
    if (floatingDotEl) {
      floatingDotEl.style.backgroundColor = '#f59e0b';
      floatingDotEl.style.boxShadow = 'none';
      floatingDotEl.style.animation = 'none';
    }
    if (waitingForRejoin) {
      floatingBadge.title = 'Recording paused — Rejoin meeting to continue, or click to stop & save now';
    }
  } else {
    floatingBadge.style.opacity = '1';
    if (floatingLabelEl) {
      floatingLabelEl.textContent = 'REC';
      floatingLabelEl.style.color = '#ea4335';
    }
    if (floatingDotEl) {
      floatingDotEl.style.backgroundColor = '#ea4335';
      floatingDotEl.style.boxShadow = '0 0 8px #ea4335';
      floatingDotEl.style.animation = 'gmeet-rec-pulse 1.4s infinite';
    }
  }
}

export function createFloatingBadge(onStopClick: () => void): void {
  if (document.getElementById('gmeet-rec-floating-badge')) return;

  floatingBadge = document.createElement('div');
  floatingBadge.id = 'gmeet-rec-floating-badge';
  floatingBadge.style.cssText = `
    position: fixed;
    top: 18px;
    left: 20px;
    z-index: 2147483647;
    display: none;
    align-items: center;
    gap: 8px;
    background: rgba(32, 33, 36, 0.85);
    border: 1px solid rgba(234, 67, 53, 0.6);
    color: #ffffff;
    border-radius: 24px;
    font-family: 'Google Sans', Roboto, Arial, sans-serif;
    font-size: 13px;
    font-weight: 500;
    box-shadow: 0 4px 16px rgba(0,0,0,0.4);
    cursor: grab;
    user-select: none;
    touch-action: none;
    height: 32px;
    max-width: 32px;
    padding: 0 10px;
    box-sizing: border-box;
    overflow: hidden;
    white-space: nowrap;
    transition: max-width 0.4s cubic-bezier(0.25, 1, 0.5, 1), padding 0.3s ease, background-color 0.2s ease;
  `;

  floatingDotEl = document.createElement('span');
  floatingDotEl.style.cssText = `
    width: 10px;
    height: 10px;
    border-radius: 50%;
    background-color: #ea4335;
    display: inline-block;
    box-shadow: 0 0 8px #ea4335;
    animation: gmeet-rec-pulse 1.4s infinite;
    flex-shrink: 0;
  `;

  if (!document.getElementById('gmeet-rec-styles')) {
    const styleEl = document.createElement('style');
    styleEl.id = 'gmeet-rec-styles';
    styleEl.textContent = `
      @keyframes gmeet-rec-pulse {
        0% { transform: scale(0.95); opacity: 0.8; box-shadow: 0 0 0 0 rgba(234, 67, 53, 0.7); }
        70% { transform: scale(1.15); opacity: 1; box-shadow: 0 0 0 8px rgba(234, 67, 53, 0); }
        100% { transform: scale(0.95); opacity: 0.8; box-shadow: 0 0 0 0 rgba(234, 67, 53, 0); }
      }
      @keyframes gmeet-rec-slide-in {
        from { transform: translateY(-12px); opacity: 0; }
        to { transform: translateY(0); opacity: 1; }
      }
      #gmeet-rec-floating-badge:hover {
        max-width: 200px !important;
        padding: 0 14px !important;
        background: rgba(32, 33, 36, 0.98) !important;
      }
      .gmeet-rec-text-wrapper {
        display: flex;
        align-items: center;
        gap: 8px;
        opacity: 0;
        transform: translateX(-5px);
        transition: opacity 0.3s ease, transform 0.3s ease;
      }
      #gmeet-rec-floating-badge:hover .gmeet-rec-text-wrapper {
        opacity: 1;
        transform: translateX(0);
        transition-delay: 0.1s;
      }
    `;
    document.head.appendChild(styleEl);
  }

  const textWrapper = document.createElement('div');
  textWrapper.className = 'gmeet-rec-text-wrapper';

  floatingLabelEl = document.createElement('span');
  floatingLabelEl.textContent = 'REC';
  floatingLabelEl.style.cssText = 'color: #ea4335; font-weight: 700; letter-spacing: 0.5px;';

  floatingTimerEl = document.createElement('span');
  floatingTimerEl.textContent = '00:00';

  const stopHint = document.createElement('span');
  stopHint.textContent = '✕';
  stopHint.title = 'Stop recording';
  stopHint.style.cssText = 'margin-left: 6px; font-size: 11px; opacity: 0.7;';

  textWrapper.appendChild(floatingLabelEl);
  textWrapper.appendChild(floatingTimerEl);
  textWrapper.appendChild(stopHint);

  floatingBadge.appendChild(floatingDotEl);
  floatingBadge.appendChild(textWrapper);

  stopHint.addEventListener('click', (e) => {
    e.stopPropagation();
    onStopClick();
  });

  const BADGE_POS_KEY = 'gmeet_rec_badge_pos';
  const clampBadgePos = (left: number, top: number) => ({
    left: Math.min(Math.max(8, left), Math.max(8, window.innerWidth - 44)),
    top: Math.min(Math.max(8, top), Math.max(8, window.innerHeight - 40)),
  });
  const applyBadgePos = (left: number, top: number) => {
    if (!floatingBadge) return;
    const clamped = clampBadgePos(left, top);
    floatingBadge.style.left = `${clamped.left}px`;
    floatingBadge.style.top = `${clamped.top}px`;
  };
  try {
    const saved = localStorage.getItem(BADGE_POS_KEY);
    if (saved) {
      const parsed = JSON.parse(saved);
      if (typeof parsed?.left === 'number' && typeof parsed?.top === 'number') {
        applyBadgePos(parsed.left, parsed.top);
      }
    }
  } catch {}

  let isDragging = false;
  let dragOffsetX = 0;
  let dragOffsetY = 0;

  floatingBadge.addEventListener('pointerdown', (e) => {
    if (e.target === stopHint || e.button !== 0 || !floatingBadge) return;
    isDragging = true;
    const rect = floatingBadge.getBoundingClientRect();
    dragOffsetX = e.clientX - rect.left;
    dragOffsetY = e.clientY - rect.top;
    floatingBadge.style.cursor = 'grabbing';
    try {
      floatingBadge.setPointerCapture(e.pointerId);
    } catch {}
  });

  floatingBadge.addEventListener('pointermove', (e) => {
    if (!isDragging) return;
    applyBadgePos(e.clientX - dragOffsetX, e.clientY - dragOffsetY);
  });

  const endDrag = (e: PointerEvent) => {
    if (!isDragging || !floatingBadge) return;
    isDragging = false;
    floatingBadge.style.cursor = 'grab';
    try {
      floatingBadge.releasePointerCapture(e.pointerId);
    } catch {}
    const rect = floatingBadge.getBoundingClientRect();
    try {
      localStorage.setItem(BADGE_POS_KEY, JSON.stringify({ left: rect.left, top: rect.top }));
    } catch {}
  };
  floatingBadge.addEventListener('pointerup', endDrag);
  floatingBadge.addEventListener('pointercancel', endDrag);

  window.addEventListener('resize', () => {
    if (!floatingBadge || floatingBadge.style.display === 'none') return;
    const rect = floatingBadge.getBoundingClientRect();
    applyBadgePos(rect.left, rect.top);
  });

  document.body.appendChild(floatingBadge);
}
