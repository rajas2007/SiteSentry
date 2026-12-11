import { PageFeatures } from '@site-sentry/shared-types';

const SUSPICIOUS_KEYWORDS = [
  'verify',
  'verification',
  'login',
  'sign in',
  'password',
  'account',
  'urgent',
  'suspended',
  'locked',
  'unauthorized',
  'compromised',
  'deactivation',
  'terminate',
  'action required',
  'immediate',
  'confirm',
  'security',
  'wallet',
  'payment',
];

/**
 * Regex matching canonical, dedicated privacy policy path structures.
 * Never inspects query strings or full hrefs to prevent query-parameter-based triggers.
 */
export const CANONICAL_PRIVACY_PATH_RE =
  /^\/(?:(?:legal|about|terms|policies|company)\/)?(?:privacy(?:[-_]policy)?|privacy-notice|data-privacy)(?:\.(?:html|php|htm|asp|aspx))?\/?$/i;

export function isCanonicalPrivacyPath(pathname: string): boolean {
  if (!pathname || typeof pathname !== 'string') return false;
  return CANONICAL_PRIVACY_PATH_RE.test(pathname.trim());
}

export function extractPageFeatures(): PageFeatures {
  // PRIVACY BOUNDARY: Do NOT collect entered text, passwords, or actual form data.
  // Extract structural metadata only.

  const forms = document.forms;
  const formCount = forms.length;
  const maxFormsToInspect = Math.min(formCount, 50);
  let hasPasswordField = false;
  let hasLoginForm = false;

  for (let fIdx = 0; fIdx < maxFormsToInspect; fIdx++) {
    const form = forms[fIdx];
    const inputs = form.getElementsByTagName('input');
    const maxInputsToInspect = Math.min(inputs.length, 100);
    let formHasPassword = false;
    let formHasUsername = false;

    for (let iIdx = 0; iIdx < maxInputsToInspect; iIdx++) {
      const input = inputs[iIdx];
      const inputType = (input.type || '').toLowerCase();
      if (inputType === 'password') {
        hasPasswordField = true;
        formHasPassword = true;
      } else if (inputType === 'text' || inputType === 'email') {
        const inputName = (input.name || '').toLowerCase();
        const inputId = (input.id || '').toLowerCase();
        if (
          inputName.includes('user') ||
          inputName.includes('email') ||
          inputId.includes('user') ||
          inputId.includes('login')
        ) {
          formHasUsername = true;
        }
      }
      if (formHasPassword && formHasUsername) {
        hasLoginForm = true;
        break;
      }
    }
  }

  // Count links using live HTMLCollection & Blink-parsed anchor properties (bounded O(1))
  const links = document.getElementsByTagName('a');
  const maxLinksToInspect = Math.min(links.length, 500);
  let externalLinkCount = 0;
  const currentHostname = window.location.hostname;
  for (let i = 0; i < maxLinksToInspect; i++) {
    const link = links[i];
    const rawHref = link.getAttribute('href');
    if (
      !rawHref ||
      rawHref.startsWith('#') ||
      rawHref.startsWith('?') ||
      rawHref.startsWith('./') ||
      rawHref.startsWith('../') ||
      (rawHref.startsWith('/') && !rawHref.startsWith('//'))
    ) {
      continue;
    }
    const linkHostname = link.hostname;
    if (
      linkHostname &&
      linkHostname !== currentHostname &&
      (link.protocol === 'http:' || link.protocol === 'https:')
    ) {
      externalLinkCount++;
    }
  }

  // Count text indicators (bounded keyword sample avoids multi-MB lowercasing/scan stalls)
  const rawBodyText = document.body?.textContent || '';
  const pageTextLength = rawBodyText.length;
  const pageTextSample = (
    pageTextLength > 50000 ? rawBodyText.slice(0, 50000) : rawBodyText
  ).toLowerCase();
  const suspiciousKeywordsDetected: string[] = [];

  for (const keyword of SUSPICIOUS_KEYWORDS) {
    if (pageTextSample.includes(keyword)) {
      suspiciousKeywordsDetected.push(keyword);
    }
  }

  // Hostname heuristics
  const parts = currentHostname.split('.');
  const subdomainCount = parts.length > 2 ? parts.length - 2 : 0; // Exclude domain.com

  return {
    hasPasswordField,
    hasLoginForm,
    formCount,
    externalLinkCount,
    iframeCount: document.getElementsByTagName('iframe').length,
    scriptCount: document.scripts.length,
    imageCount: document.images.length,
    suspiciousKeywords: suspiciousKeywordsDetected,
    pageTextLength,
    hasHttps: window.location.protocol === 'https:',
    hostnameLength: currentHostname.length,
    subdomainCount,
  };
}

export function extractPrivacyPolicyText(): string {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return '';
  }

  const pathname = window.location.pathname || '';
  const isPolicyPath = isCanonicalPrivacyPath(pathname);

  // 1. Prefer designated static privacy policy container elements
  const privacyElement = document.querySelector(
    '[id*="privacy-policy" i], [class*="privacy-policy" i], [id*="privacy-notice" i], [class*="privacy-notice" i], [id*="privacy" i], [class*="privacy" i]'
  );
  if (
    privacyElement &&
    privacyElement.textContent &&
    privacyElement.textContent.trim().length > 100
  ) {
    return privacyElement.textContent.trim().substring(0, 4000);
  }

  // 2. If on an explicit canonical privacy policy URL path, extract content
  if (isPolicyPath) {
    const mainElement = document.querySelector('main, article');
    if (mainElement && mainElement.textContent && mainElement.textContent.trim()) {
      return mainElement.textContent.trim().substring(0, 4000);
    }

    const bodyText = (document.body?.textContent || '').trim();
    if (bodyText) {
      return bodyText.substring(0, 4000);
    }
  }

  // 3. Fallback: if no safe privacy policy element can be identified, return empty string
  return '';
}

export function getThirdPartyCookieCount(): number | undefined {
  // We cannot reliably determine third-party cookies from a content script
  // securely without extensive permissions (chrome.cookies) which would require
  // host permissions for all domains.
  //
  // Returning undefined to explicitly state we don't know, rather than fake 0.
  // The API contract only supports integer/null/undefined.
  return undefined;
}
