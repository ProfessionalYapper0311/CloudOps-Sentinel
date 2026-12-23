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

# Render sets PORT when the service starts (10000 by default). 8080 is for running it anywhere else.
ENV HOME=/home/app \
    PATH="/app/.venv/bin:$PATH" \
    PORT=8080 \
    PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /app

# Render makes secret files readable to group 1000, so the app user belongs to it.
RUN groupadd --gid 1000 app \
    && useradd --create-home --uid 1000 --gid 1000 app \
    && mkdir data uploads

COPY --from=builder /app/.venv ./.venv
COPY app.py data_ingestion.py ./
COPY src ./src
COPY templates ./templates
COPY static ./static

EXPOSE 8080

# For local Docker. On Render, set the health check path to /api/health instead.
# It only confirms that the web server responds, not Gemini, Pinecone or Tavily.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
    CMD ["python", "-c", "import os, urllib.request; urllib.request.urlopen('http://127.0.0.1:' + os.environ['PORT'] + '/api/health', timeout=4)"]

# A disk mounted at /app/data can belong to root. So the container starts as root, gives the
# data folders to the app user, then drops root before running the command below ("$@").
ENTRYPOINT ["sh", "-c", "chown -R app:app /app/data /app/uploads && exec setpriv --reuid=app --regid=app --init-groups \"$@\"", "--"]

# One worker, because conversation memory and the audit log are local SQLite files.
CMD ["sh", "-c", "exec uvicorn app:app --host 0.0.0.0 --port \"$PORT\""]
