// src/messaging.ts
// Shared Chrome messaging helper with guaranteed timeout cleanup.

export function sendTabMessageWithTimeout<T = any>(tabId: number, msg: any, timeoutMs: number): Promise<T | null> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, timeoutMs);

    try {
      chrome.tabs.sendMessage(tabId, msg, (res: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (chrome.runtime.lastError || res === undefined) {
          resolve(null);
        } else {
          resolve(res);
        }
      });
    } catch {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(null);
      }
    }
  });
}
