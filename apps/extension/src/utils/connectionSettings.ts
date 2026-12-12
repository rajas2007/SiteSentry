const STORAGE_KEY = 'sitesentry_connection_settings';

export const LOCAL_API_BASE_URL = 'http://localhost:8000';
export const TAILSCALE_API_BASE_URL = 'https://sitesentry.tail3b0fa1.ts.net';

export const DEFAULT_API_BASE_URL = (
  import.meta.env.VITE_API_BASE_URL || LOCAL_API_BASE_URL
).replace(/\/+$/, '');

export const DEFAULT_DASHBOARD_URL = (
  import.meta.env.VITE_DASHBOARD_URL || 'http://localhost:3000'
).replace(/\/+$/, '');

export interface ConnectionSettings {
  apiBaseUrl: string;
  dashboardUrl: string;
}

interface StoredConnectionSettings {
  apiBaseUrl?: unknown;
  dashboardUrl?: unknown;
}

function hasStorageLocal(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.storage?.local);
}

/**
 * Validates and normalizes an API or dashboard endpoint URL to its origin.
 * Allows https:// anywhere and http:// only for localhost / 127.0.0.1.
 */
export function normalizeEndpointUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    throw new Error('URL cannot be empty.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Enter a valid URL (for example, https://sitesentry.tail3b0fa1.ts.net).');
  }

  if (parsed.username || parsed.password) {
    throw new Error('Endpoint URL must not include credentials.');
  }

  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new Error('Use https:// for remote servers (http:// is allowed only for localhost).');
  }

  return parsed.origin;
}

export function getDefaultConnectionSettings(): ConnectionSettings {
  return {
    apiBaseUrl: DEFAULT_API_BASE_URL,
    dashboardUrl: DEFAULT_DASHBOARD_URL,
  };
}

export async function getConnectionSettings(): Promise<ConnectionSettings> {
  const defaults = getDefaultConnectionSettings();
  if (!hasStorageLocal()) {
    return defaults;
  }

  try {
    const result = await chrome.storage.local.get(STORAGE_KEY);
    const stored = result?.[STORAGE_KEY] as StoredConnectionSettings | undefined;
    if (!stored || typeof stored !== 'object') {
      return defaults;
    }

    let apiBaseUrl = defaults.apiBaseUrl;
    let dashboardUrl = defaults.dashboardUrl;

    if (typeof stored.apiBaseUrl === 'string') {
      try {
        apiBaseUrl = normalizeEndpointUrl(stored.apiBaseUrl);
      } catch {
        apiBaseUrl = defaults.apiBaseUrl;
      }
    }

    if (typeof stored.dashboardUrl === 'string') {
      try {
        dashboardUrl = normalizeEndpointUrl(stored.dashboardUrl);
      } catch {
        dashboardUrl = defaults.dashboardUrl;
      }
    }

    return { apiBaseUrl, dashboardUrl };
  } catch {
    return defaults;
  }
}

export async function requestEndpointPermission(origin: string): Promise<boolean> {
  if (typeof chrome === 'undefined' || !chrome.permissions?.request) {
    return true;
  }

  const pattern = `${origin}/*`;
  try {
    if (chrome.permissions.contains) {
      const alreadyGranted = await chrome.permissions.contains({ origins: [pattern] });
      if (alreadyGranted) {
        return true;
      }
    }
    return await chrome.permissions.request({ origins: [pattern] });
  } catch {
    return true;
  }
}

export async function saveConnectionSettings(
  next: ConnectionSettings
): Promise<ConnectionSettings> {
  const sanitized: ConnectionSettings = {
    apiBaseUrl: normalizeEndpointUrl(next.apiBaseUrl),
    dashboardUrl: normalizeEndpointUrl(next.dashboardUrl),
  };

  if (hasStorageLocal()) {
    await chrome.storage.local.set({ [STORAGE_KEY]: sanitized });
  }

  return sanitized;
}

export async function resetConnectionSettings(): Promise<ConnectionSettings> {
  if (hasStorageLocal()) {
    await chrome.storage.local.remove(STORAGE_KEY);
  }
  return getDefaultConnectionSettings();
}
