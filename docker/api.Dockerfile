# syntax=docker/dockerfile:1
FROM docker:27-cli AS docker-cli
FROM ghcr.io/astral-sh/uv:0.6 AS uv-bin

FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    UV_LINK_MODE=copy \
    UV_COMPILE_BYTECODE=1 \
    PATH="/app/apps/api/.venv/bin:${PATH}"

# Runtime libraries for WeasyPrint (Pango/Cairo/GDK-PixBuf), PyMuPDF, pikepdf, and Ghostscript
RUN apt-get update && apt-get install -y --no-install-recommends \
      libcairo2 \
      libpango-1.0-0 \
      libpangoft2-1.0-0 \
      libpangocairo-1.0-0 \
      libgdk-pixbuf-2.0-0 \
      libffi8 \
      shared-mime-info \
      fontconfig \
      ghostscript \
    && rm -rf /var/lib/apt/lists/*

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=uv-bin /uv /usr/local/bin/uv

WORKDIR /app/apps/api

# Install locked Python dependencies first for optimal layer caching
COPY apps/api/pyproject.toml apps/api/uv.lock ./
RUN uv sync --frozen --no-dev --no-install-project --no-cache

# Copy backend source & official sandbox presets (preserving REPO_ROOT = parents[4] -> /app)
COPY apps/api/alembic.ini ./alembic.ini
COPY apps/api/alembic ./alembic
COPY apps/api/app ./app
COPY apps/api/main.py ./main.py
COPY packages/sandbox-presets /app/packages/sandbox-presets
COPY docker/api-entrypoint.sh /usr/local/bin/api-entrypoint.sh

RUN chmod +x /usr/local/bin/api-entrypoint.sh \
    && mkdir -p /usr/local/share/fonts/sophora

EXPOSE 8100

ENTRYPOINT ["/usr/local/bin/api-entrypoint.sh"]
CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8100", "--workers", "2", "--proxy-headers", "--forwarded-allow-ips=*"]
