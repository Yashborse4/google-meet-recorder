import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  WEBHOOK_RETRY_ALARM_NAME,
  buildWebhookHeaders,
  computeHmacSignature,
  enqueueWebhookRetry,
  processWebhookRetryQueue,
  type WebhookPayload,
} from '../src/webhook';

const samplePayload: WebhookPayload = {
  event: 'meeting_recorded',
  sessionId: 's1',
  meetingId: 'abc-defg-hij',
  startedAt: 1700000000000,
  endedAt: 1700000060000,
  durationMs: 60000,
  attendeeCount: 2,
  transcriptPreview: 'Hello team',
};

function createChromeMock(initialStorage: Record<string, any> = {}) {
  const store = { ...initialStorage };
  const alarms = {
    create: vi.fn(),
    clear: vi.fn().mockResolvedValue(true),
  };
  const mockChrome = {
    runtime: { lastError: null },
    storage: {
      local: {
        get: vi.fn((keys: string | string[], cb?: (res: any) => void) => {
          const out: Record<string, any> = {};
          if (typeof keys === 'string') {
            if (keys in store) out[keys] = store[keys];
          } else if (Array.isArray(keys)) {
            for (const k of keys) if (k in store) out[k] = store[k];
          }
          if (cb) cb(out);
          return Promise.resolve(out);
        }),
        set: vi.fn((items: Record<string, any>, cb?: () => void) => {
          Object.assign(store, items);
          if (cb) cb();
          return Promise.resolve();
        }),
      },
      sync: {
        get: vi.fn((_k: any, cb: (res: any) => void) => cb({})),
      },
    },
    permissions: {
      contains: vi.fn().mockResolvedValue(true),
    },
    alarms,
  };
  return { mockChrome, store, alarms };
}

describe('webhook signing and headers', () => {
  it('computes a deterministic sha256 HMAC signature', async () => {
    const sig = await computeHmacSignature('secret', '{"hello":"world"}');
    expect(sig).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(await computeHmacSignature('secret', '{"hello":"world"}')).toBe(sig);
    expect(await computeHmacSignature('other-secret', '{"hello":"world"}')).not.toBe(sig);
  });

  it('builds headers with optional Authorization and X-Webhook-Signature', async () => {
    const plain = await buildWebhookHeaders({ webhookAuthHeader: '', webhookSecret: '' }, '{}');
    expect(plain).toEqual({ 'Content-Type': 'application/json' });

    const full = await buildWebhookHeaders(
      { webhookAuthHeader: 'Bearer abc123', webhookSecret: 'topsecret' },
      '{"event":"test"}'
    );
    expect(full['Content-Type']).toBe('application/json');
    expect(full['Authorization']).toBe('Bearer abc123');
    expect(full['X-Webhook-Signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
  });
});

describe('webhook retry queue and backoff', () => {
  const origChrome = (globalThis as any).chrome;
  const origFetch = globalThis.fetch;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T00:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    (globalThis as any).chrome = origChrome;
    globalThis.fetch = origFetch;
  });

  it('enqueues a failed webhook and schedules chrome.alarms retry', async () => {
    const { mockChrome, store, alarms } = createChromeMock();
    (globalThis as any).chrome = mockChrome;

    await enqueueWebhookRetry(samplePayload, 'HTTP 503');
    expect(store.meet_recorder_webhook_retry_queue).toHaveLength(1);
    expect(store.meet_recorder_webhook_retry_queue[0].attempts).toBe(1);
    expect(alarms.create).toHaveBeenCalledWith(
      WEBHOOK_RETRY_ALARM_NAME,
      expect.objectContaining({ when: expect.any(Number) })
    );
  });

  it('delivers queued webhooks on retry and clears the alarm when empty', async () => {
    const { mockChrome, store, alarms } = createChromeMock({
      meet_recorder_settings: { webhookUrl: 'https://hooks.example.com/meet' },
      meet_recorder_webhook_retry_queue: [
        {
          id: 'job-1',
          payload: samplePayload,
          attempts: 1,
          nextAttemptAt: Date.now() - 1000,
          lastError: 'HTTP 503',
        },
      ],
    });
    (globalThis as any).chrome = mockChrome;
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, status: 200 }) as any;

    await processWebhookRetryQueue();
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(store.meet_recorder_webhook_retry_queue).toHaveLength(0);
    expect(alarms.clear).toHaveBeenCalledWith(WEBHOOK_RETRY_ALARM_NAME);
  });

  it('backs off exponentially on retryable 5xx errors', async () => {
    const now = Date.now();
    const { mockChrome, store, alarms } = createChromeMock({
      meet_recorder_settings: { webhookUrl: 'https://hooks.example.com/meet' },
      meet_recorder_webhook_retry_queue: [
        {
          id: 'job-2',
          payload: samplePayload,
          attempts: 1,
          nextAttemptAt: now - 1000,
          lastError: 'HTTP 500',
        },
      ],
    });
    (globalThis as any).chrome = mockChrome;
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: false, status: 502 }) as any;

    await processWebhookRetryQueue();
    expect(store.meet_recorder_webhook_retry_queue).toHaveLength(1);
    const updated = store.meet_recorder_webhook_retry_queue[0];
    expect(updated.attempts).toBe(2);
    expect(updated.nextAttemptAt).toBe(now + 2 * 60_000);
    expect(alarms.create).toHaveBeenCalledWith(WEBHOOK_RETRY_ALARM_NAME, { when: updated.nextAttemptAt });
  });
});
