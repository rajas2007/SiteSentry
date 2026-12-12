import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import App from './App';
import { ExtensionMessageResponse } from '@site-sentry/shared-types';

describe('App component', () => {
  beforeEach(() => {
    // Mock chrome.runtime.sendMessage
    const chromeMock = {
      runtime: {
        sendMessage: vi.fn() as unknown as typeof chrome.runtime.sendMessage,
      }
    };
    Object.defineProperty(global, 'chrome', {
      value: chromeMock,
      writable: true
    });
  });

  it('should render threat intelligence section when data exists', async () => {
    const mockResponse: ExtensionMessageResponse = {
      status: 'SUCCESS',
      data: {
        analysis_id: '123',
        score: 42,
        severity: 'high',
        confidence: 0.95,
        threat_category: 'phishing',
        recommendations: ['Leave immediately'],
        factors: ['Unencrypted connection'],
        decision: {
          action: 'block',
          severity: 'high',
          ui: { color: 'rose' }
        },
        threat_intelligence: {
          sources: [
            {
              provider: 'Google Safe Browsing',
              status: 'detected',
              categories: ['Phishing'],
              summary: 'Flagged as dangerous'
            },
            {
              provider: 'VirusTotal',
              status: 'clean',
              categories: [],
              summary: 'No security vendors flagged this domain'
            }
          ]
        }
      }
    };

    vi.mocked(global.chrome.runtime.sendMessage).mockImplementation((...args: unknown[]) => {
      const cb = args[args.length - 1] as (res: ExtensionMessageResponse) => void;
      cb(mockResponse);
      return Promise.resolve();
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getAllByText(/Threat intelligence/i).length).toBeGreaterThan(0);
    });

    expect(screen.getByText('Google Safe Browsing')).toBeInTheDocument();
    expect(screen.getByText(/Flagged as dangerous/)).toBeInTheDocument();

    expect(screen.getByText('VirusTotal')).toBeInTheDocument();
    expect(screen.getByText(/No security vendors flagged this domain/)).toBeInTheDocument();
  });

  it('should render other security factors even without threat intelligence', async () => {
    const mockResponse: ExtensionMessageResponse = {
      status: 'SUCCESS',
      data: {
        analysis_id: '123',
        score: 90,
        severity: 'low',
        confidence: 0.9,
        threat_category: 'safe',
        recommendations: ['Safe to browse'],
        factors: ['Connection is encrypted'],
        decision: {
          action: 'allow',
          severity: 'low',
          ui: { color: 'emerald' }
        }
      }
    };

    vi.mocked(global.chrome.runtime.sendMessage).mockImplementation((...args: unknown[]) => {
      const cb = args[args.length - 1] as (res: ExtensionMessageResponse) => void;
      cb(mockResponse);
      return Promise.resolve();
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Why this result?')).toBeInTheDocument();
    });

    expect(screen.queryByText('Google Safe Browsing')).not.toBeInTheDocument();
    expect(screen.getByText('Connection is encrypted')).toBeInTheDocument();
  });

  it('keeps showing analyzing indicator while PENDING and resolves when scan finishes', async () => {
    const successResponse: ExtensionMessageResponse = {
      status: 'SUCCESS',
      data: {
        analysis_id: 'poll-1',
        score: 92,
        severity: 'low',
        confidence: 0.9,
        threat_category: 'safe',
        recommendations: ['Safe to browse'],
        factors: ['Connection is encrypted'],
        decision: {
          action: 'allow',
          severity: 'low',
          ui: { color: 'emerald' },
        },
      },
    };

    let callCount = 0;
    vi.mocked(global.chrome.runtime.sendMessage).mockImplementation((...args: unknown[]) => {
      const cb = args[args.length - 1] as (res: ExtensionMessageResponse) => void;
      callCount++;
      cb(callCount === 1 ? { status: 'PENDING' } : successResponse);
      return Promise.resolve();
    });

    render(<App />);

    expect(screen.getByText('Analyzing this page...')).toBeInTheDocument();

    await waitFor(
      () => {
        expect(screen.getByText('Why this result?')).toBeInTheDocument();
      },
      { timeout: 2000 }
    );
    expect(callCount).toBeGreaterThanOrEqual(2);
  });

  it('triggers RETRY_CURRENT_SCAN when clicking Retry scan button on error view', async () => {
    const calls: string[] = [];
    vi.mocked(global.chrome.runtime.sendMessage).mockImplementation((...args: unknown[]) => {
      const msg = args[0] as { type: string };
      calls.push(msg.type);
      const cb = args[args.length - 1] as (res: ExtensionMessageResponse) => void;
      if (msg.type === 'GET_CURRENT_ANALYSIS') {
        cb({ status: 'ERROR', error: 'Temporary failure' });
      } else {
        cb({ status: 'PENDING' });
      }
      return Promise.resolve();
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Temporary failure')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Retry scan/i }));

    await waitFor(() => {
      expect(calls).toContain('RETRY_CURRENT_SCAN');
    });
  });

  it('displays visible failed API call banner and expands TI details when a provider is unavailable', async () => {
    const partialResponse: ExtensionMessageResponse = {
      status: 'SUCCESS',
      data: {
        analysis_id: 'api-fail-1',
        score: 100,
        severity: 'medium',
        confidence: 0.7,
        threat_category: 'inconclusive',
        recommendations: ['Threat intelligence checks could not be completed; exercise caution on this site.'],
        factors: ['Threat intelligence data is incomplete or unavailable'],
        decision: {
          action: 'warn',
          severity: 'medium',
          ui: { color: 'amber' },
        },
        threat_intelligence: {
          sources: [
            {
              provider: 'Google Safe Browsing',
              status: 'clean',
              categories: [],
              summary: 'No threats found',
            },
            {
              provider: 'VirusTotal',
              status: 'unavailable',
              categories: [],
              summary: 'Rate limit exceeded',
            },
          ],
        },
      },
    };

    vi.mocked(global.chrome.runtime.sendMessage).mockImplementation((...args: unknown[]) => {
      const cb = args[args.length - 1] as (res: ExtensionMessageResponse) => void;
      cb(partialResponse);
      return Promise.resolve();
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Threat intelligence API call failed')).toBeInTheDocument();
    });
    expect(screen.getAllByText(/Rate limit exceeded/).length).toBeGreaterThan(0);
    expect(screen.getByText('UNAVAILABLE')).toBeInTheDocument();
  });

  it('allows switching server and dashboard URLs in connection settings and re-scanning', async () => {
    const store: Record<string, unknown> = {};
    const calls: string[] = [];

    Object.defineProperty(global, 'chrome', {
      writable: true,
      value: {
        runtime: {
          sendMessage: vi.fn((...args: unknown[]) => {
            const msg = args[0] as { type: string };
            calls.push(msg.type);
            const cb = args[args.length - 1] as (res: ExtensionMessageResponse) => void;
            cb({
              status: 'SUCCESS',
              data: {
                analysis_id: 'cfg-1',
                score: 95,
                severity: 'low',
                confidence: 0.9,
                threat_category: 'safe',
                recommendations: [],
                factors: [],
                decision: {
                  action: 'allow',
                  severity: 'low',
                  ui: { color: 'emerald' },
                },
              },
            });
            return Promise.resolve();
          }),
        },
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
        permissions: {
          contains: vi.fn(async () => true),
          request: vi.fn(async () => true),
        },
      },
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Browsing permitted.')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /Connection settings/i }));
    fireEvent.click(screen.getByRole('button', { name: /Localhost/i }));
    fireEvent.change(screen.getByLabelText(/Dashboard URL/i), {
      target: { value: 'https://sitesentry-demo.vercel.app/' },
    });
    fireEvent.click(screen.getByRole('button', { name: /Save & Re-scan/i }));

    await waitFor(() => {
      expect(calls).toContain('RETRY_CURRENT_SCAN');
    });

    expect(store.sitesentry_connection_settings).toEqual({
      apiBaseUrl: 'http://localhost:8000',
      dashboardUrl: 'https://sitesentry-demo.vercel.app',
    });

    const dashboardLink = screen.getByRole('link', { name: /View full analysis dashboard/i });
    expect(dashboardLink).toHaveAttribute('href', 'https://sitesentry-demo.vercel.app/console');
  });
});
