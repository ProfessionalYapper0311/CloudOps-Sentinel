# CloudOps-Sentinel — Self-RAG Implementation Log

This document records the project setup, environment configuration, and step-by-step LangGraph Self-RAG architecture built so far in [CloudOps-Sentinel](.).

---

## 1. Environment & Project Setup

- **Dependency & Environment Management:** Initialized with `uv` ([pyproject.toml](pyproject.toml), [uv.lock](uv.lock), [.python-version](.python-version) pinned to `3.13`), alongside a synchronized [requirements.txt](requirements.txt) and `.venv`.
- **Git & Secrets Hygiene:** Configured [.gitignore](.gitignore) (ignoring `.venv/`, `.env`, `.env.*` except `!.env.example`, `!.env.template`, and `!.env.ignore`) and created [.env.ignore](.env.ignore) as a placeholder template for `TAVILY_API_KEY` and `GEMINI_API_KEY`.
- **Core Stack:**
  - **Orchestration:** `langgraph`, `langchain`, `langchain-core`, `pydantic`
  - **LLM & Embeddings:** `langchain-google-genai` using `gemini-3.5-flash-lite` for chat/structured output and `gemini-embedding-001` (Steps 1–3, Corrective RAG) / `gemini-embedding-2` (Steps 4–6, Final)
  - **Document Ingestion & Vector Store:** `PyPDFLoader` (`langchain-community`), `RecursiveCharacterTextSplitter` (`chunk_size=600`, `chunk_overlap=150`), and in-memory `FAISS` (`k=4` retriever)
  - **Web Search (CRAG branch):** `tavily-python` / `langchain-tavily`
- **Knowledge Base ([self rag code/test_docs/](self%20rag%20code/test_docs/)):** *(moved inside `self rag code/` and updated across all 8 notebooks)*
  - [Acme_Employee_Handbook_2026.pdf](self%20rag%20code/test_docs/Acme_Employee_Handbook_2026.pdf)
  - [Meridian_Employee_Handbook.pdf](self%20rag%20code/test_docs/Meridian_Employee_Handbook.pdf)
  - [Meridian_Information_Security_Policy.pdf](self%20rag%20code/test_docs/Meridian_Information_Security_Policy.pdf)
- **Architecture Diagram:** [architecture.png](architecture.png)

---

## 2. Step-by-Step Architecture Evolution

| Step | Notebook | Key Capability Added |
| :--- | :--- | :--- |
| Step 1 | [self_rag_step1.ipynb](self%20rag%20code/self_rag_step1.ipynb) | Retrieval decision (`decide_retrieval`), direct answer vs. vector retrieval |
| Step 2 | [self_rag_step2.ipynb](self%20rag%20code/self_rag_step2.ipynb) | Document relevance grading (`is_relevant`) |
| Step 3 | [self_rag_step3.ipynb](self%20rag%20code/self_rag_step3.ipynb) | Context-grounded generation (`generate_from_context`) & empty fallback (`no_relevant_docs`) |
| CRAG Branch | [corrective_rag_web.ipynb](self%20rag%20code/corrective_rag_web.ipynb) | Query rewrite + Tavily web-search fallback looping into `is_relevant` |
| Step 4 | [self_rag_step4.ipynb](self%20rag%20code/self_rag_step4.ipynb) | Support verification (`is_sup`: `fully_supported` / `partially_supported` / `no_support`) |
| Step 5 | [self_rag_step5.ipynb](self%20rag%20code/self_rag_step5.ipynb) | Strict quote-only revision loop (`revise_answer` ↔ `is_sup`, `MAX_RETRIES=10`) |
| Step 6 | [self_rag_step6.ipynb](self%20rag%20code/self_rag_step6.ipynb) | Answer usefulness check (`is_use`: `useful` / `not_useful`) |
| Final | [self_rag_final.ipynb](self%20rag%20code/self_rag_final.ipynb) | Complete Self-RAG with `rewrite_question` → `retrieve` retry loop (`MAX_REWRITE_TRIES=3`) |

---

### Step 1 — Adaptive Retrieval Gate (`decide_retrieval`)

**Notebook:** [self_rag_step1.ipynb](self%20rag%20code/self_rag_step1.ipynb)

- **State:** `question`, `need_retrieval`, `docs`, `answer`
- **What was built:**
  - Loaded the 3 PDFs from `test_docs/`, split into chunks, and indexed them in `FAISS`.
  - Added `decide_retrieval` using `llm.with_structured_output(RetrieveDecision)` to decide whether external documents are required.
  - Added `route_after_decide` branching to `generate_direct` (general knowledge) or `retrieve` (FAISS top-4 lookup, wired temporarily to `END`).
- **Observed test:** `"What is Pyramid"` routed to `generate_direct` and answered from general knowledge.

![Step 1 Graph](docs/graphs/step1_decide_retrieval.png)

---

### Step 2 — Document Relevance Grading (`is_relevant`)

**Notebook:** [self_rag_step2.ipynb](self%20rag%20code/self_rag_step2.ipynb)

- **State additions:** `relevant_docs: List[Document]`
- **What was built:**
  - Added `is_relevant` after `retrieve`, using `RelevanceDecision` to grade each retrieved chunk individually and filter `docs` down to `relevant_docs`.
- **Observed test:** `"Who is meridian company security policy"` retrieved and printed relevant chunks from `Meridian_Information_Security_Policy.pdf`.

![Step 2 Graph](docs/graphs/step2_is_relevant.png)

---

### Step 3 — Context Generation & Fallback (`generate_from_context` / `no_relevant_docs`)

**Notebook:** [self_rag_step3.ipynb](self%20rag%20code/self_rag_step3.ipynb)

- **State additions:** `context: str`
- **What was built:**
  - Added `route_after_relevance` after `is_relevant`:
    - If `relevant_docs` is non-empty → `generate_from_context` (joins `relevant_docs` into `context` and answers strictly from it).
    - Otherwise → `no_relevant_docs` (returns `"No relevant document found."`).
- **Observed test:** `"What is the refund policy of BabbarSher"` found no matching chunks and returned `"No relevant document found."`.

![Step 3 Graph](docs/graphs/step3_generate_from_context.png)

---

### Corrective-RAG Branch — Web Search Fallback (`rewrite_query` → `web_search`)

**Notebook:** [corrective_rag_web.ipynb](self%20rag%20code/corrective_rag_web.ipynb)

- **State additions:** `web_query: str`
- **What was built:**
  - Replaced `no_relevant_docs` with a Corrective-RAG web fallback when local PDFs have no relevant chunks:
    - `rewrite_query_node` (`WebQuery` schema) condenses the question into a keyword search query.
    - `web_search_node` queries `TavilySearchResults(max_results=5)`, wraps hits into `Document`s, and loops back to `is_relevant`.
- **Observed test:** `"Who won the Aus vs Zim World T20 match 2026 and who was the top scorer"` fell back to Tavily, graded the web snippets, and answered from live web results.

![Corrective RAG Web Graph](docs/graphs/corrective_rag_web.png)

---

### Step 4 — Post-Generation Support Verification (`is_sup`)

**Notebook:** [self_rag_step4.ipynb](self%20rag%20code/self_rag_step4.ipynb)

- **State additions:** `issup: Literal["fully_supported", "partially_supported", "no_support"]`, `evidence: List[str]`
- **What was built:**
  - Switched embeddings to `gemini-embedding-2` and renamed `no_relevant_docs` to `no_answer_found`.
  - Added `is_sup` (`IsSUPDecision`) after `generate_from_context` to strictly check whether every claim in `answer` is explicitly supported by `context` without ungrounded interpretive phrasing, returning up to 3 verbatim `evidence` quotes.
- **Observed test:** `"Describe Meridian company culture"` retrieved 4/4 relevant docs and was flagged as `partially_supported` with supporting evidence quotes.

![Step 4 Graph](docs/graphs/step4_is_sup.png)

---

### Step 5 — Support Revision Loop (`revise_answer` ↔ `is_sup`)

**Notebook:** [self_rag_step5.ipynb](self%20rag%20code/self_rag_step5.ipynb)

- **State additions:** `retries: int`
- **What was built:**
  - Updated generation/revision nodes to store `out.text` (clean `str` instead of `AIMessage.content` block lists).
  - Added `accept_answer`, `revise_answer` (a strict quote-only reviser that outputs direct quotes from `context` and increments `retries`), and `route_after_issup` (`MAX_RETRIES = 10`, `recursion_limit = 80`).
  - Wired `revise_answer` back to `is_sup` until `issup == "fully_supported"` or `retries >= MAX_RETRIES`.
- **Observed test:** `"Describe Meridian company culture."` ran through the revision loop (`retries: 10`) and produced a quote-only bulleted response.

![Step 5 Graph](docs/graphs/step5_revise_loop.png)

---

### Step 6 — Answer Usefulness Check (`is_use`)

**Notebook:** [self_rag_step6.ipynb](self%20rag%20code/self_rag_step6.ipynb)

- **State additions:** `isuse: Literal["useful", "not_useful"]`, `use_reason: str`
- **What was built:**
  - Added `is_use` (`IsUSEDecision`) and `route_after_isuse`:
    - `is_sup` routes `"accept_answer"` into `is_use` instead of `END`.
    - `is_use` checks whether the grounded answer actually addresses the user's question: `"useful"` → `END`, `"not_useful"` → `no_answer_found` → `END`.
- **Observed test:** `"Who is the policy owner of Meridian Information Security Policy?"` passed with `issup: fully_supported`, `isuse: useful`, `retries: 0`, returning: *"The policy owner of the Meridian Information Security Policy is the Chief Information Security Officer (CISO)."*

![Step 6 Graph](docs/graphs/step6_is_use.png)

---

### Final Self-RAG — Question Rewriting Loop (`rewrite_question` → `retrieve`)

**Notebook:** [self_rag_final.ipynb](self%20rag%20code/self_rag_final.ipynb)

- **State additions:** `retrieval_query: str`, `rewrite_tries: int`
- **What was built:**
  - Added `rewrite_question` (`RewriteDecision`) and updated `retrieve` to read `state.get("retrieval_query") or state["question"]`.
  - Updated `route_after_isuse` (`MAX_REWRITE_TRIES = 3`):
    - `"useful"` → `END`
    - `"not_useful"` and `rewrite_tries < MAX_REWRITE_TRIES` → `rewrite_question` → `retrieve` (clears `docs`, `relevant_docs`, `context` and increments `rewrite_tries`)
    - `"not_useful"` and `rewrite_tries >= MAX_REWRITE_TRIES` → `no_answer_found` → `END`
- **Observed test:** `"Who is the policy owner of Meridian Information Security Policy?"` retrieved 4/4 relevant docs from `Meridian_Information_Security_Policy.pdf`, verified `issup: fully_supported` and `isuse: useful` with `rewrite_tries: 0` and `retries: 0`.

![Final Self-RAG Graph](docs/graphs/final_rewrite_loop.png)

---

## 3. Production Application Scaffolding (`template.py`)

Added and corrected [template.py](template.py) to align with `uv_build`'s `src/cloudops_sentinel/` package layout (and ensure parent directories exist before `touch()`), then generated the project skeleton (placeholder files ready to be implemented):

- **Root entrypoints & container:** [app.py](app.py), [data_ingestion.py](data_ingestion.py), [Dockerfile](Dockerfile)
- **Package modules (`src/cloudops_sentinel/`):**
  - [__init__.py](src/cloudops_sentinel/__init__.py)
  - [config.py](src/cloudops_sentinel/config.py)
  - [db.py](src/cloudops_sentinel/db.py)
  - [ingestion.py](src/cloudops_sentinel/ingestion.py)
  - [models.py](src/cloudops_sentinel/models.py)
  - [self_rag.py](src/cloudops_sentinel/self_rag.py)
  - [vectorstore.py](src/cloudops_sentinel/vectorstore.py)
- **Frontend & runtime directories:** [templates/index.html](templates/index.html), [static/styles.css](static/styles.css), [static/app.js](static/app.js), `documents/`, `uploads/`, `data/`

---

## 4. Next Steps for Productionization

1. **Port Self-RAG into `src/cloudops_sentinel/`:** Implement the finalized graph from [self_rag_final.ipynb](self%20rag%20code/self_rag_final.ipynb) across `config.py`, `models.py`, `ingestion.py`, `vectorstore.py`, and `self_rag.py`.
2. **Persist the vector index & state:** Save/load the vector index (`data/`) and implement `db.py` / `data_ingestion.py` so chunks aren't re-embedded on every startup.
3. **Wire API & frontend (`app.py`):** Implement `app.py`, `templates/index.html`, and `static/` (adding web dependencies such as `fastapi`, `uvicorn`, `jinja2`, and `python-multipart` via `uv add` when ready).
4. **Optional CRAG integration & deprecation cleanup:** If web fallback is desired in the final Self-RAG pipeline, merge `web_search` from [corrective_rag_web.ipynb](self%20rag%20code/corrective_rag_web.ipynb) using `TavilySearch` from `langchain-tavily` (with capped web retries) instead of the deprecated `TavilySearchResults`.
