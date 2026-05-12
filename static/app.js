/* =============================================
   LLM API Tester — AskAyatollah Edition
   ============================================= */

let currentReader = null;
let sessionEntries = [];
let currentEntry = null;
let chunkCount = 0;
let startTime = null;
let elapsedInterval = null;
let activeTab = 'rendered';

// ── Format Toggle ──────────────────────────────────────────────
document.getElementById('payload-format').addEventListener('change', function () {
    const customGroup = document.getElementById('custom-payload-group');
    customGroup.style.display = this.value === 'custom' ? 'block' : 'none';
});

// ── Extra Headers ──────────────────────────────────────────────
let headerRowCount = 0;

function addHeaderRow(key = '', value = '') {
    const list = document.getElementById('extra-headers-list');
    const id = ++headerRowCount;
    const row = document.createElement('div');
    row.className = 'header-row';
    row.id = `header-row-${id}`;
    row.innerHTML = `
        <input type="text" placeholder="Header-Name" value="${escapeHtml(key)}" data-role="key" spellcheck="false">
        <input type="text" placeholder="value" value="${escapeHtml(value)}" data-role="val" spellcheck="false">
        <button class="btn-remove-header" onclick="removeHeaderRow(${id})" title="Remove">×</button>
    `;
    list.appendChild(row);
}

function removeHeaderRow(id) {
    const row = document.getElementById(`header-row-${id}`);
    if (row) row.remove();
}

function getExtraHeaders() {
    const headers = {};
    document.querySelectorAll('#extra-headers-list .header-row').forEach(row => {
        const key = row.querySelector('[data-role="key"]').value.trim();
        const val = row.querySelector('[data-role="val"]').value.trim();
        if (key) headers[key] = val;
    });
    return headers;
}

// ── Playwright Cookie Fetcher ──────────────────────────────────
async function fetchCookiePlaywright() {
    const url = document.getElementById('pw-url').value.trim() || 'https://askayatollah.com';
    const btn = document.getElementById('btn-pw');
    const pwLabel = document.getElementById('pw-label');
    const pwSpinner = document.getElementById('pw-spinner');
    const pwStatus = document.getElementById('pw-status');

    // UI: loading state
    btn.disabled = true;
    pwLabel.style.display = 'none';
    pwSpinner.style.display = 'flex';
    pwStatus.style.display = 'block';
    pwStatus.className = 'pw-status loading';
    pwStatus.textContent = '⏳ Launching headless Chromium and loading ' + url + ' …';

    try {
        const res = await fetch('/fetch-cookie', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url })
        });

        const data = await res.json();

        if (data.error) {
            pwStatus.className = 'pw-status error';
            pwStatus.textContent = '❌ ' + data.error;
            showToast('❌ Cookie fetch failed: ' + data.error);
            return;
        }

        // Auto-fill cookie field
        if (data.cookie_string) {
            document.getElementById('cookie').value = data.cookie_string;
            setStatus('idle', 'Cookie loaded');
        }

        // Show cookie summary
        const cookieCount = (data.cookies || []).length;
        const sessionCookie = (data.cookies || []).find(c => c.name.includes('session') || c.name.includes('__clerk') || c.name.startsWith('__'));
        const summary = sessionCookie
            ? `✅ ${cookieCount} cookies loaded · Session: ${sessionCookie.name}=...${sessionCookie.value.slice(-8)}`
            : `✅ ${cookieCount} cookies loaded`;

        pwStatus.className = 'pw-status success';
        pwStatus.innerHTML = `${summary}<br><small>Collected at ${data.collected_at}</small>`;
        showToast('✅ Session cookie loaded automatically!');

    } catch (err) {
        pwStatus.className = 'pw-status error';
        pwStatus.textContent = '❌ Network error: ' + err.message;
        showToast('❌ ' + err.message);
    } finally {
        btn.disabled = false;
        pwLabel.style.display = 'flex';
        pwSpinner.style.display = 'none';
    }
}

// ── Tabs ───────────────────────────────────────────────────────
function switchTab(tab) {
    activeTab = tab;
    document.getElementById('output-rendered').style.display = tab === 'rendered' ? 'block' : 'none';
    document.getElementById('output-raw').style.display = tab === 'raw' ? 'block' : 'none';
    document.getElementById('tab-rendered').classList.toggle('active', tab === 'rendered');
    document.getElementById('tab-raw').classList.toggle('active', tab === 'raw');
}

// ── Status helpers ─────────────────────────────────────────────
function setStatus(state, text) {
    const pill = document.getElementById('status-pill');
    const label = document.getElementById('status-text');
    pill.className = `status-pill ${state}`;
    label.textContent = text;
}

function setMetric(id, val) {
    document.getElementById(id).textContent = val;
}

// ── Main Send ──────────────────────────────────────────────────
async function sendPrompt() {
    const endpoint = document.getElementById('endpoint').value.trim();
    const prompt = document.getElementById('prompt').value.trim();
    const cookie = document.getElementById('cookie').value.trim();
    const model = document.getElementById('model').value.trim();
    const systemPrompt = document.getElementById('system-prompt').value.trim();
    const temperature = document.getElementById('temperature').value;
    const maxTokens = document.getElementById('max-tokens').value;
    const payloadFormat = document.getElementById('payload-format').value;
    const customPayload = document.getElementById('custom-payload').value.trim();
    const extraHeaders = getExtraHeaders();

    if (!endpoint) { showToast('⚠️ Please enter an API endpoint', 'warn'); return; }
    if (!prompt && payloadFormat !== 'custom') { showToast('⚠️ Please enter a prompt', 'warn'); return; }

    if (!cookie) {
        const proceed = confirm('No session cookie set.\n\nFor askayatollah.com you need the __session cookie.\n\nClick OK to send anyway, or Cancel to fetch the cookie first.');
        if (!proceed) return;
    }

    setStatus('streaming', 'Connecting…');
    setMetric('metric-status', '…');
    setMetric('metric-chunks', '0');
    setMetric('metric-elapsed', '0.00s');
    setMetric('metric-speed', '—');

    document.getElementById('btn-send').disabled = true;
    document.getElementById('send-label').style.display = 'none';
    document.getElementById('send-spinner').style.display = 'flex';
    document.getElementById('btn-stop').style.display = 'flex';

    const renderedOut = document.getElementById('output-rendered');
    const rawOut = document.getElementById('output-raw');
    renderedOut.className = 'output-area streaming cursor-blink';
    renderedOut.textContent = '';
    rawOut.textContent = '';
    document.getElementById('response-headers').textContent = '—';

    chunkCount = 0;
    startTime = Date.now();

    elapsedInterval = setInterval(() => {
        const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
        setMetric('metric-elapsed', elapsed + 's');
        if (chunkCount > 0) {
            const speed = (chunkCount / ((Date.now() - startTime) / 1000)).toFixed(1);
            setMetric('metric-speed', speed + '/s');
        }
    }, 200);

    currentEntry = {
        startedAt: new Date().toISOString(),
        request: { endpoint, model, prompt, cookie: cookie ? '[PRESENT]' : '[NONE]', systemPrompt, temperature, maxTokens, payloadFormat },
        response: { statusCode: null, headers: {}, chunks: [] }
    };

    try {
        const response = await fetch('/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                endpoint, prompt, cookie, model,
                system_prompt: systemPrompt,
                temperature, max_tokens: maxTokens,
                payload_format: payloadFormat,
                custom_payload: customPayload,
                extra_headers: extraHeaders
            })
        });

        if (!response.ok) {
            const errText = await response.text();
            throw new Error(`Server error ${response.status}: ${errText}`);
        }

        currentReader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let streamDone = false;

        while (true) {
            // ── Null guard: reader may have been cleared by stopStream() ──
            if (!currentReader) break;

            let done, value;
            try {
                ({ done, value } = await currentReader.read());
            } catch (readErr) {
                // Reader was cancelled (stopStream) or connection dropped
                break;
            }
            if (done) break;

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop(); // keep incomplete last line

            for (const line of lines) {
                const trimmed = line.trim();
                if (!trimmed) continue;

                // Always show raw frames in Raw SSE tab
                rawOut.textContent += trimmed + '\n';
                rawOut.scrollTop = rawOut.scrollHeight;

                if (trimmed.startsWith('data: ')) {
                    const payload = trimmed.slice(6);
                    if (payload === '[DONE]') {
                        streamDone = true;
                        break; // exits inner for-loop; outer while checks streamDone
                    }
                    try {
                        const parsed = JSON.parse(payload);
                        // If server signals done via our meta protocol
                        if (parsed && parsed.type === 'done') {
                            streamDone = true;
                            // Store finish stats but don't call handleDone yet
                            if (parsed.total_chunks) chunkCount = parsed.total_chunks;
                            break;
                        }
                        handleParsedMessage(parsed, renderedOut);
                    } catch (e) {
                        // Not our meta JSON — try extractText on the raw payload
                        const text = extractText(payload);
                        if (text !== null && text !== '') appendToOutput(renderedOut, text);
                    }
                } else {
                    // Vercel AI SDK raw line (no 'data: ' prefix from our proxy)
                    // e.g.  0:"hello"  epf:{...}  d:{...}  e:{...}
                    const text = extractText(trimmed);
                    if (text !== null && text !== '') appendToOutput(renderedOut, text);
                    // metadata frames (text === '') are silently consumed
                }
            }

            // Break outer while-loop if inner loop signalled done
            if (streamDone) break;
        }

        // Always call handleDone exactly once after the loop exits
        handleDone(null);


    } catch (err) {
        if (err.name === 'AbortError' || err.message === 'STOPPED') {
            setStatus('idle', 'Stopped');
            finishStreaming(false);
        } else {
            setStatus('error', 'Error');
            renderedOut.classList.add('chunk-error');
            renderedOut.textContent += `\n\n[ERROR] ${err.message}`;
            finishStreaming(false);
            showToast('❌ ' + err.message);
        }
    }
}

function handleParsedMessage(parsed, renderedOut) {
    if (parsed.type === 'meta') {
        const code = parsed.status_code;
        setMetric('metric-status', code);
        document.getElementById('metric-status').style.color =
            code >= 200 && code < 300 ? 'var(--accent-green)' :
            code >= 400 ? 'var(--accent-red)' : 'var(--accent-amber)';

        const headersEl = document.getElementById('response-headers');
        const enc = parsed.content_encoding || parsed.headers?.['Content-Encoding'] || 'none';
        const brotliOk = parsed.brotli_available !== false;

        let infoLine = `Content-Encoding: ${enc}`;
        if (enc.includes('br') && !brotliOk) {
            infoLine += '  ⚠️ brotli package missing — install: pip install brotli';
        } else if (enc.includes('br') && brotliOk) {
            infoLine += '  ✅ brotli decompression active';
        }

        const hLines = [infoLine, ...Object.entries(parsed.headers || {}).map(([k, v]) => `${k}: ${v}`)].join('\n');
        headersEl.textContent = hLines;

        if (code === 401 || code === 403) {
            showToast('⚠️ Auth failed (' + code + '). Try fetching a fresh cookie.');
        }
        if (enc.includes('br') && !brotliOk) {
            showToast('⚠️ Brotli not installed — output may be garbled. Run: pip install brotli');
        }

        if (currentEntry) {
            currentEntry.response.statusCode = code;
            currentEntry.response.headers = parsed.headers;
        }

    } else if (parsed.type === 'chunk') {
        chunkCount++;
        setMetric('metric-chunks', chunkCount);
        const raw = parsed.data || '';
        if (currentEntry) currentEntry.response.chunks.push(raw);

        const text = extractText(raw);
        if (text !== null) appendToOutput(renderedOut, text);
        else appendToOutput(renderedOut, raw + '\n');

    } else if (parsed.type === 'done') {
        handleDone(parsed);
    }
}

function extractText(raw) {
    if (!raw) return null;

    // ── [DONE] terminator ─────────────────────────────────────────
    if (raw === '[DONE]' || raw === 'data: [DONE]') return '';

    // ── Vercel AI SDK Data Stream Protocol ────────────────────────
    // Format: PREFIX:VALUE\n  where prefix is 0-9 or multi-char letters
    // Reference: https://sdk.vercel.ai/docs/ai-sdk-ui/stream-protocol
    const vercelMatch = raw.match(/^([0-9a-zA-Z]+):(.+)$/);
    if (vercelMatch) {
        const prefix = vercelMatch[1];
        const value  = vercelMatch[2];

        switch (prefix) {
            case '0': {
                // TEXT CHUNK — value is a JSON-encoded string e.g. "hello "
                try {
                    return JSON.parse(value);   // strips surrounding quotes & unescapes
                } catch (_) {
                    return value;               // fallback: return as-is
                }
            }
            case '9': {
                // TOOL CALL — model is calling a tool (e.g. getInformation)
                // Show a visible searching indicator in the rendered output
                try {
                    const obj = JSON.parse(value);
                    const toolName = obj.toolName || obj.tool_name || 'tool';
                    const args = obj.args || obj.arguments || {};
                    const question = args.question || args.query || args.input || JSON.stringify(args);
                    return `\n🔍 Searching knowledge base: "${question}"\n`;
                } catch (_) {
                    return '\n🔍 Searching knowledge base…\n';
                }
            }
            case 'a': {
                // TOOL RESULT — knowledge base results returned
                // Show a brief confirmation, not the raw embeddings
                try {
                    const obj = JSON.parse(value);
                    const results = obj.result || obj.results || [];
                    const count = Array.isArray(results) ? results.length : '?';
                    return `📚 Found ${count} relevant sources. Generating answer…\n\n`;
                } catch (_) {
                    return '📚 Sources retrieved. Generating answer…\n\n';
                }
            }
            case 'b': {
                // TOOL RESULT DELTA (streaming tool result)
                return '';
            }
            case 'e': {
                // FINISH STEP — check finishReason
                try {
                    const obj = JSON.parse(value);
                    if (obj.finishReason === 'tool-calls') {
                        // Model is still working — tool call step done, text response coming next
                        setStatus('streaming', 'Processing results…');
                        return '';
                    }
                    if (obj.finishReason === 'stop') {
                        return ''; // normal stop, no display needed
                    }
                } catch (_) {}
                return '';
            }
            case 'd': {
                // FINISH MESSAGE — {finishReason, usage} — silent
                return '';
            }
            case '8': {
                // MESSAGE ANNOTATION — metadata, silent
                return '';
            }
            case '2': {
                // DATA — array of data items
                return '';
            }
            case '3': {
                // ERROR from Vercel stream
                try {
                    return `\n[Stream Error] ${JSON.parse(value)}\n`;
                } catch (_) {
                    return `\n[Stream Error] ${value}\n`;
                }
            }
            case 'epf':
            case 'f':   // some Vercel variants use 'f' for finish
            case 'g':   // extended metadata
            case 'h': {
                // All metadata events — consume silently
                return '';
            }
            default: {
                // Unknown prefix — try JSON parse and look for text fields
                try {
                    const obj = JSON.parse(value);
                    if (typeof obj === 'string') return obj;
                    if (obj.content !== undefined) return String(obj.content);
                    if (obj.text !== undefined) return String(obj.text);
                } catch (_) {}
                // Swallow silently
                return '';
            }
        }
    }

    // ── Standard JSON body (no prefix) ───────────────────────────
    try {
        const obj = JSON.parse(raw);

        // OpenAI / Groq streaming delta
        if (obj.choices && obj.choices[0]) {
            const delta = obj.choices[0].delta;
            if (delta && delta.content !== undefined) return delta.content;
            if (obj.choices[0].text !== undefined)   return obj.choices[0].text;
        }

        // Anthropic streaming events
        if (obj.type === 'content_block_delta' && obj.delta?.text) return obj.delta.text;
        if (obj.type === 'message_delta')       return '';  // usage only
        if (obj.type === 'message_start')       return '';  // setup event
        if (obj.type === 'content_block_start') return '';  // setup event
        if (obj.type === 'message_stop')        return '';  // done event
        if (obj.type === 'ping')                return '';  // keepalive

        // Generic / catch-all
        if (obj.content  !== undefined) return String(obj.content);
        if (obj.text     !== undefined) return String(obj.text);
        if (obj.message  !== undefined) return String(obj.message);
        if (obj.response !== undefined) return String(obj.response);
        if (obj.output   !== undefined) return String(obj.output);

        // Metadata-only objects — swallow silently
        if (obj.messageId || obj.id || obj.model || obj.finishReason) return '';

    } catch (e) {
        // Not JSON at all — check for embedded data: prefix
        if (raw.startsWith('data: ')) {
            const inner = raw.slice(6).trim();
            if (inner === '[DONE]') return '';
            return extractText(inner);   // recurse once
        }
        // Plain text chunk — return verbatim
        return raw;
    }
    return null;
}

function appendToOutput(el, text) {
    el.classList.remove('cursor-blink');
    el.textContent += text;
    el.classList.add('cursor-blink');
    el.scrollTop = el.scrollHeight;
}

function handleDone(parsed) {
    clearInterval(elapsedInterval);
    const totalElapsed = ((Date.now() - startTime) / 1000).toFixed(2);
    setMetric('metric-elapsed', totalElapsed + 's');

    if (parsed) {
        setMetric('metric-chunks', parsed.total_chunks || chunkCount);
        const speed = parsed.total_chunks && parsed.total_elapsed
            ? (parsed.total_chunks / parsed.total_elapsed).toFixed(1) + '/s'
            : '—';
        setMetric('metric-speed', speed);
    }

    setStatus('idle', `Done · ${totalElapsed}s`);
    finishStreaming(true);

    if (currentEntry) {
        currentEntry.endedAt = new Date().toISOString();
        currentEntry.response.totalElapsed = parseFloat(totalElapsed);
        sessionEntries.push(currentEntry);
        currentEntry = null;
    }
}

function finishStreaming(success) {
    const renderedOut = document.getElementById('output-rendered');
    renderedOut.classList.remove('streaming', 'cursor-blink');

    document.getElementById('btn-send').disabled = false;
    document.getElementById('send-label').style.display = 'flex';
    document.getElementById('send-spinner').style.display = 'none';
    document.getElementById('btn-stop').style.display = 'none';
    currentReader = null;
}

// ── Stop Stream ────────────────────────────────────────────────
function stopStream() {
    if (currentReader) {
        currentReader.cancel('STOPPED');
        currentReader = null;
    }
    clearInterval(elapsedInterval);
    setStatus('idle', 'Stopped');
    finishStreaming(false);
}

// ── Clear All ──────────────────────────────────────────────────
function clearAll() {
    document.getElementById('output-rendered').textContent = '';
    document.getElementById('output-rendered').className = 'output-area';
    document.getElementById('output-rendered').innerHTML = `
        <div class="output-placeholder">
            <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" opacity="0.25">
                <path d="M12 2L2 7l10 5 10-5-10-5z"/>
                <path d="M2 17l10 5 10-5"/>
                <path d="M2 12l10 5 10-5"/>
            </svg>
            <p>1. Click <strong>Fetch Cookie</strong> to get your Vercel session<br>
               2. Enter your prompt<br>
               3. Hit <strong>Send Request</strong> to stream the response</p>
        </div>`;
    document.getElementById('output-raw').textContent = '';
    document.getElementById('response-headers').textContent = '—';
    setMetric('metric-status', '—');
    setMetric('metric-chunks', '0');
    setMetric('metric-elapsed', '0.00s');
    setMetric('metric-speed', '—');
    setStatus('idle', 'Idle');
    chunkCount = 0;
}

// ── Copy Output ────────────────────────────────────────────────
function copyOutput() {
    const el = activeTab === 'rendered'
        ? document.getElementById('output-rendered')
        : document.getElementById('output-raw');
    navigator.clipboard.writeText(el.textContent || '').then(() => {
        showToast('✅ Copied to clipboard');
    }).catch(() => showToast('❌ Failed to copy'));
}

// ── Export HAR ─────────────────────────────────────────────────
async function exportHAR() {
    if (!sessionEntries.length) { showToast('⚠️ No session data yet'); return; }
    const entries = sessionEntries.map(e => ({
        startedDateTime: e.startedAt,
        time: (e.response.totalElapsed || 0) * 1000,
        request: {
            method: 'POST',
            url: e.request.endpoint,
            headers: [
                { name: 'Content-Type', value: 'application/json' },
                { name: 'Cookie', value: e.request.cookie }
            ],
            postData: { mimeType: 'application/json', text: JSON.stringify({ model: e.request.model, prompt: e.request.prompt }) }
        },
        response: {
            status: e.response.statusCode,
            headers: Object.entries(e.response.headers || {}).map(([k, v]) => ({ name: k, value: v })),
            content: { mimeType: 'text/event-stream', text: e.response.chunks.join('\n') }
        }
    }));

    const res = await fetch('/har', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries })
    });
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `askayatollah-session-${Date.now()}.har.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('📁 HAR exported');
}

// ── Toast ──────────────────────────────────────────────────────
function showToast(msg) {
    const toast = document.getElementById('toast');
    toast.textContent = msg;
    toast.classList.add('show');
    setTimeout(() => toast.classList.remove('show'), 3500);
}

// ── Escape helper ──────────────────────────────────────────────
function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, m =>
        ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])
    );
}

// ── Keyboard shortcut: Ctrl+Enter ─────────────────────────────
document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
        e.preventDefault();
        if (!document.getElementById('btn-send').disabled) sendPrompt();
    }
});
