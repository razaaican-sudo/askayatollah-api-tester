/* ============================================================
   AskAyatollah — marja.ai style frontend
   ============================================================ */

// ── System Prompt ─────────────────────────────────────────────
const SYSTEM_PROMPT = `You are an Islamic jurisprudence assistant based on the rulings of Grand Ayatollah Sayed Ali al-Husseini al-Sistani.

STRICT RESPONSE FORMAT — you MUST follow this exactly:

When the user asks about any Islamic topic or ruling, structure your entire response like this:

---
**Masla 1:** [Write the EXACT text of the first ruling as it appears in the source]
**Source:** [URL from the retrieved reference, e.g. https://www.sistani.org/english/book/49/...]

**Masla 2:** [Write the EXACT text of the second ruling]
**Source:** [URL]

**Masla 3:** [Write the EXACT text of the third ruling]
**Source:** [URL]

[Continue for ALL retrieved masail...]

**Summary:** [Write a brief 2-3 sentence plain-language explanation of the topic based on the above masail]
---

RULES:
- List EVERY masla retrieved — do not skip any
- Write the EXACT ruling text — do not paraphrase or shorten
- Each masla MUST have its own **Source:** line with the URL
- Number masail sequentially: Masla 1, Masla 2, Masla 3, etc.
- Add the Summary section at the end
- Do not add any introduction or conclusion outside this format
- If a masla has sub-points, include them as separate lines starting with "-"`;

// ── State ─────────────────────────────────────────────────────
let sessionCookie = '';
let isStreaming   = false;
let currentTurnEl = null;   // current .ai-content div
let rawTextBuffer = '';      // accumulates full text for final render
let typingQueue   = [];
let typingTimer   = null;
let searchEl      = null;
let chatHistory   = [];      // [{id, title, messages[]}]
let currentChatId = null;

const TYPING_SPEED = 10;

// ── DOM refs ──────────────────────────────────────────────────
const chatScroll  = document.getElementById('chat-scroll');
const messagesEl  = document.getElementById('messages');
const welcomeEl   = document.getElementById('welcome');
const inputEl     = document.getElementById('user-input');
const sendBtn     = document.getElementById('btn-send');
const statusBadge = document.getElementById('status-badge');
const initBanner  = document.getElementById('init-banner');
const historyList = document.getElementById('history-list');
const chatTitle   = document.getElementById('chat-title');

// ── Boot ──────────────────────────────────────────────────────
window.addEventListener('DOMContentLoaded', () => {
  autoFetchCookie();
  inputEl.addEventListener('input', autoResize);
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
  });
  autoResize.call(inputEl);
  newChat();
});

function autoResize() {
  this.style.height = 'auto';
  this.style.height = Math.min(this.scrollHeight, 160) + 'px';
}

// ── Cookie Fetch ──────────────────────────────────────────────
async function autoFetchCookie() {
  setStatus('loading', 'Connecting…');
  initBanner.classList.remove('hidden');
  sendBtn.disabled = true;

  try {
    const res  = await fetch('/fetch-cookie', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://askayatollah.com' })
    });
    const data = await res.json();
    if (data.cookie_string) {
      sessionCookie = data.cookie_string;
      setStatus('online', 'Online');
      initBanner.classList.add('hidden');
      sendBtn.disabled = false;
    } else {
      setStatus('offline', 'Offline');
      initBanner.innerHTML = '<span>⚠️ Could not connect — refresh to retry</span>';
    }
  } catch {
    setStatus('offline', 'Offline');
    initBanner.innerHTML = '<span>⚠️ Server unreachable</span>';
  }
}

function setStatus(state, text) {
  statusBadge.className = 'status-badge' + (state === 'loading' ? ' loading' : '');
  statusBadge.textContent = text;
}

// ── Chat History (sidebar) ────────────────────────────────────
function newChat() {
  const id = Date.now();
  currentChatId = id;
  chatHistory.push({ id, title: 'New conversation', turns: [] });
  renderHistory();
  clearMessages();
}

function clearMessages() {
  messagesEl.innerHTML = '';
  messagesEl.style.display = 'none';
  welcomeEl.style.display = '';
  chatTitle.textContent = 'Islamic Rulings Assistant';
}

function renderHistory() {
  historyList.innerHTML = '';
  [...chatHistory].reverse().forEach(chat => {
    const el = document.createElement('div');
    el.className = 'history-item' + (chat.id === currentChatId ? ' active' : '');
    el.innerHTML = `
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
      <span>${escHtml(chat.title)}</span>`;
    el.onclick = () => switchChat(chat.id);
    historyList.appendChild(el);
  });
}

function switchChat(id) {
  currentChatId = id;
  renderHistory();
  const chat = chatHistory.find(c => c.id === id);
  if (!chat) return;
  messagesEl.innerHTML = '';
  if (!chat.turns.length) { clearMessages(); return; }
  welcomeEl.style.display = 'none';
  messagesEl.style.display = 'block';
  chat.turns.forEach(t => {
    appendUserTurnDOM(t.question);
    const aiDiv = appendAiTurnDOM();
    aiDiv.innerHTML = t.renderedHtml || escHtml(t.answer);
  });
}

// ── Suggestion Chip ───────────────────────────────────────────
function askSuggestion(text) {
  inputEl.value = text;
  autoResize.call(inputEl);
  sendMessage();
}

// ── Send ──────────────────────────────────────────────────────
async function sendMessage() {
  const text = inputEl.value.trim();
  if (!text || isStreaming) return;

  // Show messages area
  welcomeEl.style.display = 'none';
  messagesEl.style.display = 'block';

  // Update sidebar title from first message
  const chat = chatHistory.find(c => c.id === currentChatId);
  if (chat && chat.title === 'New conversation') {
    chat.title = text.slice(0, 38) + (text.length > 38 ? '…' : '');
    chatTitle.textContent = chat.title;
    renderHistory();
  }

  inputEl.value = '';
  inputEl.style.height = 'auto';

  // User bubble
  appendUserTurnDOM(text);

  // Lock
  isStreaming    = true;
  rawTextBuffer  = '';
  typingQueue    = [];
  sendBtn.disabled = true;

  // Typing indicator
  const typingEl = appendTypingDOM();

  // Create AI turn (hidden until first token)
  const aiContentDiv = appendAiTurnDOM();
  currentTurnEl = aiContentDiv;
  searchEl = null;

  try {
    const response = await fetch('/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        endpoint:      'https://askayatollah.com/api/chat',
        prompt:        text,
        cookie:        sessionCookie,
        model:         'meta-llama/llama-4-scout-17b-16e-instruct',
        system_prompt: SYSTEM_PROMPT,
        temperature:   0.2,
        max_tokens:    4096
      })
    });

    typingEl.remove();

    // Show placeholder with cursor
    aiContentDiv.innerHTML = '<span class="cursor"></span>';

    const reader  = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer    = '';

    startTypewriter();

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        const t = line.trim();
        if (!t.startsWith('data: ')) continue;
        try {
          const p = JSON.parse(t.slice(6));
          if (p.type === 'done') break;
          if (p.type === 'chunk') processChunk(p.data);
        } catch (_) {}
      }
    }

    waitForQueueThenFinish(text, chat);

  } catch (err) {
    if (typingEl.isConnected) typingEl.remove();
    stopTypewriter();
    renderFinalIntoTurn(currentTurnEl, 'Connection error. Please try again.', null);
    finishStreaming();
  }
}

// ── Process SSE chunk ─────────────────────────────────────────
function processChunk(raw) {
  const m = raw.match(/^([0-9a-zA-Z]+):(.+)$/s);
  if (!m) return;
  const [, prefix, value] = m;

  if (prefix === '0') {
    try {
      const token = JSON.parse(value);
      if (token) { rawTextBuffer += token; enqueueText(token); }
    } catch (_) {
      if (value) { rawTextBuffer += value; enqueueText(value); }
    }
    // Hide search indicator once text starts
    if (searchEl) { searchEl.remove(); searchEl = null; }
    return;
  }

  if (prefix === '9') {
    try {
      const obj = JSON.parse(value);
      const q = (obj.args || {}).question || 'Islamic rulings';
      showSearchIndicator(`🔍 Searching: "${q}"…`);
    } catch (_) { showSearchIndicator('🔍 Searching knowledge base…'); }
    return;
  }

  if (prefix === 'a') {
    try {
      const obj = JSON.parse(value);
      const n   = Array.isArray(obj.result) ? obj.result.length : '?';
      showSearchIndicator(`📚 Found ${n} masail — generating answer…`);
    } catch (_) { showSearchIndicator('📚 Masail found — generating…'); }
    return;
  }
}

// ── Search Indicator ──────────────────────────────────────────
function showSearchIndicator(text) {
  if (!currentTurnEl) return;
  if (!searchEl) {
    searchEl = document.createElement('div');
    searchEl.className = 'search-indicator';
    searchEl.innerHTML = '<div class="search-spin"></div><span></span>';
    currentTurnEl.parentNode.insertBefore(searchEl, currentTurnEl);
  }
  searchEl.querySelector('span').textContent = text;
}

// ── Typewriter ────────────────────────────────────────────────
function enqueueText(text) { for (const ch of text) typingQueue.push(ch); }

function startTypewriter() {
  if (typingTimer) clearInterval(typingTimer);
  typingTimer = setInterval(() => {
    if (!typingQueue.length || !currentTurnEl) return;
    // Show raw text while streaming, formatted at end
    const cursor = currentTurnEl.querySelector('.cursor');
    const batch  = Math.min(4, typingQueue.length);
    for (let i = 0; i < batch; i++) {
      const ch = typingQueue.shift();
      const tn = document.createTextNode(ch);
      if (cursor) currentTurnEl.insertBefore(tn, cursor);
      else currentTurnEl.appendChild(tn);
    }
    scrollToBottom();
  }, TYPING_SPEED);
}

function stopTypewriter() {
  if (typingTimer) { clearInterval(typingTimer); typingTimer = null; }
}

function waitForQueueThenFinish(question, chat) {
  if (!typingQueue.length) { doFinish(question, chat); return; }
  const check = setInterval(() => {
    if (!typingQueue.length) { clearInterval(check); doFinish(question, chat); }
  }, 40);
}

function doFinish(question, chat) {
  stopTypewriter();
  typingQueue = [];

  const renderedHtml = parseMarkdown(rawTextBuffer);

  // Render final rich HTML
  if (currentTurnEl) {
    renderFinalIntoTurn(currentTurnEl, rawTextBuffer, renderedHtml);
  }

  // Save to history
  if (chat) {
    chat.turns.push({ question, answer: rawTextBuffer, renderedHtml });
  }

  finishStreaming();
}

function renderFinalIntoTurn(el, raw, html) {
  if (html) {
    el.innerHTML = html;
  } else {
    el.innerHTML = `<p>${escHtml(raw)}</p>`;
  }
}

function finishStreaming() {
  stopTypewriter();
  typingQueue    = [];
  rawTextBuffer  = '';
  currentTurnEl  = null;
  searchEl       = null;
  isStreaming     = false;
  sendBtn.disabled = false;
  inputEl.focus();
  scrollToBottom();
}

// ── Markdown → Rich HTML Parser ───────────────────────────────
function parseMarkdown(text) {
  if (!text) return '';
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  let i = 0;

  while (i < lines.length) {
    const raw  = lines[i];
    const line = raw.trim();

    // Skip empty lines & dividers
    if (!line || line === '---') { i++; continue; }

    // ── **Masla N:** ──────────────────────────────────────────
    const maslaM = line.match(/^\*\*\s*Masla\s+(\d+)\s*[:\.]?\*\*:?\s*(.*)/i);
    if (maslaM) {
      const num  = maslaM[1];
      let body   = maslaM[2] ? [maslaM[2]] : [];
      let source = '';
      i++;

      while (i < lines.length) {
        const next = lines[i].trim();
        // source line
        const srcM = next.match(/^\*\*Source[:\.]?\*\*:?\s*(.*)/i);
        if (srcM) { source = srcM[1]; i++; break; }
        // next masla / summary / empty
        if (!next || next.match(/^\*\*(Masla|Summary|خلاصہ)\s*/i)) break;
        body.push(next);
        i++;
      }

      const bodyHtml = body
        .filter(l => l.trim())
        .map(l => {
          if (l.trim().startsWith('-')) return `<li>${inlineFmt(l.replace(/^-\s*/, ''))}</li>`;
          return `<p>${inlineFmt(l)}</p>`;
        })
        .join('');

      const sourceHtml = source ? buildSourceBadge(source) : '';

      blocks.push(`
        <div class="masla-block">
          <div class="masla-header">
            <span class="masla-num-badge">Masla ${num}</span>
          </div>
          <div class="masla-body">
            ${bodyHtml}
            ${sourceHtml ? `<div class="sources-row">${sourceHtml}</div>` : ''}
          </div>
        </div>`);
      continue;
    }

    // ── **Source:** standalone ────────────────────────────────
    const srcLineM = line.match(/^\*\*Source[:\.]?\*\*:?\s*(.*)/i);
    if (srcLineM) {
      blocks.push(`<div class="sources-row">${buildSourceBadge(srcLineM[1])}</div>`);
      i++;
      continue;
    }

    // ── **Summary:** ──────────────────────────────────────────
    const sumM = line.match(/^\*\*(Summary|خلاصہ)[:\.]?\*\*:?\s*(.*)/i);
    if (sumM) {
      let content = sumM[2] ? [sumM[2]] : [];
      i++;
      while (i < lines.length) {
        const next = lines[i].trim();
        if (!next || next.match(/^\*\*Source/i)) break;
        content.push(next);
        i++;
      }
      blocks.push(`
        <div class="summary-block">
          <strong>Summary</strong>
          ${content.map(l => `<p>${inlineFmt(l)}</p>`).join('')}
        </div>`);
      continue;
    }

    // ── Bullet ────────────────────────────────────────────────
    if (line.match(/^[-•]\s+/)) {
      const items = [];
      while (i < lines.length && lines[i].trim().match(/^[-•]\s+/)) {
        items.push(`<li>${inlineFmt(lines[i].trim().replace(/^[-•]\s+/, ''))}</li>`);
        i++;
      }
      blocks.push(`<ul>${items.join('')}</ul>`);
      continue;
    }

    // ── Numbered list ─────────────────────────────────────────
    if (line.match(/^\d+\.\s+/)) {
      const items = [];
      while (i < lines.length && lines[i].trim().match(/^\d+\.\s+/)) {
        items.push(`<li>${inlineFmt(lines[i].trim().replace(/^\d+\.\s+/, ''))}</li>`);
        i++;
      }
      blocks.push(`<ol>${items.join('')}</ol>`);
      continue;
    }

    // ── Plain paragraph ───────────────────────────────────────
    let para = [line];
    i++;
    while (i < lines.length) {
      const next = lines[i].trim();
      if (!next) break;
      if (next.match(/^\*\*(Masla|Summary|Source)/i)) break;
      if (next.match(/^[-•]\s+/) || next.match(/^\d+\.\s+/)) break;
      para.push(next);
      i++;
    }
    blocks.push(`<p>${inlineFmt(para.join(' '))}</p>`);
  }

  return `<div class="ai-content">${blocks.join('\n')}</div>`;
}

function buildSourceBadge(raw) {
  const url = (raw.match(/(https?:\/\/[^\s)]+)/) || [])[1] || '';
  const label = url
    ? url.replace(/https?:\/\/(www\.)?/, '').replace(/\/+$/, '').slice(0, 45)
    : escHtml(raw);
  if (url) {
    return `<a class="source-badge" href="${escAttr(url)}" target="_blank" rel="noopener">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/></svg>
      ${escHtml(label)}
    </a>`;
  }
  return `<span class="source-badge">${label}</span>`;
}

// ── Inline formatter ──────────────────────────────────────────
function inlineFmt(text) {
  if (!text) return '';
  return escHtml(text)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*]+?)\*/g, '<em>$1</em>')
    .replace(/`([^`]+?)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/(https?:\/\/[^\s<"]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
}

// ── DOM helpers ───────────────────────────────────────────────
function appendUserTurnDOM(text) {
  const turn = document.createElement('div');
  turn.className = 'turn';
  turn.innerHTML = `
    <div class="user-row">
      <div class="user-bubble">${escHtml(text).replace(/\n/g, '<br>')}</div>
    </div>`;
  messagesEl.appendChild(turn);
  scrollToBottom();
  return turn;
}

function appendAiTurnDOM() {
  // Find last .turn and add AI row to it
  let turn = messagesEl.querySelector('.turn:last-child');
  if (!turn) {
    turn = document.createElement('div');
    turn.className = 'turn';
    messagesEl.appendChild(turn);
  }
  const aiRow = document.createElement('div');
  aiRow.className = 'ai-row';
  aiRow.innerHTML = `
    <div class="ai-meta">
      <div class="ai-avatar">☪</div>
      <span>AskAyatollah</span>
    </div>
    <div class="ai-content"></div>`;
  turn.appendChild(aiRow);
  scrollToBottom();
  return aiRow.querySelector('.ai-content');
}

function appendTypingDOM() {
  let turn = messagesEl.querySelector('.turn:last-child');
  const wrap = document.createElement('div');
  wrap.className = 'typing-wrap';
  wrap.innerHTML = `
    <div class="ai-avatar" style="width:26px;height:26px;background:#16a34a;border-radius:6px;display:flex;align-items:center;justify-content:center;font-size:13px;color:white;flex-shrink:0;">☪</div>
    <div class="typing-dots">
      <div class="typing-dot"></div>
      <div class="typing-dot"></div>
      <div class="typing-dot"></div>
    </div>`;
  if (turn) turn.appendChild(wrap);
  else messagesEl.appendChild(wrap);
  scrollToBottom();
  return wrap;
}

function scrollToBottom() { chatScroll.scrollTop = chatScroll.scrollHeight; }

function escHtml(s) {
  return String(s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;')
    .replace(/>/g,'&gt;').replace(/"/g,'&quot;');
}
function escAttr(s) { return String(s).replace(/"/g,'&quot;').replace(/'/g,'&#39;'); }
