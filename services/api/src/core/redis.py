import asyncio
import json
import logging
import time
from typing import Any, cast

import redis.asyncio as aioredis
from redis.exceptions import RedisError

from src.core.config import get_settings
from src.utils.hashing import compute_analysis_cache_key

logger = logging.getLogger(__name__)


def _current_loop_id() -> int:
    try:
        return id(asyncio.get_running_loop())
    except RuntimeError:
        return 0


class RedisCache:
    def __init__(self, url: str | None = None, cooldown_seconds: float = 30.0) -> None:
        self.url = url or get_settings().REDIS_URL
        self._cooldown_seconds = cooldown_seconds
        self._client: aioredis.Redis | None = None
        self._client_loop_id: int | None = None
        self._unhealthy_until: float = 0.0

    def _is_circuit_open(self) -> bool:
        return self._unhealthy_until > time.monotonic()

    def _trip_circuit(self, reason: str) -> None:
        if self._cooldown_seconds > 0:
            was_healthy = not self._is_circuit_open()
            self._unhealthy_until = time.monotonic() + self._cooldown_seconds
            if was_healthy:
                logger.info(
                    "Redis unavailable (%s); failing open for %.0fs",
                    reason,
                    self._cooldown_seconds,
                )
        self._client = None
        self._client_loop_id = None

    def _get_client(self) -> aioredis.Redis:
        loop_id = _current_loop_id()
        if self._client is None or self._client_loop_id != loop_id:
            self._client = aioredis.from_url(
                self.url,
                encoding="utf-8",
                decode_responses=True,
                socket_connect_timeout=0.35,
                socket_timeout=0.5,
            )
            self._client_loop_id = loop_id
        return self._client

    async def warm_up(self) -> bool:
        """Probe Redis readiness once at startup so unavailable instances fail open immediately."""
        if self._is_circuit_open():
            return False
        try:
            client = self._get_client()
            await cast(Any, client).ping()
            self._unhealthy_until = 0.0
            return True
        except (RedisError, ConnectionError, TimeoutError, OSError) as e:
            self._trip_circuit(type(e).__name__)
            return False

    def _resolve_analysis_key(self, request_or_key: Any) -> str | None:
        """Resolve a cache key from either an explicit key string or a PageAnalysisRequest.

        Returns None if cache bypass is required or a valid key cannot be derived.
        """
        if isinstance(request_or_key, str):
            # Explicit key already resolved or mock test key
            return request_or_key

        # PageAnalysisRequest or object with url / features
        settings = get_settings()
        return compute_analysis_cache_key(
            request=request_or_key,
            secret_key=settings.SECRET_KEY,
        )

    async def get_analysis(self, request_or_key: Any) -> dict[str, Any] | None:
        """Retrieve cached analysis result for a request or key, returning None on miss, bypass, or error."""
        if self._is_circuit_open():
            return None
        try:
            key = self._resolve_analysis_key(request_or_key)
            if not key:
                return None

            client = self._get_client()
            raw = await client.get(key)
            if raw:
                return cast(dict[str, Any], json.loads(raw))
        except (RedisError, ConnectionError, TimeoutError, OSError) as e:
            self._trip_circuit(type(e).__name__)
        except json.JSONDecodeError as e:
            logger.warning(
                "Redis get_analysis failed decoding cached payload: %s",
                type(e).__name__,
            )
        return None

    async def set_analysis(
        self,
        request_or_key: Any,
        data: dict[str, Any],
        ttl: int | None = None,
    ) -> bool:
        """Cache analysis result for a request or key with a TTL in seconds."""
        if self._is_circuit_open():
            return False
        try:
            key = self._resolve_analysis_key(request_or_key)
            if not key:
                return False

            client = self._get_client()
            expire = ttl if ttl is not None else get_settings().REDIS_CACHE_TTL_SECONDS
            serialized = json.dumps(data)
            await client.set(key, serialized, ex=expire)
            return True
        except (RedisError, ConnectionError, TimeoutError, OSError) as e:
            self._trip_circuit(type(e).__name__)
        except TypeError as e:
            logger.warning(
                "Redis set_analysis failed serializing payload: %s", type(e).__name__
            )
        return False

    def _osint_key(self, domain: str) -> str:
        return f"sitesentry:cache:osint:{domain.strip().lower()}"

    async def get_osint(self, domain: str) -> dict[str, Any] | None:
        """Retrieve cached OSINT threat intelligence for a domain."""
        if self._is_circuit_open():
            return None
        try:
            client = self._get_client()
            key = self._osint_key(domain)
            raw = await client.get(key)
            if raw:
                return cast(dict[str, Any], json.loads(raw))
        except (RedisError, ConnectionError, TimeoutError, OSError) as e:
            self._trip_circuit(type(e).__name__)
        except json.JSONDecodeError as e:
            logger.warning(
                "Redis get_osint failed decoding cached payload: %s", type(e).__name__
            )
        return None

    async def set_osint(
        self,
        domain: str,
        data: dict[str, Any],
        ttl: int = 86400,
    ) -> bool:
        """Cache OSINT threat intelligence for a domain (default TTL: 24h)."""
        if self._is_circuit_open():
            return False
        try:
            client = self._get_client()
            key = self._osint_key(domain)
            serialized = json.dumps(data)
            await client.set(key, serialized, ex=ttl)
            return True
        except (RedisError, ConnectionError, TimeoutError, OSError) as e:
            self._trip_circuit(type(e).__name__)
        except TypeError as e:
            logger.warning(
                "Redis set_osint failed serializing payload: %s", type(e).__name__
            )
        return False

    async def close(self) -> None:
        """Close the Redis client connection pool."""
        if self._client is not None:
            try:
                await self._client.aclose()
            except (RedisError, ConnectionError, TimeoutError, OSError) as e:
                logger.warning("Error closing Redis client: %s", type(e).__name__)
            finally:
                self._client = None
                self._client_loop_id = None


_cache_instance: RedisCache | None = None


def get_cache() -> RedisCache:
    global _cache_instance
    if _cache_instance is None:
        _cache_instance = RedisCache()
    return _cache_instance
