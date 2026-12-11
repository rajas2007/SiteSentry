import { extractPageFeatures, extractPrivacyPolicyText, getThirdPartyCookieCount } from './dom-extractor';
import { PageAnalysisRequest, ExtensionMessage } from '@site-sentry/shared-types';
import { sanitizeUrl } from './url-sanitizer';

const SEND_RETRY_DELAYS_MS = [250, 500];

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendAnalysisMessageWithRetry(
  message: ExtensionMessage,
  expectedSanitizedUrl: string
): Promise<void> {
  for (let attempt = 0; attempt <= SEND_RETRY_DELAYS_MS.length; attempt++) {
    // Abort retry cleanly if user already navigated away to another page
    const currentSanitized = sanitizeUrl(window.location.href);
    if (currentSanitized && currentSanitized !== expectedSanitizedUrl) {
      return;
    }

    try {
      await chrome.runtime.sendMessage(message);
      return;
    } catch {
      if (attempt >= SEND_RETRY_DELAYS_MS.length) {
        // Sanitized error logging: do not expose raw URLs, tokens, or response payloads
        console.warn('[Site Sentry] Failed to dispatch page analysis message.');
        return;
      }
      await wait(SEND_RETRY_DELAYS_MS[attempt]);
    }
  }
}

export async function analyzeCurrentPage(): Promise<void> {
  // Scheme restriction: strictly restrict execution to HTTP and HTTPS protocols
  if (
    typeof window === 'undefined' ||
    (window.location.protocol !== 'http:' && window.location.protocol !== 'https:')
  ) {
    return;
  }

  // Client-side URL sanitization: strip credentials, fragments, and sensitive parameters
  const sanitizedUrl = sanitizeUrl(window.location.href);
  if (!sanitizedUrl) {
    return;
  }

  const request: PageAnalysisRequest = {
    url: sanitizedUrl,
    title: document.title,
    hostname: window.location.hostname,
    features: extractPageFeatures(),
    privacy_policy_text: extractPrivacyPolicyText(),
    third_party_cookie_count: getThirdPartyCookieCount(),
  };

  const message: ExtensionMessage = {
    type: 'ANALYZE_PAGE',
    payload: request,
  };

  await sendAnalysisMessageWithRetry(message, sanitizedUrl);
}

// Track sanitized URL & raw href so automatic observers never duplicate work on idle tabs
let currentUrl =
  typeof window !== 'undefined'
    ? sanitizeUrl(window.location.href) || ''
    : '';
let lastRawHref = typeof window !== 'undefined' ? window.location.href : '';

function checkAndAnalyzeNavigation(force = false): void {
  if (
    typeof window === 'undefined' ||
    (window.location.protocol !== 'http:' && window.location.protocol !== 'https:')
  ) {
    return;
  }
  const newSanitizedUrl = sanitizeUrl(window.location.href) || '';
  if (!newSanitizedUrl) return;

  if (force || newSanitizedUrl !== currentUrl) {
    currentUrl = newSanitizedUrl;
    lastRawHref = window.location.href;
    void analyzeCurrentPage();
  }
}

function scheduleInitialScan(): void {
  if (typeof window === 'undefined') return;
  const idleCallback = (
    window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void;
    }
  ).requestIdleCallback;

  if (typeof idleCallback === 'function') {
    idleCallback(() => {
      void analyzeCurrentPage();
    }, { timeout: 1000 });
  } else if (typeof chrome !== 'undefined' && chrome.runtime?.id) {
    setTimeout(() => {
      void analyzeCurrentPage();
    }, 50);
  } else {
    void analyzeCurrentPage();
  }
}

// Schedule non-blocking initial scan once DOM is ready
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', scheduleInitialScan, { once: true });
  } else {
    scheduleInitialScan();
  }
}

if (typeof window !== 'undefined') {
  // Zero-allocation SPA polling fallback (skips parsing completely if href is unchanged)
  setInterval(() => {
    const rawHref = window.location.href;
    if (rawHref === lastRawHref) {
      return;
    }
    lastRawHref = rawHref;
    checkAndAnalyzeNavigation(false);
  }, 1000);

  // Instant SPA back/forward detection
  window.addEventListener?.('popstate', () => {
    checkAndAnalyzeNavigation(false);
  });

  // Back/forward cache (bfcache) restoration detection
  window.addEventListener?.('pageshow', (event: PageTransitionEvent) => {
    if (event.persisted) {
      checkAndAnalyzeNavigation(true);
    }
  });
}

// Allow popup or background worker to re-trigger scan on demand (e.g. missed tab / retry)
if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage?.addListener) {
  chrome.runtime.onMessage.addListener((message: ExtensionMessage) => {
    if (message?.type === 'TRIGGER_SCAN') {
      void analyzeCurrentPage();
    }
  });
}
