import { PageAnalysisRequest, PageAnalysisResponse } from '@site-sentry/shared-types';

// For local MVP development, we default to the local FastAPI server.
// Override VITE_API_BASE_URL at build time for production deployments.
const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:8000';

export async function submitAnalysis(request: PageAnalysisRequest): Promise<PageAnalysisResponse> {
  const response = await fetch(`${API_BASE_URL}/api/v1/analyze`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      // Authorization would be added here in the future
    },
    body: JSON.stringify(request),
  });

  if (!response.ok) {
    throw new Error(`API error: ${response.status} ${response.statusText}`);
  }

  return response.json();
}
