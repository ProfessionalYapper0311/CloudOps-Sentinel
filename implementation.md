# CloudOps-Sentinel — Self-RAG Implementation Guide

An easy-to-follow record of what we have built so far in **CloudOps-Sentinel**, how each stage works, and the exact paths a question can take at every step.

---

## 1. Project Setup & Configuration

- **Python & Packages (`pyproject.toml`, `requirements.txt`, `.python-version`, `.venv`):**
  - Set up with `uv` on Python `3.13`.
  - Uses Google Gemini (`gemini-3.5-flash-lite` for chat/decisions and `gemini-embedding-001` / `gemini-embedding-2` for embeddings), LangGraph, LangChain, FAISS (for notebook prototyping), and Tavily (for web search).
- **Environment & Git Safety (`.env`, `.env.ignore`, `.gitignore`):**
  - [.gitignore](.gitignore) blocks `.env`, `.venv/`, `uploads/`, `data/`, and local database files while keeping [.env.ignore](.env.ignore) trackable as a safe template.
  - `.env` and [.env.ignore](.env.ignore) hold settings for:
    - **Google Gemini:** `GOOGLE_API_KEY`, `GEMINI_MODEL`, `GEMINI_EMBEDDING_MODEL`, `EMBEDDING_DIMENSIONS` (`3072`)
    - **Pinecone (vector DB for production):** `PINECONE_API_KEY`, `PINECONE_INDEX_NAME`, `PINECONE_NAMESPACE`, `PINECONE_CLOUD`, `PINECONE_REGION`
    - **Web Search:** `TAVILY_API_KEY`
    - **RAG & Storage Controls:** `TOP_K`, `MAX_SUPPORT_RETRIES`, `MAX_RETRIEVAL_REWRITES`, `MAX_WEB_REWRITES`, `DATABASE_PATH` (`data/audit.db`)
    - **Tracing:** `LANGSMITH_TRACING`, `LANGSMITH_ENDPOINT`, `LANGSMITH_API_KEY`, `LANGSMITH_PROJECT`
- **Sample Documents (`self rag code/test_docs/`):**
  - Moved `test_docs/` inside `self rag code/` and updated all 8 notebooks to load the 3 sample PDFs from there:
    - [Acme_Employee_Handbook_2026.pdf](self%20rag%20code/test_docs/Acme_Employee_Handbook_2026.pdf)
    - [Meridian_Employee_Handbook.pdf](self%20rag%20code/test_docs/Meridian_Employee_Handbook.pdf)
    - [Meridian_Information_Security_Policy.pdf](self%20rag%20code/test_docs/Meridian_Information_Security_Policy.pdf)
- **Original Concept Diagram:** [docs/graphs/architecture.png](docs/graphs/architecture.png) *(an early design using OpenAI, Docker and DigitalOcean; the [README](README.md#architecture) shows what was actually built)*

---

## 2. Step-by-Step Self-RAG Walkthrough

### Overview

| Stage | Notebook | What Gets Added |
| :--- | :--- | :--- |
| Step 1 | [self rag code/self_rag_step1.ipynb](self%20rag%20code/self_rag_step1.ipynb) | Decide whether to search documents or answer directly |
| Step 2 | [self rag code/self_rag_step2.ipynb](self%20rag%20code/self_rag_step2.ipynb) | Check if the retrieved documents are actually relevant |
| Step 3 | [self rag code/self_rag_step3.ipynb](self%20rag%20code/self_rag_step3.ipynb) | Generate an answer from relevant documents (or say none were found) |
| Web Fallback | [self rag code/corrective_rag_web.ipynb](self%20rag%20code/corrective_rag_web.ipynb) | Fall back to Tavily web search when local documents don't help |
| Step 4 | [self rag code/self_rag_step4.ipynb](self%20rag%20code/self_rag_step4.ipynb) | Verify if the generated answer is backed by the documents |
| Step 5 | [self rag code/self_rag_step5.ipynb](self%20rag%20code/self_rag_step5.ipynb) | Automatically revise unsupported answers in a retry loop |
| Step 6 | [self rag code/self_rag_step6.ipynb](self%20rag%20code/self_rag_step6.ipynb) | Verify if the grounded answer actually answers the user's question |
| Final | [self rag code/self_rag_final.ipynb](self%20rag%20code/self_rag_final.ipynb) | Rewrite the question and try retrieving again if the answer wasn't useful |

---

### Step 1 — Decide Whether to Search Documents

- **File:** `self rag code/self_rag_step1.ipynb` ([open notebook](self%20rag%20code/self_rag_step1.ipynb))
- **What it does:** Instead of blindly searching documents for every question, the assistant first asks Gemini whether company documents are needed.
- **Paths at this step:**
  - **General knowledge path:** `START` → `decide_retrieval` → `generate_direct` → `END` *(answers directly without touching the PDFs)*
  - **Document lookup path:** `START` → `decide_retrieval` → `retrieve` → `END` *(fetches the top 4 matching chunks from FAISS; stopped here temporarily while building Step 1)*
- **Test run:** Asking *"What is Pyramid"* took the general knowledge path and answered without retrieval.

![Step 1 Graph](docs/graphs/step1_decide_retrieval.png)

---

### Step 2 — Filter Out Irrelevant Documents

- **File:** `self rag code/self_rag_step2.ipynb` ([open notebook](self%20rag%20code/self_rag_step2.ipynb))
- **What it does:** After fetching 4 chunks from the PDFs, Gemini checks each chunk one by one and keeps only the ones relevant to the question.
- **Paths at this step:**
  - **General knowledge path:** `START` → `decide_retrieval` → `generate_direct` → `END`
  - **Retrieval + filter path:** `START` → `decide_retrieval` → `retrieve` → `is_relevant` → `END`
- **Test run:** Asking *"Who is meridian company security policy"* fetched and kept relevant sections from `Meridian_Information_Security_Policy.pdf`.

![Step 2 Graph](docs/graphs/step2_is_relevant.png)

---

### Step 3 — Answer Using Only Relevant Documents

- **File:** `self rag code/self_rag_step3.ipynb` ([open notebook](self%20rag%20code/self_rag_step3.ipynb))
- **What it does:** Adds the answer-generation step. If useful chunks remain after filtering, it writes an answer strictly from those chunks; if none are relevant, it safely stops instead of guessing.
- **Paths at this step:**
  - **General knowledge path:** `START` → `decide_retrieval` → `generate_direct` → `END`
  - **Found relevant docs path:** `START` → `decide_retrieval` → `retrieve` → `is_relevant` → `generate_from_context` → `END`
  - **No relevant docs path:** `START` → `decide_retrieval` → `retrieve` → `is_relevant` → `no_relevant_docs` → `END`
- **Test run:** Asking *"What is the refund policy of BabbarSher"* found 0 relevant chunks and returned `"No relevant document found."`.

![Step 3 Graph](docs/graphs/step3_generate_from_context.png)

---

### Web Fallback Experiment — Corrective RAG (CRAG)

- **File:** `self rag code/corrective_rag_web.ipynb` ([open notebook](self%20rag%20code/corrective_rag_web.ipynb))
- **What it does:** Replaces the `"No relevant document found."` dead-end with a live web search. When local PDFs don't have the answer, it turns the question into a short search query, searches the web via Tavily, and sends those web results back through the relevance filter.
- **Paths at this step:**
  - **General knowledge path:** `START` → `decide_retrieval` → `generate_direct` → `END`
  - **Local docs found path:** `START` → `decide_retrieval` → `retrieve` → `is_relevant` → `generate_from_context` → `END`
  - **Web fallback path:** `START` → `decide_retrieval` → `retrieve` → `is_relevant` → `rewrite_query` → `web_search` → `is_relevant` → `generate_from_context` → `END`
- **Test run:** Asking *"Who won the Aus vs Zim World T20 match 2026 and who was the top scorer"* found nothing in local PDFs, searched Tavily, filtered the web results, and answered accurately.

![Corrective RAG Web Graph](docs/graphs/corrective_rag_web.png)

---

### Step 4 — Check If the Answer Is Supported (`is_sup`)

- **File:** `self rag code/self_rag_step4.ipynb` ([open notebook](self%20rag%20code/self_rag_step4.ipynb))
- **What it does:** Adds a fact-checker after generation (`is_sup`) and upgrades embeddings to `gemini-embedding-2`. It compares the draft answer against the retrieved context and labels it `fully_supported`, `partially_supported`, or `no_support` along with exact supporting quotes.
- **Paths at this step:**
  - **General knowledge path:** `START` → `decide_retrieval` → `generate_direct` → `END`
  - **No relevant docs path:** `START` → `decide_retrieval` → `retrieve` → `is_relevant` → `no_answer_found` → `END`
  - **Generate + check support path:** `START` → `decide_retrieval` → `retrieve` → `is_relevant` → `generate_from_context` → `is_sup` → `END`
- **Test run:** Asking *"Describe Meridian company culture"* was flagged as `partially_supported` because the draft answer added interpretive phrasing not explicitly written in the PDF.

![Step 4 Graph](docs/graphs/step4_is_sup.png)

---

### Step 5 — Auto-Revise Unsupported Answers (`revise_answer`)

- **File:** `self rag code/self_rag_step5.ipynb` ([open notebook](self%20rag%20code/self_rag_step5.ipynb))
- **What it does:** Instead of stopping when an answer is only partially supported, the assistant sends it to a strict reviser (`revise_answer`) that strips out unsupported wording and rewrites using direct quotes from the context, then re-checks support up to `MAX_RETRIES = 10` times.
- **Paths at this step:**
  - **General knowledge path:** `START` → `decide_retrieval` → `generate_direct` → `END`
  - **No relevant docs path:** `START` → `decide_retrieval` → `retrieve` → `is_relevant` → `no_answer_found` → `END`
  - **Supported on first try:** `START` → `decide_retrieval` → `retrieve` → `is_relevant` → `generate_from_context` → `is_sup` → `accept_answer` → `END`
  - **Revision loop path:** `...` → `is_sup` → `revise_answer` → `is_sup` *(repeats until `fully_supported` or `retries >= 10`)* → `accept_answer` → `END`
- **Test run:** *"Describe Meridian company culture."* entered the revision loop and returned a quote-only bulleted answer.

![Step 5 Graph](docs/graphs/step5_revise_loop.png)

---

### Step 6 — Check If the Answer Is Actually Useful (`is_use`)

- **File:** `self rag code/self_rag_step6.ipynb` ([open notebook](self%20rag%20code/self_rag_step6.ipynb))
- **What it does:** An answer can be 100% faithful to the PDFs and still fail to answer what the user asked. `is_use` adds a final usefulness check after `is_sup` accepts the answer.
- **Paths at this step:**
  - **General knowledge path:** `START` → `decide_retrieval` → `generate_direct` → `END`
  - **No relevant docs path:** `START` → `decide_retrieval` → `retrieve` → `is_relevant` → `no_answer_found` → `END`
  - **Support revision loop:** `generate_from_context` → `is_sup` ↔ `revise_answer` *(until supported or max retries)* → `is_use`
  - **Useful answer path:** `is_use` → `END`
  - **Not useful fallback path:** `is_use` → `no_answer_found` → `END`
- **Test run:** *"Who is the policy owner of Meridian Information Security Policy?"* passed both checks (`fully_supported` and `useful`) in `0` retries and answered: *"The policy owner of the Meridian Information Security Policy is the Chief Information Security Officer (CISO)."*

![Step 6 Graph](docs/graphs/step6_is_use.png)

---

### Final Self-RAG — Rewrite the Question & Retry (`rewrite_question`)

- **File:** `self rag code/self_rag_final.ipynb` ([open notebook](self%20rag%20code/self_rag_final.ipynb))
- **What it does:** Completes the full Self-RAG loop. If `is_use` decides the answer wasn't useful, instead of immediately giving up, `rewrite_question` rephrases the query for better vector search and loops back to `retrieve` (up to `MAX_REWRITE_TRIES = 3` attempts).
- **All paths in the final graph:**
  1. **Direct answer path:** `START` → `decide_retrieval` → `generate_direct` → `END`
  2. **No relevant docs path:** `START` → `decide_retrieval` → `retrieve` → `is_relevant` → `no_answer_found` → `END`
  3. **Happy RAG path:** `START` → `decide_retrieval` → `retrieve` → `is_relevant` → `generate_from_context` → `is_sup` → `is_use` → `END`
  4. **Support-fix loop:** `is_sup` → `revise_answer` → `is_sup` *(up to 10 times)* → `is_use`
  5. **Question-rewrite loop:** `is_use` → `rewrite_question` → `retrieve` → `is_relevant` → `...` *(up to 3 times; if still not useful after 3 rewrites → `no_answer_found` → `END`)*
- **Test run:** *"Who is the policy owner of Meridian Information Security Policy?"* found 4/4 relevant chunks on the first pass (`rewrite_tries: 0`, `retries: 0`) and returned the CISO answer.

![Final Self-RAG Graph](docs/graphs/final_rewrite_loop.png)

---

## 3. Production Code Scaffolding & Configuration

After finalizing the notebook flow, we prepared the production folder layout and configuration:

- **Project Scaffold ([template.py](template.py)):** Updated `template.py` to match the `src/cloudops_sentinel/` package layout in [pyproject.toml](pyproject.toml) and safely create parent folders, then generated the project skeleton:
  - **App & Ingestion Entrypoints:** [app.py](app.py), [data_ingestion.py](data_ingestion.py), [Dockerfile](Dockerfile) *(empty at this stage; filled in later)*
  - **Package Modules (`src/cloudops_sentinel/`):** [__init__.py](src/cloudops_sentinel/__init__.py), [config.py](src/cloudops_sentinel/config.py), [db.py](src/cloudops_sentinel/db.py), [ingestion.py](src/cloudops_sentinel/ingestion.py), [models.py](src/cloudops_sentinel/models.py), [self_rag.py](src/cloudops_sentinel/self_rag.py), [vectorstore.py](src/cloudops_sentinel/vectorstore.py)
  - **Frontend & Data Folders:** [templates/index.html](templates/index.html), [static/styles.css](static/styles.css), [static/app.js](static/app.js), `documents/`, `uploads/`, `data/`
- **Configuration Implemented ([src/cloudops_sentinel/config.py](src/cloudops_sentinel/config.py)):**
  - Loads `.env` from the repo root (`ROOT`), configures Google Gemini, Pinecone, Tavily, and Self-RAG retry/top-k limits, and exposes `settings.database_file` as a `@property` that resolves `data/audit.db` relative to the project root. Verified cleanly via `get_settings()`.

---

## 4. Production Backend

With the scaffold in place, the notebook graph was moved into real modules and connected to Pinecone, SQLite and FastAPI.

### What Changed from the Notebooks

| Area | Notebooks | Production |
| :--- | :--- | :--- |
| Vector store | FAISS, in memory | Pinecone serverless index |
| Chunks retrieved | 4 | 5 (`TOP_K`) |
| Web fallback | Separate experiment | Part of the main graph |
| Follow-up questions | Not supported | Rewritten using saved conversation memory |
| Support revisions | Up to 10 | Up to 2 (`MAX_SUPPORT_RETRIES`) |
| Search rewrites | Up to 3 | Up to 2 for runbooks, then up to 2 for the web |

### Modules

- **Vector store ([vectorstore.py](src/cloudops_sentinel/vectorstore.py)):** Creates the Pinecone index if it is missing, and stops with a clear error if its dimensions don't match `EMBEDDING_DIMENSIONS`.
- **Ingestion ([ingestion.py](src/cloudops_sentinel/ingestion.py), [data_ingestion.py](data_ingestion.py)):** Loads PDF, TXT, MD and DOCX files, splits them into 800-character chunks with 160 overlapping, and stores them. Chunk IDs are built from the file name, position and content, so indexing an unchanged file again doesn't create duplicates.
- **Self-RAG graph ([self_rag.py](src/cloudops_sentinel/self_rag.py)):** The full graph with 14 nodes. `run_self_rag()` returns the answer, route, sources, check results and trace.
- **Memory:** LangGraph's SQLite checkpointer saves each conversation by `thread_id` in `data/langgraph_memory.sqlite`.
- **Audit log ([db.py](src/cloudops_sentinel/db.py)):** Saves every completed run to `data/audit.db`.
- **Schemas ([models.py](src/cloudops_sentinel/models.py)):** Validates chat requests and defines the response shapes.
- **API ([app.py](app.py)):** Serves the web page plus `/api/health`, `/api/chat`, `/api/upload` and `/api/audits`. Slow work runs in a thread pool so the server stays responsive.

### Paths a Question Can Take

- **General knowledge:** `contextualize` → `decide_retrieval` → `direct` → `commit_memory` → `END`
- **Answered from runbooks:** `contextualize` → `decide_retrieval` → `retrieve` → `grade` → `generate` → `support` *(↔ `revise`)* → `usefulness` → `commit_memory` → `END`
- **Runbook retry:** `grade` or `usefulness` → `rewrite_internal` → `retrieve` → `grade` → `...`
- **Web fallback:** `grade` or `usefulness` → `rewrite_web` → `web_search` → `grade` → `generate` → `...`
- **Safe refusal:** `grade` or `usefulness` → `no_answer` → `commit_memory` → `END`

See [self_rag_explanation.md](self_rag_explanation.md) for each node in detail.

![Production Self-RAG Graph](tests/self_rag_graph.png)

---

## 5. Web Console

- **Files:** [templates/index.html](templates/index.html), [static/styles.css](static/styles.css), [static/app.js](static/app.js)
- **What it does:** Gives engineers one console with three views: Incident copilot, Runbook vault and Audit trail. It uses plain HTML, CSS and JavaScript, with no framework or build step.

| Part | What It Shows |
| :--- | :--- |
| Conversation | The answer, with its route, checks and sources. Clicking a citation highlights its source |
| Answer path | A map of the 14-node graph with the run's route lit up. It can be played, scrubbed or clicked through step by step |
| Stage cards | The result of Retrieve, Grade, Verify and Remember for the selected answer |
| Sessions | Create, rename, switch and delete (with undo) |
| Runbook vault | Drag and drop or file picker, with progress and a cell for each indexed chunk |
| Audit trail | A chart of steps per run, search, route filters, and replay of any past run |
| Command palette | `Ctrl` + `K` to switch views or sessions, run an action, or ask a question |
| Health | Live backend status, with a banner when it is offline |

![Chat view](docs/screenshots/chat.png)

### Decisions Worth Knowing

- **The path is real, not decorative.** Every graph node writes exactly one trace line, so the page can rebuild the exact route from the API response. The backend only reports the trace when a run finishes, so the map says it is waiting until then instead of faking progress.
- **The map must match the graph.** Its nodes and edges are written by hand in `static/app.js`. If you change the graph or the trace wording in `self_rag.py`, update `NODES`, `EDGES` and `TRACE_RULES` there too.
- **Colour carries meaning.** Lime is runbook evidence and passed checks, blue is web evidence, pink is general knowledge, and amber and red mean caution and failure. Labels and icons repeat the same information.
- **Refusals don't show old check results.** When the route is `No Reliable Evidence`, the API can still return `fully_supported` for the draft it discarded. The page shows "No answer to check" instead.
- **Citation numbers are only shown when they are certain.** The model cites retrieved chunks, but the API returns sources with repeats removed. If the two don't line up, the page shows `[passage 3]` instead of pointing to the wrong source.
- **Answers are treated as untrusted text.** They can quote web pages, so they are never inserted as HTML, and only `http`, `https` and `mailto` links are clickable.
- **Transcripts live in the browser.** The API has no endpoint for reading a thread back, so each session is kept in local storage.

---

## 6. Testing So Far

- **Browser checks:** Chat, answer-path playback, sessions, uploads, audit trail, command palette, health and error states were run in Microsoft Edge against the real `app.py` with stubbed model calls. Layout and accessibility were checked from phone to wide-desktop sizes in both themes.
- **Answer-path map:** All 14 nodes and 21 connections were compared with the compiled LangGraph graph and match.
- **Real agent:** Runbook, general-knowledge, web-fallback and follow-up questions were answered using live Gemini, Pinecone and Tavily.
- **Clean install:** `uv sync --locked` followed by `python app.py` started correctly from a fresh copy of the project, and every route responded.
- **Not covered:** Uploads were tested with indexing stubbed, so no test file reached Pinecone. The browser checks were one-off scripts and are not in the repository.

---

## 7. Known Issues

1. **Cold-start race:** The graph is built on the first question. If two arrive together, both build it, and one can fail with `database is locked` (seen in 2 of 150 tries, and never once the graph was built). *Fix: build the graph at startup.*
2. **Old chunks stay after an edit:** Chunk IDs include the content, so uploading an edited runbook adds new chunks beside the old ones. *Fix: delete a file's existing chunks before indexing it.*
3. **Slow under load:** The shortest runbook answer makes nine Gemini calls, five of them to grade chunks one at a time. Two questions at once took about 110 seconds while calls were being retried. *Possible fix: grade all chunks in one call.*
4. **No login or upload size limit:** Keep the app on a trusted network for now.

---

## 8. Next Steps

1. **Fix the known issues** above, starting with the cold-start race and old chunks.
2. **Add automated tests** for graph routing, ingestion and the API.
3. **Add authentication** and an upload size limit.
4. **Deploy:** The [Dockerfile](Dockerfile) and [.dockerignore](.dockerignore) are written, and their install and start steps work when run by hand. The image itself still needs a first build. The [README](README.md#deploy-to-digitalocean) explains why a DigitalOcean Droplet suits this app better than App Platform.
