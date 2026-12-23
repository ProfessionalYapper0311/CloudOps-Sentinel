/* CloudOps Sentinel frontend. Plain JavaScript, no dependencies, no build step.

   Sections: DOM helpers, API, Markdown, Run model, Graph map,
   Path inspector, Answer view, Stage cards, Sessions, Conversation, Runbook vault,
   Audit trail, Views, Command palette, Health, Chrome, Start.

   All text from the server reaches the page through textContent, never
   innerHTML: answers can quote web pages, so they are treated as untrusted. */
(() => {
  "use strict";

  const $ = (id) => document.getElementById(id);

  const SAMPLES = [
    { label: "502 after deployment", question: "Checkout API is returning 502s right after a release. What do I check first?" },
    { label: "High CPU", question: "Payments CPU has been above 85% for 10 minutes. Do I scale or roll back?" },
    { label: "Rollback checks", question: "What must I verify before rolling back a production deployment?" },
    { label: "Readiness or liveness?", question: "What is the difference between a readiness probe and a liveness probe?" },
    { label: "CoreDNS issues", question: "Is there a known issue with CoreDNS in the latest Kubernetes release?" },
  ];

  const UPLOAD_TYPES = [".pdf", ".txt", ".md", ".docx"];
  const MIN_QUESTION = 2;
  const MAX_QUESTION = 2000;
  const AUDIT_LIMIT = 100;
  const HEALTH_INTERVAL = 30_000;
  const HEALTH_INTERVAL_OFFLINE = 8_000;

  /* ---------- DOM helpers ---------- */

  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [key, value] of Object.entries(props || {})) {
      if (value === undefined || value === null || value === false) continue;
      if (key === "class") el.className = value;
      else if (key === "data") Object.assign(el.dataset, value);
      else if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value === true ? "" : value);
    }
    el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
    return el;
  }

  function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("class", "icon");
    svg.setAttribute("aria-hidden", "true");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", `#i-${name}`);
    svg.append(use);
    return svg;
  }

  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

  const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
  const dayClock = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const fullTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium" });

  function timeEl(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) return document.createTextNode("Unknown time");
    const today = date.toDateString() === new Date().toDateString();
    return h("time", { datetime: date.toISOString(), title: fullTime.format(date) }, (today ? clock : dayClock).format(date));
  }

  function duration(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    return s < 1 ? "under 1 s" : s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
  }

  /** Screen-reader announcement. Cleared first so repeated messages are still read. */
  function announce(text) {
    $("announcer").textContent = "";
    setTimeout(() => { $("announcer").textContent = text; }, 50);
  }

  function toast(text, action) {
    const close = () => { clearTimeout(timer); el.remove(); };
    const el = h("div", { class: "toast" }, h("p", null, text),
      action && h("button", { class: "btn", type: "button", onclick: () => { close(); action.run(); } }, action.label));
    let timer;
    const arm = () => { clearTimeout(timer); timer = setTimeout(close, action ? 9000 : 5000); };
    for (const type of ["mouseenter", "focusin"]) el.addEventListener(type, () => clearTimeout(timer));
    for (const type of ["mouseleave", "focusout"]) el.addEventListener(type, arm);
    $("toasts").replaceChildren(el);
    arm();
  }

  /** The async clipboard API only exists on https and localhost, so fall back for LAN hosts. */
  async function writeClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try { await navigator.clipboard.writeText(text); return true; } catch { /* fall through */ }
    }
    const previous = document.activeElement;
    const area = h("textarea", { readonly: true, style: "position:fixed;opacity:0" });
    area.value = text;
    (document.querySelector("dialog[open]") || document.body).append(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { /* not supported */ }
    area.remove();
    previous?.focus?.({ preventScroll: true });
    return ok;
  }

  function copyButton(label, getText) {
    const text = h("span", null, label);
    let timer;
    const button = h("button", { class: "btn btn-quiet", type: "button", onclick: async () => {
      const ok = await writeClipboard(getText());
      text.textContent = ok ? "Copied" : "Copy failed";
      announce(text.textContent);
      clearTimeout(timer);
      timer = setTimeout(() => { text.textContent = label; }, 1800);
    } }, icon("copy"), text);
    return button;
  }

  /* ---------- API ---------- */

  class ApiError extends Error {
    /** kind: network | timeout | aborted | http | invalid */
    constructor(kind, message, status = 0) {
      super(message);
      this.kind = kind;
      this.status = status;
    }
  }

  /** FastAPI sends `detail` as a string (HTTPException) or a list (422 validation). */
  function errorDetail(body, status) {
    const detail = body && typeof body === "object" ? body.detail : undefined;
    if (typeof detail === "string" && detail.trim()) return detail;
    if (Array.isArray(detail)) {
      return detail.map((d) => {
        const field = Array.isArray(d.loc) ? d.loc.filter((p) => p !== "body").join(".") : "";
        return field ? `${field}: ${d.msg}` : String(d.msg ?? "");
      }).join("\n");
    }
    return `The server responded with HTTP ${status} and no further detail.`;
  }

  function readResponse(status, text) {
    let body;
    try { body = JSON.parse(text); } catch { body = undefined; }
    if (status < 200 || status >= 300) throw new ApiError("http", errorDetail(body, status), status);
    if (body === undefined || body === null) throw new ApiError("invalid", "The server sent a response this page can’t read.", status);
    return body;
  }

  async function request(path, { timeout = 0, signal, ...init } = {}) {
    const controller = new AbortController();
    let timedOut = false;
    const timer = timeout ? setTimeout(() => { timedOut = true; controller.abort(); }, timeout) : 0;
    signal?.addEventListener("abort", () => controller.abort(), { once: true });
    if (signal?.aborted) controller.abort();
    try {
      const response = await fetch(path, { ...init, signal: controller.signal });
      const text = await response.text();
      return readResponse(response.status, text);
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (timedOut) throw new ApiError("timeout", "The backend didn’t respond in time.");
      if (controller.signal.aborted) throw new ApiError("aborted", "Request cancelled.");
      throw new ApiError("network", "Couldn’t reach the backend.");
    } finally {
      clearTimeout(timer);
    }
  }

  const api = {
    health: () => request("/api/health", { timeout: 6000, cache: "no-store" }),
    audits: (signal) => request(`/api/audits?limit=${AUDIT_LIMIT}`, { signal, timeout: 20_000, cache: "no-store" }),
    chat: (question, threadId, signal) => request("/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question, thread_id: threadId }),
      signal,
    }),
    /** XHR rather than fetch: it is the only one of the two that reports upload progress. */
    upload: (file, onProgress) => new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", "/api/upload");
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      xhr.upload.onload = () => onProgress(1);
      xhr.onload = () => { try { resolve(readResponse(xhr.status, xhr.responseText)); } catch (e) { reject(e); } };
      xhr.onerror = () => reject(new ApiError("network", "Couldn’t reach the backend."));
      const form = new FormData();
      form.append("file", file);
      xhr.send(form);
    }),
  };

  /* ---------- Markdown ----------
     Covers what the model writes: headings, nested lists, fenced code, tables,
     quotes, rules, emphasis, inline code and links. Builds DOM nodes directly. */

  const RE = {
    fence: /^(\s*)(`{3,}|~{3,})\s*([^`]*)$/,
    heading: /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/,
    rule: /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/,
    quote: /^\s{0,3}>\s?/,
    item: /^(\s*)([-*+]|\d{1,9}[.)])(?:(\s+)(.*)|\s*)$/,
    tableRule: /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/,
  };

  const INLINE = new RegExp([
    /\[(?<cite>(?:INTERNAL|WEB) \d+(?:\s*[,;]\s*(?:(?:INTERNAL|WEB) )?\d+)*)\]/,
    /\\(?<esc>[\\`*_{}[\]()#+\-.!|>~])/,
    /(?<tick>`+)(?<code>[^`]|[^`][\s\S]*?[^`])\k<tick>(?!`)/,
    /!?\[(?<label>[^\]\n]+)\]\((?<href><[^>\n]*>|(?:[^\s()]|\([^\s()]*\))+)(?:\s+"[^"\n]*")?\)/,
    /<(?<auto>https?:\/\/[^\s>]+)>/,
    /(?<bare>https?:\/\/[^\s<>"`]+)/,
    /\*\*\*(?=\S)(?<both>[\s\S]*?\S)\*\*\*/,
    /\*\*(?=\S)(?<bold>[\s\S]*?\S)\*\*/,
    /(?<![\p{L}\p{N}_])__(?=\S)(?<bold2>[\s\S]*?\S)__(?![\p{L}\p{N}_])/,
    /\*(?=[^\s*])(?<em>[^*]*?[^\s*]|[^\s*])\*/,
    /(?<![\p{L}\p{N}_])_(?=[^\s_])(?<em2>[^_]*?[^\s_]|[^\s_])_(?![\p{L}\p{N}_])/,
    /~~(?=\S)(?<del>[\s\S]*?\S)~~/,
    /(?<br>[ ]*(?:<br\s*\/?>|\n))/,
  ].map((r) => r.source).join("|"), "gu");

  function safeUrl(raw) {
    try {
      const url = new URL(raw);
      return ["http:", "https:", "mailto:"].includes(url.protocol) ? url.href : null;
    } catch { return null; }
  }

  function link(href, ...content) {
    const url = safeUrl(href);
    return url ? h("a", { href: url, target: "_blank", rel: "noopener noreferrer" }, ...content) : h("span", null, ...content);
  }

  function inline(text) {
    const out = [];
    let last = 0;
    for (const m of text.matchAll(INLINE)) {
      if (m.index > last) out.push(text.slice(last, m.index));
      last = m.index + m[0].length;
      const g = m.groups;
      if (g.cite) out.push(h("span", { class: "cite", data: { cite: g.cite.match(/\d+/g).join(",") } }, `[${g.cite}]`));
      else if (g.esc) out.push(g.esc);
      else if (g.code !== undefined) out.push(h("code", null, g.code.length > 2 ? g.code.replace(/^ (.*) $/s, "$1") : g.code));
      else if (g.label !== undefined) out.push(link(g.href.replace(/^<|>$/g, ""), ...inline(g.label)));
      else if (g.auto) out.push(link(g.auto, g.auto));
      else if (g.bare) {
        // Punctuation that ends the sentence is not part of the address.
        let url = g.bare.replace(/[.,;:!?'*_]+$/, "");
        if (url.endsWith(")") && !url.includes("(")) url = url.replace(/\)+$/, "");
        out.push(link(url, url), g.bare.slice(url.length));
      }
      else if (g.both) out.push(h("strong", null, h("em", null, ...inline(g.both))));
      else if (g.bold ?? g.bold2) out.push(h("strong", null, ...inline(g.bold ?? g.bold2)));
      else if (g.em ?? g.em2) out.push(h("em", null, ...inline(g.em ?? g.em2)));
      else if (g.del) out.push(h("del", null, ...inline(g.del)));
      else if (g.br !== undefined) out.push(h("br"));
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
  }

  const indentOf = (line) => line.length - line.trimStart().length;
  const closesFence = (line, mark) => {
    const t = line.trim();
    return t.length >= mark.length && t[0] === mark[0] && [...t].every((c) => c === mark[0]);
  };
  const splitRow = (line) => line.trim().replace(/^\||(?<!\\)\|$/g, "").split(/(?<!\\)\|/).map((c) => c.trim());

  function codeBlock(source, lang) {
    return h("figure", { class: "code" },
      h("figcaption", null, h("span", null, lang || "Code"), copyButton("Copy", () => source)),
      h("pre", { tabindex: 0, role: "group", "aria-label": "Code" }, h("code", null, source)));
  }

  function blocks(lines) {
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      let m;

      if (!line.trim()) { i++; continue; }

      if ((m = line.match(RE.fence))) {
        const indent = m[1].length;
        const body = [];
        i++;
        while (i < lines.length && !closesFence(lines[i], m[2])) {
          body.push(lines[i].slice(Math.min(indent, indentOf(lines[i]))));
          i++;
        }
        i++;
        out.push(codeBlock(body.join("\n"), m[3].trim().split(/\s+/)[0]));
        continue;
      }

      if ((m = line.match(RE.heading))) {
        out.push(h("h4", { data: { level: m[1].length } }, ...inline(m[2])));
        i++;
        continue;
      }

      if (RE.rule.test(line)) { out.push(h("hr")); i++; continue; }

      if (RE.quote.test(line)) {
        const body = [];
        while (i < lines.length && RE.quote.test(lines[i])) body.push(lines[i++].replace(RE.quote, ""));
        out.push(h("blockquote", null, ...blocks(body)));
        continue;
      }

      if (line.includes("|") && i + 1 < lines.length && lines[i + 1].includes("-") && RE.tableRule.test(lines[i + 1])
          && splitRow(lines[i + 1]).length === splitRow(line).length) {
        const head = splitRow(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) rows.push(splitRow(lines[i++]));
        out.push(h("div", { class: "table-wrap", tabindex: 0, role: "group", "aria-label": "Table" }, h("table", null,
          h("thead", null, h("tr", null, head.map((c) => h("th", { scope: "col" }, ...inline(c))))),
          h("tbody", null, rows.map((r) => h("tr", null, head.map((_, n) => h("td", null, ...inline(r[n] ?? "")))))))));
        continue;
      }

      if (RE.item.test(line)) {
        const [node, next] = list(lines, i);
        out.push(node);
        i = next;
        continue;
      }

      const body = [line.trim()];
      i++;
      while (i < lines.length && lines[i].trim() && !startsBlock(lines[i])) body.push(lines[i++].trim());
      out.push(h("p", null, ...inline(body.join("\n"))));
    }
    return out;
  }

  const startsBlock = (line) =>
    RE.fence.test(line) || RE.heading.test(line) || RE.rule.test(line) || RE.quote.test(line) || RE.item.test(line);

  /** Reads one list starting at `start`; returns the element and the index after it. */
  function list(lines, start) {
    const first = lines[start].match(RE.item);
    const base = first[1].length;
    const ordered = /\d/.test(first[2]);
    const el = h(ordered ? "ol" : "ul", ordered && parseInt(first[2], 10) !== 1 ? { start: parseInt(first[2], 10) } : null);
    let i = start;

    while (i < lines.length) {
      const m = lines[i].match(RE.item);
      if (!m || m[1].length !== base || /\d/.test(m[2]) !== ordered || RE.rule.test(lines[i])) break;
      const width = base + m[2].length + Math.min(m[3]?.length ?? 1, 4);
      const body = [m[4] ?? ""];
      let fence = (m[4] ?? "").match(RE.fence)?.[2] ?? null;
      i++;
      while (i < lines.length) {
        const line = lines[i];
        const indent = indentOf(line);
        if (!fence) {
          if (!line.trim()) {
            // A blank line stays in the item only if what follows is indented under it.
            let n = i + 1;
            while (n < lines.length && !lines[n].trim()) n++;
            if (n >= lines.length || indentOf(lines[n]) <= base) break;
          } else if (indent <= base && startsBlock(line)) break;
        }
        const content = line.slice(Math.min(width, indent));
        const mark = content.match(RE.fence);
        if (fence) { if (closesFence(content, fence)) fence = null; }
        else if (mark) fence = mark[2];
        body.push(content);
        i++;
      }
      el.append(h("li", null, ...blocks(body)));
      // Step over blank lines between items of the same list.
      let n = i;
      while (n < lines.length && !lines[n].trim()) n++;
      if (n < lines.length && RE.item.test(lines[n])) i = n;
    }
    return [el, i];
  }

  function markdown(source) {
    const el = h("div", { class: "prose" }, ...blocks(source.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n")));
    // Answers sit under an h3, and models start at any level they like. Rank the levels
    // actually used so the outline begins at h4 and never skips one.
    const headings = [...el.querySelectorAll("[data-level]")];
    const levels = [...new Set(headings.map((x) => x.dataset.level))].sort();
    for (const heading of headings) {
      const rank = Math.min(6, 4 + levels.indexOf(heading.dataset.level));
      if (rank > 4) heading.replaceWith(h(`h${rank}`, null, ...heading.childNodes));
    }
    return el;
  }

  /* ---------- Run model ----------
     A "run" is one pass through the Self-RAG graph. Chat responses and audit rows
     are normalised to the same shape so one view can draw both. */

  const ROUTES = {
    "Private Runbooks": { kind: "internal", icon: "book", note: "Answered from your indexed runbooks." },
    "Internet Search": { kind: "web", icon: "globe", note: "External guidance, not your runbooks. Check it against your own procedures before acting." },
    "General Knowledge": { kind: "general", icon: "general", note: "Answered from the model’s general knowledge. No documents were consulted." },
    "No Reliable Evidence": { kind: "none", icon: "none", note: "Sentinel declined to answer rather than guess." },
  };
  const routeInfo = (route) => ROUTES[route] || { kind: "general", icon: "general", note: "" };

  const text = (value) => (typeof value === "string" ? value : value === null || value === undefined ? "" : String(value));

  function normaliseRun(raw) {
    return {
      answer: text(raw.answer),
      route: text(raw.route) || "No Reliable Evidence",
      usedWeb: Boolean(raw.used_web_search),
      support: text(raw.support_status),
      usefulness: text(raw.usefulness),
      sources: Array.isArray(raw.sources) ? raw.sources.filter((s) => s && typeof s === "object") : [],
      trace: Array.isArray(raw.trace) ? raw.trace.map(text) : [],
      memoryTurns: Number.isFinite(raw.memory_turns) ? raw.memory_turns : null,
    };
  }

  function parseList(json) {
    try { const value = JSON.parse(json || "[]"); return Array.isArray(value) ? value : []; } catch { return []; }
  }

  /** Audit rows store trace and sources as JSON strings, and don't record memory turns. */
  function normaliseAudit(row) {
    return {
      id: row.id,
      createdAt: row.created_at,
      question: text(row.question),
      run: normaliseRun({
        ...row, used_web_search: row.used_web,
        trace: parseList(row.trace_json), sources: parseList(row.sources_json), memory_turns: undefined,
      }),
    };
  }

  /** One row per signal: { label, value, tone, icon }. */
  function checksFor(run) {
    const { kind } = routeInfo(run.route);
    const na = (value) => ({ value, tone: "none", icon: "dash" });

    // When no answer was given, the stored statuses describe a draft the graph threw
    // away. Showing "Fully supported" beside a refusal would be misleading.
    const grounding = kind === "none" ? na("No answer to check") : ({
      fully_supported: { value: "Fully supported", tone: "ok", icon: "check" },
      partially_supported: { value: "Partially supported", tone: "warn", icon: "warn" },
      no_support: { value: "Not supported", tone: "bad", icon: "x" },
    }[run.support] || na(run.support || "Not checked"));

    const usefulness = kind === "none"
      ? (run.usefulness === "not_useful" ? { value: "Draft rejected as not useful", tone: "warn", icon: "warn" } : na("No answer to check"))
      : ({
        useful: { value: "Answers the question", tone: "ok", icon: "check" },
        not_useful: { value: "May miss the question", tone: "warn", icon: "warn" },
      }[run.usefulness] || na(run.usefulness || "Not checked"));

    const webDown = run.trace.some((t) => /^Internet search unavailable/i.test(t));
    const web = webDown ? { value: "Unavailable", tone: "warn", icon: "warn" }
      : run.usedWeb ? { value: "Used", tone: "web", icon: "globe" } : na("Not used");

    const rows = [
      { label: "Grounding", ...grounding },
      { label: "Usefulness", ...usefulness },
      { label: "Web search", ...web },
    ];
    if (run.memoryTurns !== null) rows.push({ label: "Session memory", ...na(plural(run.memoryTurns, "turn")) });
    return rows;
  }

  /** Turns the graph's trace strings into labelled steps tied to a node on the map.
      Unknown strings pass through as they are. */
  const TRACE_RULES = [
    [/^Memory: new incident session$/, "contextualize", () => ({ label: "Started a new session" })],
    [/^Memory contextualized question: (.*)$/s, "contextualize", (m) => ({ label: "Read the question in context", detail: m[1] })],
    [/^SQLite memory checkpoint updated$/, "commit", () => ({ label: "Saved to session memory" })],
    [/^Retrieval decision: (True|False)$/i, "decide", (m) => ({ label: /true/i.test(m[1]) ? "Decided to look for evidence" : "Decided no lookup was needed" })],
    [/^Generated direct answer$/, "direct", () => ({ label: "Answered from general knowledge", lane: "general" })],
    [/^Internal retrieval: (\d+) chunks?$/, "retrieve", (m) => ({ label: "Searched private runbooks", detail: `${plural(+m[1], "passage")} found`, lane: "internal" })],
    [/^Relevance grade \((\w+)\): (\d+)\/(\d+) relevant$/, "grade", (m) => ({
      label: "Filtered for relevance", detail: +m[3] ? `Kept ${m[2]} of ${m[3]}` : "Nothing to filter", kept: +m[2], of: +m[3],
      lane: m[1] === "web" ? "web" : "internal", tone: +m[2] ? "ok" : "warn",
    })],
    [/^Rewrote internal query: (.*)$/s, "rewrite_internal", (m) => ({ label: "Reworded the runbook search", detail: m[1], lane: "internal" })],
    [/^Prepared internet search query: (.*)$/s, "rewrite_web", (m) => ({ label: "Moved to internet search", detail: m[1], lane: "web" })],
    [/^Internet search: (\d+) results?$/, "web_search", (m) => ({ label: "Searched the internet", detail: `${plural(+m[1], "result")} found`, lane: "web" })],
    [/^Internet search unavailable: (.*)$/s, "web_search", (m) => ({ label: "Internet search unavailable", detail: m[1], lane: "web", tone: "bad" })],
    [/^Generated answer from (\w+) evidence$/, "generate", (m) => ({ label: m[1] === "web" ? "Drafted from web evidence" : "Drafted from runbook evidence", lane: m[1] === "web" ? "web" : "internal" })],
    [/^Support check: (\w+)$/, "support", (m) => ({
      label: "Checked claims against evidence", lane: "keep",
      ...({ fully_supported: { detail: "Fully supported", tone: "ok" }, partially_supported: { detail: "Partially supported", tone: "warn" }, no_support: { detail: "Not supported", tone: "bad" } }[m[1]] || { detail: m[1] }),
    })],
    [/^Revised answer for grounding$/, "revise", () => ({ label: "Revised to match the evidence", lane: "keep" })],
    [/^Usefulness check: (\w+)$/, "usefulness", (m) => ({
      label: "Checked it answers the question", lane: "keep",
      ...({ useful: { detail: "Useful", tone: "ok" }, not_useful: { detail: "Not useful", tone: "warn" } }[m[1]] || { detail: m[1] }),
    })],
    [/^Stopped: no reliable answer found$/, "no_answer", () => ({ label: "Stopped without an answer", lane: "none", tone: "warn" })],
  ];

  function parseTrace(trace) {
    let lane = "";
    return trace.map((raw) => {
      let step = { label: raw };
      for (const [pattern, node, build] of TRACE_RULES) {
        const m = raw.match(pattern);
        if (m) { step = { ...build(m), node }; break; }
      }
      // Checks belong to whichever evidence they are checking.
      if (step.lane === "keep") step.lane = lane; else lane = step.lane || "";
      return step;
    });
  }

  const baseName = (path) => text(path).split(/[\\/]/).pop();

  function describeSource(source) {
    if (source.type === "web") {
      const url = safeUrl(source.url || source.source);
      return { type: "web", title: source.title || url || "Untitled page", url, where: url ? new URL(url).hostname.replace(/^www\./, "") : "" };
    }
    // `source` is an absolute path on the server; only the file name means anything here.
    const file = baseName(source.source);
    const title = source.title || file || "Untitled runbook";
    const where = [file && file !== title ? file : "", Number.isFinite(source.page) ? `Page ${source.page}` : ""].filter(Boolean).join(", ");
    return { type: "internal", title, url: null, where };
  }

  /** The model cites evidence as [INTERNAL 3] or [WEB 1], numbering the passages it was
      given. The API returns sources with repeats removed, so those numbers match the list
      only when nothing was merged. Returns passage -> source number, or null if unknown. */
  function citationLookup(run) {
    const kept = run.trace.map((t) => t.match(/^Relevance grade \(\w+\): (\d+)\//)).filter(Boolean).at(-1);
    const total = run.sources.length;
    if (total === 1) return () => 1;
    if (kept && Number(kept[1]) === total) return (n) => (n >= 1 && n <= total ? n : null);
    return () => null;
  }

  function answerView(run) {
    const el = markdown(run.answer);
    const lookup = citationLookup(run);
    for (const cite of el.querySelectorAll(".cite")) {
      const passages = cite.dataset.cite.split(",").map(Number);
      const numbers = passages.map(lookup);
      if (numbers.every(Boolean)) {
        cite.replaceWith(...[...new Set(numbers)].map((n) => h("button", { class: "cite", type: "button", "aria-label": `Source ${n}`, data: { source: n } }, n)));
      } else cite.textContent = `[passage ${passages.join(", ")}]`;
    }
    return el;
  }

  function runAsText(question, run) {
    const sources = run.sources.map(describeSource).map((s) => `- ${s.title}${s.where && s.type === "internal" ? ` (${s.where})` : ""}${s.url ? `: ${s.url}` : ""}`);
    return [
      `**Question:** ${question}`, "", run.answer, "",
      `**Route:** ${run.route}`,
      ...checksFor(run).slice(0, 3).map((c) => `**${c.label}:** ${c.value}`),
      ...(sources.length ? ["", routeInfo(run.route).kind === "none" ? "**Sources reviewed, not relied on:**" : "**Sources:**", ...sources] : []),
    ].join("\n");
  }

  /* ---------- Graph map ----------
     A drawing of the real LangGraph in self_rag.py. Every node there writes exactly one
     trace line, so a run's trace is also its exact path across this map. */

  const NODES = {
    contextualize: { x: 210, y: 18, label: "Read context", about: "Turns a follow-up into a full question, using the last four turns of the session." },
    decide: { x: 210, y: 62, label: "Decide", about: "Decides whether the question needs evidence. When unsure, it looks for some." },
    direct: { x: 356, y: 62, label: "Answer directly", about: "Answers a general concept question without searching anything." },
    retrieve: { x: 210, y: 110, label: "Search runbooks", about: "Pulls the closest passages from your private runbooks in Pinecone." },
    rewrite_internal: { x: 356, y: 110, label: "Reword search", about: "Rephrases the runbook search and tries again when nothing useful came back." },
    grade: { x: 210, y: 154, label: "Grade", about: "Reads each passage and drops the ones that don’t help with the question." },
    web_search: { x: 64, y: 154, label: "Search web", about: "Searches the internet with Tavily. Only reached when the runbooks fall short." },
    rewrite_web: { x: 64, y: 204, label: "Word for web", about: "Turns the question into a short internet search query." },
    generate: { x: 210, y: 204, label: "Draft answer", about: "Writes an answer using only the passages that were kept." },
    support: { x: 210, y: 248, label: "Fact-check", about: "Checks every claim in the draft against the evidence." },
    revise: { x: 356, y: 248, label: "Revise", about: "Rewrites the draft to remove anything the evidence doesn’t back up." },
    usefulness: { x: 210, y: 296, label: "Useful?", about: "Checks that the answer addresses what was asked. If not, it searches again." },
    no_answer: { x: 64, y: 340, label: "Decline", about: "Stops safely when no reliable evidence was found." },
    commit: { x: 210, y: 382, label: "Remember", about: "Saves the turn, so the next question can build on it." },
  };

  // Corner points of each connection. Corners are rounded when drawn.
  const EDGES = {
    "contextualize>decide": [[210, 32], [210, 48]],
    "decide>direct": [[268, 62], [298, 62]],
    "decide>retrieve": [[210, 76], [210, 96]],
    "retrieve>grade": [[210, 124], [210, 140]],
    "grade>generate": [[210, 168], [210, 190]],
    "grade>rewrite_internal": [[268, 154], [340, 154], [340, 124]],
    "rewrite_internal>retrieve": [[298, 110], [268, 110]],
    "grade>rewrite_web": [[180, 168], [180, 181], [137, 181], [137, 204], [122, 204]],
    "rewrite_web>web_search": [[64, 190], [64, 168]],
    "web_search>grade": [[122, 154], [152, 154]],
    "grade>no_answer": [[180, 168], [180, 181], [137, 181], [137, 340], [122, 340]],
    "generate>support": [[210, 218], [210, 234]],
    "support>revise": [[268, 242], [298, 242]],
    "revise>support": [[298, 255], [268, 255]],
    "support>usefulness": [[210, 262], [210, 282]],
    "usefulness>commit": [[210, 310], [210, 368]],
    "usefulness>rewrite_internal": [[268, 296], [283, 296], [283, 188], [372, 188], [372, 124]],
    "usefulness>rewrite_web": [[152, 290], [64, 290], [64, 218]],
    "usefulness>no_answer": [[180, 310], [180, 340], [122, 340]],
    "no_answer>commit": [[64, 354], [64, 382], [152, 382]],
    "direct>commit": [[414, 62], [424, 62], [424, 382], [268, 382]],
  };

  const STAGES = [
    { id: "retrieve", name: "Retrieve", idle: "Runbooks, then web", nodes: ["retrieve", "rewrite_internal", "rewrite_web", "web_search"] },
    { id: "grade", name: "Grade", idle: "Keep what’s relevant", nodes: ["grade"] },
    { id: "verify", name: "Verify", idle: "Check every claim", nodes: ["support", "revise", "usefulness"] },
    { id: "remember", name: "Remember", idle: "Keep the context", nodes: ["contextualize", "commit"] },
  ];

  const EXAMPLES = [
    { route: "Private Runbooks", trace: ["Memory: new incident session", "Retrieval decision: True", "Internal retrieval: 5 chunks", "Relevance grade (internal): 3/5 relevant", "Generated answer from internal evidence", "Support check: fully_supported", "Usefulness check: useful", "SQLite memory checkpoint updated"] },
    { route: "Internet Search", trace: ["Memory: new incident session", "Retrieval decision: True", "Internal retrieval: 5 chunks", "Relevance grade (internal): 0/5 relevant", "Rewrote internal query: a clearer search", "Internal retrieval: 5 chunks", "Relevance grade (internal): 0/5 relevant", "Rewrote internal query: one more try", "Internal retrieval: 5 chunks", "Relevance grade (internal): 0/5 relevant", "Prepared internet search query: a short web query", "Internet search: 5 results", "Relevance grade (web): 3/5 relevant", "Generated answer from web evidence", "Support check: partially_supported", "Revised answer for grounding", "Support check: fully_supported", "Usefulness check: useful", "SQLite memory checkpoint updated"] },
    { route: "General Knowledge", trace: ["Memory: new incident session", "Retrieval decision: False", "Generated direct answer", "SQLite memory checkpoint updated"] },
    { route: "No Reliable Evidence", trace: ["Memory: new incident session", "Retrieval decision: True", "Internal retrieval: 5 chunks", "Relevance grade (internal): 0/5 relevant", "Rewrote internal query: a clearer search", "Internal retrieval: 5 chunks", "Relevance grade (internal): 0/5 relevant", "Rewrote internal query: one more try", "Internal retrieval: 5 chunks", "Relevance grade (internal): 0/5 relevant", "Prepared internet search query: a short web query", "Internet search: 5 results", "Relevance grade (web): 0/5 relevant", "Prepared internet search query: a different web query", "Internet search: 5 results", "Relevance grade (web): 0/5 relevant", "Stopped: no reliable answer found", "SQLite memory checkpoint updated"] },
  ];

  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function s(tag, attrs, ...children) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [key, value] of Object.entries(attrs || {})) el.setAttribute(key, value);
    el.append(...children);
    return el;
  }

  function roundedPath(points, radius = 7) {
    let d = `M${points[0]}`;
    for (let i = 1; i < points.length; i++) {
      const [x, y] = points[i];
      const next = points[i + 1];
      if (!next) { d += `L${x},${y}`; break; }
      const [px, py] = points[i - 1];
      const r = Math.min(radius, Math.hypot(x - px, y - py) / 2, Math.hypot(next[0] - x, next[1] - y) / 2);
      const toward = ([a, b]) => [x + Math.sign(a - x) * r, y + Math.sign(b - y) * r];
      d += `L${toward([px, py])}Q${x},${y} ${toward(next)}`;
    }
    return d;
  }

  let mapCount = 0;

  function createMap({ onHover, onPick }) {
    const arrow = `arrow-${++mapCount}`;
    const base = s("g", { class: "edges" });
    const hotLayer = s("g", { class: "edges-hot" });
    const nodeLayer = s("g", { class: "nodes" });
    const pulse = s("circle", { class: "pulse", r: 4.5 });
    const hot = {};
    const nodes = {};
    let travelId = 0;

    Object.entries(EDGES).forEach(([key, points], i) => {
      const d = roundedPath(points);
      base.append(s("path", { d, pathLength: 1, style: `--i:${i}`, "marker-end": `url(#${arrow})` }));
      hotLayer.append(hot[key] = s("path", { d, "marker-end": `url(#${arrow})` }));
    });

    const ids = Object.keys(NODES);
    ids.forEach((id, i) => {
      const { x, y, label } = NODES[id];
      const count = s("text", { x: x + 58, y: y - 10 });
      const el = nodes[id] = s("g", { class: "node", role: "button", tabindex: i ? -1 : 0, style: `--i:${i}`, "data-node": id },
        s("rect", { x: x - 58, y: y - 14, width: 116, height: 28, rx: 8 }),
        s("text", { x, y: y + 4.5, class: "node-label" }, label),
        s("g", { class: "node-count" }, s("circle", { cx: x + 58, cy: y - 14, r: 9 }), count));
      el.countText = count;
      el.addEventListener("pointerenter", () => onHover(id));
      el.addEventListener("pointerleave", () => onHover(null));
      el.addEventListener("focus", () => onHover(id));
      el.addEventListener("blur", () => onHover(null));
      el.addEventListener("click", () => { rove(id); onPick(id); });
      el.addEventListener("keydown", (e) => {
        const at = ids.indexOf(id);
        const next = { ArrowDown: at + 1, ArrowRight: at + 1, ArrowUp: at - 1, ArrowLeft: at - 1, Home: 0, End: ids.length - 1 }[e.key];
        if (next !== undefined) { e.preventDefault(); const to = ids[(next + ids.length) % ids.length]; rove(to); nodes[to].focus(); }
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onPick(id); }
      });
      nodeLayer.append(el);
    });

    function rove(id) { for (const key of ids) nodes[key].setAttribute("tabindex", key === id ? 0 : -1); }

    const el = s("svg", { class: "map", viewBox: "-4 0 436 400", role: "group", "aria-label": "Self-RAG graph. Use the arrow keys to move between steps." },
      s("defs", null, s("marker", { id: arrow, viewBox: "0 0 8 8", refX: 6, refY: 4, markerWidth: 5, markerHeight: 5, orient: "auto" }, s("path", { d: "M1 1L7 4L1 7z", fill: "context-stroke" }))),
      base, hotLayer, pulse, nodeLayer);

    return {
      el,
      /** visits: Map(node -> {count, lane, tone}); edges: Map(key -> lane) */
      update({ visits = new Map(), edges = new Map(), current = null, hinted = [], mode = "run" }) {
        travelId++;
        el.dataset.mode = mode;
        pulse.classList.remove("is-on");
        for (const [key, path] of Object.entries(hot)) {
          path.classList.toggle("is-on", edges.has(key));
          path.dataset.lane = edges.get(key) || "";
          path.style.strokeDasharray = path.style.strokeDashoffset = "";
        }
        for (const id of ids) {
          const visit = visits.get(id);
          const node = nodes[id];
          node.classList.toggle("is-visited", Boolean(visit));
          node.classList.toggle("is-current", id === current);
          node.classList.toggle("is-hinted", hinted.includes(id));
          node.classList.toggle("is-repeat", (visit?.count || 0) > 1);
          node.dataset.lane = visit?.lane || "";
          node.dataset.tone = visit?.tone || "";
          node.countText.textContent = visit?.count > 1 ? `${visit.count}×` : "";
          node.setAttribute("aria-label", `${NODES[id].label}${visit ? `, reached ${visit.count === 1 ? "once" : `${visit.count} times`}` : ""}`);
        }
      },
      /** Moves the pulse along one connection, lighting it on the way. */
      travel(from, to, lane, ms) {
        const path = hot[`${from}>${to}`];
        const id = ++travelId;
        if (!path || reducedMotion.matches) return wait(ms);
        const total = path.getTotalLength();
        path.dataset.lane = pulse.dataset.lane = lane || "";
        path.classList.add("is-on");
        pulse.classList.add("is-on");
        path.style.strokeDasharray = total;
        return new Promise((resolve) => {
          const start = performance.now();
          const frame = (now) => {
            if (id !== travelId) { resolve(); return; }
            const t = Math.min(1, Math.max(0, (now - start) / ms));
            const point = path.getPointAtLength(total * t);
            pulse.setAttribute("cx", point.x);
            pulse.setAttribute("cy", point.y);
            path.style.strokeDashoffset = total * (1 - t);
            if (t < 1) requestAnimationFrame(frame); else resolve();
          };
          requestAnimationFrame(frame);
        });
      },
    };
  }

  /* ---------- Path inspector ----------
     The map plus a player for one run: play it, scrub it, or step through the list. */

  function createInspector(root, { heading = "h2", examples = false, onStep = () => {} } = {}) {
    let steps = [];
    let index = -1;
    let mode = "idle"; // idle | pending | run | example
    let playId = 0;

    const map = createMap({ onHover: hoverNode, onPick: pickNode });
    const title = h(heading, null, "Answer path");
    const subtitle = h("p", { class: "inspector-sub" });
    const captionTitle = h("strong");
    const captionText = h("span");
    const playIcon = h("span");
    const playButton = h("button", { class: "icon-btn play", type: "button", onclick: () => (playing() ? pause() : play()) }, playIcon);
    const range = h("input", { type: "range", min: 1, max: 1, value: 1, "aria-label": "Step", oninput: () => { pause(); go(Number(range.value) - 1); } });
    const counter = h("span", { class: "counter" });
    const player = h("div", { class: "player" }, playButton, range, counter);
    const list = h("ol", { class: "steps" });
    const exampleRow = h("div", { class: "examples" },
      h("p", null, "Trace a typical path"),
      h("div", null, EXAMPLES.map((e) => h("button", { class: "example", type: "button", data: { kind: routeInfo(e.route).kind }, onclick: () => showExample(e) }, icon(routeInfo(e.route).icon), e.route))));

    root.replaceChildren(
      h("header", { class: "panel-head" }, title, subtitle),
      h("div", { class: "map-wrap" }, map.el),
      h("p", { class: "caption" }, captionTitle, captionText),
      player, list, ...(examples ? [exampleRow] : []));

    const isRun = () => mode === "run" || mode === "example";
    const playing = () => root.dataset.playing === "true";

    function setPlaying(on) {
      root.dataset.playing = on;
      playIcon.replaceChildren(icon(on ? "pause" : "play"));
      const label = on ? "Pause" : index >= steps.length - 1 ? "Replay path" : "Play path";
      playButton.setAttribute("aria-label", label);
      playButton.title = label;
    }

    function pause() { playId++; setPlaying(false); }

    function setCaption(heading, body = "") {
      captionTitle.textContent = heading;
      captionText.textContent = body;
    }

    function restCaption() {
      const step = steps[index];
      if (isRun() && step) setCaption(step.label, step.detail || (step.node ? NODES[step.node].about : ""));
      else if (mode === "pending") setCaption("Running", "The backend reports the path when the run finishes, so it will appear here then.");
      else setCaption("How a question travels", "Point at a step to see what it does.");
    }

    function hoverNode(id) {
      if (!id) { restCaption(); return; }
      const results = steps.filter((x) => x.node === id).map((x) => x.detail).filter(Boolean);
      setCaption(NODES[id].label, `${NODES[id].about}${isRun() && results.length ? ` In this run: ${results.join(", then ")}.` : ""}`);
    }

    function pickNode(id) {
      if (!isRun()) return;
      const at = steps.findLastIndex((x) => x.node === id);
      if (at >= 0) { pause(); go(at); }
    }

    function go(to) {
      index = Math.max(0, Math.min(steps.length - 1, to));
      const visits = new Map();
      const edges = new Map();
      let previous = null;
      for (const step of steps.slice(0, index + 1)) {
        if (!step.node) continue;
        const seen = visits.get(step.node);
        visits.set(step.node, { count: (seen?.count || 0) + 1, lane: step.lane || "", tone: step.tone || "" });
        if (previous) edges.set(`${previous}>${step.node}`, step.lane || "");
        previous = step.node;
      }
      map.update({ visits, edges, current: steps[index]?.node, mode });
      range.value = index + 1;
      range.style.setProperty("--fill", `${steps.length > 1 ? (index / (steps.length - 1)) * 100 : 100}%`);
      range.setAttribute("aria-valuetext", `${index + 1} of ${steps.length}, ${steps[index]?.label}`);
      counter.textContent = `${index + 1}/${steps.length}`;
      [...list.children].forEach((li, n) => {
        li.classList.toggle("is-ahead", n > index);
        const button = li.firstElementChild;
        if (n === index) {
          button.setAttribute("aria-current", "step");
          const above = li.offsetTop < list.scrollTop;
          const below = li.offsetTop + li.offsetHeight > list.scrollTop + list.clientHeight;
          if (above || below) list.scrollTop = li.offsetTop - list.clientHeight / 2;
        } else button.removeAttribute("aria-current");
      });
      restCaption();
      onStep(steps[index], mode);
    }

    async function play() {
      if (!isRun() || !steps.length) return;
      const id = ++playId;
      if (index >= steps.length - 1) go(0);
      setPlaying(true);
      const pace = Math.min(620, Math.max(300, 7000 / steps.length));
      await wait(pace * 0.6);
      while (id === playId && index < steps.length - 1) {
        const next = steps[index + 1];
        await map.travel(steps[index].node, next.node, next.lane, pace * 0.6);
        if (id !== playId) return;
        go(index + 1);
        await wait(pace * 0.4);
      }
      if (id === playId) setPlaying(false);
    }

    function load(trace, nextMode, label) {
      mode = nextMode;
      root.dataset.mode = mode;
      steps = parseTrace(trace);
      subtitle.textContent = label;
      range.max = Math.max(1, steps.length);
      const toneIcon = { ok: "check", warn: "warn", bad: "x" };
      list.replaceChildren(...steps.map((step, n) => h("li", { data: { lane: step.lane || "", tone: step.tone || "" } },
        h("button", { type: "button", onclick: () => { pause(); go(n); } },
          h("span", { class: `step-node${step.tone ? " has-icon" : ""}`, "aria-hidden": "true" }, step.tone && icon(toneIcon[step.tone])),
          h("span", { class: "step-label" }, step.label),
          step.detail && h("span", { class: "step-detail" }, step.detail)))));
      list.scrollTop = 0;
    }

    function showExample(example) {
      load(example.trace, "example", "Example, not a real run");
      go(0);
      play();
    }

    function idle() {
      pause();
      load([], "idle", "");
      index = -1;
      map.update({ mode });
      restCaption();
      onStep(null, mode);
    }

    setPlaying(false);
    idle();

    return {
      root,
      idle,
      play,
      show(run, { animate = false } = {}) {
        pause();
        load(run.trace, "run", plural(run.trace.length, "step"));
        if (!steps.length) { idle(); setCaption("No path recorded", "This run finished without a trace."); return; }
        if (animate && !reducedMotion.matches) { go(0); play(); } else { go(steps.length - 1); setPlaying(false); }
      },
      pending() {
        pause();
        load([], "pending", "In progress");
        map.update({ mode });
        restCaption();
        onStep(null, mode);
      },
      /** Points out a stage: its last step in this run, or its nodes when nothing has run. */
      stage({ name, idle: about, nodes }) {
        const at = isRun() ? steps.findLastIndex((x) => nodes.includes(x.node)) : -1;
        if (at >= 0) { pause(); go(at); return; }
        if (isRun()) { setCaption(name, "This run didn’t need this stage."); return; }
        map.update({ hinted: nodes, mode });
        setCaption(name, about);
      },
    };
  }

  /* ---------- Answer view ---------- */

  function routeBadge(route) {
    const info = routeInfo(route);
    return h("span", { class: "route", data: { kind: info.kind } }, icon(info.icon), route);
  }

  function sourcesView(run) {
    const { kind } = routeInfo(run.route);
    const items = run.sources.map(describeSource);
    const empty = kind === "general" ? "" : kind === "none" ? "Nothing found was relevant enough to use." : "The run didn’t report any sources.";
    if (!items.length) return empty && h("p", { class: "sources-none" }, empty);
    return h("section", { class: "sources" },
      h("h4", { class: "label" }, kind === "none" ? "Sources reviewed, not relied on" : plural(items.length, "source")),
      h("ol", null, items.map((source, n) => h("li", { class: "source", data: { type: source.type, source: n + 1 } },
        h("span", { class: "source-number" }, n + 1),
        h("div", null,
          source.url
            ? h("a", { class: "source-title", href: source.url, target: "_blank", rel: "noopener noreferrer" }, source.title, icon("out"), h("span", { class: "sr-only" }, " (opens in a new tab)"))
            : h("p", { class: "source-title" }, source.title),
          h("p", { class: "source-where" }, icon(source.type === "web" ? "globe" : "book"), [source.type === "web" ? "Web" : "Runbook", source.where].filter(Boolean).join(", ")))))));
  }

  /** Links citations and sources both ways: point at one and its partners light up. */
  function linkCitations(el) {
    const light = (n, on) => { for (const x of el.querySelectorAll(`[data-source="${n}"]`)) x.classList.toggle("is-lit", on); };
    for (const x of el.querySelectorAll("[data-source]")) {
      const n = x.dataset.source;
      for (const type of ["pointerenter", "focusin"]) x.addEventListener(type, () => light(n, true));
      for (const type of ["pointerleave", "focusout"]) x.addEventListener(type, () => light(n, false));
      if (x.matches("button.cite")) x.addEventListener("click", () => {
        const target = el.querySelector(`.source[data-source="${n}"]`);
        target.scrollIntoView({ block: "nearest", behavior: reducedMotion.matches ? "auto" : "smooth" });
        target.classList.remove("is-flash");
        void target.offsetWidth; // restarts the flash if it is already running
        target.classList.add("is-flash");
      });
    }
  }

  function runView(question, run, extraActions = []) {
    const info = routeInfo(run.route);
    const weak = info.kind !== "none" && {
      partially_supported: ["warn", "Some of this isn’t backed by the evidence. Verify it before you act on it."],
      no_support: ["bad", "Key claims here aren’t backed by the evidence. Don’t act on this without checking it yourself."],
    }[run.support];

    const el = h("div", { class: "run" },
      h("div", { class: "route-line" }, routeBadge(run.route), info.note && h("p", { class: "route-note" }, info.note)),
      weak && h("div", { class: "notice", data: { tone: weak[0] } }, icon("warn"), h("p", null, weak[1])),
      run.answer.trim() ? answerView(run) : h("p", { class: "sources-none" }, "The run finished without any answer text."),
      h("dl", { class: "checks" }, checksFor(run).map((c) =>
        h("div", { class: "check", data: { tone: c.tone } }, h("dt", null, c.label), h("dd", null, icon(c.icon), c.value)))),
      sourcesView(run),
      h("div", { class: "run-actions" },
        ...extraActions,
        copyButton("Copy answer", () => run.answer),
        copyButton("Copy with evidence", () => runAsText(question, run)),
        info.kind === "none" && h("button", { class: "btn btn-quiet", type: "button", onclick: chooseFiles }, icon("upload"), "Add a runbook that covers this")));
    linkCitations(el);
    return el;
  }

  /* ---------- Stage cards ---------- */

  function renderStages(run, busy) {
    const steps = run ? parseTrace(run.trace) : [];
    const last = (...nodes) => steps.findLast((x) => nodes.includes(x.node));
    const value = (id) => {
      if (busy) return ["Waiting"];
      if (!run) return null;
      if (id === "retrieve") { const x = last("retrieve", "web_search"); return x ? [x.tone === "bad" ? x.label : `${x.lane === "web" ? "Web" : "Runbooks"}: ${x.detail}`, x.lane] : ["Not needed"]; }
      if (id === "grade") { const x = last("grade"); return x ? [x.detail, x.lane, x] : ["Not needed"]; }
      if (id === "verify") { const c = checksFor(run)[0]; return [c.value, c.tone]; }
      return [run.memoryTurns === null ? "Saved" : `${plural(run.memoryTurns, "turn")} in memory`];
    };
    STAGES.forEach((stage, n) => {
      const [label, key, grade] = value(stage.id) || [stage.idle];
      const button = $("stages").children[n].firstElementChild;
      button.dataset.key = key || "";
      button.classList.toggle("is-running", busy);
      button.querySelector(".stage-value").textContent = label;
      button.querySelector(".stage-cells").replaceChildren(...(grade?.of ? Array.from({ length: Math.min(grade.of, 12) }, (_, i) => h("i", { class: i < grade.kept ? "is-kept" : "" })) : []));
    });
  }

  function lightStage(step) {
    STAGES.forEach((stage, n) => $("stages").children[n].firstElementChild.classList.toggle("is-live", Boolean(step?.node) && stage.nodes.includes(step.node)));
  }

  function wireStages() {
    $("stages").append(...STAGES.map((stage, n) => h("li", null, h("button", { class: "stage", type: "button", onclick: () => { revealInspector(); inspector.stage(stage); } },
      h("span", { class: "stage-number", "aria-hidden": "true" }, `0${n + 1}`),
      h("span", { class: "stage-body" }, h("span", { class: "stage-name" }, stage.name), h("span", { class: "stage-value" }, stage.idle)),
      h("span", { class: "stage-cells", "aria-hidden": "true" })))));
    $("stages").addEventListener("pointermove", (e) => {
      const card = e.target.closest(".stage");
      if (!card) return;
      const box = card.getBoundingClientRect();
      card.style.setProperty("--mx", `${e.clientX - box.left}px`);
      card.style.setProperty("--my", `${e.clientY - box.top}px`);
    });
  }

  /* ---------- Inspector placement ----------
     Beside the chat when there's room, otherwise in a sheet opened on demand. */

  const inspectorFits = window.matchMedia("(min-width: 1240px)");
  let inspector = null;

  function revealInspector() {
    if (inspectorFits.matches || $("sheet").open) return;
    $("sheet").append($("inspector"));
    $("sheet").showModal();
  }

  function wireInspector() {
    inspector = createInspector($("inspector"), { examples: true, onStep: lightStage });
    $("inspector").querySelector(".panel-head").append(h("button", { class: "icon-btn sheet-close", type: "button", "aria-label": "Close answer path", onclick: () => $("sheet").close() }, icon("x")));
    $("sheet").addEventListener("close", () => $("workbench").append($("inspector")));
    $("sheet").addEventListener("click", (e) => { if (e.target === $("sheet")) $("sheet").close(); });
    inspectorFits.addEventListener("change", () => { if ($("sheet").open) $("sheet").close(); });
  }

  /* ---------- Sessions ----------
     The backend keys conversation memory by thread_id but has no endpoint to list or
     read threads, so transcripts live in this browser: one localStorage key each. */

  const THREAD_PREFIX = "cos:thread:";
  const ACTIVE_KEY = "cos:active";
  const threads = new Map();
  const pending = new Map(); // threadId -> { controller, turn, startedAt }
  const drafts = new Map();
  let active = null;
  let selectedTurn = null;
  let storageWarned = false;

  function newId() {
    // getRandomValues works on plain http; randomUUID does not.
    const random = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const d = new Date();
    const day = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, "0")}${String(d.getDate()).padStart(2, "0")}`;
    return `inc-${day}-${random}`;
  }

  const createThread = () => ({ id: newId(), title: "", updatedAt: Date.now(), turns: [] });

  function store(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); }
    catch {
      if (!storageWarned) toast("This browser can’t save more history. New messages will be lost when you reload.");
      storageWarned = true;
    }
  }

  function saveThread(thread) {
    if (!thread.turns.length) return;
    threads.set(thread.id, thread);
    store(THREAD_PREFIX + thread.id, thread);
  }

  function setActive(id) {
    try { localStorage.setItem(ACTIVE_KEY, id); } catch { /* history just won't be restored */ }
  }

  function loadThread(key) {
    try {
      const thread = JSON.parse(localStorage.getItem(key));
      if (!thread || typeof thread.id !== "string" || !Array.isArray(thread.turns)) return null;
      // A turn still marked pending has no request behind it in this tab any more.
      for (const turn of thread.turns) if (turn.status === "pending") turn.status = "lost";
      return thread;
    } catch { return null; }
  }

  function loadThreads() {
    let saved = null;
    try {
      for (const key of Object.keys(localStorage)) {
        if (!key.startsWith(THREAD_PREFIX)) continue;
        const thread = loadThread(key);
        if (thread) threads.set(thread.id, thread);
      }
      saved = localStorage.getItem(ACTIVE_KEY);
    } catch { /* storage blocked: run in memory */ }
    active = threads.get(saved) || createThread();
  }

  const titleOf = (thread) => thread.title || thread.turns[0]?.question || "New session";

  function ago(ms) {
    const minutes = Math.floor((Date.now() - ms) / 60_000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return `${minutes} min ago`;
    if (minutes < 60 * 24) return `${Math.floor(minutes / 60)} h ago`;
    return dayClock.format(ms).replace(/,?\s*\d{1,2}:\d{2}.*$/, "");
  }

  function renderSessions() {
    const items = [...threads.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    const focused = document.activeElement?.dataset?.thread;
    $("session-empty").hidden = items.length > 0;
    $("session-list").replaceChildren(...items.map((t) => {
      const latest = t.turns.findLast((x) => x.status === "done");
      const busy = pending.has(t.id);
      return h("li", null, h("button", { class: "session", type: "button", "aria-current": t.id === active.id ? "true" : null, data: { thread: t.id }, title: titleOf(t), onclick: () => { openThread(t); closeNav(); } },
        h("span", { class: "session-dot", data: { kind: busy ? "busy" : latest ? routeInfo(latest.run.route).kind : "" }, "aria-hidden": "true" }),
        h("span", { class: "session-name" }, titleOf(t)),
        h("span", { class: "session-meta" }, busy ? "Working on an answer" : `${plural(t.turns.length, "question")}, ${ago(t.updatedAt)}`)));
    }));
    if (focused) $("session-list").querySelector(`[data-thread="${CSS.escape(focused)}"]`)?.focus();
  }

  function renderHeader() {
    const saved = active.turns.length > 0;
    $("session-title").textContent = titleOf(active);
    $("session-title").title = saved ? titleOf(active) : "";
    $("thread-id").textContent = active.id;
    $("rename").hidden = $("delete-session").hidden = !saved;
  }

  function openThread(thread, { focus = true } = {}) {
    drafts.set(active.id, $("question").value);
    active = thread;
    setActive(thread.id);
    toggleRename(false);
    showView("copilot");
    $("question").value = drafts.get(thread.id) || "";
    renderSessions();
    renderConversation();
    $("scroller").scrollTop = $("scroller").scrollHeight;
    if (focus) $("question").focus({ preventScroll: true });
  }

  function newSession() {
    // An untouched session is already new; reuse it instead of minting another ID.
    if (active.turns.length) openThread(createThread()); else showView("copilot");
    closeNav();
    $("question").focus();
  }

  function toggleRename(editing) {
    $("title-view").hidden = editing;
    $("title-form").hidden = !editing;
    if (editing) { $("title-input").value = titleOf(active).slice(0, 80); $("title-input").select(); }
  }

  function deleteSession() {
    const thread = active;
    stopWaiting(thread.id);
    threads.delete(thread.id);
    try { localStorage.removeItem(THREAD_PREFIX + thread.id); } catch { /* nothing stored */ }
    openThread(createThread());
    toast("Session deleted from this browser.", { label: "Undo", run: () => { saveThread(thread); openThread(thread); } });
  }

  /* ---------- Conversation ---------- */

  function turnView(turn, thread, fresh = false) {
    const meta = turn.status === "done" ? ["Sentinel", turn.ms ? `, ${duration(turn.ms)}` : ""] : ["Sentinel"];
    const pathButton = turn.status === "done" && h("button", { class: "btn btn-quiet show-path", type: "button", "aria-pressed": "false", onclick: () => { selectTurn(turn, { animate: true }); revealInspector(); } }, icon("path"), "Show path");
    return h("article", { class: `turn${fresh ? " is-fresh" : ""}`, data: { turn: turn.id } },
      h("header", { class: "asked" },
        h("h3", { class: "turn-question" }, turn.question),
        h("p", { class: "turn-time" }, timeEl(turn.askedAt))),
      h("div", { class: "reply" },
        h("p", { class: "reply-who" }, icon("mark"), h("span", null, ...meta)),
        turn.status === "done" ? runView(turn.question, turn.run, [pathButton])
          : turn.status === "pending" ? waitingView(thread)
            : failureView(turn, thread)));
  }

  function waitingView(thread) {
    return h("div", { class: "waiting" },
      h("p", null, h("span", { class: "waiting-dots", "aria-hidden": "true" }, h("i"), h("i"), h("i")), "Finding evidence and checking the answer ", h("span", { class: "elapsed", data: { elapsed: thread.id } }, elapsedText(thread.id))),
      h("p", { class: "slow", data: { slow: thread.id }, hidden: !isSlow(thread.id) }, "This is taking a while. Sentinel may be rewording its search, trying the internet, or waiting on a busy model provider."));
  }

  const elapsedText = (id) => (pending.has(id) ? `${Math.floor((Date.now() - pending.get(id).startedAt) / 1000)} s` : "");
  const isSlow = (id) => pending.has(id) && Date.now() - pending.get(id).startedAt > 25_000;

  setInterval(() => {
    for (const el of document.querySelectorAll("[data-elapsed]")) el.textContent = elapsedText(el.dataset.elapsed);
    for (const el of document.querySelectorAll("[data-slow]")) el.hidden = !isSlow(el.dataset.slow);
  }, 1000);

  function failureView(turn, thread) {
    const retry = h("button", { class: "btn btn-sm", type: "button", disabled: pending.has(thread.id), onclick: () => { ask(turn.question, { replace: turn }); $("question").focus({ preventScroll: true }); } }, "Ask again");
    if (turn.status === "error") {
      const { kind, message, status } = turn.error;
      const network = kind === "network";
      const title = network ? "Couldn’t reach the backend" : status === 422 ? "The backend rejected this question" : status ? `The run failed on the server (HTTP ${status})` : "The response couldn’t be read";
      return h("div", { class: "failure", data: { tone: "bad" } },
        h("h4", null, title),
        network ? h("p", null, "Check that the server is running, then ask again.") : h("pre", null, message),
        h("div", { class: "failure-actions" }, retry));
    }
    return h("div", { class: "failure" },
      h("h4", null, turn.status === "stopped" ? "You stopped waiting" : "The page closed before an answer arrived"),
      h("p", null, "The server may still have finished this run. If it did, the answer is in the audit trail and in this session’s memory."),
      h("div", { class: "failure-actions" }, retry, h("button", { class: "btn btn-sm btn-quiet", type: "button", onclick: () => showView("audits") }, "Open audit trail")));
  }

  /** Chooses which run the stage cards and the map describe. */
  function selectTurn(turn, { animate = false } = {}) {
    selectedTurn = turn;
    for (const el of $("turns").children) {
      const on = el.dataset.turn === turn?.id;
      el.classList.toggle("is-selected", on);
      el.querySelector(".show-path")?.setAttribute("aria-pressed", on);
    }
    const busy = turn?.status === "pending";
    renderStages(turn?.status === "done" ? turn.run : null, busy);
    if (busy) inspector.pending();
    else if (turn?.status === "done") inspector.show(turn.run, { animate });
    else inspector.idle();
  }

  const latestTurn = () => active.turns.findLast((t) => t.status === "done" || t.status === "pending") || null;

  function renderConversation() {
    renderHeader();
    const { turns } = active;
    $("intro").hidden = turns.length > 0;
    $("view-copilot").classList.toggle("has-turns", turns.length > 0);
    $("turns").replaceChildren(...turns.map((t) => turnView(t, active)));
    selectTurn(latestTurn());
    syncComposer();
  }

  /** Redraws one turn in place, so scroll position elsewhere survives. */
  function refreshTurn(thread, turn) {
    if (thread !== active) return;
    const el = $("turns").querySelector(`[data-turn="${turn.id}"]`);
    if (!el) { renderConversation(); return; }
    const fresh = turnView(turn, thread, turn.status === "done");
    const box = el.getBoundingClientRect();
    const view = $("scroller").getBoundingClientRect();
    const wasVisible = box.bottom > view.top && box.top < view.bottom;
    el.replaceWith(fresh);
    selectTurn(turn.status === "done" ? turn : latestTurn(), { animate: inspectorFits.matches });
    if (wasVisible) showTurn(fresh);
  }

  /** Brings a turn to the top. Scrolls only the conversation, unlike scrollIntoView. */
  function showTurn(el) {
    const scroller = $("scroller");
    scroller.scrollTop += el.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
  }

  async function ask(question, { replace } = {}) {
    showView("copilot");
    const thread = active;
    if (pending.has(thread.id)) { toast("This session is still working on an answer."); return; }

    if (replace) thread.turns = thread.turns.filter((t) => t !== replace);
    const turn = { id: newId(), question, askedAt: Date.now(), status: "pending" };
    const controller = new AbortController();
    thread.turns.push(turn);
    thread.updatedAt = turn.askedAt;
    pending.set(thread.id, { controller, turn, startedAt: turn.askedAt });
    saveThread(thread);
    setActive(thread.id);
    renderSessions();
    if (replace || thread.turns.length === 1) renderConversation();
    else { $("turns").append(turnView(turn, thread)); selectTurn(turn); syncComposer(); }
    showTurn($("turns").lastElementChild);
    announce("Question sent. Working on an answer.");

    try {
      const run = normaliseRun(await api.chat(question, thread.id, controller.signal));
      Object.assign(turn, { status: "done", run, ms: Date.now() - turn.askedAt });
      announce(`Answer ready. Route: ${run.route}. Grounding: ${checksFor(run)[0].value}.`);
    } catch (error) {
      // Reloading or closing the page also kills the request. Pausing here means a page
      // on its way out never records that as an outage; the turn stays "pending" on disk.
      if (error.kind === "network") await wait(400);
      if (error.kind === "aborted") turn.status = "stopped";
      else {
        Object.assign(turn, { status: "error", error: { kind: error.kind || "invalid", message: error.message, status: error.status || 0 } });
        announce("The question failed. Details are in the conversation.");
        if (error.kind === "network") checkHealth();
      }
    }

    pending.delete(thread.id);
    thread.updatedAt = Date.now();
    // Deleted while running: stay deleted, but keep the object right in case of Undo.
    if (threads.has(thread.id)) saveThread(thread);
    renderSessions();
    refreshTurn(thread, turn);
    if (thread === active) syncComposer();
    if (threads.has(thread.id) && (thread !== active || view !== "copilot")) {
      toast(`${turn.status === "done" ? "Answer ready" : "Question failed"} in “${titleOf(thread).slice(0, 60)}”`, { label: "Open", run: () => openThread(thread) });
    }
  }

  function stopWaiting(threadId = active.id) {
    pending.get(threadId)?.controller.abort();
  }

  const PLACEHOLDER = "Describe the incident or ask an operations question";

  function syncComposer() {
    const input = $("question");
    const busy = pending.has(active.id);
    const length = input.value.trim().length;
    if (!input.placeholder) input.placeholder = PLACEHOLDER;
    input.style.height = "auto";
    if (input.scrollHeight) input.style.height = `${input.scrollHeight}px`;
    $("send").hidden = busy;
    $("stop").hidden = !busy;
    $("send").disabled = length < MIN_QUESTION;
    $("composer-count").hidden = input.value.length < MAX_QUESTION * 0.8;
    $("composer-count").textContent = `${input.value.length} of ${MAX_QUESTION} characters`;
    $("samples").hidden = active.turns.length > 0;
  }

  function submitQuestion() {
    const input = $("question");
    const question = input.value.trim();
    if (question.length < MIN_QUESTION || pending.has(active.id)) return;
    input.value = "";
    drafts.delete(active.id);
    ask(question);
  }

  /** Puts a question in the composer without sending it, so it can be edited first. */
  function draftQuestion(question) {
    showView("copilot");
    $("question").value = question.slice(0, MAX_QUESTION);
    syncComposer();
    $("question").focus();
  }

  /* ---------- Runbook vault ---------- */

  const UPLOADS_KEY = "cos:uploads";
  let uploadChain = Promise.resolve();
  let uploadsRunning = 0;

  const fileSize = (bytes) => (bytes < 1024 ? `${bytes} B` : bytes < 1048576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`);

  function savedUploads() {
    try { const list = JSON.parse(localStorage.getItem(UPLOADS_KEY)); return Array.isArray(list) ? list : []; } catch { return []; }
  }

  function chooseFiles() { $("file-input").click(); }

  function countUploads(change) {
    uploadsRunning += change;
    $("vault-badge").hidden = !uploadsRunning;
    $("vault-badge").textContent = `${uploadsRunning} indexing`;
  }

  function syncUploadEmpty() { $("upload-empty").hidden = $("upload-list").childElementCount > 0; }

  /** Uploads run one at a time: each is embedded server-side, and order stays readable. */
  function queueFiles(files) {
    let started = 0;
    for (const file of files) {
      const row = uploadRow({ name: file.name, size: file.size });
      $("upload-list").prepend(row.el);
      const extension = file.name.slice(file.name.lastIndexOf(".")).toLowerCase();
      if (!file.name.includes(".") || !UPLOAD_TYPES.includes(extension)) row.settle("error", "Not a supported type. Use PDF, TXT, MD or DOCX.");
      else if (!file.size) row.settle("error", "This file is empty.");
      else { started++; row.start(file); }
    }
    syncUploadEmpty();
    if (started && view !== "vault") toast(`Indexing ${plural(started, "runbook")}`, { label: "View", run: () => showView("vault") });
  }

  /** One square per indexed chunk, so a runbook's size is visible at a glance. */
  function chunkCells(count, fresh) {
    const shown = Math.min(count, 80);
    return h("div", { class: `cells${fresh ? " is-fresh" : ""}`, "aria-hidden": "true" },
      Array.from({ length: shown }, (_, i) => h("i", { style: `--i:${i}` })), count > shown && h("span", null, `+${count - shown}`));
  }

  function uploadRow({ name, size }) {
    const el = h("li", { class: "upload" });
    let file = null;

    function show(state, message, { progress, chunks, fresh, at } = {}) {
      el.dataset.state = state;
      const busy = state === "queued" || state === "sending";
      el.replaceChildren(...[
        h("span", { class: "upload-icon" }, icon({ done: "check", empty: "warn", error: "x" }[state] || "upload")),
        h("div", { class: "upload-main" },
          h("p", { class: "upload-name" }, name, h("span", null, [fileSize(size), at && ago(at)].filter(Boolean).join(", "))),
          h("p", { class: "upload-note" }, message),
          state === "sending" && h("progress", { max: 1, value: progress < 1 ? progress : null, "aria-label": `${name} progress` }),
          chunks > 0 && chunkCells(chunks, fresh)),
        h("div", { class: "upload-actions" },
          state === "done" && h("button", { class: "btn btn-sm", type: "button", onclick: () => draftQuestion(`What does ${name} say about `) }, "Ask about it"),
          state === "error" && file && h("button", { class: "btn btn-sm", type: "button", "aria-label": `Retry ${name}`, onclick: () => { start(file); $("dropzone").focus(); } }, "Retry"),
          !busy && h("button", { class: "icon-btn icon-btn-sm", type: "button", "aria-label": `Remove ${name} from this list`, title: "Remove from this list", onclick: () => { el.remove(); forget(); syncUploadEmpty(); $("dropzone").focus(); } }, icon("x"))),
      ]);
    }

    function forget() { store(UPLOADS_KEY, savedUploads().filter((u) => u.name !== name)); }

    function settle(state, message, options) {
      show(state, message, options);
      announce(`${name}: ${message}`);
      if (view !== "vault") toast(`${name}: ${message}`, { label: "View", run: () => showView("vault") });
    }

    async function send() {
      show("sending", "Uploading", { progress: 0 });
      try {
        const result = await api.upload(file, (p) => show("sending", p < 1 ? `Uploading, ${Math.round(p * 100)}%` : "Splitting and embedding", { progress: p }));
        name = text(result.filename) || name;
        const chunks = Number(result.chunks_indexed) || 0;
        const namespace = text(result.namespace);
        if (chunks) {
          const record = { name, size, chunks, namespace, at: Date.now() };
          store(UPLOADS_KEY, [record, ...savedUploads().filter((u) => u.name !== name)].slice(0, 50));
          settle("done", `${plural(chunks, "chunk")} indexed in ${namespace}`, { chunks, fresh: true });
        } else settle("empty", "0 chunks indexed. No readable text was found; scanned PDFs need OCR first.");
      } catch (error) {
        settle("error", error.message);
        if (error.kind === "network") checkHealth();
      }
      countUploads(-1);
    }

    function start(next) {
      file = next;
      countUploads(1);
      show("queued", "Waiting");
      uploadChain = uploadChain.then(send);
    }

    return { el, start, settle, show };
  }

  function wireUploads() {
    for (const saved of savedUploads()) {
      const row = uploadRow(saved);
      row.show("done", `${plural(saved.chunks, "chunk")} indexed in ${saved.namespace}`, { chunks: saved.chunks, at: saved.at });
      $("upload-list").append(row.el);
    }
    syncUploadEmpty();

    $("dropzone").addEventListener("click", chooseFiles);
    $("nav-drop").addEventListener("click", chooseFiles);
    $("file-input").addEventListener("change", (e) => {
      queueFiles([...e.target.files]);
      e.target.value = ""; // lets the same file be picked again
    });

    // Files can be dropped anywhere on the page, not just on the box.
    const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes("Files");
    const overlay = (on) => { $("drop-overlay").hidden = !on; $("dropzone").classList.toggle("is-over", on); };
    window.addEventListener("dragover", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      overlay(true);
    });
    window.addEventListener("dragleave", (e) => { if (!e.relatedTarget) overlay(false); });
    window.addEventListener("drop", (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      overlay(false);
      queueFiles([...e.dataTransfer.files]);
    });
  }

  /* ---------- Audit trail ---------- */

  let audits = [];
  let selectedAudit = null;
  let auditRequest = null;
  let auditInspector = null;
  const hiddenRoutes = new Set();
  const splitView = window.matchMedia("(min-width: 901px)");

  async function loadAudits() {
    auditRequest?.abort();
    const controller = auditRequest = new AbortController();
    $("view-audits").classList.add("is-loading");
    if (!audits.length) $("audits-count").textContent = "Loading runs";
    try {
      const rows = await api.audits(controller.signal);
      if (!Array.isArray(rows)) throw new ApiError("invalid", "The server sent a response this page can’t read.");
      audits = rows.map(normaliseAudit);
      renderAudits();
    } catch (error) {
      if (error.kind === "aborted") return;
      audits = [];
      renderAudits();
      $("audits-list").replaceChildren(h("div", { class: "panel-empty", role: "alert" },
        h("p", null, `Couldn’t load the audit trail. ${error.message}`),
        h("button", { class: "btn btn-sm", type: "button", onclick: loadAudits }, "Try again")));
    }
    $("view-audits").classList.remove("is-loading");
  }

  function renderRouteFilter() {
    $("route-filter").replaceChildren(...Object.keys(ROUTES).map((route) => {
      const count = audits.filter((a) => a.run.route === route).length;
      return h("button", { type: "button", class: "route-toggle", "aria-pressed": String(!hiddenRoutes.has(route)), data: { kind: routeInfo(route).kind }, onclick: () => {
        if (hiddenRoutes.has(route)) hiddenRoutes.delete(route); else hiddenRoutes.add(route);
        renderAudits();
        $("route-filter").querySelector(`[data-kind="${routeInfo(route).kind}"]`).focus();
      } }, h("i", { class: "key", "aria-hidden": "true" }), route, h("span", { class: "route-count" }, count));
    }));
  }

  function renderAudits() {
    renderRouteFilter();
    const query = $("audits-search").value.trim().toLowerCase();
    const shown = audits.filter((a) => !hiddenRoutes.has(a.run.route)
      && (!query || a.question.toLowerCase().includes(query) || a.run.answer.toLowerCase().includes(query)));
    $("run-chart").hidden = !shown.length;
    $("audits-count").textContent = shown.length === audits.length
      ? (audits.length === AUDIT_LIMIT ? `Latest ${AUDIT_LIMIT} runs` : plural(audits.length, "run"))
      : `${shown.length} of ${plural(audits.length, "run")}`;

    if (!shown.length) {
      $("audits-list").replaceChildren(audits.length
        ? h("div", { class: "panel-empty" }, h("p", null, "No runs match these filters."),
          h("button", { class: "btn btn-sm", type: "button", onclick: () => { $("audits-search").value = ""; hiddenRoutes.clear(); renderAudits(); $("audits-search").focus(); } }, "Clear filters"))
        : h("p", { class: "panel-empty" }, "No runs recorded yet. Ask a question and it will show up here."));
      selectAudit(null);
      return;
    }

    $("audits-count").textContent += `, up to ${plural(Math.max(...shown.map((a) => a.run.trace.length)), "step")}`;
    renderColumns(shown);
    $("audits-list").replaceChildren(h("ul", null, shown.map((a) => {
      const info = routeInfo(a.run.route);
      const grounding = checksFor(a.run)[0];
      return h("li", null, h("button", { class: "audit-row", type: "button", data: { audit: a.id }, onclick: () => openAudit(a) },
        h("span", { class: "audit-question" }, a.question),
        h("span", { class: "audit-meta" },
          h("span", { data: { kind: info.kind } }, icon(info.icon), a.run.route),
          h("span", null, timeEl(a.createdAt)),
          h("span", null, plural(a.run.trace.length, "step")),
          ["warn", "bad"].includes(grounding.tone) && h("span", { data: { tone: grounding.tone } }, icon(grounding.icon), grounding.value))));
    })));
    // Keep the open run if it is still listed, otherwise show the newest.
    selectAudit(shown.find((a) => a.id === selectedAudit) || shown[0]);
  }

  /** One column per run, as tall as the number of steps it took. */
  function renderColumns(shown) {
    const runs = [...shown].reverse();
    const max = Math.max(...runs.map((a) => a.run.trace.length), 1);
    $("columns").style.setProperty("--count", runs.length);
    $("columns").replaceChildren(...runs.map((a) => h("button", {
      type: "button", class: "column", tabindex: -1, data: { audit: a.id, kind: routeInfo(a.run.route).kind },
      style: `--h:${(a.run.trace.length / max) * 100}%`,
      "aria-label": `Run ${a.id}: ${plural(a.run.trace.length, "step")}, ${a.run.route}. ${a.question}`,
      onclick: () => openAudit(a),
      onpointerenter: (e) => showTip(e.currentTarget, a), onpointerleave: hideTip,
      onfocus: (e) => showTip(e.currentTarget, a), onblur: hideTip,
    }, h("i"))));
    const scroller = $("columns").parentElement;
    scroller.scrollLeft = scroller.scrollWidth; // newest runs first in view
  }

  function showTip(target, audit) {
    const tip = $("tip");
    tip.replaceChildren(h("strong", null, plural(audit.run.trace.length, "step")),
      h("span", { class: "tip-route", data: { kind: routeInfo(audit.run.route).kind } }, h("i", { class: "key" }), audit.run.route),
      h("span", { class: "tip-question" }, audit.question), h("span", { class: "tip-time" }, `Run ${audit.id}, `, timeEl(audit.createdAt)));
    tip.hidden = false;
    const box = target.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - tip.offsetWidth - 8, box.left + box.width / 2 - tip.offsetWidth / 2));
    tip.style.left = `${left}px`;
    tip.style.top = `${box.bottom + 8}px`;
  }
  function hideTip() { $("tip").hidden = true; }

  function openAudit(audit) {
    selectAudit(audit, { animate: true });
    $("view-audits").dataset.pane = "detail";
    if (!splitView.matches) $("audits-detail").focus();
  }

  function selectAudit(audit, { animate = false } = {}) {
    const changed = (audit?.id ?? null) !== selectedAudit || !$("audits-detail").childElementCount;
    selectedAudit = audit?.id ?? null;
    for (const el of $("view-audits").querySelectorAll("[data-audit]")) {
      const on = Number(el.dataset.audit) === selectedAudit;
      if (on) el.setAttribute("aria-current", "true"); else el.removeAttribute("aria-current");
      if (el.classList.contains("column")) el.tabIndex = on ? 0 : -1;
    }
    if (!changed) { if (animate && !reducedMotion.matches) auditInspector?.play(); return; }
    $("audits-detail").scrollTop = 0;
    if (!audit) { $("audits-detail").replaceChildren(); auditInspector = null; return; }
    const path = h("section", { class: "inspector", "aria-label": "Path of this run" });
    $("audits-detail").replaceChildren(
      h("button", { class: "btn btn-quiet audits-back", id: "audits-back", type: "button", onclick: () => {
        $("view-audits").dataset.pane = "list";
        $("audits-list").querySelector('[aria-current="true"]')?.focus();
      } }, icon("back"), "All runs"),
      h("div", { class: "audit-split" },
        h("article", { class: "turn" },
          h("header", null, h("h2", { class: "audit-title" }, audit.question), h("p", { class: "turn-time" }, `Run ${audit.id}, `, timeEl(audit.createdAt))),
          h("h3", { class: "sr-only" }, "Answer"),
          runView(audit.question, audit.run, [h("button", { class: "btn btn-quiet", type: "button", onclick: () => draftQuestion(audit.question) }, icon("refresh"), "Ask this again")])),
        path));
    auditInspector = createInspector(path, { heading: "h3" });
    auditInspector.show(audit.run, { animate });
  }

  function wireAudits() {
    $("audits-refresh").addEventListener("click", loadAudits);
    $("audits-search").addEventListener("input", renderAudits);
    const arrows = (container, selector, previous, next) => container.addEventListener("keydown", (e) => {
      if (e.key !== previous && e.key !== next) return;
      const items = [...container.querySelectorAll(selector)];
      const target = items[items.indexOf(document.activeElement) + (e.key === next ? 1 : -1)];
      if (target) { e.preventDefault(); target.focus(); }
    });
    arrows($("audits-list"), ".audit-row", "ArrowUp", "ArrowDown");
    arrows($("columns"), ".column", "ArrowLeft", "ArrowRight");
  }

  /* ---------- Views ---------- */

  const VIEWS = {
    copilot: { title: "Incident Response Console", sub: "Ask, then watch how the answer was found and checked." },
    vault: { title: "Runbook Vault", sub: "The private knowledge Sentinel searches first." },
    audits: { title: "Audit Trail", sub: "Every completed run, with its evidence and the path it took." },
  };
  let view = "";

  function showView(name, { fromUrl = false } = {}) {
    if (name === view) return;
    view = name;
    for (const key of Object.keys(VIEWS)) $(`view-${key}`).hidden = key !== name;
    for (const el of document.querySelectorAll(".views-nav a")) {
      if (el.dataset.view === name) el.setAttribute("aria-current", "page"); else el.removeAttribute("aria-current");
    }
    $("view-title").textContent = VIEWS[name].title;
    $("view-sub").textContent = VIEWS[name].sub;
    document.title = name === "copilot" ? "CloudOps Sentinel" : `${VIEWS[name].title} | CloudOps Sentinel`;
    hideTip();
    if (!fromUrl) history.pushState(null, "", `#${name}`);
    if (name === "audits") { $("view-audits").dataset.pane = "list"; loadAudits(); }
    if (name === "copilot") syncComposer(); // its height can't be measured while hidden
  }

  const viewFromUrl = () => (VIEWS[location.hash.slice(1)] ? location.hash.slice(1) : null);

  function wireViews() {
    showView(viewFromUrl() || "copilot", { fromUrl: true });
    for (const type of ["hashchange", "popstate"]) window.addEventListener(type, () => { const name = viewFromUrl(); if (name) showView(name, { fromUrl: true }); });
    document.querySelector(".views-nav").addEventListener("click", (e) => { if (e.target.closest("a")) closeNav(); });
  }

  /* ---------- Command palette ---------- */

  let commands = [];
  let commandIndex = 0;

  function findCommands(query) {
    const q = query.trim().toLowerCase();
    const all = [
      { group: "Go to", icon: "plus", label: "New session", run: newSession },
      ...Object.entries(VIEWS).map(([name, v]) => ({ group: "Go to", icon: { copilot: "chat", vault: "vault", audits: "log" }[name], label: v.title, run: () => showView(name) })),
      { group: "Do", icon: "upload", label: "Add runbooks", run: chooseFiles },
      ...(selectedTurn?.status === "done" ? [{ group: "Do", icon: "path", label: "Replay the answer path", run: () => { showView("copilot"); selectTurn(selectedTurn, { animate: true }); revealInspector(); } }] : []),
      { group: "Do", icon: "theme", label: "Switch theme", run: toggleTheme },
      { group: "Do", icon: "refresh", label: "Check the backend", run: checkHealth },
      ...[...threads.values()].sort((a, b) => b.updatedAt - a.updatedAt).map((t) => ({ group: "Sessions", icon: "chat", label: titleOf(t), run: () => openThread(t) })),
      ...SAMPLES.map((x) => ({ group: "Sample incidents", icon: "send", label: x.question, run: () => ask(x.question) })),
    ];
    const words = q.split(/\s+/).filter(Boolean);
    const found = all.filter((c) => words.every((w) => `${c.group} ${c.label}`.toLowerCase().includes(w)));
    if (q.length >= MIN_QUESTION) found.push({ group: "Ask Sentinel", icon: "send", label: query.trim(), run: () => ask(query.trim().slice(0, MAX_QUESTION)) });
    return found;
  }

  function renderPalette() {
    commands = findCommands($("palette-input").value);
    commandIndex = Math.min(commandIndex, Math.max(0, commands.length - 1));
    let group = "";
    $("palette-list").replaceChildren(...commands.flatMap((c, n) => {
      const heading = c.group !== group && h("li", { class: "label", role: "presentation" }, c.group);
      group = c.group;
      return [heading, h("li", { id: `command-${n}`, role: "option", "aria-selected": String(n === commandIndex), onclick: () => runCommand(n), onpointermove: () => { if (commandIndex !== n) markCommand(n); } }, icon(c.icon), h("span", null, c.label))].filter(Boolean);
    }));
    markCommand(commandIndex);
  }

  function markCommand(n) {
    commandIndex = n;
    for (const el of $("palette-list").querySelectorAll('[role="option"]')) el.setAttribute("aria-selected", String(el.id === `command-${n}`));
    $("palette-input").setAttribute("aria-activedescendant", commands.length ? `command-${n}` : "");
    $(`command-${n}`)?.scrollIntoView({ block: "nearest" });
  }

  function runCommand(n) {
    const command = commands[n];
    $("palette").close();
    command?.run();
  }

  function openPalette() {
    if (document.querySelector("dialog[open]")) return;
    closeNav();
    commandIndex = 0;
    $("palette-input").value = "";
    $("palette").showModal();
    renderPalette();
  }

  function wirePalette() {
    if (/Mac|iPhone|iPad/.test(navigator.platform)) $("palette-key").textContent = "⌘ K";
    $("open-palette").addEventListener("click", openPalette);
    $("palette").addEventListener("click", (e) => { if (e.target === $("palette")) $("palette").close(); });
    $("palette-input").addEventListener("input", () => { commandIndex = 0; renderPalette(); });
    $("palette-input").addEventListener("keydown", (e) => {
      if (e.isComposing || !commands.length) return;
      if (e.key === "ArrowDown") { e.preventDefault(); markCommand((commandIndex + 1) % commands.length); }
      if (e.key === "ArrowUp") { e.preventDefault(); markCommand((commandIndex - 1 + commands.length) % commands.length); }
      if (e.key === "Enter") { e.preventDefault(); runCommand(commandIndex); }
    });
  }

  /* ---------- Health ---------- */

  let healthTimer = 0;
  let healthState = "checking";
  let healthCheck = null;

  function checkHealth() {
    healthCheck ??= runHealthCheck().finally(() => { healthCheck = null; });
    return healthCheck;
  }

  async function runHealthCheck() {
    clearTimeout(healthTimer);
    const started = performance.now();
    let next = "offline";
    let label = "Backend offline";
    try {
      const body = await api.health();
      const ms = Math.max(1, Math.round(performance.now() - started));
      if (body.status === "ok") { next = "online"; label = `Backend online, ${ms} ms`; }
      else label = `Backend reports “${text(body.status) || "unknown"}”`;
    } catch { /* offline */ }

    const button = $("health");
    button.dataset.state = next;
    $("health-text").textContent = label;
    button.title = "Check again. This covers the web service only, not Gemini, Pinecone or Tavily.";
    button.classList.remove("is-beat");
    void button.offsetWidth; // restarts the beat animation
    button.classList.add("is-beat");
    if (next !== healthState) {
      if (next === "offline") {
        $("offline").replaceChildren(
          h("p", null, `${label}. Questions and uploads will fail until it’s back. This page keeps checking.`),
          h("button", { class: "btn btn-sm", type: "button", onclick: checkHealth }, "Check now"));
      } else if (healthState === "offline") announce("Backend is back online.");
      $("offline").hidden = next !== "offline";
      healthState = next;
    }
    if (!document.hidden) healthTimer = setTimeout(checkHealth, next === "online" ? HEALTH_INTERVAL : HEALTH_INTERVAL_OFFLINE);
  }

  /* ---------- Chrome: menu, theme, shortcuts ---------- */

  function openNav() {
    $("nav").classList.add("is-open");
    $("scrim").hidden = false;
    $("nav-open").setAttribute("aria-expanded", "true");
    $("main").inert = true;
    $("nav-close").focus();
  }

  function closeNav() {
    if (!$("nav").classList.contains("is-open")) return;
    $("nav").classList.remove("is-open");
    $("scrim").hidden = true;
    $("nav-open").setAttribute("aria-expanded", "false");
    $("main").inert = false;
    $("nav-open").focus();
  }

  function setTheme(theme) {
    document.documentElement.dataset.theme = theme;
    const label = `Switch to ${theme === "light" ? "dark" : "light"} theme`;
    $("theme").setAttribute("aria-label", label);
    $("theme").title = label;
  }

  function toggleTheme() {
    const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
    setTheme(next);
    try { localStorage.setItem("cos:theme", next); } catch { /* lasts until reload */ }
  }

  function wireChrome() {
    $("nav-open").addEventListener("click", openNav);
    $("nav-close").addEventListener("click", closeNav);
    $("scrim").addEventListener("click", closeNav);
    window.matchMedia("(min-width: 1001px)").addEventListener("change", (e) => { if (e.matches) closeNav(); });
    $("health").addEventListener("click", checkHealth);
    setTheme(document.documentElement.dataset.theme);
    $("theme").addEventListener("click", toggleTheme);

    document.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if ($("palette").open) $("palette").close(); else openPalette();
        return;
      }
      if (e.key === "Escape") closeNav();
      const typing = e.target.closest?.("input:not([type=range]), textarea, select, [contenteditable]");
      if (e.key === "/" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey && !document.querySelector("dialog[open]")) {
        e.preventDefault();
        closeNav();
        showView("copilot");
        $("question").focus();
      }
    });
  }

  function wireSessions() {
    $("new-session").addEventListener("click", newSession);
    $("rename").addEventListener("click", () => toggleRename(true));
    $("delete-session").addEventListener("click", deleteSession);
    $("copy-thread").addEventListener("click", async () => {
      toast(await writeClipboard(active.id) ? "Thread ID copied." : "Couldn’t copy the thread ID.");
    });
    $("title-form").addEventListener("submit", (e) => {
      e.preventDefault();
      active.title = $("title-input").value.trim();
      saveThread(active);
      toggleRename(false);
      renderHeader();
      renderSessions();
      $("rename").focus();
    });
    $("title-input").addEventListener("keydown", (e) => {
      if (e.key === "Escape") { toggleRename(false); $("rename").focus(); }
    });

    // Another tab changed a session. Skip any this tab is still waiting on.
    window.addEventListener("storage", (e) => {
      if (!e.key?.startsWith(THREAD_PREFIX)) return;
      const id = e.key.slice(THREAD_PREFIX.length);
      if (pending.has(id)) return;
      const thread = e.newValue ? loadThread(e.key) : null;
      if (thread) threads.set(id, thread); else threads.delete(id);
      if (active.id === id && thread) { active = thread; renderConversation(); }
      renderSessions();
    });
  }

  function wireComposer() {
    const input = $("question");
    // Pointing at a chip previews the full question in the box before it is sent.
    const preview = (question) => { if (!input.value) input.placeholder = question || PLACEHOLDER; };
    $("samples").append(...SAMPLES.map((x) => h("li", null, h("button", {
      class: "sample", type: "button", "aria-label": `${x.label}: ${x.question}`,
      onclick: () => { preview(""); ask(x.question); input.focus({ preventScroll: true }); },
      onpointerenter: () => preview(x.question), onpointerleave: () => preview(""),
      onfocus: () => preview(x.question), onblur: () => preview(""),
    }, x.label))));
    $("composer").addEventListener("submit", (e) => { e.preventDefault(); submitQuestion(); });
    input.addEventListener("input", syncComposer);
    input.addEventListener("keydown", (e) => {
      // isComposing: Enter is confirming an IME candidate, not sending.
      if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); submitQuestion(); }
    });
    $("stop").addEventListener("click", () => { stopWaiting(); input.focus({ preventScroll: true }); });
  }

  /* ---------- Start ---------- */

  loadThreads();
  wireStages();
  wireInspector();
  wireChrome();
  wireSessions();
  wireComposer();
  wireUploads();
  wireAudits();
  wirePalette();
  wireViews();
  renderSessions();
  renderConversation();
  $("scroller").scrollTop = $("scroller").scrollHeight;
  if (view === "copilot" && window.matchMedia("(hover: hover)").matches) $("question").focus({ preventScroll: true });

  checkHealth();
  document.addEventListener("visibilitychange", () => { if (!document.hidden) { checkHealth(); renderSessions(); } });
  setInterval(renderSessions, 60_000); // keeps "5 min ago" honest
})();
