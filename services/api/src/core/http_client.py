import asyncio
import logging

import httpx

logger = logging.getLogger(__name__)

_http_clients: dict[int, httpx.AsyncClient] = {}


def _current_loop_id() -> int:
    try:
        return id(asyncio.get_running_loop())
    except RuntimeError:
        return 0


def get_shared_http_client() -> httpx.AsyncClient:
    """Return a shared, keep-alive httpx.AsyncClient scoped to the active event loop."""
    key = _current_loop_id()
    client = _http_clients.get(key)
    if client is None or client.is_closed:
        client = httpx.AsyncClient(
            limits=httpx.Limits(max_connections=30, max_keepalive_connections=15),
        )
        _http_clients[key] = client
    return client


async def close_shared_http_clients() -> None:
    """Close shared httpx clients for the current event loop."""
    key = _current_loop_id()
    client = _http_clients.pop(key, None)
    if client is not None and not client.is_closed:
        try:
            await client.aclose()
        except (httpx.HTTPError, OSError) as e:
            logger.debug("Error closing shared HTTP client: %s", type(e).__name__)
