import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_API_BASE_URL,
  DEFAULT_DASHBOARD_URL,
  getConnectionSettings,
  normalizeEndpointUrl,
  resetConnectionSettings,
  saveConnectionSettings,
} from './connectionSettings';

describe('connectionSettings', () => {
  beforeEach(() => {
    const store: Record<string, unknown> = {};
    Object.defineProperty(global, 'chrome', {
      writable: true,
      value: {
        storage: {
          local: {
            get: vi.fn(async (key: string) => ({ [key]: store[key] })),
            set: vi.fn(async (items: Record<string, unknown>) => {
              Object.assign(store, items);
            }),
            remove: vi.fn(async (key: string) => {
              delete store[key];
            }),
          },
        },
      },
    });
  });

  it('normalizes valid https and localhost urls cleanly', () => {
    expect(normalizeEndpointUrl('https://sitesentry.tail3b0fa1.ts.net/')).toBe(
      'https://sitesentry.tail3b0fa1.ts.net'
    );
    expect(normalizeEndpointUrl('http://localhost:8000/api/')).toBe('http://localhost:8000');
    expect(normalizeEndpointUrl('http://127.0.0.1:8000')).toBe('http://127.0.0.1:8000');
  });

  it('rejects insecure public http urls and embedded credentials', () => {
    expect(() => normalizeEndpointUrl('http://example.com')).toThrow(/https:\/\//i);
    expect(() => normalizeEndpointUrl('https://user:pass@example.com')).toThrow(/credentials/i);
    expect(() => normalizeEndpointUrl('not-a-url')).toThrow(/valid URL/i);
  });

  it('saves, reads, and resets connection overrides in chrome.storage.local', async () => {
    const initial = await getConnectionSettings();
    expect(initial).toEqual({
      apiBaseUrl: DEFAULT_API_BASE_URL,
      dashboardUrl: DEFAULT_DASHBOARD_URL,
    });

    await saveConnectionSettings({
      apiBaseUrl: 'https://sitesentry.tail3b0fa1.ts.net/',
      dashboardUrl: 'https://sitesentry-demo.vercel.app/console',
    });

    const updated = await getConnectionSettings();
    expect(updated).toEqual({
      apiBaseUrl: 'https://sitesentry.tail3b0fa1.ts.net',
      dashboardUrl: 'https://sitesentry-demo.vercel.app',
    });

    const reset = await resetConnectionSettings();
    expect(reset).toEqual({
      apiBaseUrl: DEFAULT_API_BASE_URL,
      dashboardUrl: DEFAULT_DASHBOARD_URL,
    });
  });
});
