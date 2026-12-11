from typing import Any

import pytest
from fastapi.testclient import TestClient

from src.core.database import init_db, reset_db
from src.main import app


class InMemoryCache:
    def __init__(self) -> None:
        self.store: dict[str, str] = {}

    def _key(self, request_or_url: Any) -> str:
        import hashlib

        url_str = str(getattr(request_or_url, "url", request_or_url))
        norm = url_str.strip().lower()
        return hashlib.sha256(norm.encode("utf-8")).hexdigest()

    async def get_analysis(self, request_or_url: Any):
        import json

        key = self._key(request_or_url)
        raw = self.store.get(key)
        return json.loads(raw) if raw else None

    async def set_analysis(
        self, request_or_url: Any, data: dict, ttl: int = 3600
    ) -> bool:
        import json

        key = self._key(request_or_url)
        self.store[key] = json.dumps(data)
        return True

    async def close(self) -> None:
        self.store.clear()


@pytest.fixture(scope="module", autouse=True)
def setup_database():
    import asyncio
    from unittest.mock import AsyncMock

    from src.api.analyze import scan_service
    from src.engines.threat_intelligence.schemas import (
        ProviderStatus,
        UnifiedThreatObject,
    )

    # Ensure tables are created in SQLite
    asyncio.run(init_db())
    reset_db()

    # Wire a clean, complete mock threat intelligence engine by default for API integration tests
    original_ti = scan_service.threat_intel_engine
    mock_ti = AsyncMock()

    async def mock_lookup(url: str, domain: str) -> UnifiedThreatObject:
        return UnifiedThreatObject(
            domain=domain,
            data_completeness=True,
            confidence=0.90,
            blacklists_triggered=[],
            total_vendor_flags=0,
            threat_categories=[],
            sources=[
                ProviderStatus(
                    provider="Google Safe Browsing",
                    status="clean",
                    summary="No threats found",
                ),
                ProviderStatus(
                    provider="VirusTotal",
                    status="clean",
                    summary="No security vendors flagged this domain",
                ),
            ],
        )

    mock_ti.lookup = mock_lookup
    scan_service.threat_intel_engine = mock_ti

    yield

    scan_service.threat_intel_engine = original_ti
    reset_db()


client = TestClient(app)

SAMPLE_PAYLOAD = {
    "url": "https://secure-site.com",
    "title": "Secure Site",
    "hostname": "secure-site.com",
    "features": {
        "hasPasswordField": False,
        "hasLoginForm": False,
        "formCount": 1,
        "externalLinkCount": 2,
        "iframeCount": 0,
        "scriptCount": 3,
        "imageCount": 5,
        "suspiciousKeywords": [],
        "pageTextLength": 1000,
        "hasHttps": True,
        "hostnameLength": 15,
        "subdomainCount": 0,
    },
}


def test_health_check():
    with TestClient(app) as test_client:
        response = test_client.get("/health")
        assert response.status_code == 200
        assert response.json() == {"status": "healthy"}


def test_analyze_endpoint_valid():
    with TestClient(app) as test_client:
        response = test_client.post("/api/v1/analyze", json=SAMPLE_PAYLOAD)
        assert response.status_code == 200
        data = response.json()
        assert data["score"] == 100
        assert data["severity"] == "low"
        assert data["decision"]["action"] == "allow"
        assert "analysis_id" in data


def test_analyze_endpoint_invalid_schema():
    with TestClient(app) as test_client:
        payload = {"url": "not-a-url"}
        response = test_client.post("/api/v1/analyze", json=payload)
        assert response.status_code == 422


def test_analyze_endpoint_incomplete_threat_intel():
    from src.api.analyze import scan_service
    from src.engines.threat_intelligence.engine import ThreatIntelligenceEngine
    from src.integrations.safe_browsing.client import GoogleSafeBrowsingClient
    from src.integrations.virustotal.client import VirusTotalClient

    # Wire an engine with missing API keys (incomplete data)
    unconfigured_engine = ThreatIntelligenceEngine(
        gsb_client=GoogleSafeBrowsingClient(api_key=None),
        vt_client=VirusTotalClient(api_key=None),
    )
    saved_ti = scan_service.threat_intel_engine
    scan_service.threat_intel_engine = unconfigured_engine
    try:
        with TestClient(app) as test_client:
            response = test_client.post("/api/v1/analyze", json=SAMPLE_PAYLOAD)
            assert response.status_code == 200
            data = response.json()
            assert data["score"] == 100
            assert data["severity"] == "medium"
            assert data["decision"]["action"] == "warn"
            assert data["decision"]["ui"]["color"] == "amber"
            assert data["threat_category"] == "inconclusive"
            assert any("Threat intelligence" in f for f in data["factors"])
            assert any(
                "Threat intelligence checks could not be completed" in r
                for r in data["recommendations"]
            )
    finally:
        scan_service.threat_intel_engine = saved_ti


def test_analyze_incomplete_threat_intel_not_cached():
    from src.api.analyze import scan_service
    from src.engines.threat_intelligence.engine import ThreatIntelligenceEngine
    from src.integrations.safe_browsing.client import GoogleSafeBrowsingClient
    from src.integrations.virustotal.client import VirusTotalClient

    original_cache = scan_service.cache
    test_cache = InMemoryCache()
    scan_service.cache = test_cache  # type: ignore

    unconfigured_engine = ThreatIntelligenceEngine(
        gsb_client=GoogleSafeBrowsingClient(api_key=None),
        vt_client=VirusTotalClient(api_key=None),
    )
    saved_ti = scan_service.threat_intel_engine
    scan_service.threat_intel_engine = unconfigured_engine

    try:
        with TestClient(app) as test_client:
            payload = {
                **SAMPLE_PAYLOAD,
                "url": "https://incomplete-cache-test.com",
                "hostname": "incomplete-cache-test.com",
            }
            res = test_client.post("/api/v1/analyze", json=payload)
            assert res.status_code == 200
            # Ensure the cache was NOT populated for an incomplete scan
            assert len(test_cache.store) == 0
    finally:
        scan_service.threat_intel_engine = saved_ti
        scan_service.cache = original_cache


def test_analyze_caching():
    from src.api.analyze import scan_service

    # Wire in-memory test cache
    original_cache = scan_service.cache
    test_cache = InMemoryCache()
    scan_service.cache = test_cache  # type: ignore

    try:
        with TestClient(app) as test_client:
            payload = {
                **SAMPLE_PAYLOAD,
                "url": "https://cached-example.com",
                "hostname": "cached-example.com",
            }

            # First scan -> cache miss, runs engines & stores in cache
            res1 = test_client.post("/api/v1/analyze", json=payload)
            assert res1.status_code == 200
            data1 = res1.json()

            # Second scan -> cache hit, returns fresh analysis_id and identical score
            res2 = test_client.post("/api/v1/analyze", json=payload)
            assert res2.status_code == 200
            data2 = res2.json()

            # Fresh analysis_id requirement in B.2.4: never reuse analysis_id on cache hits
            assert data1["analysis_id"] != data2["analysis_id"]
            assert data1["score"] == data2["score"]
    finally:
        scan_service.cache = original_cache


def test_scan_history_endpoint():
    with TestClient(app) as test_client:
        # Trigger an analysis to ensure DB record exists
        test_client.post("/api/v1/analyze", json=SAMPLE_PAYLOAD)

        # Retrieve history
        response = test_client.get("/api/v1/history?limit=10&offset=0")
        assert response.status_code == 200
        data = response.json()
        assert "items" in data
        assert "total" in data
        assert data["total"] >= 1
        assert len(data["items"]) >= 1

        first_item = data["items"][0]
        assert "id" in first_item
        assert "url" in first_item
        assert "score" in first_item
        assert "severity" in first_item


def test_scan_history_domain_filter():
    with TestClient(app) as test_client:
        response = test_client.get(
            "/api/v1/history?domain=nonexistent-domain-12345.xyz"
        )
        assert response.status_code == 200
        data = response.json()
        assert data["total"] == 0
        assert len(data["items"]) == 0


def test_analyze_endpoint_privacy_fields():
    # Because LLM is mocked or returns unavailable without API key,
    # the tracker logic will still fire and deduct points for tracking cookies.
    with TestClient(app) as test_client:
        payload = {
            **SAMPLE_PAYLOAD,
            "url": "https://privacy-test.com",
            "hostname": "privacy-test.com",
            "privacy_policy_text": "We sell data",
            "third_party_cookie_count": 15,
        }
        response = test_client.post("/api/v1/analyze", json=payload)
        assert response.status_code == 200
        data = response.json()

        # 15 third-party cookies -> High Privacy Risk -> -20 penalty -> score=80 (from 100)
        # However, threat_category might change to "privacy_abuse" if the engine does that
        assert data["score"] <= 80
        assert "High Privacy Risk: Tracking" in data["factors"]


@pytest.mark.asyncio
async def test_get_scan_detail_success(setup_database):
    from src.core.database import get_session_factory
    from src.models.scan import ScanHistory

    # Retrieve a scan from the history first (seed if empty)
    history_res = client.get("/api/v1/history?limit=1")
    assert history_res.status_code == 200
    history_data = history_res.json()
    if not history_data["items"]:
        client.post("/api/v1/analyze", json=SAMPLE_PAYLOAD)
        history_res = client.get("/api/v1/history?limit=1")
        assert history_res.status_code == 200
        history_data = history_res.json()

    assert len(history_data["items"]) >= 1
    scan_id = history_data["items"][0]["id"]

    detail_res = client.get(f"/api/v1/history/{scan_id}")
    assert detail_res.status_code == 200
    detail_data = detail_res.json()

    assert detail_data["id"] == scan_id

    # Verify against the actual stored database record
    session_factory = get_session_factory()
    async with session_factory() as session:
        db_scan = await session.get(ScanHistory, scan_id)
        assert db_scan is not None

        report = db_scan.full_report or {}

        assert detail_data.get("confidence") == report.get("confidence", 0.0)
        assert detail_data.get("factors") == report.get("factors", [])
        assert detail_data.get("recommendations") == report.get("recommendations", [])

        expected_decision = report.get(
            "decision",
            {
                "action": db_scan.verdict,
                "severity": db_scan.severity,
                "ui": {"color": "slate"},
            },
        )
        assert detail_data.get("decision") == expected_decision
        assert detail_data.get("threat_intelligence") == report.get(
            "threat_intelligence"
        )
        assert db_scan.final_privacy_score is not None
        assert db_scan.final_privacy_score == db_scan.final_security_score


def test_get_scan_detail_not_found(setup_database):
    res = client.get("/api/v1/history/non_existent_id")
    assert res.status_code == 404


@pytest.mark.asyncio
async def test_persist_scan_privacy_score(setup_database: object) -> None:
    from src.core.database import get_session_factory
    from src.models.scan import ScanHistory

    with TestClient(app) as test_client:
        res = test_client.post("/api/v1/analyze", json=SAMPLE_PAYLOAD)
        assert res.status_code == 200
        data = res.json()
        analysis_id = data["analysis_id"]

        session_factory = get_session_factory()
        async with session_factory() as session:
            db_scan = await session.get(ScanHistory, analysis_id)
            assert db_scan is not None
            assert db_scan.final_privacy_score == data["score"]


@pytest.mark.asyncio
async def test_persist_scan_privacy_penalty(setup_database: object) -> None:
    from src.core.database import get_session_factory
    from src.models.scan import ScanHistory

    payload = {
        **SAMPLE_PAYLOAD,
        "url": "https://privacy-persist-test.com",
        "hostname": "privacy-persist-test.com",
        "privacy_policy_text": "We share your data with advertisers",
        "third_party_cookie_count": 15,
    }
    with TestClient(app) as test_client:
        res = test_client.post("/api/v1/analyze", json=payload)
        assert res.status_code == 200
        data = res.json()
        analysis_id = data["analysis_id"]

        session_factory = get_session_factory()
        async with session_factory() as session:
            db_scan = await session.get(ScanHistory, analysis_id)
            assert db_scan is not None
            assert db_scan.final_privacy_score == data["score"]
            assert int(db_scan.final_privacy_score) <= 80


def test_openai_privacy_provider_reads_key_from_settings(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    from src.core.config import Settings, get_settings
    from src.engines.privacy.llm_provider import OpenAIPrivacyProvider

    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    get_settings.cache_clear()
    monkeypatch.setattr(
        "src.engines.privacy.llm_provider.get_settings",
        lambda: Settings(OPENAI_API_KEY="sk-test-settings-key"),
    )

    provider = OpenAIPrivacyProvider()
    assert provider.api_key == "sk-test-settings-key"
    get_settings.cache_clear()


@pytest.mark.asyncio
async def test_redis_cache_circuit_breaker_avoids_repeated_timeouts() -> None:
    from unittest.mock import AsyncMock

    from src.core.redis import RedisCache

    cache = RedisCache(url="redis://127.0.0.1:1/0", cooldown_seconds=30.0)
    mock_client = AsyncMock()
    mock_client.ping = AsyncMock(side_effect=ConnectionError("Redis refused"))
    cache._client = mock_client
    import asyncio

    cache._client_loop_id = id(asyncio.get_running_loop())

    # Warm-up fails open and opens the circuit
    healthy = await cache.warm_up()
    assert healthy is False
    assert cache._is_circuit_open() is True
    assert mock_client.ping.await_count == 1

    # Subsequent calls short-circuit immediately without touching Redis
    assert await cache.get_analysis("test-key") is None
    assert await cache.get_osint("example.com") is None
    assert await cache.set_osint("example.com", {"ok": True}) is False
    assert mock_client.get.await_count == 0
    assert mock_client.set.await_count == 0
