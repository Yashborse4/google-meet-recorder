// src/webhook.ts
// Reliable webhook delivery with strict URL validation, custom Authorization header,
// HMAC-SHA256 payload signing (Web Crypto), and persistent retry queue via chrome.alarms.

import { ExtensionSettings, getSettings, validateWebhookUrl } from './settings';

export const WEBHOOK_RETRY_ALARM_NAME = 'meet-recorder-webhook-retry';
const RETRY_QUEUE_KEY = 'meet_recorder_webhook_retry_queue';
const MAX_QUEUE_SIZE = 25;
const MAX_ATTEMPTS = 5;

export interface WebhookPayload {
  event: 'meeting_recorded' | 'webhook_test';
  sessionId?: string;
  meetingId: string;
  startedAt: number;
  endedAt: number;
  durationMs: number;
  attendeeCount: number;
  transcriptPreview: string;
  transcript?: string;
}

interface QueuedWebhook {
  id: string;
  payload: WebhookPayload;
  attempts: number;
  nextAttemptAt: number;
  lastError: string;
}

export interface WebhookSendResult {
  ok: boolean;
  status?: number;
  error?: string;
  retryable?: boolean;
}

/** Computes `sha256=<hex>` HMAC signature using Web Crypto API. */
export async function computeHmacSignature(secret: string, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
  ]);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(body));
  const hex = Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `sha256=${hex}`;
}

export async function buildWebhookHeaders(
  settings: Pick<ExtensionSettings, 'webhookAuthHeader' | 'webhookSecret'>,
  bodyStr: string
): Promise<Record<string, string>> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const auth = (settings.webhookAuthHeader || '').trim();
  if (auth) {
    headers['Authorization'] = auth;
  }
  const secret = (settings.webhookSecret || '').trim();
  if (secret) {
    headers['X-Webhook-Signature'] = await computeHmacSignature(secret, bodyStr);
  }
  return headers;
}

export async function sendWebhookRequest(
  settings: ExtensionSettings,
  payload: WebhookPayload,
  checkPermission = true
): Promise<WebhookSendResult> {
  const check = validateWebhookUrl(settings.webhookUrl || '');
  if (!check.ok || !check.normalized || !check.originPattern) {
    return { ok: false, error: check.error || 'Invalid webhook URL.', retryable: false };
  }

  if (checkPermission && chrome.permissions?.contains) {
    const hasPerm = await chrome.permissions.contains({ origins: [check.originPattern] }).catch(() => false);
    if (!hasPerm) {
      return {
        ok: false,
        error: `Webhook permission not granted for ${check.originPattern}`,
        retryable: false,
      };
    }
  }

  const bodyStr = JSON.stringify(payload);
  const headers = await buildWebhookHeaders(settings, bodyStr);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10000);
  try {
    const res = await fetch(check.normalized, {
      method: 'POST',
      headers,
      body: bodyStr,
      signal: controller.signal,
    });
    if (!res.ok) {
      const retryable = res.status >= 500 || res.status === 429;
      return { ok: false, status: res.status, error: `HTTP ${res.status}`, retryable };
    }
    return { ok: true, status: res.status };
  } catch (err: any) {
    const msg = err?.name === 'AbortError' ? 'Request timed out (10s)' : String(err?.message || err);
    return { ok: false, error: msg, retryable: true };
  } finally {
    clearTimeout(timeout);
  }
}

async function readQueue(): Promise<QueuedWebhook[]> {
  try {
    const res = await chrome.storage.local.get(RETRY_QUEUE_KEY);
    return Array.isArray(res?.[RETRY_QUEUE_KEY]) ? res[RETRY_QUEUE_KEY] : [];
  } catch {
    return [];
  }
}

async function writeQueue(queue: QueuedWebhook[]): Promise<void> {
  try {
    await chrome.storage.local.set({ [RETRY_QUEUE_KEY]: queue.slice(-MAX_QUEUE_SIZE) });
  } catch {}
}

function scheduleNextRetryAlarm(queue: QueuedWebhook[]): void {
  if (!queue.length) {
    void chrome.alarms?.clear?.(WEBHOOK_RETRY_ALARM_NAME).catch(() => {});
    return;
  }
  const earliest = Math.min(...queue.map((q) => q.nextAttemptAt));
  const when = Math.max(Date.now() + 15000, earliest);
  try {
    chrome.alarms?.create?.(WEBHOOK_RETRY_ALARM_NAME, { when });
  } catch {}
}

export async function enqueueWebhookRetry(payload: WebhookPayload, lastError: string): Promise<void> {
  const queue = await readQueue();
  const entry: QueuedWebhook = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    payload,
    attempts: 1,
    nextAttemptAt: Date.now() + 60_000, // first retry after 1 min
    lastError,
  };
  queue.push(entry);
  await writeQueue(queue);
  scheduleNextRetryAlarm(queue);
}

export async function processWebhookRetryQueue(): Promise<void> {
  const queue = await readQueue();
  if (!queue.length) return;

  const settings = await getSettings();
  if (!settings.webhookUrl) {
    await writeQueue([]);
    scheduleNextRetryAlarm([]);
    return;
  }

  const now = Date.now();
  const remaining: QueuedWebhook[] = [];

  for (const item of queue) {
    if (item.nextAttemptAt > now) {
      remaining.push(item);
      continue;
    }

    const result = await sendWebhookRequest(settings, item.payload);
    if (result.ok) {
      console.log('[webhook] Queued delivery succeeded:', item.id);
      continue;
    }

    const nextAttempts = item.attempts + 1;
    if (!result.retryable || nextAttempts > MAX_ATTEMPTS) {
      console.warn('[webhook] Dropping failed webhook:', item.id, result.error);
      continue;
    }

    // Exponential backoff: 2m, 4m, 8m, 16m
    const delayMs = Math.min(30 * 60_000, Math.pow(2, item.attempts) * 60_000);
    remaining.push({
      ...item,
      attempts: nextAttempts,
      nextAttemptAt: Date.now() + delayMs,
      lastError: result.error || 'Unknown error',
    });
  }

  await writeQueue(remaining);
  scheduleNextRetryAlarm(remaining);
}

export async function sendTestWebhook(settings: ExtensionSettings): Promise<WebhookSendResult> {
  const now = Date.now();
  const payload: WebhookPayload = {
    event: 'webhook_test',
    sessionId: 'test-session',
    meetingId: 'test-meeting',
    startedAt: now - 60_000,
    endedAt: now,
    durationMs: 60_000,
    attendeeCount: 2,
    transcriptPreview: 'This is a test webhook payload from Google Meet Recorder.',
  };
  if (settings.webhookIncludeFullTranscript) {
    payload.transcript = payload.transcriptPreview;
  }
  return sendWebhookRequest(settings, payload);
}
