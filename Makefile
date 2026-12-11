.PHONY: dev test lint

dev:
	docker compose -f docker-compose.yml -f docker-compose.dev.yml up --build

test:
	cd services/api && pytest tests

lint:
	cd services/api && ruff check . && black --check . && isort --check-only --profile black . && mypy src && bandit -r src -c pyproject.toml
