import { PageAnalysisRequest, PageAnalysisResponse } from '@site-sentry/shared-types';

// Default to local FastAPI server in development; Vite replaces VITE_API_BASE_URL during production builds.
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:8000';

const REQUEST_TIMEOUT_MS = 10000;
const RETRY_DELAY_MS = 250;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return true;
  if (error.name === 'AbortError' || error.name === 'TypeError') return true;
  return /network|fetch|timeout|failed to fetch|connection/i.test(error.message);
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function submitAnalysis(request: PageAnalysisRequest): Promise<PageAnalysisResponse> {
  const endpoint = `${API_BASE_URL}/api/v1/analyze`;
  const init: RequestInit = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(request),
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const response = await fetchWithTimeout(endpoint, init, REQUEST_TIMEOUT_MS);

      if (response.ok) {
        return response.json();
      }

      if (attempt === 0 && RETRYABLE_STATUSES.has(response.status)) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        continue;
      }

      throw new Error(`API error: ${response.status} ${response.statusText}`);
    } catch (error) {
      const isApiError = error instanceof Error && error.message.startsWith('API error:');
      if (!isApiError && attempt === 0 && isTransientNetworkError(error)) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
        continue;
      }
      if (error instanceof Error && error.name === 'AbortError') {
        throw new Error('Analysis request timed out');
      }
      throw error;
    }
  }

  throw new Error('Analysis request failed');
}
