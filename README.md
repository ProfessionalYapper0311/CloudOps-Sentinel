# CloudOps Sentinel

An incident-response copilot for SRE, DevOps and platform teams. It answers questions from your private runbooks, checks its own answers against the evidence, and searches the internet only when the runbooks don't cover the problem. If it can't find reliable evidence, it says so instead of guessing.

![Python 3.13+](https://img.shields.io/badge/python-3.13%2B-3776AB) ![FastAPI](https://img.shields.io/badge/API-FastAPI-009688) ![LangGraph](https://img.shields.io/badge/agent-LangGraph-1C3C3C) ![License: MIT](https://img.shields.io/badge/license-MIT-green)

![An answer from the checkout runbook, with the path it took lit up on the Self-RAG graph](docs/screenshots/chat.png)

**Contents:** [Why Self-RAG](#why-self-rag) · [Features](#features) · [How it works](#how-it-works) · [Architecture](#architecture) · [Tech stack](#tech-stack) · [Folder structure](#folder-structure) · [Getting started](#getting-started) · [Using it](#using-it) · [Configuration](#configuration) · [Deploy to DigitalOcean](#deploy-to-digitalocean) · [API](#api) · [Security and data](#security-and-data) · [Development](#development) · [Known limitations](#known-limitations) · [Roadmap](#roadmap)

## Why Self-RAG

A basic RAG chatbot retrieves once and answers from whatever comes back, even when the match is weak. During a production incident, a confident answer built on the wrong document costs time and can make things worse.

Self-RAG adds checks around each step:

| Basic RAG | CloudOps Sentinel |
| :--- | :--- |
| Uses every retrieved chunk | Grades each chunk and drops the irrelevant ones |
| Retrieves once | Rewords the search and tries again, up to a limit |
| Limited to the private knowledge base | Falls back to web search, and labels it as external guidance |
| Returns the first draft | Fact-checks the draft and revises claims the evidence doesn't support |
| Answers even when it shouldn't | Declines when no reliable evidence is found |
| Treats each question as new | Remembers the session, so "how do I roll it back?" makes sense |

## Features

- **Runbooks first.** Private documents are always searched before the internet.
- **Visible evidence.** Every answer shows its route, sources, grounding result and the steps the agent took.
- **Multi-turn sessions.** Conversation memory is saved in SQLite and survives a restart.
- **Runbook uploads.** Add PDF, TXT, MD or DOCX files from the browser, or index a whole folder with one script.
- **Interactive answer path.** Each run lights up its route on a live map of the Self-RAG graph. Play it back, step through it, or click a node to see what happened there.
- **Audit trail.** Every completed run is recorded with its question, answer, sources and trace, and can be replayed later.
- **Lightweight console.** Plain HTML, CSS and JavaScript with no build step. Dark by default, with a light theme, a command palette, keyboard support and a mobile layout.

## How it works

![Self-RAG graph, from contextualize through retrieval, grading, generation and checks to commit_memory](tests/self_rag_graph.png)

1. **Understand the question.** `contextualize` turns a follow-up into a standalone question using the last four turns. `decide_retrieval` then decides whether evidence is needed at all.
2. **Find evidence.** `retrieve` pulls the top 5 chunks from Pinecone and `grade` keeps only the relevant ones. If none survive, `rewrite_internal` rewords the search and retries up to twice, then `rewrite_web` and `web_search` take over.
3. **Write and check the answer.** `generate` answers only from the evidence that was kept. `support` fact-checks the draft and `revise` fixes it, up to twice. `usefulness` then confirms it addresses the question. An answer that still isn't fully supported is shown with a warning.
4. **Finish.** `commit_memory` saves the turn. If every attempt fails, `no_answer` returns a safe refusal.

Each answer ends up on one of four routes:

| Route | Meaning |
| :--- | :--- |
| **Private Runbooks** | Answered from your indexed documents |
| **Internet Search** | The runbooks didn't cover it, so the answer comes from web results |
| **General Knowledge** | A general concept question; no documents were consulted |
| **No Reliable Evidence** | Nothing trustworthy was found, so no recommendation is made |

For every node and branch in plain language, see [self_rag_explanation.md](self_rag_explanation.md).

## Architecture

```mermaid
flowchart TD
    browser["Browser console<br/>templates/ and static/"]
    api["FastAPI app<br/>app.py"]
    rag["Self-RAG graph<br/>self_rag.py"]
    ingest["Ingestion<br/>ingestion.py"]
    files["Runbooks<br/>documents/ and uploads/"]
    gemini["Google Gemini<br/>chat and embeddings"]
    pinecone[("Pinecone<br/>runbook vectors")]
    tavily["Tavily<br/>web search"]
    memory[("SQLite<br/>conversation memory")]
    audit[("SQLite<br/>audit log")]

    browser -->|"chat, uploads, audit trail"| api
    api --> rag
    api --> ingest
    api --> audit
    files --> ingest
    ingest --> gemini
    ingest --> pinecone
    rag --> gemini
    rag --> pinecone
    rag -->|"only if runbooks fall short"| tavily
    rag --> memory
```

- **Asking a question:** the browser calls `POST /api/chat`. The graph runs in a worker thread, the result is written to the audit log, and the answer returns with its sources and trace.
- **Adding a runbook:** the file is split into chunks of up to 800 characters with 160 overlapping, embedded with Gemini, and stored in a Pinecone namespace.

[docs/graphs/architecture.png](docs/graphs/architecture.png) is the original concept design. It differs from the current code: it shows OpenAI models, an Nginx setup, and endpoints that were never built.

## Tech stack

| Layer | Technology |
| :--- | :--- |
| Language and packaging | Python 3.13+, [uv](https://docs.astral.sh/uv/) |
| API | FastAPI, Uvicorn, Pydantic, Jinja2 |
| Agent | LangGraph, LangChain |
| Chat model | Google Gemini (`gemini-3.5-flash-lite`) |
| Embeddings | Google Gemini (`gemini-embedding-2`, 3072 dimensions) |
| Vector database | Pinecone serverless, cosine similarity |
| Web search | Tavily |
| Storage | SQLite, for conversation memory and the audit log |
| Document parsing | pypdf, python-docx |
| Frontend | HTML, CSS and JavaScript, no framework |
| Tracing (optional) | LangSmith |

FAISS is used only in the prototype notebooks.

## Folder structure

```text
CloudOps-Sentinel/
├── app.py                      FastAPI app: pages, API routes, startup
├── data_ingestion.py           Indexes everything in documents/ into Pinecone
├── src/cloudops_sentinel/
│   ├── config.py               Settings, loaded from .env
│   ├── models.py               Request and response schemas
│   ├── self_rag.py             The Self-RAG graph: nodes, routing, memory
│   ├── ingestion.py            File loading, chunking and indexing
│   ├── vectorstore.py          Pinecone index and Gemini embeddings
│   └── db.py                   SQLite audit log
├── templates/index.html        Console page
├── static/                     Console styles, script and fonts
├── documents/                  Sample runbooks
├── docs/
│   ├── graphs/                 Stage-by-stage graphs, concept design, problem statement
│   └── screenshots/            Images used in this README
├── self rag code/              Prototype notebooks, one per stage
├── tests/                      Config check script and the Self-RAG graph image
├── self_rag_explanation.md     Every graph node explained
├── implementation.md           How the project was built, stage by stage
├── template.py                 Script that scaffolded the project folders
├── .env.ignore                 Template for your .env file
├── pyproject.toml, uv.lock     Dependencies and locked versions
├── requirements.txt            Top-level libraries, for reference
├── Dockerfile                  Container image for the app
└── .dockerignore               Limits what goes into the image

Created at runtime and ignored by Git: .env, uploads/, data/
```

## Getting started

### You will need

- Python 3.13 or later and [uv](https://docs.astral.sh/uv/getting-started/installation/)
- API keys for [Google Gemini](https://aistudio.google.com/apikey) and [Pinecone](https://app.pinecone.io/)
- Optional: a [Tavily](https://app.tavily.com/) key for web search, and a [LangSmith](https://smith.langchain.com/) key for tracing

### 1. Install

```bash
git clone https://github.com/ProfessionalYapper0311/CloudOps-Sentinel.git
cd CloudOps-Sentinel
uv sync
```

Use `uv sync` rather than `requirements.txt`. It also installs the local `cloudops_sentinel` package, which the app needs in order to start.

### 2. Add your keys

```bash
cp .env.ignore .env
```

Open `.env` and fill in `GOOGLE_API_KEY` and `PINECONE_API_KEY`, plus `TAVILY_API_KEY` if you want web search. If you don't use LangSmith, set `LANGSMITH_TRACING=false`.

### 3. Index the sample runbooks

```bash
uv run python data_ingestion.py
```

This creates the Pinecone index if it doesn't exist, then indexes every supported file in `documents/`.

### 4. Start the app

```bash
uv run python app.py
```

Open <http://localhost:8080>. Interactive API docs are at <http://localhost:8080/docs>. The first start can take a while as the libraries load.

### Run with Docker instead

You need [Docker](https://docs.docker.com/get-started/get-docker/) and the `.env` file from step 2. In PowerShell, put each `docker run` command on one line without the backslashes.

```bash
docker build -t cloudops-sentinel .

docker run -d --name cloudops-sentinel --restart unless-stopped \
  -p 127.0.0.1:8080:8080 \
  -v "$(pwd)/.env:/app/.env:ro" \
  -v sentinel-data:/app/data \
  -v sentinel-uploads:/app/uploads \
  cloudops-sentinel
```

- **Settings:** `.env` is mounted as a file because Docker's `--env-file` option doesn't accept the quotes or the spaces around `=` that Python does.
- **Data:** the two named volumes keep conversation memory, the audit log and uploads when the container is replaced.
- **Access:** `127.0.0.1` limits the app to the machine it runs on, because it has no login.

To index the sample runbooks from the container:

```bash
docker run --rm \
  -v "$(pwd)/.env:/app/.env:ro" \
  -v "$(pwd)/documents:/app/documents:ro" \
  cloudops-sentinel python data_ingestion.py
```

## Using it

Try these against the sample runbooks:

| Question | Expected route |
| :--- | :--- |
| Checkout API is returning 502s right after a release. What do I check first? | Private Runbooks |
| *(then, in the same session)* How do I confirm the rollback worked? | Private Runbooks, using session memory |
| What is the difference between a readiness probe and a liveness probe? | General Knowledge |
| Is there a known issue with CoreDNS in the latest Kubernetes release? | Internet Search |

The console has three views:

- **Incident copilot:** ask questions and follow each answer's path. The four cards at the top (Retrieve, Grade, Verify, Remember) show the result of each stage and jump to it on the map. Before you ask anything, pick an example route to see how a question travels.
- **Runbook vault:** drop files here, or anywhere on the page, to index them.
- **Audit trail:** search and filter past runs, compare how many steps each one took, and replay any of them.

| Key | Action |
| :--- | :--- |
| `Enter` | Ask |
| `Shift` + `Enter` | Add a line |
| `/` | Jump to the question box |
| `Ctrl` + `K` (`Cmd` + `K` on a Mac) | Open the command palette to switch views or sessions, or ask |

![The audit trail, showing an answer that fell back to internet search and its longer path](docs/screenshots/audit-trail.png)

## Configuration

All settings are read from `.env`. Restart the app after changing them.

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `GOOGLE_API_KEY` | *required* | Gemini chat and embeddings |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Chat model |
| `GEMINI_EMBEDDING_MODEL` | `gemini-embedding-2` | Embedding model |
| `EMBEDDING_DIMENSIONS` | `3072` | Must match the Pinecone index |
| `PINECONE_API_KEY` | *required* | Vector database |
| `PINECONE_INDEX_NAME` | `cloudops-sentinel-selfrag-copilot` | Created on first use if missing |
| `PINECONE_NAMESPACE` | `incident-runbook` | Namespace that holds the runbooks |
| `PINECONE_CLOUD`, `PINECONE_REGION` | `aws`, `us-east-1` | Where a new index is created |
| `TAVILY_API_KEY` | *empty* | Web search; without it, the web fallback finds nothing |
| `TOP_K` | `5` | Chunks retrieved per search |
| `MAX_RETRIEVAL_REWRITES` | `2` | Extra runbook searches before going to the web |
| `MAX_WEB_REWRITES` | `2` | Web searches before giving up |
| `MAX_SUPPORT_RETRIES` | `2` | Revisions allowed when claims lack support |
| `DATABASE_PATH` | `data/audit.db` | Audit log location |
| `LANGSMITH_TRACING`, `LANGSMITH_API_KEY`, `LANGSMITH_ENDPOINT`, `LANGSMITH_PROJECT` | see `.env.ignore` | Optional tracing |

`TOP_K` affects speed and cost, because each retrieved chunk is graded with its own model call. With the defaults, the shortest runbook answer takes nine Gemini chat calls.

## Deploy to DigitalOcean

Use a **Droplet**. App Platform can build the Dockerfile, but it has no persistent disk, so conversation memory and the audit log would be erased on every deployment. It would also give an app with no login a public address.

1. Create an Ubuntu Droplet with Docker installed. 2 GB of memory is a comfortable size.
2. On the Droplet, get the code:

   ```bash
   git clone https://github.com/ProfessionalYapper0311/CloudOps-Sentinel.git
   cd CloudOps-Sentinel
   ```

3. From your computer, copy your settings. They are not in Git.

   ```bash
   scp .env root@YOUR_DROPLET_IP:/root/CloudOps-Sentinel/.env
   ```

4. On the Droplet, make the file readable only by the container's user, which has ID 1000:

   ```bash
   chown 1000 .env && chmod 600 .env
   ```

5. Run the build and run commands from [Run with Docker instead](#run-with-docker-instead). Skip indexing if your runbooks are already in Pinecone.
6. From your computer, open a private tunnel, then visit <http://localhost:8080>:

   ```bash
   ssh -L 8080:localhost:8080 root@YOUR_DROPLET_IP
   ```

Keep `127.0.0.1` in the `-p` option. Without it the app is open to the internet, and Ubuntu's `ufw` firewall doesn't block ports that Docker publishes. To give a team access, put a reverse proxy with HTTPS and a login in front, such as Nginx or Caddy.

To release a new version, run `git pull`, build again, remove the old container with `docker rm -f cloudops-sentinel`, and repeat the run command. The volumes keep your data.

## API

| Method and path | Purpose |
| :--- | :--- |
| `GET /` | Web console |
| `GET /api/health` | Confirms the web service is running; doesn't check Gemini, Pinecone or Tavily |
| `POST /api/chat` | Ask a question |
| `POST /api/upload` | Upload and index one file, sent as multipart field `file` |
| `GET /api/audits?limit=20` | Recent runs, newest first (1 to 100) |

### Ask a question

```bash
curl -X POST http://localhost:8080/api/chat \
  -H "Content-Type: application/json" \
  -d '{"question": "When should I roll back checkout-api?", "thread_id": "incident-42"}'
```

`question` takes 2 to 2,000 characters and `thread_id` takes 3 to 120. Reuse a `thread_id` to continue a conversation.

```json
{
  "answer": "You should roll back when...",
  "route": "Private Runbooks",
  "used_web_search": false,
  "support_status": "fully_supported",
  "usefulness": "useful",
  "sources": [
    {
      "type": "internal",
      "title": "deployment-rollback-sop.md",
      "source": "/path/to/documents/deployment-rollback-sop.md",
      "url": null,
      "page": null
    }
  ],
  "trace": ["Memory: new incident session", "Retrieval decision: True", "..."],
  "thread_id": "incident-42",
  "memory_turns": 1
}
```

- `support_status` is `fully_supported`, `partially_supported` or `no_support`. It is empty for general-knowledge answers.
- `usefulness` is `useful` or `not_useful`. It is also empty for general-knowledge answers.
- When `route` is `No Reliable Evidence`, any status or sources describe a draft that was discarded.

### Upload a runbook

```bash
curl -F "file=@documents/checkout-api-runbook.md" http://localhost:8080/api/upload
```

The response contains `filename`, `chunks_indexed` and `namespace`.

Errors return a `detail` field: `400` for an unsupported file type, `422` for invalid input, and `500` when a run or indexing fails.

## Security and data

**There is no login.** The app listens on every network interface (`0.0.0.0:8080`), and anyone who can reach it can ask questions, upload files and read the audit log. Put it behind your own authentication before exposing it beyond your machine.

Know where your data goes:

- **Google Gemini** receives questions, conversation context and runbook text.
- **Pinecone** stores runbook chunks and their embeddings.
- **Tavily** receives a search query based on the question when the web fallback runs, which can include service names.
- **LangSmith** receives run traces, including prompts, if tracing is on.
- **Your server** keeps uploaded files, conversation memory and the audit log, unencrypted.
- **Your browser** keeps session transcripts in local storage.

Keep `.env` out of Git; the repository's `.gitignore` already excludes it.

## Development

- **Backend:** `python app.py` runs with auto-reload.
- **Frontend:** edit `templates/` and `static/`, then refresh the page. There is nothing to build.
- **Check your settings:** `uv run python -m tests.test` prints the embedding model and database path.
- **Tests:** there is no automated test suite in the repository yet.

## Known limitations

- **Cold-start error:** if two questions arrive together right after a restart, one can fail with `database is locked`. Asking again works.
- **Edited runbooks:** uploading a changed file under the same name adds new chunks but doesn't remove the old ones from Pinecone, so outdated steps can still be retrieved.
- **Rate limits:** each question makes many Gemini calls, so simultaneous questions can be slow on a low quota.
- **Scanned PDFs:** text inside images isn't read. Run OCR on these files first.
- **Transcripts:** they are kept per browser. The server keeps the memory behind them but has no endpoint for reading it back.
- **Uploads:** the server sets no file size limit.

## Roadmap

- [ ] Build the graph at startup, to fix the cold-start error
- [ ] Replace a runbook's old chunks when it is uploaded again
- [ ] Add automated tests
- [ ] Add authentication and an upload size limit
- [ ] Make a first deployment and automate later ones

## More documentation

- [self_rag_explanation.md](self_rag_explanation.md): every node and decision in the graph
- [implementation.md](implementation.md): how the project was built, from first notebook to web app
- [Problem statement (PDF)](docs/graphs/CloudOps_Sentinel_Customer_Problem_Statement.pdf): the brief, written for a fictional customer

## License

Released under the [MIT License](LICENSE). The bundled Spline Sans fonts are licensed separately under the [SIL Open Font License](static/fonts/OFL.txt).
