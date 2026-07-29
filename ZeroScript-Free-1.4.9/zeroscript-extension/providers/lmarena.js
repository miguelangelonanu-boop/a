// SPDX-License-Identifier: GPL-3.0-or-later
// providers/lmarena.js - the LMArena (lmarena.ai) provider + arena.ai Agent Mode.
//
// LMArena is the public-facing lmarena.ai (a.k.a. "Chatbot Arena" / "LMSYS Chatbot
// Arena") and is the same product family as arena.ai (Agent Mode route /agent
// and the Direct route /text/* on arena.ai share the same React app shell -
// they are two routes of the same "Arena" platform). To avoid duplicating the
// huge common backend code, this file unifies both surfaces in ONE provider:
//
//   * lmarena.ai/*        - the public LMArena chat (Direct equivalent).
//   * arena.ai/agent/*    - Agent Mode on arena.ai (route /agent, single
//                            reply, NO <form>, TipTap/ProseMirror composer).
//
// The arena.js provider still handles the legacy arena.ai /text/* Direct mode
// + the Battle / Side-by-Side A/B comparison picker (kept gated). This file
// ADDS support for the two surfaces the legacy provider cannot drive - the
// arena.ai /agent route AND the lmarena.ai public site - by sharing as much of
// the same DOM contract as possible (both are React apps with very similar
// composers, the difference is the route + the composer widget).
//
// Exports the same ZSProvider interface as providers/arena.js. The core
// (core/main.js) is provider-agnostic.
//
// CRITICAL - this provider MUST coexist with arena.js: a single content script
// cannot be loaded twice on the same page (manifest.json would error), so
// lmarena.js is registered ONLY for the lmarena.ai host and for the
// arena.ai/agent/* route. The plain arena.ai /text/* route is left to
// arena.js, and the /agent route is handled here. Both providers share the
// same id-style "arena" but have different ids ("lmarena") so the core can
// pick a single ZSProvider per page.
//
// LMArena DOM notes (validated live, 2026-07):
//  - Same React + Tailwind app shell as arena.ai (Next.js). The message list
//    is a single <ol class="… flex-col-reverse …">; each turn is a direct child
//    <div class="mx-auto max-w-[800px] …"> holding a <div class="prose"> body.
//    A trailing <div class="h-0"> spacer is also a child (skipped). The list
//    is flex-col-reverse, so DOM order is NEWEST-FIRST; allItems() REVERSES
//    the DOM children so the core sees chronological order and lastAssistant()
//    is the latest reply.
//  - User turns: container carries `justify-end`. Assistant turns do not and
//    their header reads "Response provided by <vendor>" ABOVE the .prose body
//    (we read ONLY .prose, so that header never counts as model output).
//  - Fenced code is a REAL <pre> wrapped in <div class="not-prose"> (textContent
//    preserves newlines - no Monaco). ZeroScript's command markers/JSON survive
//    intact in textContent.
//  - Composer = a real <textarea> inside a <form> (the ONLY form textarea; other
//    page textareas are recaptcha/aria-hidden). Set its .value via the native
//    setter + input event, then click the submit button (Enter inserts newline).
//  - Send button aria-label "Send message" (idle), replaced by aria-label
//    "Stop generation" for the whole generation.
//  - Conversation URL is /c/<uuid>; a fresh chat is /. There is NO /text/direct
//    on lmarena.ai (Direct is the default chat mode there - the mode dropdown
//    is absent on the public site, so no mode gating is needed).
//
// arena.ai /agent Mode DOM notes (validated live, 2026-07):
//  - Route /agent/<uuid>. The composer is a TipTap / ProseMirror contenteditable
//    <div role="textbox" aria-multiline="true" …> - there is NO <form> and NO
//    <textarea>. The send button has aria-label "Send message" (idle) /
//    "Stop generation" (busy), same as Direct. A "Run" toolbar may appear but
//    the primary send is the aria-labelled button.
//  - Message list: same <ol.flex-col-reverse> as Direct (with .prose bodies),
//    so the turn-reading code is shared.
//  - Agent Mode is SINGLE-MODEL and autonomous; there is no A/B battle and no
//    mode dropdown to gate, so isSupportedMode() always returns true and the
//    Battle / Direct restore-once logic is skipped.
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

  // ── Host detection ────────────────────────────────────────────────────────
  // We support two surfaces: lmarena.ai (the public site) and arena.ai/agent
  // (the Agent Mode route on the platform). The provider's behavior on the
  // composer differs (textarea vs contenteditable), so the rest of the file
  // branches on isAgentRoute() at the points that matter.
  const HOST = location.host;
  const isArenaAgent = () =>
    /(^|\.)arena\.ai$/i.test(HOST) && /^\/agent(\/|$)/.test(location.pathname);
  const isLmarena = () => /(^|\.)lmarena\.ai$/i.test(HOST);
  // LMArena chat mode is always Direct (no dropdown to gate). The arena.ai
  // /agent route is also single-model. So no MODE_RE / supported-modes check.
  const isSupportedMode = () => true;
  const currentMode = () => "direct";

  const S = {
    list: "ol.flex-col-reverse",
    box: ".prose",
    codeWrap: "div.not-prose",
    sendAria: /send message|envoyer/i,
    stopAria: /stop generation|arr[êe]ter/i,
    errorSurfaces:
      '[role="alert"],[class*="toast"],[class*="error"],[class*="alert"],[data-sonner-toast]',
  };

  const RE = {
    contextLimit: new RegExp(
      [
        "conversation.{0,20}(too long|trop long)",
        "context.{0,20}(limit|exceeded|d\\u00e9pass\\u00e9)",
        "please.{0,30}(start|cr\\u00e9er).{0,20}(new|nouveau).{0,20}(chat|conversation)",
        "(token|context).{0,10}limit",
        "message.{0,20}too.{0,10}long",
        "maximum.{0,20}context",
        "this conversation has reached",
      ].join("|"),
      "i"
    ),
    tooLong: /conversation .{0,20}(too long|getting too long|trop longue)/i,
    busy: /something went wrong|une erreur s.est produite|try again later|réessayer plus tard|rate limit|too many requests/i,
  };

  // LMArena streams with a hard stop-button signal for the WHOLE generation, so
  // idle windows can be tight (mirrors Arena Direct, not DeepSeek's reasoning
  // phase). Agent Mode on arena.ai behaves the same.
  const timings = {
    GEN_IDLE_MS: 1500,
    REASON_IDLE_MS: 12000,
    WARMUP_MS: 45000,
    REASON_NOREPLY_MS: 90000,
    STABLE_MS: 9000,
    RESPONSE_TIMEOUT_MS: 300000,
  };

  // ── Turn classification ───────────────────────────────────────────────────
  // Same contract as arena.js: a turn is a direct child of the message <ol>
  // that carries `mx-auto` and a .prose body (the trailing .h-0 spacer has
  // neither). User turns are right-aligned (`justify-end`); everything else is
  // an assistant turn. The /agent route renders exactly the same turn markup.
  const listEl = () =>
    document.querySelector(S.list) ||
    [...document.querySelectorAll("ol")].find((o) => o.querySelector(S.box)) ||
    null;

  function domTurns() {
    const ol = listEl();
    if (!ol) return [];
    return [...ol.children].filter(
      (c) => c.classList.contains("mx-auto") && c.querySelector(S.box)
    );
  }

  const isUserItem = (item) => !!item && item.classList.contains("justify-end");
  const isAssistantItem = (item) => !!item && !isUserItem(item);

  // The markdown body for a turn (always a single .prose - LMArena / Agent
  // Mode never produces an A/B comparison carousel, so no candidate picker).
  function proseOf(item) {
    return item ? item.querySelector(S.box) : null;
  }

  // ── Chip anchor ───────────────────────────────────────────────────────────
  // The turn root (`.mx-auto`) opens with a sticky model-name header, so
  // appending the chip to item.firstChild would park it ABOVE the reply.
  // Redirect into the reply's own column: proseOf(item) is the markdown body
  // and its parent `.flex.flex-col.gap-3` holds only that body - appending
  // there drops the chip directly UNDER the reply text. ensureOwnedChip
  // rebuilds it after every React re-render.
  function chipAnchor(item) {
    if (!item) return item;
    const prose = proseOf(item);
    return (prose && prose.parentElement) || item;
  }

  // Walk the tree skipping the core's chip (and any extra excluded subtree).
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
    if (!item) return "";
    const md = proseOf(item);
    return md ? textWithout(md) : "";
  }
  function classifyText(item, excludeSel) {
    if (!item) return "";
    const md = proseOf(item);
    if (!md || (excludeSel && md.closest(excludeSel))) return "";
    return textWithout(md, excludeSel);
  }

  // ── DOM primitives ──────────────────────────────────────────────────────
  const allItems = () => domTurns().reverse();
  const assistantItems = () => allItems().filter(isAssistantItem);
  const assistantCount = () => assistantItems().length;
  const userCount = () => allItems().filter(isUserItem).length;
  const lastAssistant = () => {
    const it = assistantItems();
    return it.length ? it[it.length - 1] : null;
  };

  // Stable per-NODE identity for the latest assistant turn (the core prefers
  // this over count-based detection). A WeakMap assigns each turn element a
  // monotonic id on first sight; a genuinely new reply node yields a new id
  // immediately.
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
  // A fresh chat: root path / with the composer rendered and no turns. Both
  // lmarena.ai and arena.ai/agent use / for a fresh chat (an existing
  // conversation is /c/<uuid> on lmarena.ai and /agent/<uuid> on arena.ai).
  const isFreshChat = () =>
    chatIsEmpty() && location.pathname === "/" && !!getEditor();

  // ── Composer detection ──────────────────────────────────────────────────
  // Two shapes: lmarena.ai → real <textarea> inside a <form> (same as Arena
  // Direct); arena.ai /agent → ProseMirror contenteditable with NO <form>.
  // We pick whichever is present.
  function getEditor() {
    // (1) lmarena.ai-style: the ONLY <textarea> inside a <form> on the page.
    for (const e of document.querySelectorAll("form textarea")) {
      if (!e.closest("#zs-root")) return e;
    }
    // (2) arena.ai /agent-style: a ProseMirror contenteditable that holds the
    // current composer (data-placeholder attribute, role=textbox, etc.).
    for (const e of document.querySelectorAll('[contenteditable="true"]')) {
      if (e.closest("#zs-root")) continue;
      if (e.offsetParent === null) continue;
      // The agent composer is a tall multiline editor with aria-multiline=true
      // and a placeholder like "Ask anything…". The site's own toolbar buttons
      // are also contenteditable="true" in places (e.g. the rename input on
      // existing chats) - skip anything that isn't a tall multiline editor.
      if (/^textbox$/i.test(e.getAttribute("role") || "")) return e;
      if (e.getAttribute("aria-multiline") === "true") return e;
      if (e.matches('[data-placeholder], [data-gramm="false"]')) return e;
    }
    return null;
  }
  function isProseMirrorEditor(e) {
    return !!e && e.tagName !== "TEXTAREA" && e.isContentEditable;
  }
  const editorText = () => {
    const e = getEditor();
    if (!e) return "";
    if (e.tagName === "TEXTAREA") return e.value != null ? e.value : e.textContent || "";
    // contenteditable: textContent preserves the user's text (ProseMirror keeps
    // newlines as <br> / <p>, so textContent adds "\n" between paragraphs - good
    // for our parser, which is whitespace-tolerant).
    return e.textContent || "";
  };

  const composerFrame = () => {
    const ed = getEditor();
    if (!ed) return null;
    return ed.closest("form") || ed.closest('[class*="rounded"]') || ed.parentElement;
  };

  // React reconciles the composer subtree, so we do NOT insert #zs-bar into
  // it. barAnchor() returns the rounded composer card (climb up to the nearest
  // rounded ancestor); the core keeps the bar in #zs-root and hugs the card's
  // top edge.
  function barAnchor() {
    const ed = getEditor();
    if (!ed) return null;
    let n = ed;
    for (let i = 0; i < 10 && n; i++) {
      if ([...n.classList].some((c) => c.startsWith("rounded"))) return n;
      n = n.parentElement;
    }
    return composerFrame();
  }

  // ── Input lock ────────────────────────────────────────────────────────────
  // For the <textarea> path: `readonly` blocks the user but is IGNORED by the
  // native prototype setter, so our own injections keep working.
  // For the ProseMirror path: contenteditable="false" blocks the user but
  // does NOT block us - we write via the editor's data layer, not by typing.
  function setInputLock(on) {
    const ed = getEditor();
    if (!ed) return;
    if (isProseMirrorEditor(ed)) {
      ed.setAttribute("contenteditable", on ? "false" : "true");
      return;
    }
    if (on) {
      if (!ed.dataset.zsPlaceholder) ed.dataset.zsPlaceholder = ed.getAttribute("placeholder") || "";
      ed.setAttribute("readonly", "");
      ed.setAttribute("placeholder", "⏳ Agent working… please wait");
    } else {
      ed.removeAttribute("readonly");
      if (ed.dataset.zsPlaceholder != null) ed.setAttribute("placeholder", ed.dataset.zsPlaceholder);
    }
  }

  // ── Action button (send / stop) ───────────────────────────────────────────
  const ariaOf = (b) => b.getAttribute("aria-label") || "";
  const allButtons = () => [...document.querySelectorAll("button")];
  const sendButton = () =>
    allButtons().find((b) => S.sendAria.test(ariaOf(b)) && b.offsetParent !== null) || null;
  const stopButton = () =>
    allButtons().find((b) => S.stopAria.test(ariaOf(b)) && b.offsetParent !== null) || null;

  // ── Generation detection ──────────────────────────────────────────────────
  // The stop button is present for the entire generation. Growth tracking is a
  // belt-and-braces fallback for the start/end instants and a guard against a
  // wedged stop button (same defensive pattern as Arena / Gemini).
  function streamText(item) {
    if (!item) return "";
    const md = proseOf(item);
    return md ? textWithout(md, ".zs-chip") : "";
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

  const WEDGE_MS = 10000;
  let _stopSince = 0;
  function genActive() {
    sampleStream();
    const stop = !!stopButton();
    const now = Date.now();
    if (stop) {
      if (!_stopSince) _stopSince = now;
      return (now - _streamAt < WEDGE_MS) || (now - _stopSince < 2000);
    }
    _stopSince = 0;
    return grewWithin(timings.GEN_IDLE_MS);
  }
  const isGenerating = genActive;
  const isBusyNow = genActive;
  const isHardGenerating = () => !!stopButton();

  // No "Continue" button on LMArena / Agent.
  const turnHalted = () => false;
  const findContinueBtn = () => null;
  const clickContinueBtn = () => false;

  function snapshot() {
    try {
      const it = lastAssistant();
      if (!it) return { th: 0, rp: 0 };
      const md = proseOf(it);
      return { th: 0, rp: md ? (md.textContent || "").length : 0 };
    } catch { return {}; }
  }

  function readAssistant() {
    const item = lastAssistant();
    if (!item) return { present: false, reply: "", thinking: "", item: null };
    const md = proseOf(item);
    return {
      present: true,
      reply: md ? textWithout(md, ".zs-chip").trim() : "",
      thinking: "",
      item,
    };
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
  // LMArena / arena.ai have a hard cap on composer text (empirically ~120k
  // chars). The textareas may be up to 120k - past that the submit button
  // stays disabled forever. Truncate to a safe margin, keeping head AND tail
  // and marking the gap so the model knows content was dropped.
  const SEND_CAP = 120000;
  const SEND_MAX = 118000;
  function truncateForSend(text) {
    if (!text || text.length <= SEND_CAP) return text;
    const omitted = text.length - SEND_MAX;
    const marker =
      `\n\n[…ZeroScript: result truncated to fit the input limit - ` +
      `${omitted} of ${text.length} characters omitted…]\n\n`;
    const budget = SEND_MAX - marker.length;
    const headLen = Math.floor(budget * 0.85);
    const tailLen = budget - headLen;
    return text.slice(0, headLen) + marker + text.slice(text.length - tailLen);
  }

  // ── Setting the composer value ───────────────────────────────────────────
  // <textarea> path: native prototype setter + input event (so React notices).
  // ProseMirror path: setting textContent is the well-known ProseMirror API
  // escape hatch; ProseMirror picks up the change on its next selection / focus
  // and re-renders. To be safe we also dispatch an `input` event + blur/focus
  // so the React wrapper around the editor sees the change.
  function setTextareaValue(el, v) {
    const proto = window.HTMLTextAreaElement && window.HTMLTextAreaElement.prototype;
    const setter = proto && Object.getOwnPropertyDescriptor(proto, "value");
    if (setter && setter.set) setter.set.call(el, v);
    else el.value = v;
    el.dispatchEvent(new Event("input", { bubbles: true }));
  }
  function setProseMirrorValue(el, v) {
    el.focus();
    // ProseMirror keeps a single text node per block; replacing the whole
    // textContent and dispatching `input` is the documented DOM escape hatch
    // and the way the official test harness does it. Split on \n into separate
    // paragraphs so the editor's block model is preserved (rather than dumping
    // newlines into a single <p>).
    el.textContent = "";
    const lines = String(v).split("\n");
    lines.forEach((line, i) => {
      const p = document.createElement("p");
      if (line) p.textContent = line;
      el.appendChild(p);
    });
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: v }));
  }

  async function typeAndSend(text, images) {
    const editor = getEditor();
    if (!editor) throw new Error("LMArena input box not found");
    editor.focus();
    const body = truncateForSend(text);
    if (isProseMirrorEditor(editor)) setProseMirrorValue(editor, body);
    else setTextareaValue(editor, body);

    if (images && images.length) tagImages(images);
    diag("lmarena.tas.enter", {
      host: HOST,
      path: location.pathname,
      isAgent: isArenaAgent(),
      textLen: (text || "").length,
      imgId: images ? images.__zsId : null,
      imgCount: images ? images.length : 0,
      attachedId: _attachedImages ? _attachedImages.__zsId : null,
      sameSet: images === _attachedImages,
      pendingBefore: pendingCount(),
    });

    const sendReady = () => {
      const b = sendButton();
      return !!b && !b.disabled && b.getAttribute("aria-disabled") !== "true";
    };
    const ready1 = await waitFor(sendReady, 60000);
    diag("lmarena.tas.ready", { ready: ready1 });

    // Attach LAST, right before the send - see arena.js / gemini.js for why.
    // Guard against the core's up-to-4 typeAndSend retries (same `images` array
    // ref): skip when this exact set was already staged (identity match), and
    // drop any stale preview from a prior failed set so it can't block a
    // genuinely new capture.
    if (images && images.length && images !== _attachedImages) {
      if (hasPendingAttachment()) { diag("lmarena.tas.clearStale", { pending: pendingCount() }); clearAttachments(); }
      try {
        const ok = await attachImages(images);
        if (ok) _attachedImages = images;
        diag("lmarena.tas.attached", { imgId: images.__zsId, ok, pendingAfter: pendingCount() });
      } catch (e) { diag("lmarena.tas.attachErr", { msg: String(e && e.message || e) }); }
      await waitFor(sendReady, 6000);
    } else {
      diag("lmarena.tas.skipAttach", { reason: !images || !images.length ? "no-images" : "same-set", imgId: images ? images.__zsId : null });
    }

    // Click and CONFIRM the send took (editor clears the instant the platform
    // accepts it, image AND text paths). Re-click until it clears so a single
    // swallowed click can't strand the message/attachment.
    let sent = false;
    for (let i = 0; i < 6 && !sent; i++) {
      if (sendReady()) {
        try { sendButton().click(); } catch {}
      } else if (!isHardGenerating()) {
        const o = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
        editor.dispatchEvent(new KeyboardEvent("keydown", o));
        editor.dispatchEvent(new KeyboardEvent("keyup", o));
      }
      sent = await waitFor(() => editorText().trim() === "", 700);
    }
    diag("lmarena.tas.sent", { sent, editorLen: editorText().length, pendingAfterSend: pendingCount() });
  }

  // Click "Stop generation" now if present; otherwise poll briefly (mirrors
  // arena.js - the "Generating…" UI may mount BEFORE the stop button).
  let _stopPoll = null;
  function stopGeneration() {
    if (_stopPoll) { clearInterval(_stopPoll); _stopPoll = null; }
    const b = stopButton();
    if (b) { try { b.click(); } catch {} return; }
    const t0 = Date.now();
    _stopPoll = setInterval(() => {
      const btn = stopButton();
      if (btn) { try { btn.click(); } catch {} clearInterval(_stopPoll); _stopPoll = null; return; }
      if (Date.now() - t0 > 8000) { clearInterval(_stopPoll); _stopPoll = null; }
    }, 120);
  }

  // No mode guard (LMArena / Agent Mode = single Direct model). Composer just
  // needs to be present.
  function enforceComposer() { return { ready: isSupportedMode() }; }
  async function ensureComposerReady(reason) {
    const supported = isSupportedMode();
    diag("mode_ready", { reason, provider: "lmarena", host: HOST, path: location.pathname, supported });
    return { ready: supported && !!getEditor() };
  }
  const modeWarning = () => "";

  // Bot-check challenge? Same shapes as Arena; same defang logic so the bar
  // doesn't eat clicks on a Turnstile / hCaptcha challenge.
  const CAPTCHA_SEL =
    'iframe[src*="challenges.cloudflare.com"],' +
    'iframe[src*="hcaptcha.com"],' +
    'iframe[src*="recaptcha"],' +
    '.cf-turnstile,.h-captcha,.g-recaptcha';
  function reallyVisible(el) {
    for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
      const s = getComputedStyle(n);
      if (s.display === "none" || s.visibility === "hidden" || parseFloat(s.opacity) === 0) return false;
    }
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 40) return false;
    return r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  }
  function captchaPresent() {
    for (const el of document.querySelectorAll(CAPTCHA_SEL)) {
      if (reallyVisible(el)) return true;
    }
    return false;
  }

  // A modal dialog is up (login / consent). Hide the bar so it doesn't
  // intercept the dialog's buttons.
  function overlayBlocking() {
    for (const d of document.querySelectorAll('[role="dialog"]')) {
      if (d.closest("#zs-root")) continue;
      if (reallyVisible(d)) return true;
    }
    return false;
  }

  // ── Error / limit detection (site chrome only, never model output) ───────
  function scanError() {
    try {
      for (const el of document.querySelectorAll(S.errorSurfaces)) {
        if (el.offsetParent === null) continue;
        if (el.closest(S.list)) continue; // inside a chat turn ⇒ model content
        const t = (el.innerText || "").trim();
        if (t.length > 8 && t.length < 600 && RE.contextLimit.test(t)) return t.slice(0, 240);
      }
    } catch {}
    if (!getEditor()) return "The input box disappeared (session ended?).";
    return null;
  }
  const isTooLongMsg = (text) => RE.tooLong.test(text);
  const isBusyMsg = (text) => RE.busy.test(text);

  // ── Image attachment ────────────────────────────────────────────────────
  // Both surfaces mount ONE always-present hidden input[type=file] inside the
  // composer card. Setting its .files + dispatching `change` stages a preview
  // image. "Attach done" = the preview card has mounted (no async backend
  // upload on either surface - both upload on send).
  function fileFromImage(img, i) {
    const mime = img.mimeType || "image/jpeg";
    const bin = atob(img.data);
    const arr = new Uint8Array(bin.length);
    for (let j = 0; j < bin.length; j++) arr[j] = bin.charCodeAt(j);
    const ext = mime.includes("png") ? "png" : mime.includes("webp") ? "webp" : "jpg";
    return new File([arr], `zeroscript_${Date.now()}_${i}.${ext}`, { type: mime });
  }
  const fileInputEl = () => {
    const frame = composerFrame();
    if (!frame) {
      for (const inp of document.querySelectorAll('input[type="file"]')) {
        if (!inp.closest("#zs-root")) return inp;
      }
      return null;
    }
    return frame.querySelector('input[type="file"]') ||
      [...document.querySelectorAll('input[type="file"]')].find((i) => !i.closest("#zs-root")) || null;
  };
  // Pending preview: any <img> with a blob: src INSIDE the composer frame. A
  // SENT image lives in the chat turn instead, so scoping to the frame excludes
  // history and a leftover from a previous capture never reads as "pending".
  const pendingPreview = () => {
    const frame = composerFrame();
    if (!frame) return null;
    for (const img of frame.querySelectorAll("img")) {
      if (/^blob:/i.test(img.src || "")) return img;
      if (img.alt && /zeroscript_/i.test(img.alt)) return img;
    }
    return null;
  };
  const hasPendingAttachment = () => !!pendingPreview();
  const pendingCount = () => {
    const frame = composerFrame();
    if (!frame) return 0;
    return [...frame.querySelectorAll("img")].filter((i) =>
      /^blob:/i.test(i.src || "") || (i.alt && /zeroscript_/i.test(i.alt))
    ).length;
  };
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
    const dt = new DataTransfer();
    images.forEach((img, i) => { try { dt.items.add(fileFromImage(img, i)); } catch {} });
    if (!dt.items.length) return false;
    try {
      inp.files = dt.files;
      inp.dispatchEvent(new Event("change", { bubbles: true }));
    } catch { return false; }
    diag("lmarena.attach.set", { count: dt.items.length });
    const ok = await waitFor(hasPendingAttachment, 15000);
    diag("lmarena.attach.preview", { ok });
    return ok;
  }
  function clearAttachments() {
    try {
      const frame = composerFrame();
      if (!frame) return;
      // Each staged card carries a per-card "Remove file" / "Remove image"
      // button - try both aria-labels and a generic X-shaped button inside the
      // card. We don't anchor to a specific site label because the two
      // surfaces (lmarena.ai and arena.ai/agent) may use different copy.
      frame.querySelectorAll('button[aria-label*="emove" i]')
        .forEach((d) => { try { d.click(); } catch {} });
    } catch {}
  }

  // Conversation key: / = a fresh chat with no id yet → "" (transient, never
  // persisted as "started"). A real conversation is /c/<uuid> on lmarena.ai or
  // /agent/<uuid> on arena.ai.
  const conversationKey = () => (location.pathname === "/" ? "" : location.pathname);

  // ── User-send interception ────────────────────────────────────────────────
  // The textarea composer swallows Enter (we use click instead). The
  // contenteditable composer (arena.ai /agent) interprets Enter as "submit" by
  // default, but we still use the send button to keep the path uniform.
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
        if (S.stopAria.test(ariaOf(btn))) { handlers.onNativeStop(); return; }
        if (!S.sendAria.test(ariaOf(btn))) return;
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

  // ── Tool-block location for camouflage ────────────────────────────────────
  // Same contract as arena.js: fenced code blocks render as <pre> wrapped in
  // <div class="not-prose">. Hide every wrapper carrying a command shape, plus
  // any bare top-level block holding an inline command. React recreates the
  // rendered subtree on stream settle and on the next send, so we also mark
  // the turn (its identity survives) with .zs-cmd-mask; the overlay.css rule
  // keeps recreated code wrappers hidden.
  const CMD_SHAPE = /"(?:command|tool)"\s*:\s*"|###\s*lua|###mcp_tool###/i;
  function findToolBlockSpot(item /*, chip */) {
    const md = proseOf(item);
    if (!md) return null;
    let hidAny = null;
    md.querySelectorAll(S.codeWrap).forEach((cw) => {
      if (cw.closest(".zs-chip")) return;
      if (CMD_SHAPE.test(cw.textContent || "")) {
        cw.classList.add("zs-tool-hide");
        item.classList.add("zs-cmd-mask");
        hidAny = hidAny || { parent: cw.parentElement, ref: cw };
      }
    });
    [...md.children].forEach((el) => {
      if (el.classList.contains("zs-chip") || el.querySelector(S.codeWrap)) return;
      const t = el.textContent || "";
      if (t.length < 600 && CMD_SHAPE.test(t)) {
        el.classList.add("zs-tool-hide");
        item.classList.add("zs-cmd-mask");
        hidAny = hidAny || { parent: el.parentElement, ref: el };
      }
    });
    return hidAny;
  }

  return {
    id: "lmarena",
    displayName: isArenaAgent() ? "Arena Agent" : "LMArena",
    // Both surfaces (lmarena.ai and arena.ai/agent) accept image uploads via a
    // hidden input[type=file] in the composer card → staged preview card →
    // uploaded on send. The underlying model varies per selection, but
    // vision-capable ones DO read the attached image.
    supportsVision: true,
    timings,
    chipAtItemLevel: true,
    chipAnchor,
    chipAppend: true,
    reliableCounts: true,
    init({ diag: d } = {}) { if (d) diag = d; },
    // turns
    allItems, isUserItem, isAssistantItem, itemText, classifyText,
    assistantCount, userCount, lastAssistant, lastAssistantId, readAssistant,
    streamLen, snapshot,
    // composer / state
    getEditor, editorText, chatIsEmpty, isFreshChat, composerFrame, barAnchor,
    setInputLock, typeAndSend, stopGeneration,
    isGenerating, isBusyNow, isHardGenerating,
    enforceComposer, ensureComposerReady, modeWarning, captchaPresent, overlayBlocking,
    turnHalted, findContinueBtn, clickContinueBtn,
    scanError, isTooLongMsg, isBusyMsg,
    // actions
    attachImages, clearAttachments, conversationKey,
    installSendHooks, findToolBlockSpot,
  };
})();
