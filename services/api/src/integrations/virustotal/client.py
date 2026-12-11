import logging
from typing import Any

import httpx

from src.core.config import get_settings
from src.core.http_client import get_shared_http_client
from src.integrations.exceptions import ThreatIntelUnavailableError

logger = logging.getLogger(__name__)

VT_DOMAIN_ENDPOINT = "https://www.virustotal.com/api/v3/domains/{domain}"


_PLACEHOLDER_KEYS = frozenset({"", "mock_key", "dummy_key", "your_virustotal_api_key"})


def _clean_api_key(raw: str | None) -> str | None:
    if not raw:
        return None
    cleaned = raw.strip().strip('"').strip("'")
    if cleaned.lower() in _PLACEHOLDER_KEYS:
        return None
    return cleaned


_UNSET = object()


class VirusTotalClient:
    def __init__(
        self,
        api_key: str | None | object = _UNSET,
        timeout: float | None = None,
    ) -> None:
        settings = get_settings()
        raw_key = settings.VIRUSTOTAL_API_KEY if api_key is _UNSET else api_key
        self.api_key = _clean_api_key(raw_key if isinstance(raw_key, str) else None)
        self.timeout = timeout or settings.THREAT_INTEL_TIMEOUT_SECONDS

    async def lookup_domain(self, domain: str) -> dict[str, Any]:
        """Query VirusTotal v3 for a domain's security stats.

        Returns a dictionary with detection stats:
        {'malicious': int, 'suspicious': int, 'harmless': int, 'total_flags': int, 'categories': list[str]}
        Raises ThreatIntelUnavailableError on missing credentials or error.
        """
        if not self.api_key:
            logger.debug(
                "VirusTotal API key not configured or set to mock; skipping live query."
            )
            raise ThreatIntelUnavailableError("API key not configured")

        clean_domain = domain.strip().lower().rstrip(".")
        url = VT_DOMAIN_ENDPOINT.format(domain=clean_domain)
        headers = {
            "x-apikey": self.api_key,
            "Accept": "application/json",
        }

        try:
            client = get_shared_http_client()
            response = await client.get(url, headers=headers, timeout=self.timeout)
            if response.status_code == 200:
                data = response.json()
                attributes = data.get("data", {}).get("attributes", {})
                stats = attributes.get("last_analysis_stats", {})
                categories_dict = attributes.get("categories", {})

                malicious = stats.get("malicious", 0)
                suspicious = stats.get("suspicious", 0)
                harmless = stats.get("harmless", 0)
                total_flags = malicious + suspicious
                categories = list(set(categories_dict.values()))

                return {
                    "malicious": malicious,
                    "suspicious": suspicious,
                    "harmless": harmless,
                    "total_flags": total_flags,
                    "categories": categories,
                }
            if response.status_code == 404:
                logger.info(
                    f"Domain {domain} not found in VirusTotal database (HTTP 404)"
                )
                raise ThreatIntelUnavailableError(
                    "Domain not found on VirusTotal (HTTP 404)",
                    status_code=404,
                )

            logger.warning(
                f"VirusTotal returned HTTP {response.status_code}: {response.text}"
            )
            raise ThreatIntelUnavailableError(
                f"VirusTotal returned HTTP {response.status_code}",
                status_code=response.status_code,
            )
        except httpx.TimeoutException as e:
            logger.warning(f"VirusTotal lookup timed out for {domain}: {e}")
            raise ThreatIntelUnavailableError("VirusTotal timed out") from e
        except (httpx.HTTPError, OSError) as e:
            logger.warning(f"VirusTotal lookup failed for {domain}: {e}")
            raise ThreatIntelUnavailableError(f"VirusTotal lookup failed: {e}") from e
