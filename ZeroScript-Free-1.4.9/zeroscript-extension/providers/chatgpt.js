// SPDX-License-Identifier: GPL-3.0-or-later
// providers/chatgpt.js - the ChatGPT Free (chatgpt.com) provider.
//
// ChatGPT Free means the default free-tier experience on https://chatgpt.com/
// (and the legacy https://chat.openai.com/* which still redirects). As of
// 2026-07 the free tier ships GPT-5.3 Instant as the default model; paid tiers
// expose a model picker. We DO NOT enforce a model - the user picks what they
// want; we just gate that the chat is alive and the composer is present.
//
// Exports the same ZSProvider interface as providers/deepseek.js; the core
// (core/main.js) is provider-agnostic. To DISABLE ChatGPT support, remove
// this file from manifest.json (and the chatgpt.com URL from background.js
// PROVIDER_URLS).
//
// ChatGPT DOM notes (validated live, 2026-07, on https://chatgpt.com/):
//  - React + ProseMirror app. Each turn is an
//    `<article data-testid="conversation-turn-N">` (N = 0,1,2,… - even = user,
//    odd = assistant; but the SAFE signal is `data-message-author-role` which
//    is literally "user" or "assistant" on the article - we key on that
//    because the turn-number parity is fragile across branches and forks).
//  - Inside an assistant turn, the assistant body is a `<div class="markdown
//    prose">` (the canonical chat markdown). Inside a user turn, the body is
//    a `<div class="whitespace-pre-wrap">` holding the user's literal text.
//    We read BOTH through the turn element and the role attribute.
//  - Fenced code is a REAL `<pre><code>` inside the assistant body - newlines
//    are real \n text nodes (no Monaco/CodeMirror), so the parser's brace-
//    matched extract reads the command JSON / ###LUA### block verbatim.
//  - Composer = a ProseMirror contenteditable `<div id="prompt-textarea"
//    contenteditable="true" class="ProseMirror">`. There is ALSO a hidden
//    fallback `<textarea name="prompt-textarea">` mirrored by React, but the
//    on-screen editor is the ProseMirror div (so we read/write THAT - the
//    hidden textarea is unreliable and Meta shows the same caveat).
//  - Send = `<button id="composer-submit-button" data-testid="send-button">`.
//    While generating it is REPLACED by
//    `<button data-testid="stop-button">` (no id during stop). Stop button
//    present = generation active.
//  - ProseMirror has its own state tree; setting textContent + dispatching a
//    plain "input" event is a known trap (the editor renders the text but
//    its internal state stays empty so React keeps the send button disabled
//    and a click does nothing). The reliable write path is the
//    `document.execCommand("insertText", false, text)` API - it is one of the
//    few APIs ProseMirror's beforeinput handler actually consumes to produce a
//    real state transaction. We use that, falling back to the textarea
//    native-prototype setter + InputEvent("insertText") path (which also
//    drives ProseMirror correctly) when execCommand is unavailable.
//  - New chat = `/`. A conversation is `/c/<uuid>`.
//
// IMPORTANT: ChatGPT Free rejects / refuses long, structured JSON commands in
// some prompts. The unified system prompt (config.js) tells the model
// explicitly that commands are PLAIN TEXT in a reply, NOT function calls -
// that framing is what makes the model comply. We do not need any special
// provider logic for that.
// eslint-disable-next-line no-unused-vars
const ZSProvider = (() => {
  "use strict";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let diag = () => {}; // injected by core via init()
  // Identity of the last image set we STAGED into the composer. The core reuses
  // the same array reference across submitAndGetBase's up-to-4 typeAndSend
  // retries, so keying on it makes the attach idempotent (see typeAndSend) - a
  // genuinely new capture arrives as a new array and attaches normally.
  let _attachedImages = null;
  // Whether the composer is locked (agent working). React re-renders the
  // composer subtree and would otherwise restore editability / placeholder
  // mid-lock; enforceComposer re-asserts this every sweep.
  let _locked = false;

  const S = {
    // A conversation turn = <article data-testid="conversation-turn-N">. We
    // anchor role detection on `data-message-author-role` ("user" / "assistant")
    // because the N-parity rule is unreliable across branches / forks.
    turn: "article[data-testid^=\"conversation-turn-\"]",
    roleAttr: "data-message-author-role",
    // The on-screen editor (ProseMirror) - validated live 2026-07.
    editor: "#prompt-textarea.ProseMirror[contenteditable=\"true\"]",
    // The hidden mirror textarea. Used ONLY for a read/clear fallback path -
    // we never write to it (writes bypass ProseMirror's state tree).
    editorMirror: 'textarea[name="prompt-textarea"]',
    sendBtn: "#composer-submit-button[data-testid=\"send-button\"]",
    stopBtn: "#composer-submit-button[data-testid=\"stop-button\"]",
    // Fenced-code wrapper inside an assistant body. ChatGPT renders a
    // ```json block as a real <pre><code> with newlines intact, so the
    // parser's brace-matched extract reads it verbatim.
    codeWrap: "pre",
    errorSurfaces:
      '[role="alert"],[class*="toast"],[class*="error"],[class*="alert\"]',
  };

  const RE = {
    contextLimit: new RegExp(
      [
        "conversation.{0,20}(too long)",
        "context.{0,20}(limit|exceeded)",
        "please.{0,30}(start|begin).{0,20}(new).{0,20}(chat|conversation)",
        "(token|context).{0,10}limit",
        "message.{0,20}too.{0,10}long",
        "maximum.{0,20}(context|length)",
        "this conversation has reached",
      ].join("|"),
      "i"
    ),
    tooLong: /conversation .{0,20}(too long|getting too long)/i,
    busy: /something went wrong|try again later|rate limit|too many requests/i,
  };

  // ChatGPT streams with a hard stop-button signal for the WHOLE generation
  // (incl. thinking / web search phases), so idle windows can be tight (like
  // Gemini, not DeepSeek's reasoning phase). Tested live 2026-07.
  const timings = {
    GEN_IDLE_MS: 1500,
    REASON_IDLE_MS: 12000,
    WARMUP_MS: 45000,
    REASON_NOREPLY_MS: 90000,
    STABLE_MS: 9000,
    RESPONSE_TIMEOUT_MS: 300000,
  };

  // ── Turn list ──────────────────────────────────────────────────────────────
  // Each conversation turn = an <article data-testid="conversation-turn-N">. The
  // data-message-author-role attribute holds "user" or "assistant" and is the
  // canonical role signal (turn-number parity is fragile across branches and
  // forks). We sort by the testid number so the core sees chronological order
  // even if the DOM ever reverses.
  const _turnNum = (el) => {
    const t = (el.getAttribute("data-testid") || "").match(/(\d+)/);
    return t ? parseInt(t[1], 10) : -1;
  };
  function allTurnEls() {
    return [...document.querySelectorAll(S.turn)].sort((a, b) => _turnNum(a) - _turnNum(b));
  }
  const roleOf = (el) => (el && el.getAttribute(S.roleAttr)) || "";
  const isAssistantItem = (el) => roleOf(el) === "assistant";
  const isUserItem = (el) => roleOf(el) === "user";

  // The body inside a turn:
  //   assistant → <div class="markdown prose"> (the canonical chat markdown)
  //   user      → <div class="whitespace-pre-wrap"> holding the literal text
  // Falls back to the turn element itself if the inner body is missing (the
  // page can briefly render a turn before its body mounts).
  function bodyOf(item) {
    if (!item) return null;
    if (isAssistantItem(item)) {
      const md = item.querySelector(".markdown, .prose");
      return md || item;
    }
    const user = item.querySelector(".whitespace-pre-wrap");
    return user || item;
  }

  const allItems = () => allTurnEls();
  const assistantItems = () => allItems().filter(isAssistantItem);
  const assistantCount = () => assistantItems().length;
  const userCount = () => allItems().filter(isUserItem).length;
  const lastAssistant = () => {
    const it = assistantItems();
    return it.length ? it[it.length - 1] : null;
  };

  // Stable per-NODE id for the latest assistant turn. A WeakMap assigns each
  // turn a monotonic id on first sight; a genuinely new reply node yields a
  // new id immediately. The core prefers this over count-based detection
  // (count misfires on a regenerate that keeps the same N).
  const _idMap = new WeakMap();
  let _idSeq = 0;
  function lastAssistantId() {
    const it = lastAssistant();
    if (!it) return null;
    let id = _idMap.get(it);
    if (!id) { id = ++_idSeq; _idMap.set(it, id); }
    return id;
  }

  const chatIsEmpty = () => allItems().length === 0;

  // ── Text extraction ─────────────────────────────────────────────────────────
  // Walk the tree skipping the core's chip, our own injected UI, and any extra
  // excluded subtree. textContent preserves the assistant's newlines (real
  // <pre><code> for code blocks, real <p> for paragraphs) so the parser's
  // brace-matched extract reads commands / ###LUA### blocks verbatim.
  function textWithout(root, excludeSel) {
    if (!root) return "";
    const skip = ".zs-chip" + (excludeSel ? ", " + excludeSel : "");
    let t = "";
    const walk = (n) => {
      if (n.nodeType === 3) { t += n.nodeValue; return; }
      if (n.nodeType !== 1) return;
      if (n.matches && n.matches(skip)) return;
      for (const c of n.childNodes) walk(c);
    };
    walk(root);
    return t;
  }
  function itemText(item) {
    const b = bodyOf(item);
    return b ? textWithout(b) : "";
  }
  function classifyText(item, excludeSel) {
    const b = bodyOf(item);
    if (!b) return "";
    return textWithout(b, excludeSel);
  }

  // ── Chip anchor ─────────────────────────────────────────────────────────────
  // Append the chip UNDER the assistant body. The assistant body is a
  // `.markdown.prose` div that lives inside a column wrapper - we anchor into
  // the column (or the body itself as a fallback) so the chip sits directly
  // below the reply text. React reconciles the body subtree on stream updates
  // and would wipe a chip placed inside it, so ensureOwnedChip rebuilds it.
  function chipAnchor(item) {
    const body = bodyOf(item);
    if (!body) return item;
    // Prefer the outer column wrapper (max-w-…/mx-auto) so the chip aligns with
    // the chat width instead of stretching the body.
    const col = [...body.querySelectorAll("div")].find((e) => {
      const c = e.className || "";
      return /mx-auto/.test(c) && /max-w-/.test(c) && e.contains(body);
    });
    return col || body.parentElement || body;
  }

  // ── Composer ────────────────────────────────────────────────────────────────
  // ChatGPT's composer is a ProseMirror contenteditable
  // <div id="prompt-textarea" contenteditable="true" class="ProseMirror">.
  // There is a hidden mirror <textarea name="prompt-textarea"> that React keeps
  // synced, but the on-screen editor is the ProseMirror div (so layout, the
  // "Agent is working…" cover and the bar anchor all use THAT). Reading the
  // text uses textContent (which preserves newlines as \n between paragraphs -
  // good for our whitespace-tolerant parser).
  const isProseMirrorEditor = (e) =>
    !!e && e.tagName !== "TEXTAREA" && e.isContentEditable;
  const getEditor = () => {
    // Primary: the ProseMirror div.
    const pm = document.querySelector(S.editor);
    if (pm && pm.offsetParent !== null && !pm.closest("#zs-root")) return pm;
    // Fallback: any visible, tall, multiline contenteditable (future-proofing).
    for (const e of document.querySelectorAll('[contenteditable="true"]')) {
      if (e.closest("#zs-root")) continue;
      if (e.offsetParent === null) continue;
      if (e.getAttribute("aria-multiline") === "true") return e;
    }
    // Last resort: the mirror textarea (read-only path; we never write to it).
    return document.querySelector(S.editorMirror);
  };
  const writeEl = () => document.querySelector(S.editor) || getEditor();
  const editorText = () => {
    const e = getEditor();
    if (!e) return "";
    return e.tagName === "TEXTAREA" ? (e.value || "") : (e.textContent || "");
  };
  // The composer card: the rounded wrapper that holds the ProseMirror editor,
  // the action toolbar (attach / mic / send), and the model hint. Climb from
  // the editor to the nearest rounded ancestor.
  function composerFrame() {
    return barAnchor();
  }
  // Fresh chat = root path / with the composer rendered and no turns. An
  // existing conversation is /c/<uuid>.
  const isFreshChat = () => chatIsEmpty() && /^\/(?:[?#].*)?$/.test(location.pathname + location.search) && !!getEditor();

  // React reconciles the composer subtree, so we do NOT insert #zs-bar into it.
  // barAnchor() returns the rounded composer card; the core keeps the bar in
  // #zs-root and hugs the card's top edge.
  function barAnchor() {
    const ed = getEditor();
    if (!ed) return null;
    let n = ed;
    for (let i = 0; i < 12 && n; i++) {
      if ([...n.classList].some((c) => c.startsWith("rounded"))) return n;
      n = n.parentElement;
    }
    return ed.parentElement;
  }

  // The "Agent is working…" cover is sized to the text-entry band ONLY, not
  // the action toolbar (attach / model / mic / send must stay visible &
  // usable). Return the editor's own card child that contains the ProseMirror
  // editor, so the cover leaves the controls row uncovered.
  function coverTarget() {
    const card = barAnchor();
    const ed = getEditor();
    if (!card || !ed) return ed;
    let n = ed;
    while (n && n.parentElement && n.parentElement !== card) n = n.parentElement;
    return (n && n.parentElement === card) ? n : ed;
  }

  // ── Input lock ──────────────────────────────────────────────────────────────
  // Block the user from typing while the agent works. ProseMirror ignores
  // `readonly`, but contenteditable="false" stops user input; we also set a
  // placeholder so the locked state is visible. Re-asserted every sweep
  // (enforceComposer) because React re-renders the composer and would
  // otherwise restore editability mid-lock.
  function setInputLock(on) {
    _locked = on;
    applyLock();
  }
  function applyLock() {
    const ed = getEditor();
    if (ed && isProseMirrorEditor(ed)) {
      ed.setAttribute("contenteditable", _locked ? "false" : "true");
      if (_locked && !ed.dataset.zsPlaceholder) ed.dataset.zsPlaceholder = ed.getAttribute("data-placeholder") || "";
      if (_locked) ed.setAttribute("data-placeholder", "⏳ Agent working… please wait");
      else if (ed.dataset.zsPlaceholder != null) ed.setAttribute("data-placeholder", ed.dataset.zsPlaceholder);
    }
    const ta = document.querySelector(S.editorMirror);
    if (ta) { if (_locked) ta.setAttribute("readonly", ""); else ta.removeAttribute("readonly"); }
  }

  // ── Buttons / generation detection ──────────────────────────────────────────
  // The send button is replaced by a stop button while generating. We read the
  // data-testid attribute (more stable than aria-label across reskins).
  const sendButton = () => {
    const b = document.querySelector(S.sendBtn);
    return b && b.offsetParent !== null ? b : null;
  };
  const stopButton = () => {
    const b = document.querySelector(S.stopBtn);
    return b && b.offsetParent !== null ? b : null;
  };

  function streamText(item) {
    const b = bodyOf(item === undefined ? lastAssistant() : item);
    return b ? textWithout(b, ".zs-chip") : "";
  }
  const streamLen = (item) => streamText(item === undefined ? lastAssistant() : item).length;

  let _streamMax = -1, _streamAt = 0, _streamItem = null;
  function sampleStream() {
    const item = lastAssistant();
    const len = streamText(item).length;
    const now = Date.now();
    if (item !== _streamItem || len < _streamMax - 400) {
      _streamItem = item; _streamMax = len; _streamAt = now; return;
    }
    if (len > _streamMax) { _streamMax = len; _streamAt = now; }
  }
  const grewWithin = (ms) => _streamMax > 1 && Date.now() - _streamAt < ms;

  function genActive() {
    sampleStream();
    // The stop button is ChatGPT's authoritative "still working" signal and
    // stays up through web-search, thinking and the final generation. Trust it
    // outright. When it is gone, fall back to the stream-growth idle window.
    if (stopButton()) return true;
    return grewWithin(timings.GEN_IDLE_MS);
  }
  const isGenerating = genActive;
  const isBusyNow = genActive;
  const isHardGenerating = () => !!stopButton();

  // ChatGPT exposes a "Continue generating" toolbar button when the reply
  // stalls mid-stream. Detect it so the core can resume without a re-send.
  const findContinueBtn = () => {
    for (const b of document.querySelectorAll("button")) {
      if (b.offsetParent === null) continue;
      const t = (b.textContent || "").trim();
      if (/^continue generating$/i.test(t)) return b;
      const aria = (b.getAttribute("aria-label") || "").trim();
      if (/continue generating/i.test(aria)) return b;
    }
    return null;
  };
  const clickContinueBtn = () => {
    const b = findContinueBtn();
    if (!b) return false;
    try { b.click(); } catch {}
    return true;
  };
  const turnHalted = () => !!findContinueBtn();

  function snapshot() {
    try {
      const b = bodyOf(lastAssistant());
      return { th: 0, rp: b ? textWithout(b).length : 0 };
    } catch { return {}; }
  }

  function readAssistant() {
    const item = lastAssistant();
    if (!item) return { present: false, reply: "", thinking: "", item: null };
    const b = bodyOf(item);
    return { present: true, reply: b ? textWithout(b, ".zs-chip").trim() : "", thinking: "", item };
  }

  async function waitFor(pred, timeout) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      if (pred()) return true;
      await sleep(120);
    }
    return false;
  }

  // ── Send truncation (defensive) ───────────────────────────────────────────
  // ChatGPT's composer is a contenteditable with no hard cap, but pasting a
  // multi-megabyte tool result into the editor can still hang the ProseMirror
  // transaction. Truncate to a safe margin, keeping head AND tail so neither
  // the start nor the end of a result is lost, and mark the gap so the model
  // knows content was dropped.
  const SEND_CAP = 100000;
  const SEND_MAX = 98000;
  function truncateForSend(text) {
    if (!text || text.length <= SEND_CAP) return text;
    const omitted = text.length - SEND_MAX;
    const marker =
      `\n\n[…ZeroScript: result truncated to fit ChatGPT's input limit - ` +
      `${omitted} of ${text.length} characters omitted…]\n\n`;
    const budget = SEND_MAX - marker.length;
    const headLen = Math.floor(budget * 0.85);
    const tailLen = budget - headLen;
    return text.slice(0, headLen) + marker + text.slice(text.length - tailLen);
  }

  // ── Setting the ProseMirror composer value ───────────────────────────────
  // CRITICAL: ProseMirror keeps an INTERNAL state tree that is separate from
  // the visible DOM. It only updates its state in response to its own
  // transaction system, which is triggered by:
  //   (a) beforeinput / input events carrying the right inputType, or
  //   (b) document.execCommand("insertText", false, text).
  // Setting textContent + dispatching a plain "input" event renders the text
  // but leaves ProseMirror's state empty, so React keeps the send button
  // disabled and a click does nothing (validated live 2026-07). The reliable
  // path is execCommand("insertText", …) - one of the few APIs ProseMirror's
  // beforeinput handler actually consumes to produce a real state transaction.
  // We use that, falling back to a synthetic InputEvent("insertText") when
  // execCommand is unavailable (some browsers / MV3 contexts disable it).
  function setProseMirrorValue(el, v) {
    el.focus();
    // Empty the editor first (ProseMirror must process this as a real
    // transaction, not just a DOM scrub - otherwise the next insertText
    // appends to the old state).
    emptyProseMirror(el);
    // Insert the text. execCommand is deprecated but ProseMirror is built
    // around it for the input handler - this is the documented path.
    let ok = false;
    try {
      ok = document.execCommand && document.execCommand("insertText", false, v);
    } catch {}
    if (!ok) {
      // Fallback: dispatch a synthetic beforeinput + input pair with the
      // correct inputType. ProseMirror's beforeinput handler recognises
      // "insertText" and "insertReplacementText" and applies the change to
      // its state tree. We split on \n so the editor's block model is
      // preserved (one paragraph per line).
      const lines = String(v).split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line) {
          const ev = new InputEvent("beforeinput", {
            bubbles: true, cancelable: true, inputType: "insertText", data: line,
          });
          el.dispatchEvent(ev);
          const ie = new InputEvent("input", {
            bubbles: true, inputType: "insertText", data: line,
          });
          el.dispatchEvent(ie);
        }
        if (i < lines.length - 1) {
          // Emit a "insertParagraph" between lines so the editor inserts a
          // real <p> break instead of dropping the newline.
          const ev2 = new InputEvent("beforeinput", {
            bubbles: true, cancelable: true, inputType: "insertParagraph",
          });
          el.dispatchEvent(ev2);
          const ie2 = new InputEvent("input", {
            bubbles: true, inputType: "insertParagraph",
          });
          el.dispatchEvent(ie2);
        }
      }
    }
  }
  // Empty the ProseMirror editor as a real state transaction. The two reliable
  // ways: dispatch insertFromPaste with empty data, or execCommand("delete").
  // We do both (delete is widely supported; the paste is the ProseMirror-native
  // escape hatch). After this the editor's textContent should be "" and the
  // internal state cleared.
  function emptyProseMirror(el) {
    try {
      if (document.execCommand) {
        // Select everything first.
        const sel = window.getSelection && window.getSelection();
        if (sel) {
          const r = document.createRange();
          r.selectNodeContents(el);
          sel.removeAllRanges();
          sel.addRange(r);
        }
        document.execCommand("delete", false);
        return;
      }
    } catch {}
    // Fallback: hard-empty and dispatch a "insertReplacementText" so
    // ProseMirror clears its state.
    el.textContent = "";
    const ev = new InputEvent("beforeinput", {
      bubbles: true, cancelable: true, inputType: "insertReplacementText", data: "",
    });
    el.dispatchEvent(ev);
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertReplacementText", data: "" }));
  }

  // ── Image attachment ──────────────────────────────────────────────────────
  // ChatGPT's composer card holds ONE always-mounted hidden file input
  // (`<input type="file" accept="image/*">` near the attach button). Setting
  // its .files + dispatching `change` stages a preview; the on-screen
  // ProseMirror editor renders the staged image as an <img> with a blob: src
  // inline. ChatGPT uploads only on send (like Meta / Arena), so "attach done"
  // = the preview img is present.
  function fileFromImage(img, i) {
    const mime = img.mimeType || "image/jpeg";
    const bin = atob(img.data);
    const arr = new Uint8Array(bin.length);
    for (let j = 0; j < bin.length; j++) arr[j] = bin.charCodeAt(j);
    const ext = mime.includes("png") ? "png" : (mime.includes("webp") ? "webp" : (mime.includes("gif") ? "gif" : "jpg"));
    return new File([arr], `zeroscript_${Date.now()}_${i}.${ext}`, { type: mime });
  }
  const fileInputEl = () => {
    // Scope to the composer card so the global file input on the page (e.g.
    // the avatar uploader in settings) is NOT picked up.
    const card = composerFrame();
    if (card) {
      const inp = card.querySelector('input[type="file"]');
      if (inp) return inp;
    }
    for (const inp of document.querySelectorAll('input[type="file"]')) {
      if (!inp.closest("#zs-root")) return inp;
    }
    return null;
  };
  // The staged preview is an <img> with a blob: src INSIDE the ProseMirror
  // editor. A SENT image lives in the chat turn instead, so scoping to the
  // editor naturally excludes history.
  const pendingPreview = () => {
    const ed = writeEl();
    if (!ed) return null;
    for (const img of ed.querySelectorAll("img")) {
      if (/^blob:/i.test(img.src || "")) return img;
      if (img.alt && /zeroscript_/i.test(img.alt)) return img;
    }
    return null;
  };
  const hasPendingAttachment = () => !!pendingPreview();
  let _imgSeq = 0;
  function tagImages(images) {
    if (images && images.__zsId == null) {
      try { Object.defineProperty(images, "__zsId", { value: ++_imgSeq, enumerable: false }); }
      catch { images.__zsId = ++_imgSeq; }
    }
    return images;
  }
  async function attachImages(images) {
    const inp = fileInputEl();
    if (!inp || !images || !images.length) return false;
    tagImages(images);
    const dt = new DataTransfer();
    images.forEach((img, i) => { try { dt.items.add(fileFromImage(img, i)); } catch {} });
    if (!dt.items.length) return false;
    try {
      inp.files = dt.files;
      inp.dispatchEvent(new Event("change", { bubbles: true }));
    } catch { return false; }
    const ok = await waitFor(hasPendingAttachment, 15000);
    diag("chatgpt.attach.preview", { ok });
    return ok;
  }
  function clearAttachments() {
    try {
      // ChatGPT renders each staged image with a per-image remove control
      // (button[aria-label*="Remove" i] inside the editor). Click each one.
      const ed = writeEl();
      if (!ed) return;
      ed.querySelectorAll('button[aria-label*="emove" i]')
        .forEach((b) => { try { b.click(); } catch {} });
    } catch {}
    _attachedImages = null;
  }

  // ── Sending ─────────────────────────────────────────────────────────────────
  async function typeAndSend(text, images) {
    // Defensive: keep a single text path - truncate ONCE here so the model
    // never sees a half-truncated result echoed back at it.
    const body = truncateForSend(text);

    // Images FIRST: staging mounts the inline image; the ProseMirror editor
    // still drives the text alongside it. Idempotent across the core's up-to-4
    // retries via the _attachedImages identity guard.
    if (images && images.length && images !== _attachedImages) {
      if (hasPendingAttachment()) clearAttachments();
      try {
        const ok = await attachImages(images);
        if (ok) _attachedImages = images;
        diag("chatgpt.tas.attached", { ok, imgId: images.__zsId });
      } catch (e) { diag("chatgpt.tas.attachErr", { msg: String((e && e.message) || e) }); }
    }

    // Write via the ProseMirror editor. execCommand("insertText") is the
    // documented path; the InputEvent fallback handles execCommand-less
    // contexts. Either way the editor's internal state is updated correctly
    // so React enables the send button.
    const editor = writeEl();
    if (!editor) throw new Error("ChatGPT input box not found");
    editor.focus();
    setProseMirrorValue(editor, body);

    const sendReady = () => {
      const b = sendButton();
      return !!b && !b.disabled && b.getAttribute("aria-disabled") !== "true";
    };
    await waitFor(sendReady, 30000);

    // Click and CONFIRM the send took (the editor clears - text AND any
    // staged image - the instant ChatGPT accepts it). Re-click / fall back to
    // Enter until it clears so a swallowed click can't strand the message.
    let sent = false;
    for (let i = 0; i < 6 && !sent; i++) {
      if (sendReady()) {
        try { sendButton().click(); } catch {}
      } else if (!isHardGenerating()) {
        const target = getEditor() || editor;
        const o = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
        target.dispatchEvent(new KeyboardEvent("keydown", o));
        target.dispatchEvent(new KeyboardEvent("keyup", o));
      }
      sent = await waitFor(() => editorText().trim() === "" && !hasPendingAttachment(), 700);
    }
    if (sent) _attachedImages = null;
    diag("chatgpt.tas.sent", { sent, editorLen: editorText().length });
  }

  function stopGeneration() {
    const b = stopButton();
    if (b) { try { b.click(); } catch {} }
  }

  // ── Composer readiness ──────────────────────────────────────────────────────
  // ChatGPT Free = whatever model the user picked (no enforcement). Just gate
  // that the composer is present. If the user is on a non-chat page (the model
  // playground, Sora, image gen, settings) getEditor() returns null and the
  // core shows a "not on a chat" banner.
  function enforceComposer() { if (_locked) applyLock(); return { ready: true }; }
  async function ensureComposerReady(reason) {
    diag("mode_ready", { reason, provider: "chatgpt", ready: !!getEditor() });
    return { ready: !!getEditor() };
  }
  const modeWarning = () => "";

  // A modal dialog (login / settings) is open. Hide the bar so it doesn't
  // intercept dialog buttons (the bar is a real, full-width element over the
  // composer's top edge).
  function overlayBlocking() {
    for (const d of document.querySelectorAll('[role="dialog"]')) {
      if (d.closest("#zs-root")) continue;
      const r = d.getBoundingClientRect();
      if (r.width > 40 && r.height > 40 && r.top < innerHeight && r.bottom > 0) return true;
    }
    return false;
  }
  const captchaPresent = () => false;

  // ── Error / limit detection (site chrome only, never model output) ─────────
  function scanError() {
    try {
      for (const el of document.querySelectorAll(S.errorSurfaces)) {
        if (el.offsetParent === null) continue;
        // Skip toast / alert nodes INSIDE a chat turn - those are model content.
        if (el.closest(S.turn)) continue;
        const t = (el.innerText || "").trim();
        if (t.length > 8 && t.length < 600 && RE.contextLimit.test(t)) return t.slice(0, 240);
      }
    } catch {}
    if (!getEditor()) return "The input box disappeared (session ended?).";
    return null;
  }
  const isTooLongMsg = (text) => RE.tooLong.test(text);
  const isBusyMsg = (text) => RE.busy.test(text);

  // /  = a fresh chat with no conversation id yet → "" (never persisted as
  // "started"). A real conversation is /c/<uuid>.
  const conversationKey = () => {
    const m = /^\/c\/([^\/?#]+)/.exec(location.pathname);
    return m ? "/c/" + m[1] : "";
  };

  // ── User-send interception ──────────────────────────────────────────────────
  // ChatGPT binds Enter inside the ProseMirror editor to "send" (no Shift
  // modifier). We mirror that on document.keydown and on the send-button
  // click - whichever fires first. The send button path also covers voice /
  // mic-driven sends.
  function installSendHooks(handlers) {
    document.addEventListener(
      "keydown",
      (e) => {
        if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
        const editor = getEditor();
        if (!editor || !editor.contains(e.target)) return;
        if (editorText().trim() === "") return;
        if (handlers.isBlocked()) return;
        if (!handlers.isStarted()) {
          if (!chatIsEmpty()) return; // existing conversation → not ours to gate
          handlers.onBlockedAttempt();
          return;
        }
        handlers.onUserMessage(assistantCount());
      },
      true
    );

    document.addEventListener(
      "click",
      (e) => {
        if (!getEditor()) return;
        const btn = e.target && e.target.closest && e.target.closest("button");
        if (!btn) return;
        if (btn.matches(S.stopBtn) || btn.closest(S.stopBtn)) { handlers.onNativeStop(); return; }
        if (!(btn.matches(S.sendBtn) || btn.closest(S.sendBtn))) return;
        if (btn.disabled || btn.getAttribute("aria-disabled") === "true") return;
        if (handlers.isBlocked()) return;
        if (!handlers.isStarted()) {
          if (!chatIsEmpty()) return;
          handlers.onBlockedAttempt();
          return;
        }
        handlers.onUserMessage(assistantCount());
      },
      true
    );
  }

  // ── Tool-block location for camouflage ─────────────────────────────────────
  // ChatGPT renders a command block as a real <pre><code> inside the assistant
  // body. Hide every <pre> carrying a command shape, plus any bare block
  // holding an inline command (ChatGPT sometimes inlines the command without
  // a fence in long replies). React recreates the rendered subtree on stream
  // settle and on the next send, so we also mark the assistant body (its
  // identity survives) with .zs-cmd-mask; the overlay.css rule keeps
  // recreated wrappers hidden.
  const CMD_SHAPE = /"(?:command|tool)"\s*:\s*"|###\s*lua|###mcp_tool###/i;
  function findToolBlockSpot(item /*, chip */) {
    const b = bodyOf(item);
    if (!b) return null;
    let hidAny = null;
    // 1. <pre> wrappers carrying a command.
    b.querySelectorAll(S.codeWrap).forEach((cw) => {
      if (cw.closest(".zs-chip")) return;
      if (CMD_SHAPE.test(cw.textContent || "")) {
        cw.classList.add("zs-tool-hide");
        b.classList.add("zs-cmd-mask");
        hidAny = hidAny || { parent: cw.parentElement, ref: cw };
      }
    });
    // 2. Bare top-level blocks with an inline command (no <pre> inside).
    [...b.children].forEach((el) => {
      if (el.classList.contains("zs-chip") || el.querySelector(S.codeWrap)) return;
      const t = el.textContent || "";
      if (t.length < 600 && CMD_SHAPE.test(t)) {
        el.classList.add("zs-tool-hide");
        b.classList.add("zs-cmd-mask");
        hidAny = hidAny || { parent: el.parentElement, ref: el };
      }
    });
    return hidAny;
  }

  return {
    id: "chatgpt",
    displayName: "ChatGPT",
    // ChatGPT's composer accepts image uploads (hidden input[type=file] in the
    // composer card → staged preview img in the editor → uploaded on send).
    // Vision-capable models read the attached image. The user is free to pick
    // any model; supportsVision stays true so screen_capture is exposed
    // (main.js BLOCKED_TOOLS gate).
    supportsVision: true,
    timings,
    // React reconciles a turn's content subtree on every update, wiping a chip
    // placed inside it. Anchor chips at the turn-element level instead.
    chipAtItemLevel: true,
    chipAnchor,
    chipAppend: true,
    // Turn elements are not virtualized away, so assistantCount() reliably
    // increases for every reply - the core's watcher uses this.
    reliableCounts: true,
    init({ diag: d } = {}) { if (d) diag = d; },
    // turns
    allItems, isUserItem, isAssistantItem, itemText, classifyText,
    assistantCount, userCount, lastAssistant, lastAssistantId, readAssistant,
    streamLen, snapshot,
    // composer / state
    getEditor, editorText, chatIsEmpty, isFreshChat, composerFrame, barAnchor,
    coverTarget,
    coverMaxH: 260,
    setInputLock, typeAndSend, stopGeneration,
    isGenerating, isBusyNow, isHardGenerating,
    enforceComposer, ensureComposerReady, modeWarning, captchaPresent, overlayBlocking,
    turnHalted, findContinueBtn, clickContinueBtn,
    scanError, isTooLongMsg, isBusyMsg,
    // actions
    attachImages, clearAttachments, conversationKey, installSendHooks, findToolBlockSpot,
  };
})();
