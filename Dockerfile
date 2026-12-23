# syntax=docker/dockerfile:1

# ---------- Build: install the locked dependencies ----------
FROM python:3.13-slim AS builder

COPY --from=ghcr.io/astral-sh/uv:0.12.8 /uv /bin/uv
ENV UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_NO_CACHE=1 \
    UV_PYTHON_DOWNLOADS=never

WORKDIR /app

# Dependencies get their own layer, so changing the code doesn't reinstall them.
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev --no-install-project

# Keep this install editable (uv's default). config.py finds the project root from its
# own location in src/, so a regular install would look for .env and data/ in the wrong place.
# README.md is needed because pyproject.toml names it.
COPY README.md ./
COPY src ./src
RUN uv sync --locked --no-dev


# ---------- Run: only the app and its environment ----------
FROM python:3.13-slim

ENV PATH="/app/.venv/bin:$PATH" \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

# UID 1000 is the usual first user on Linux, so a private .env mounted from there stays readable.
RUN useradd --create-home --user-group --uid 1000 app \
    && install -d -o app -g app data uploads

COPY --from=builder /app/.venv ./.venv
COPY app.py data_ingestion.py ./
COPY src ./src
COPY templates ./templates
COPY static ./static

USER app
EXPOSE 8080

# Only confirms that the web server responds. It doesn't call Gemini, Pinecone or Tavily.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/api/health', timeout=4)"]

# One worker, because conversation memory and the audit log are local SQLite files.
CMD ["uvicorn", "app:app", "--host", "0.0.0.0", "--port", "8080"]
