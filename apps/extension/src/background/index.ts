import { ExtensionMessage, ExtensionMessageResponse, PageAnalysisResponse, PageAnalysisRequest } from '@site-sentry/shared-types';
import { submitAnalysis } from '../api/analysisClient';
import { WarningBypassEntry, WarningData } from '../types/warning';
import { sanitizeUrl } from '../utils/url';

export const storageKey = (tabId: number) => `analysis_${tabId}`;
export const warningKey = (id: string) => `warning_${id}`;
export const bypassKey = (tabId: number) => `bypass_${tabId}`;
export const BYPASS_EXPIRY_MS = 15 * 60 * 1000;

// L1 in-memory cache
export const analysisState = new Map<number, PageAnalysisResponse>();

// L1 in-memory error state per tab so popup displays failure instead of masking it
export const analysisErrors = new Map<number, string>();

// Request generation counter per tab to guard against out-of-order stale requests
export const tabGenerations = new Map<number, number>();

// Track last known sanitized URL per tab for reload/navigation invalidation
export const tabLastUrls = new Map<number, string>();

// Track active in-flight requests per tab to deduplicate simultaneous identical URL scans
export const inFlightRequests = new Map<
  number,
  { url: string; promise: Promise<ExtensionMessageResponse> }
>();

// Active warning IDs associated with tabs for prompt cleanup on tab close
export const tabWarnings = new Map<number, Set<string>>();

async function isTabUrlBypassed(tabId: number, requestUrl: string): Promise<boolean> {
  try {
    const key = bypassKey(tabId);
    const stored = await chrome.storage.session.get(key);
    const entry = stored?.[key] as WarningBypassEntry | undefined;
    if (!entry || typeof entry.url !== 'string' || typeof entry.timestamp !== 'number') {
      return false;
    }

    const now = Date.now();
    const cleanEntryUrl = sanitizeUrl(entry.url);
    const cleanRequestUrl = sanitizeUrl(requestUrl);
    const isFresh = entry.timestamp <= now && now - entry.timestamp <= BYPASS_EXPIRY_MS;

    if (isFresh && cleanEntryUrl && cleanEntryUrl === cleanRequestUrl) {
      return true;
    }

    await chrome.storage.session.remove(key).catch(() => {});
  } catch {
    // Ignore storage read errors and treat as not bypassed
  }
  return false;
}

export function generateWarningId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'warn_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 11);
}

export async function handleBlockVerdict(
  tabId: number,
  payload: PageAnalysisRequest,
  data: PageAnalysisResponse,
  requestGen: number
): Promise<void> {
  // Navigation Race Protection: verify tab generation has not changed
  if (tabGenerations.get(tabId) !== requestGen) {
    return;
  }

  let createdWarningId: string | null = null;

  try {
    // Verify tab still exists, API is available, and URL can be verified
    if (!chrome.tabs?.get || !chrome.tabs?.update) {
      return;
    }

    const tab = await chrome.tabs.get(tabId);
    if (
      !tab ||
      !tab.url ||
      (tab.url !== payload.url && sanitizeUrl(tab.url) !== sanitizeUrl(payload.url))
    ) {
      // Tab closed, URL cannot be verified, or navigated away before analysis completed
      return;
    }

    const warningId = generateWarningId();
    createdWarningId = warningId;

    // Associate warning with tab for prompt cleanup on tab close
    if (!tabWarnings.has(tabId)) {
      tabWarnings.set(tabId, new Set());
    }
    tabWarnings.get(tabId)!.add(warningId);

    // Sanitize destination URL before persisting in warning session storage
    const sanitizedTarget = sanitizeUrl(payload.url) || payload.url;

    const warningData: WarningData = {
      warningId,
      targetUrl: sanitizedTarget,
      hostname: payload.hostname,
      score: data.score,
      severity: data.decision.severity,
      threatCategory: data.threat_category,
      factors: data.factors,
      recommendations: data.recommendations,
      timestamp: Date.now(),
    };

    // Transport analysis securely via session storage under opaque ID
    await chrome.storage.session.set({ [warningKey(warningId)]: warningData });

    // Final navigation race protection immediately before redirecting:
    // 1. Recheck generation
    if (tabGenerations.get(tabId) !== requestGen) {
      tabWarnings.get(tabId)?.delete(warningId);
      await chrome.storage.session.remove(warningKey(warningId)).catch(() => {});
      return;
    }

    // 2. Recheck tab existence and exact URL match
    const currentTab = await chrome.tabs.get(tabId);
    if (
      !currentTab ||
      !currentTab.url ||
      (currentTab.url !== payload.url && sanitizeUrl(currentTab.url) !== sanitizeUrl(payload.url))
    ) {
      tabWarnings.get(tabId)?.delete(warningId);
      await chrome.storage.session.remove(warningKey(warningId)).catch(() => {});
      return;
    }

    // 3. Final generation recheck
    if (tabGenerations.get(tabId) !== requestGen) {
      tabWarnings.get(tabId)?.delete(warningId);
      await chrome.storage.session.remove(warningKey(warningId)).catch(() => {});
      return;
    }

    const warningUrl = chrome.runtime.getURL(`pages/warning.html?id=${encodeURIComponent(warningId)}`);
    await chrome.tabs.update(tabId, { url: warningUrl });
  } catch (error) {
    if (createdWarningId) {
      tabWarnings.get(tabId)?.delete(createdWarningId);
      chrome.storage.session.remove(warningKey(createdWarningId)).catch(() => {});
    }
    console.warn(`[Site Sentry] Failed to redirect tab ${tabId} to warning page:`, error);
  }
}

function setScanningBadge(tabId: number): void {
  try {
    chrome.action?.setBadgeBackgroundColor?.({ tabId, color: '#94a3b8' });
    chrome.action?.setBadgeText?.({ tabId, text: '...' });
  } catch {
    // Ignore badge failures on closing/unavailable tabs
  }
}

function clearTabState(tabId: number, clearBadge = false): void {
  tabGenerations.set(tabId, (tabGenerations.get(tabId) || 0) + 1);
  analysisState.delete(tabId);
  analysisErrors.delete(tabId);
  inFlightRequests.delete(tabId);
  tabLastUrls.delete(tabId);
  chrome.storage.session.remove(storageKey(tabId)).catch(() => {});
  if (clearBadge) {
    try {
      chrome.action?.setBadgeText?.({ tabId, text: '' });
    } catch {
      // Ignore badge failures on closed tabs
    }
  }
}

chrome.runtime.onMessage.addListener((message: ExtensionMessage, sender, sendResponse) => {
  if (message.type === 'ANALYZE_PAGE') {
    const tabId = sender.tab?.id;
    if (!tabId) {
      sendResponse({ status: 'ERROR', error: 'No tab ID' } as ExtensionMessageResponse);
      return;
    }

    const sanitizedPayloadUrl = sanitizeUrl(message.payload.url) || message.payload.url;

    // Coalesce duplicate simultaneous requests for the exact same sanitized URL on this tab
    const existingFlight = inFlightRequests.get(tabId);
    if (existingFlight && existingFlight.url === sanitizedPayloadUrl) {
      existingFlight.promise
        .then((res) => sendResponse(res))
        .catch(() => sendResponse({ status: 'ERROR', error: 'Analysis failed' } as ExtensionMessageResponse));
      return true;
    }

    const requestGen = (tabGenerations.get(tabId) || 0) + 1;
    tabGenerations.set(tabId, requestGen);
    tabLastUrls.set(tabId, sanitizedPayloadUrl);
    analysisErrors.delete(tabId);

    if (!analysisState.has(tabId)) {
      setScanningBadge(tabId);
    }

    const analysisPromise: Promise<ExtensionMessageResponse> = submitAnalysis(message.payload)
      .then(async (data) => {
        // Stale request guard: if a newer analysis request started for this tab, discard
        if (tabGenerations.get(tabId) !== requestGen) {
          return { status: 'SUCCESS', data } as ExtensionMessageResponse;
        }

        analysisErrors.delete(tabId);
        analysisState.set(tabId, data);

        try {
          await chrome.storage.session.set({ [storageKey(tabId)]: data });
        } catch (storageError) {
          console.warn(`[Site Sentry] Failed to persist analysis to session storage for tab ${tabId}:`, storageError);
        }

        // Update badge based on severity
        let color = '#94a3b8'; // slate
        if (data.decision.severity === 'high') color = '#e11d48'; // rose
        else if (data.decision.severity === 'medium') color = '#d97706'; // amber
        else if (data.decision.severity === 'low') color = '#10b981'; // emerald

        chrome.action.setBadgeBackgroundColor({ tabId, color });
        const badgeText = data.threat_category === 'inconclusive' ? '?' : data.score.toString();
        chrome.action.setBadgeText({ tabId, text: badgeText });

        // ADR-005: Redirect to extension-origin warning page ONLY on action === 'block'
        // unless the user explicitly confirmed bypass for this exact sanitized URL on this tab.
        if (data.decision?.action === 'block') {
          if (!(await isTabUrlBypassed(tabId, message.payload.url))) {
            await handleBlockVerdict(tabId, message.payload, data, requestGen);
          }
        }

        return { status: 'SUCCESS', data } as ExtensionMessageResponse;
      })
      .catch((error) => {
        if (tabGenerations.get(tabId) !== requestGen) {
          return { status: 'ERROR', error: error?.message || 'Stale request failed' } as ExtensionMessageResponse;
        }
        const errMessage = error?.message || 'Unknown error';
        analysisState.delete(tabId);
        analysisErrors.set(tabId, errMessage);
        chrome.storage.session.remove(storageKey(tabId)).catch(() => {});

        // Sanitized warning log without dumping error object containing raw URLs or secrets
        console.warn(`[Site Sentry] Analysis request failed for tab ${tabId}`);

        // On backend error: set badge background slate and text '!'
        try {
          chrome.action.setBadgeBackgroundColor({ tabId, color: '#94a3b8' });
          chrome.action.setBadgeText({ tabId, text: '!' });
        } catch (badgeErr) {
          console.warn(`[Site Sentry] Failed to set error badge for tab ${tabId}:`, badgeErr);
        }

        return { status: 'ERROR', error: errMessage } as ExtensionMessageResponse;
      })
      .finally(() => {
        if (tabGenerations.get(tabId) === requestGen) {
          inFlightRequests.delete(tabId);
        }
      });

    inFlightRequests.set(tabId, { url: sanitizedPayloadUrl, promise: analysisPromise });
    analysisPromise.then((res) => sendResponse(res));

    return true; // Keep message channel open for async response
  }

  if (message.type === 'GET_CURRENT_ANALYSIS') {
    chrome.tabs.query({ active: true, currentWindow: true }, async (tabs) => {
      const tab = tabs[0];
      const tabId = tab?.id;
      if (!tabId) {
        sendResponse({ status: 'PENDING' } as ExtensionMessageResponse);
        return;
      }

      // Check L1 in-memory cache first
      if (analysisState.has(tabId)) {
        sendResponse({ status: 'SUCCESS', data: analysisState.get(tabId) } as ExtensionMessageResponse);
        return;
      }

      // Fallback to L2 session storage (survives service worker suspension)
      try {
        const key = storageKey(tabId);
        const stored = await chrome.storage.session.get(key);
        const data = stored?.[key] as PageAnalysisResponse | undefined;
        if (data) {
          analysisState.set(tabId, data);
          sendResponse({ status: 'SUCCESS', data } as ExtensionMessageResponse);
          return;
        }
      } catch (storageError) {
        console.warn(`[Site Sentry] Failed to read analysis from session storage for tab ${tabId}:`, storageError);
      }

      // Check if latest request for this tab ended in error
      if (analysisErrors.has(tabId)) {
        sendResponse({
          status: 'ERROR',
          error: analysisErrors.get(tabId) || 'Unknown error',
        } as ExtensionMessageResponse);
        return;
      }

      // If scan is already in flight, return PENDING so the popup continues polling smoothly
      if (inFlightRequests.has(tabId)) {
        sendResponse({ status: 'PENDING' } as ExtensionMessageResponse);
        return;
      }

      const tabUrl = tab?.url;
      if (tabUrl) {
        const isHttp = tabUrl.startsWith('http://') || tabUrl.startsWith('https://');
        if (!isHttp) {
          sendResponse({
            status: 'ERROR',
            error: 'Site Sentry scans HTTP and HTTPS web pages.',
          } as ExtensionMessageResponse);
          return;
        }

        // Active HTTP(S) tab has no cached result or active request yet (e.g., pre-existing tab):
        // ask content script to run a scan right away while popup polls cleanly.
        try {
          chrome.tabs.sendMessage?.(tabId, { type: 'TRIGGER_SCAN' })?.catch?.(() => {});
        } catch {
          // Ignore sendMessage failures if content script is not ready yet
        }
      }

      sendResponse({ status: 'PENDING' } as ExtensionMessageResponse);
    });
    return true; // Keep channel open
  }

  if (message.type === 'RETRY_CURRENT_SCAN') {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tab = tabs[0];
      const tabId = tab?.id;
      if (tabId) {
        analysisErrors.delete(tabId);
        analysisState.delete(tabId);
        inFlightRequests.delete(tabId);
        chrome.storage.session.remove(storageKey(tabId)).catch(() => {});
        setScanningBadge(tabId);
        try {
          chrome.tabs.sendMessage?.(tabId, { type: 'TRIGGER_SCAN' })?.catch?.(() => {});
        } catch {
          // Ignore sendMessage failures if content script unavailable
        }
      }
      sendResponse({ status: 'PENDING' } as ExtensionMessageResponse);
    });
    return true;
  }
});

// Clear stale analysis state during navigation / non-HTTP internal pages so badges & popups never show stale results
chrome.tabs.onUpdated?.addListener?.((tabId, changeInfo) => {
  if (changeInfo.url) {
    const url = changeInfo.url;
    const isHttp = url.startsWith('http://') || url.startsWith('https://');
    const isWarningPage = url.startsWith(chrome.runtime.getURL('pages/warning.html'));
    if (!isHttp && !isWarningPage) {
      clearTabState(tabId, true);
      return;
    }

    const nextSanitizedUrl = sanitizeUrl(url);
    const prevSanitizedUrl = tabLastUrls.get(tabId);
    if (nextSanitizedUrl && prevSanitizedUrl && nextSanitizedUrl !== prevSanitizedUrl) {
      clearTabState(tabId, false);
      setScanningBadge(tabId);
    }
    return;
  }

  if (changeInfo.status === 'loading') {
    clearTabState(tabId, false);
    setScanningBadge(tabId);
  }
});

// Clean up state when tabs are closed
chrome.tabs.onRemoved.addListener((tabId) => {
  tabGenerations.delete(tabId);
  analysisState.delete(tabId);
  analysisErrors.delete(tabId);
  inFlightRequests.delete(tabId);
  tabLastUrls.delete(tabId);

  // 1. Remove analysis_${tabId} and bypass_${tabId}
  chrome.storage.session.remove(storageKey(tabId)).catch((error) => {
    console.warn(`[Site Sentry] Failed to clean up session storage for tab ${tabId}:`, error);
  });
  chrome.storage.session.remove(bypassKey(tabId)).catch(() => {});

  // 2. Remove associated warning_${warningId} entries
  const associatedWarnings = tabWarnings.get(tabId);
  if (associatedWarnings) {
    for (const wId of associatedWarnings) {
      chrome.storage.session.remove(warningKey(wId)).catch(() => {});
    }
    tabWarnings.delete(tabId);
  }
});
