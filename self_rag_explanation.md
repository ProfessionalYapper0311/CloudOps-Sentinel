# How CloudOps Sentinel's Self-RAG Works

This guide explains every node and decision point in [src/cloudops_sentinel/self_rag.py](src/cloudops_sentinel/self_rag.py) in plain, simple language.

![CloudOps Sentinel Self-RAG Graph](tests/self_rag_graph.png)

---

## Big-Picture Idea

Instead of searching once and hoping the AI gives a good answer, **Self-RAG** works like a careful engineer:
1. Understands your question in context of the ongoing chat.
2. Checks whether it even needs to look up documents.
3. Searches your private runbooks first, and throws out anything irrelevant.
4. Falls back to rewriting the query or searching the web (via Tavily) if needed.
5. Writes an answer, **fact-checks** it against the evidence, **revises** it if anything sounds made up, and **checks if it actually answered your question**.
6. Saves the turn to memory so follow-up questions work smoothly.

---

## Node-by-Node Breakdown

### 1. `contextualize` (`contextualize_question`)
- **What it does:** Makes follow-up questions stand on their own.
- **In simple words:** If this is the first message in a chat (`thread_id`), it keeps your question as-is. If you already asked earlier questions (for example, *"How do I roll it back?"* after asking about `checkout-api`), it reads the last 4 turns from memory and rewrites it into a complete standalone question (*"How do I roll back the checkout-api deployment?"*).
- **Next step:** Always goes to `decide_retrieval`.

---

### 2. `decide_retrieval` (`decide_retrieval`)
- **What it does:** Decides whether the assistant needs to search documents or can answer from general technical knowledge.
- **In simple words:**
  - If your question is about company runbooks, production incidents, deployment steps, or specific facts → **search documents** (`retrieve`).
  - If it's a general concept (like *"What is Kubernetes?"*) → **answer directly** (`direct`).
  - When unsure, it plays it safe and chooses **search documents**.
- **Next step (`route_after_decide`):** Goes to either `retrieve` or `direct`.

---

### 3. `direct` (`generate_direct`)
- **What it does:** Gives a quick answer using Gemini's general technical knowledge—without touching your private runbooks or the web.
- **Safety rule:** Explicitly instructed never to make up company infrastructure details, credentials, or internal procedures.
- **Next step:** Goes to `commit_memory`.

---

### 4. `retrieve` (`retrieve_internal`)
- **What it does:** Searches your private Pinecone vector database (`TOP_K = 5` matching chunks) using either your original question or a rewritten retrieval query.
- **In simple words:** Pulls the top 5 most relevant-looking snippets from your uploaded internal runbooks/SOPs and tags them as `internal`.
- **Next step:** Goes to `grade`.

---

### 5. `grade` (`grade_relevance`)
- **What it does:** Checks every retrieved snippet (from Pinecone **or** web search) one by one and keeps only the ones that actually help answer your question.
- **In simple words:** Vector or web search often pulls noisy/off-topic snippets. This node acts like a filter so Gemini doesn't get confused by irrelevant text.
- **Next step (`route_after_relevance`):**
  - **Found at least 1 relevant snippet** → goes to `generate`.
  - **0 relevant internal snippets & internal rewrites left** (`< MAX_RETRIEVAL_REWRITES`, default `2`) → goes to `rewrite_internal`.
  - **0 relevant internal snippets & internal rewrites used up** → switches to web search via `rewrite_web`.
  - **0 relevant web snippets & web rewrites left** (`< MAX_WEB_REWRITES`, default `2`) → goes to `rewrite_web`.
  - **0 relevant snippets & all web rewrites used up** → gives up safely via `no_answer`.

---

### 6. `rewrite_internal` (`rewrite_internal_query`)
- **What it does:** Rewrites your question into a cleaner 6–18 word search query tailored for internal cloud runbooks, SOPs, and postmortems (keeping service names and error symptoms, removing filler words).
- **In simple words:** If the first Pinecone search didn't find anything useful, it tries phrasing the search differently (up to `MAX_RETRIEVAL_REWRITES = 2` times).
- **Next step:** Loops back to `retrieve`.

---

### 7. `rewrite_web` (`rewrite_web_query`)
- **What it does:** Turns your question into a short 6–14 word web search query (adding recency wording if you asked about "latest" or "today").
- **In simple words:** Prepares a clean Google/Tavily-friendly search query whenever internal runbooks don't have the answer (up to `MAX_WEB_REWRITES = 2` times).
- **Next step:** Goes to `web_search`.

---

### 8. `web_search` (`web_search`)
- **What it does:** Runs an advanced Tavily internet search (up to 5 results) using the `web_query`, tags each result as `web`, and marks `used_web_search = True`. *(If `TAVILY_API_KEY` is missing, it returns empty results cleanly instead of crashing.)*
- **In simple words:** Looks outside the company for public documentation or recent info when internal runbooks couldn't answer.
- **Next step:** Sends the web results to `grade` so irrelevant web pages get filtered out too.

---

### 9. `generate` (`generate_from_context`)
- **What it does:** Formats the filtered `relevant_docs` with `[INTERNAL ...]` or `[WEB ...]` labels (via `_format_context`) and asks Gemini to write a concise, actionable answer using **only** that evidence.
- **Safety rule:** Tells Gemini to prefer private runbooks and clearly label web-sourced advice as external guidance—never pretending external advice is a company procedure.
- **Next step:** Goes to `support`.

---

### 10. `support` (`check_support`)
- **What it does:** Fact-checks the draft answer against the retrieved evidence and rates it as:
  - `fully_supported` — every claim is backed by the evidence.
  - `partially_supported` — some parts are backed, some aren't.
  - `no_support` — key claims aren't backed by the evidence.
- **Next step (`route_after_support`):**
  - If `fully_supported` **or** we already hit `MAX_SUPPORT_RETRIES` (default `2`) → moves forward to `usefulness`.
  - Otherwise → sends the answer to `revise`.

---

### 11. `revise` (`revise_answer`)
- **What it does:** Rewrites the draft answer so every claim sticks strictly to the provided evidence, removing any guesswork or unsupported claims, and increments `support_retries`.
- **In simple words:** Fixes hallucinations before the user ever sees them.
- **Next step:** Loops back to `support` to verify the revised answer.

---

### 12. `usefulness` (`check_usefulness`)
- **What it does:** Checks whether the grounded answer actually answers what the user asked (`useful` vs `not_useful`) with a one-line reason.
- **In simple words:** Even an accurate quote isn't helpful if it doesn't solve your question. This node makes sure the response is on-target.
- **Next step (`route_after_usefulness`):**
  - If `useful` → goes to `commit_memory` (done!).
  - If `not_useful` while on `internal` mode:
    - Still has internal rewrites left → `rewrite_internal`
    - Out of internal rewrites → falls back to `rewrite_web`
  - If `not_useful` while on `web` mode and web rewrites left → `rewrite_web`
  - Otherwise (all retries exhausted) → `no_answer`.

---

### 13. `no_answer` (`no_answer`)
- **What it does:** Returns a safe fallback message: *"I could not find enough reliable runbook or external evidence to recommend a safe troubleshooting action."*
- **In simple words:** Instead of guessing on a production incident, the copilot admits when it doesn't have trustworthy evidence.
- **Next step:** Goes to `commit_memory`.

---

### 14. `commit_memory` (`commit_memory`)
- **What it does:** Appends `"User: <question>\nAssistant (<route>): <answer>"` to the thread's conversation memory, saved automatically in `data/langgraph_memory.sqlite`.
- **In simple words:** Remembers what just happened so your next follow-up question in the same chat makes sense.
- **Next step:** `END` — returns the final answer, route label, sources, trace steps, and memory count.

---

## Quick Summary of All Possible Paths

- **General knowledge:** `contextualize` → `decide_retrieval` → `direct` → `commit_memory` → `END`
- **Answered from internal runbooks:** `contextualize` → `decide_retrieval` → `retrieve` → `grade` → `generate` → `support` *(↔ `revise` if needed)* → `usefulness` → `commit_memory` → `END`
- **Internal retry:** `grade` or `usefulness` → `rewrite_internal` → `retrieve` → `grade` → ...
- **Web fallback:** `grade` or `usefulness` → `rewrite_web` → `web_search` → `grade` → `generate` → `support` *(↔ `revise`)* → `usefulness` → `commit_memory` → `END`
- **Safe refusal:** `grade` or `usefulness` → `no_answer` → `commit_memory` → `END`
