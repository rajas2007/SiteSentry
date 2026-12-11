import logging
from typing import Any

import httpx

from src.core.config import get_settings
from src.core.http_client import get_shared_http_client
from src.integrations.exceptions import ThreatIntelUnavailableError

logger = logging.getLogger(__name__)

GSB_API_ENDPOINT = "https://safebrowsing.googleapis.com/v4/threatMatches:find"


_PLACEHOLDER_KEYS = frozenset(
    {"", "mock_key", "dummy_key", "your_google_safe_browsing_key"}
)


def _clean_api_key(raw: str | None) -> str | None:
    if not raw:
        return None
    cleaned = raw.strip().strip('"').strip("'")
    if cleaned.lower() in _PLACEHOLDER_KEYS:
        return None
    return cleaned


_UNSET = object()


class GoogleSafeBrowsingClient:
    def __init__(
        self,
        api_key: str | None | object = _UNSET,
        timeout: float | None = None,
    ) -> None:
        settings = get_settings()
        raw_key = (
            settings.GOOGLE_SAFE_BROWSING_API_KEY if api_key is _UNSET else api_key
        )
        self.api_key = _clean_api_key(raw_key if isinstance(raw_key, str) else None)
        self.timeout = timeout or settings.THREAT_INTEL_TIMEOUT_SECONDS

    async def lookup_url(self, url: str) -> list[str]:
        """Query Google Safe Browsing v4 for known threats.

        Returns a list of threat types (e.g. ['SOCIAL_ENGINEERING', 'MALWARE'])
        or empty list if safe. Raises ThreatIntelUnavailableError on missing credentials or error.
        """
        if not self.api_key:
            logger.debug(
                "Google Safe Browsing API key not configured or set to mock; skipping live query."
            )
            raise ThreatIntelUnavailableError("API key not configured")

        payload: dict[str, Any] = {
            "client": {"clientId": "sitesentry", "clientVersion": "0.1.0"},
            "threatInfo": {
                "threatTypes": [
                    "MALWARE",
                    "SOCIAL_ENGINEERING",
                    "UNWANTED_SOFTWARE",
                    "POTENTIALLY_HARMFUL_APPLICATION",
                ],
                "platformTypes": ["ANY_PLATFORM"],
                "threatEntryTypes": ["URL"],
                "threatEntries": [{"url": url}],
            },
        }

        try:
            client = get_shared_http_client()
            response = await client.post(
                GSB_API_ENDPOINT,
                params={"key": self.api_key},
                json=payload,
                timeout=self.timeout,
            )
            if response.status_code == 200:
                data = response.json()
                matches = data.get("matches", [])
                return [match.get("threatType", "UNKNOWN_THREAT") for match in matches]
            logger.warning(
                "Google Safe Browsing returned HTTP %d", response.status_code
            )
            raise ThreatIntelUnavailableError(
                f"Google Safe Browsing returned HTTP {response.status_code}",
                status_code=response.status_code,
            )
        except httpx.TimeoutException as e:
            logger.warning(
                "Google Safe Browsing lookup timed out: %s", type(e).__name__
            )
            raise ThreatIntelUnavailableError(
                "Google Safe Browsing timed out"
            ) from None
        except (httpx.HTTPError, OSError) as e:
            logger.warning("Google Safe Browsing lookup failed: %s", type(e).__name__)
            raise ThreatIntelUnavailableError(
                "Google Safe Browsing lookup failed"
            ) from None
