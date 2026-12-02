(function () {
  'use strict';

  /* ------------------------------------------------------------------
   * AI Chat Assistant - browser code
   *  - keeps the conversation in localStorage (survives refresh)
   *  - sends the conversation to /api/chat and shows the AI's answer
   *  - shows a typing indicator, a "slow" notice, and clear errors with Retry
   * ------------------------------------------------------------------ */

  var STORAGE_KEY = 'ai-chat-history-v1';
  var MAX_STORED = 200; // messages kept in the browser
  var MAX_CHARS = 4000; // must match the server limit
  var SLOW_AFTER_MS = 8000; // show "taking longer than usual"
  var CLIENT_TIMEOUT_MS = 45000; // give up waiting after this long

  var $ = function (sel) { return document.querySelector(sel); };
  var els = {
    app: $('#app'),
    messages: $('#messages'),
    thread: $('#thread'),
    empty: $('#empty'),
    form: $('#composer'),
    input: $('#input'),
    send: $('#send'),
    newChat: $('#new-chat'),
    count: $('#count'),
    chips: $('#chips')
  };

  var state = { messages: [], busy: false };

  /* ---------------- small helpers ---------------- */

  function h(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function isTouchDevice() {
    return !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
  }

  function formatTime(ts) {
    try {
      return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    } catch (e) {
      return '';
    }
  }

  function scrollToBottom(instant) {
    var box = els.messages;
    if (instant && box.scrollTo) box.scrollTo({ top: box.scrollHeight, behavior: 'auto' });
    else box.scrollTop = box.scrollHeight;
  }

  /* ---------------- saved history ---------------- */

  function loadHistory() {
    try {
      var raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return [];
      var data = JSON.parse(raw);
      var list = Array.isArray(data) ? data : data && data.messages;
      if (!Array.isArray(list)) return [];
      return list
        .filter(function (m) {
          return m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim();
        })
        .map(function (m) {
          return { role: m.role, content: m.content, ts: Number(m.ts) || Date.now() };
        })
        .slice(-MAX_STORED);
    } catch (e) {
      return [];
    }
  }

  function saveHistory() {
    try {
      window.localStorage.setItem(
        STORAGE_KEY,
        JSON.stringify({ v: 1, messages: state.messages.slice(-MAX_STORED) })
      );
    } catch (e) {
      /* storage full or blocked: the chat still works, it just won't survive a refresh */
    }
  }

  /* ---------------- safe Markdown rendering ----------------
   * AI answers are turned into DOM nodes with textContent only,
   * so nothing the AI writes can inject HTML or scripts.            */

  var INLINE_SRC = '(`[^`\\n]+`)|(\\*\\*[^*\\n]+?\\*\\*)|(\\*[^*\\s][^*\\n]*?\\*)|(\\[[^\\]\\n]+\\]\\(https?:\\/\\/[^\\s)]+\\))';

  function inlineSegment(parent, text) {
    var re = new RegExp(INLINE_SRC, 'g'); // new regex each call: this function is recursive
    var last = 0;
    var m;
    while ((m = re.exec(text))) {
      var token = m[0];
      var end = m.index + token.length;
      if (m.index > last) parent.appendChild(document.createTextNode(text.slice(last, m.index)));
      if (m[1]) {
        parent.appendChild(h('code', '', token.slice(1, -1)));
      } else if (m[2]) {
        var strong = h('strong');
        inlineSegment(strong, token.slice(2, -2));
        parent.appendChild(strong);
      } else if (m[3]) {
        var em = h('em');
        inlineSegment(em, token.slice(1, -1));
        parent.appendChild(em);
      } else if (m[4]) {
        var parts = token.match(/^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/);
        if (parts) {
          var a = h('a', '', parts[1]);
          a.href = parts[2];
          a.target = '_blank';
          a.rel = 'noopener noreferrer';
          parent.appendChild(a);
        } else {
          parent.appendChild(document.createTextNode(token));
        }
      }
      last = end;
    }
    if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
  }

  function inline(parent, text) {
    var lines = String(text).split('\n');
    for (var i = 0; i < lines.length; i++) {
      if (i > 0) parent.appendChild(document.createElement('br'));
      inlineSegment(parent, lines[i]);
    }
  }

  var RE_FENCE = /^\s*```([\w+#.-]*)\s*$/;
  var RE_FENCE_END = /^\s*```\s*$/;
  var RE_HEADING = /^(#{1,6})\s+(.*)$/;
  var RE_UL = /^\s*[-*+]\s+(.*)$/;
  var RE_OL = /^\s*\d+[.)]\s+(.*)$/;
  var RE_QUOTE = /^\s*>\s?(.*)$/;
  var RE_HR = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
  var RE_TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

  function isTableStart(lines, i) {
    return i + 1 < lines.length && lines[i].indexOf('|') !== -1 && RE_TABLE_SEP.test(lines[i + 1]) && lines[i + 1].indexOf('-') !== -1;
  }

  function isBlockStart(lines, i) {
    var line = lines[i];
    return (
      RE_FENCE.test(line) ||
      RE_HEADING.test(line) ||
      RE_UL.test(line) ||
      RE_OL.test(line) ||
      RE_QUOTE.test(line) ||
      RE_HR.test(line) ||
      isTableStart(lines, i)
    );
  }

  function splitRow(row) {
    var r = row.trim();
    if (r.charAt(0) === '|') r = r.slice(1);
    if (r.charAt(r.length - 1) === '|') r = r.slice(0, -1);
    return r.split('|').map(function (c) { return c.trim(); });
  }

  function codeBlock(code, lang) {
    var wrap = h('div', 'codeblock');
    var bar = h('div', 'codebar');
    bar.appendChild(h('span', '', lang || 'code'));
    var copy = h('button', 'copy', 'Copy');
    copy.type = 'button';
    copy.addEventListener('click', function () {
      function done(label) {
        copy.textContent = label;
        setTimeout(function () { copy.textContent = 'Copy'; }, 1500);
      }
      try {
        navigator.clipboard.writeText(code).then(function () { done('Copied!'); }, function () { done('Press Ctrl+C'); });
      } catch (e) {
        done('Press Ctrl+C');
      }
    });
    bar.appendChild(copy);
    var pre = h('pre');
    pre.appendChild(h('code', '', code));
    wrap.appendChild(bar);
    wrap.appendChild(pre);
    return wrap;
  }

  function renderMarkdown(src) {
    var frag = document.createDocumentFragment();
    var lines = String(src).replace(/\r\n?/g, '\n').split('\n');
    var i = 0;

    while (i < lines.length) {
      var line = lines[i];
      var m;

      if ((m = line.match(RE_FENCE))) {
        var buf = [];
        i++;
        while (i < lines.length && !RE_FENCE_END.test(lines[i])) { buf.push(lines[i]); i++; }
        i++; // closing fence (or end of text)
        frag.appendChild(codeBlock(buf.join('\n'), m[1]));
        continue;
      }

      if (!line.trim()) { i++; continue; }

      if (RE_HR.test(line)) {
        frag.appendChild(document.createElement('hr'));
        i++;
        continue;
      }

      if ((m = line.match(RE_HEADING))) {
        var hd = h('p', 'md-h');
        inline(hd, m[2]);
        frag.appendChild(hd);
        i++;
        continue;
      }

      if (isTableStart(lines, i)) {
        var head = splitRow(lines[i]);
        i += 2;
        var table = h('table');
        var thead = h('thead');
        var htr = h('tr');
        head.forEach(function (c) { var th = h('th'); inline(th, c); htr.appendChild(th); });
        thead.appendChild(htr);
        table.appendChild(thead);
        var tbody = h('tbody');
        while (i < lines.length && lines[i].trim() && lines[i].indexOf('|') !== -1) {
          var tr = h('tr');
          splitRow(lines[i]).forEach(function (c) { var td = h('td'); inline(td, c); tr.appendChild(td); });
          tbody.appendChild(tr);
          i++;
        }
        table.appendChild(tbody);
        var tw = h('div', 'table-wrap');
        tw.appendChild(table);
        frag.appendChild(tw);
        continue;
      }

      if (RE_UL.test(line) || RE_OL.test(line)) {
        var ordered = RE_OL.test(line);
        var re = ordered ? RE_OL : RE_UL;
        var list = h(ordered ? 'ol' : 'ul');
        while (i < lines.length && re.test(lines[i])) {
          var li = h('li');
          inline(li, lines[i].match(re)[1]);
          list.appendChild(li);
          i++;
        }
        frag.appendChild(list);
        continue;
      }

      if (RE_QUOTE.test(line)) {
        var q = [];
        while (i < lines.length && RE_QUOTE.test(lines[i])) { q.push(lines[i].match(RE_QUOTE)[1]); i++; }
        var bq = h('blockquote');
        inline(bq, q.join('\n'));
        frag.appendChild(bq);
        continue;
      }

      // paragraph: always consume the current line, then continue until a blank line or a new block
      var para = [line];
      i++;
      while (i < lines.length && lines[i].trim() && !isBlockStart(lines, i)) { para.push(lines[i]); i++; }
      var p = h('p');
      inline(p, para.join('\n'));
      frag.appendChild(p);
    }
    return frag;
  }

  /* ---------------- drawing the conversation ---------------- */

  function messageEl(m) {
    var row = h('div', 'msg ' + m.role);
    if (m.role === 'assistant') {
      var av = h('div', 'avatar', '✦');
      av.setAttribute('aria-hidden', 'true');
      row.appendChild(av);
    }
    var col = h('div', 'col');
    var bubble = h('div', 'bubble');
    if (m.role === 'assistant') bubble.appendChild(renderMarkdown(m.content));
    else bubble.textContent = m.content;
    col.appendChild(bubble);
    col.appendChild(h('div', 'meta', (m.role === 'assistant' ? 'AI · ' : 'You · ') + formatTime(m.ts)));
    row.appendChild(col);
    return row;
  }

  function appendMessage(m) {
    els.thread.appendChild(messageEl(m));
    scrollToBottom();
  }

  function renderAll() {
    var old = els.thread.querySelectorAll('.msg, .error-card');
    for (var i = 0; i < old.length; i++) old[i].remove();
    state.messages.forEach(function (m) { els.thread.appendChild(messageEl(m)); });
    scrollToBottom(true);
  }

  function removeTransient() {
    var items = els.thread.querySelectorAll('.transient');
    for (var i = 0; i < items.length; i++) items[i].remove();
  }

  function updateControls() {
    var hasText = els.input.value.trim().length > 0;
    els.send.disabled = state.busy || !hasText;
    els.newChat.disabled = state.busy || state.messages.length === 0;
    els.empty.hidden = state.messages.length > 0 || state.busy;

    var len = els.input.value.length;
    if (len > MAX_CHARS - 500) {
      els.count.textContent = len + '/' + MAX_CHARS;
      els.count.classList.toggle('warn', len >= MAX_CHARS);
    } else {
      els.count.textContent = '';
    }
  }

  function autosize() {
    var t = els.input;
    t.style.height = 'auto';
    t.style.height = Math.min(t.scrollHeight, 160) + 'px';
  }

  /* ---------------- typing indicator, errors ---------------- */

  function showTyping() {
    var row = h('div', 'msg assistant transient');
    var av = h('div', 'avatar', '✦');
    av.setAttribute('aria-hidden', 'true');
    var col = h('div', 'col');
    var bubble = h('div', 'bubble');
    bubble.setAttribute('role', 'status');
    bubble.setAttribute('aria-label', 'The AI is typing');
    var dots = h('div', 'typing');
    dots.appendChild(h('span'));
    dots.appendChild(h('span'));
    dots.appendChild(h('span'));
    bubble.appendChild(dots);
    col.appendChild(bubble);
    row.appendChild(av);
    row.appendChild(col);
    els.thread.appendChild(row);
    scrollToBottom();
    return {
      setSlow: function () {
        if (col.querySelector('.slow-note')) return;
        col.appendChild(h('div', 'slow-note', 'Still working… the AI is taking longer than usual. Please wait a little more.'));
        scrollToBottom();
      },
      remove: function () { row.remove(); }
    };
  }

  function showError(title, text, canRetry) {
    var card = h('div', 'error-card transient');
    card.setAttribute('role', 'alert');
    var box = h('div', 'err-text');
    box.appendChild(h('strong', '', title));
    box.appendChild(h('span', '', text));
    card.appendChild(box);
    if (canRetry) {
      var btn = h('button', 'retry', 'Try again');
      btn.type = 'button';
      btn.addEventListener('click', function () {
        if (!state.busy) requestReply();
      });
      card.appendChild(btn);
    }
    els.thread.appendChild(card);
    scrollToBottom();
  }

  function ApiError(message, status) {
    this.userMessage = message;
    this.status = status;
  }

  function describeError(err) {
    if (err && err.name === 'AbortError') {
      return ['The AI is too slow right now', 'It did not answer in time. Please try again in a moment.'];
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return ["You're offline", 'Check your internet connection, then press "Try again".'];
    }
    if (err instanceof ApiError) {
      if (err.userMessage) return ["Couldn't get an answer", err.userMessage];
      return ["Couldn't get an answer", 'Something went wrong. Please try again.'];
    }
    return ["Couldn't reach the server", 'Please check your internet connection and try again.'];
  }

  function messageForStatus(status) {
    if (status === 404) return 'The chat service was not found. If you own this site, check that the /api folder was deployed.';
    if (status === 429) return 'The AI service is busy right now. Please wait a few seconds and try again.';
    if (status === 413) return 'That message is too large.';
    if (status >= 500) return 'The AI service had a problem. Please try again in a moment.';
    return 'Something went wrong. Please try again.';
  }

  /* ---------------- talking to the AI ---------------- */

  async function requestReply() {
    if (state.busy) return;
    var last = state.messages[state.messages.length - 1];
    if (!last || last.role !== 'user') return;

    state.busy = true;
    removeTransient();
    updateControls();
    var typing = showTyping();

    var controller = new AbortController();
    var slowTimer = setTimeout(typing.setSlow, SLOW_AFTER_MS);
    var hardTimer = setTimeout(function () { controller.abort(); }, CLIENT_TIMEOUT_MS);

    try {
      var res = await fetch('api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: state.messages.map(function (m) { return { role: m.role, content: m.content }; })
        }),
        signal: controller.signal
      });

      var data = null;
      try { data = await res.json(); } catch (e) { data = null; }

      if (!res.ok) {
        var serverMsg = data && typeof data.message === 'string' ? data.message : '';
        throw new ApiError(serverMsg || messageForStatus(res.status), res.status);
      }
      if (!data || typeof data.reply !== 'string' || !data.reply.trim()) {
        throw new ApiError('The AI sent back an empty answer. Please try again.', res.status);
      }

      typing.remove();
      var answer = { role: 'assistant', content: data.reply, ts: Date.now() };
      state.messages.push(answer);
      saveHistory();
      appendMessage(answer);
    } catch (err) {
      typing.remove();
      var info = describeError(err);
      showError(info[0], info[1], true);
    } finally {
      clearTimeout(slowTimer);
      clearTimeout(hardTimer);
      state.busy = false;
      updateControls();
      if (!isTouchDevice()) els.input.focus();
    }
  }

  async function sendMessage(text) {
    text = String(text || '').trim();
    if (!text || state.busy) return;
    if (text.length > MAX_CHARS) text = text.slice(0, MAX_CHARS);

    removeTransient();
    var m = { role: 'user', content: text, ts: Date.now() };
    state.messages.push(m);
    saveHistory();
    appendMessage(m);

    els.input.value = '';
    autosize();
    updateControls();
    await requestReply();
  }

  /* ---------------- events ---------------- */

  els.form.addEventListener('submit', function (e) {
    e.preventDefault();
    sendMessage(els.input.value);
  });

  els.input.addEventListener('input', function () {
    autosize();
    updateControls();
  });

  // Enter sends on computers (Shift+Enter = new line). On phones Enter adds a new line; use the Send button.
  els.input.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !isTouchDevice()) {
      e.preventDefault();
      sendMessage(els.input.value);
    }
  });

  // keep the keyboard open when tapping Send
  els.send.addEventListener('pointerdown', function (e) { e.preventDefault(); });

  els.chips.addEventListener('click', function (e) {
    var chip = e.target.closest ? e.target.closest('.chip') : null;
    if (chip) sendMessage(chip.textContent);
  });

  var confirmTimer = null;
  function resetNewChatButton() {
    clearTimeout(confirmTimer);
    els.newChat.classList.remove('confirm');
    els.newChat.textContent = 'New chat';
  }

  els.newChat.addEventListener('click', function () {
    if (state.busy || !state.messages.length) return;
    if (!els.newChat.classList.contains('confirm')) {
      els.newChat.classList.add('confirm');
      els.newChat.textContent = 'Tap again to clear';
      confirmTimer = setTimeout(resetNewChatButton, 3500);
      return;
    }
    resetNewChatButton();
    state.messages = [];
    try { window.localStorage.removeItem(STORAGE_KEY); } catch (e) { /* ignore */ }
    removeTransient();
    renderAll();
    updateControls();
    els.input.focus();
  });

  // When the phone keyboard opens, make sure the Send box stays visible.
  if (window.visualViewport) {
    var vv = window.visualViewport;
    var fitToViewport = function () {
      var covered = window.innerHeight - vv.height;
      if (vv.scale <= 1.01 && covered > 120) {
        els.app.style.height = Math.round(vv.height) + 'px';
        window.scrollTo(0, 0);
      } else {
        els.app.style.height = '';
      }
      scrollToBottom(true);
    };
    vv.addEventListener('resize', fitToViewport);
  }

  /* ---------------- start ---------------- */

  state.messages = loadHistory();
  renderAll();
  updateControls();
  autosize();

  // A saved chat that ends with a question that never got an answer (e.g. the page was closed mid-request)
  var lastMsg = state.messages[state.messages.length - 1];
  if (lastMsg && lastMsg.role === 'user') {
    showError('Your last message has no answer yet', 'The reply may have been interrupted. Press "Try again" to get it.', true);
  }

  if (!isTouchDevice()) els.input.focus();
})();
