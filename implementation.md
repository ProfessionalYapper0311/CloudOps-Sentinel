# CloudOps-Sentinel — Self-RAG Implementation Guide

An easy-to-follow record of what we have built so far in **CloudOps-Sentinel**, how each stage works, and the exact paths a question can take at every step.

---

## 1. Project Setup & Configuration

- **Python & Packages (`pyproject.toml`, `requirements.txt`, `.python-version`, `.venv`):**
  - Set up with `uv` on Python `3.13`.
  - Uses Google Gemini (`gemini-3.5-flash-lite` for chat/decisions and `gemini-embedding-001` / `gemini-embedding-2` for embeddings), LangGraph, LangChain, FAISS (for notebook prototyping), and Tavily (for web search).
- **Environment & Git Safety (`.env`, `.env.ignore`, `.gitignore`):**
  - [.gitignore](.gitignore) blocks `.env`, `.venv/`, `uploads/`, `data/`, and local database files while keeping [.env.ignore](.env.ignore) trackable as a safe template.
  - [.env](.env) and [.env.ignore](.env.ignore) hold settings for:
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
- **Target Architecture Diagram:** [architecture.png](architecture.png)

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
  - **App & Ingestion Entrypoints:** [app.py](app.py), [data_ingestion.py](data_ingestion.py), [Dockerfile](Dockerfile) *(placeholders)*
  - **Package Modules (`src/cloudops_sentinel/`):** [__init__.py](src/cloudops_sentinel/__init__.py), [config.py](src/cloudops_sentinel/config.py), [db.py](src/cloudops_sentinel/db.py), [ingestion.py](src/cloudops_sentinel/ingestion.py), [models.py](src/cloudops_sentinel/models.py), [self_rag.py](src/cloudops_sentinel/self_rag.py), [vectorstore.py](src/cloudops_sentinel/vectorstore.py)
  - **Frontend & Data Folders:** [templates/index.html](templates/index.html), [static/styles.css](static/styles.css), [static/app.js](static/app.js), `documents/`, `uploads/`, `data/`
- **Configuration Implemented ([src/cloudops_sentinel/config.py](src/cloudops_sentinel/config.py)):**
  - Loads `.env` from the repo root (`ROOT`), configures Google Gemini, Pinecone, Tavily, and Self-RAG retry/top-k limits, and exposes `settings.database_file` as a `@property` that resolves `data/audit.db` relative to the project root. Verified cleanly via `get_settings()`.

---

## 4. Next Steps

1. **Build the production modules (`src/cloudops_sentinel/`):** Implement `models.py`, `ingestion.py`, `vectorstore.py` (Pinecone), `db.py` (SQLite audit log), and `self_rag.py` (porting the final graph + optional `TavilySearch` fallback).
2. **Build the API & UI:** Implement `data_ingestion.py`, `app.py`, and the `templates/` + `static/` frontend (adding `fastapi`, `uvicorn`, `pinecone`, `langchain-pinecone`, etc. via `uv add` when ready).
3. **Containerize:** Complete [Dockerfile](Dockerfile) once the app runs end-to-end.
