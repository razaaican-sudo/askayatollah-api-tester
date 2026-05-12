from flask import Flask, render_template, request, Response
import requests
import json
import time
import re

# brotli must be installed for requests to auto-decompress Vercel 'br' responses
# pip install brotli
try:
    import brotli  # noqa — just needs to be importable for requests/urllib3
    BROTLI_AVAILABLE = True
except ImportError:
    BROTLI_AVAILABLE = False

app = Flask(__name__)

# ─── Default target config ───────────────────────────────────────────────────
DEFAULT_CONFIG = {
    "endpoint": "https://askayatollah.com/api/chat",
    "model": "meta-llama/llama-4-scout-17b-16e-instruct",
    "origin": "https://askayatollah.com",
    "referer": "https://askayatollah.com/",
    "user_agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
        "AppleWebKit/537.36 (KHTML, like Gecko) "
        "Chrome/124.0.0.0 Safari/537.36"
    )
}


@app.route('/')
def chat_ui():
    """Consumer-facing chatbot UI."""
    return render_template('chat.html')


@app.route('/tester')
def tester_ui():
    """Developer SSE tester (old interface)."""
    return render_template('index.html', config=DEFAULT_CONFIG)


# ─── ESP32 / IoT Simple Ask Endpoint ─────────────────────────────────────────
# Cached cookie so we don't re-launch Playwright on every request
_cached_cookie = {'value': '', 'expires': 0}

@app.route('/ask', methods=['POST', 'GET'])
def esp32_ask():
    """
    Minimal endpoint for ESP32 / IoT / curl / any simple HTTP client.

    REQUEST (POST JSON or GET query param):
        POST /ask
        Content-Type: application/json
        {"question": "What is kur water?"}

        — OR —

        GET /ask?q=What+is+kur+water

    RESPONSE JSON:
        {
          "answer":       "Masla 1: ...",
          "sources":      ["https://www.sistani.org/..."],
          "masail_count": 3,
          "elapsed":      6.2,
          "ok":           true
        }

    ERROR JSON:
        {"ok": false, "error": "...", "answer": ""}
    """
    global _cached_cookie

    # ── 1. Extract question ───────────────────────────────────────
    if request.method == 'GET':
        question = request.args.get('q', '').strip()
    else:
        data     = request.json or {}
        question = data.get('question', data.get('q', '')).strip()

    if not question:
        return json.dumps({'ok': False, 'error': 'No question provided. Send {"question":"..."}', 'answer': ''}), 400

    t0 = time.time()

    # ── 2. Get / refresh session cookie ──────────────────────────
    if not _cached_cookie['value'] or time.time() > _cached_cookie['expires']:
        try:
            from playwright.sync_api import sync_playwright
            with sync_playwright() as p:
                browser = p.chromium.launch(headless=True, args=['--no-sandbox','--disable-blink-features=AutomationControlled'])
                ctx     = browser.new_context(user_agent=DEFAULT_CONFIG['user_agent'])
                page    = ctx.new_page()
                page.add_init_script("Object.defineProperty(navigator,'webdriver',{get:()=>undefined})")
                page.goto(DEFAULT_CONFIG['origin'], wait_until='networkidle', timeout=30000)
                page.wait_for_timeout(3000)
                cookies = ctx.cookies()
                browser.close()
            _cached_cookie['value']   = '; '.join(f"{c['name']}={c['value']}" for c in cookies)
            _cached_cookie['expires'] = time.time() + 1800  # cache 30 min
        except Exception as e:
            return json.dumps({'ok': False, 'error': f'Cookie fetch failed: {e}', 'answer': ''}), 500

    cookie = _cached_cookie['value']

    # ── 3. Build request headers & payload ───────────────────────
    headers = {
        'Accept':          'text/event-stream, application/json',
        'Accept-Encoding': 'gzip, deflate, br',
        'Content-Type':    'application/json',
        'Cookie':          cookie,
        'Origin':          DEFAULT_CONFIG['origin'],
        'Referer':         DEFAULT_CONFIG['referer'],
        'User-Agent':      DEFAULT_CONFIG['user_agent'],
    }
    payload = {
        'messages': [{'role': 'user', 'content': question}],
        'model':    DEFAULT_CONFIG['model'],
        'selectedModel': DEFAULT_CONFIG['model'],
    }

    # ── 4. Helper: collect full text + sources from one SSE stream ─
    def collect_stream(r):
        text       = ''
        tool_calls = []
        tool_results = []
        finish_reason = 'stop'
        sources    = []

        for raw_line in r.iter_lines():
            if not raw_line:
                continue
            # strip Vercel binary envelope (same logic as generate())
            if isinstance(raw_line, bytes):
                line_bytes = raw_line
                if len(line_bytes) >= 5:
                    try:
                        length = int.from_bytes(line_bytes[:4], 'big')
                        if 5 + length <= len(line_bytes):
                            line_bytes = line_bytes[5:5 + length]
                    except Exception:
                        pass
                try:
                    cleaned = line_bytes.decode('utf-8', errors='replace').strip()
                except Exception:
                    continue
            else:
                cleaned = raw_line.strip()

            m = re.match(r'^([0-9a-zA-Z]+):(.+)$', cleaned, re.DOTALL)
            if not m:
                continue
            prefix, value = m.group(1), m.group(2)

            try:
                if prefix == '0':
                    text += json.loads(value)
                elif prefix == '9':
                    tool_calls.append(json.loads(value))
                elif prefix == 'a':
                    obj = json.loads(value)
                    tool_results.append(obj)
                    # Extract source URLs
                    for chunk in (obj.get('result') or []):
                        if isinstance(chunk, dict):
                            emb = chunk.get('embedding') or chunk
                            ref = emb.get('reference') or emb.get('url') or ''
                            if ref and ref not in sources:
                                sources.append(ref)
                elif prefix == 'e':
                    finish_reason = json.loads(value).get('finishReason', 'stop')
            except Exception:
                pass

        return text, tool_calls, tool_results, finish_reason, sources

    # ── 5. Step 1 request ─────────────────────────────────────────
    try:
        r1 = requests.post(DEFAULT_CONFIG['endpoint'], headers=headers,
                           json=payload, stream=True, timeout=120)
        if r1.status_code not in (200, 201):
            _cached_cookie['expires'] = 0   # invalidate cookie
            return json.dumps({'ok': False, 'error': f'API returned HTTP {r1.status_code}', 'answer': ''}), 502

        text1, tool_calls, tool_results, finish_reason, sources = collect_stream(r1)

    except Exception as e:
        return json.dumps({'ok': False, 'error': str(e), 'answer': ''}), 500

    # ── 6. Step 2 if tool-calls ────────────────────────────────────
    final_text = text1
    if finish_reason == 'tool-calls' and tool_calls:
        step2_msgs = list(payload['messages'])
        tool_invocations = []
        for i, tc in enumerate(tool_calls):
            tc_id  = tc.get('toolCallId', f'tc_{i}')
            result = ''
            if i < len(tool_results):
                tr = tool_results[i]
                result = tr.get('result', '') if isinstance(tr, dict) else tr
            if not isinstance(result, str):
                result = json.dumps(result)
            tool_invocations.append({
                'state': 'result', 'toolCallId': tc_id,
                'toolName': tc.get('toolName', 'getInformation'),
                'args': tc.get('args', {}), 'result': result
            })
        step2_msgs.append({'role': 'assistant', 'content': text1 or '', 'toolInvocations': tool_invocations})

        step2_payload = dict(payload)
        step2_payload['messages'] = step2_msgs

        try:
            r2 = requests.post(DEFAULT_CONFIG['endpoint'], headers=headers,
                               json=step2_payload, stream=True, timeout=120)
            if r2.status_code in (200, 201):
                text2, _, _, _, src2 = collect_stream(r2)
                final_text = text2
                for s in src2:
                    if s not in sources:
                        sources.append(s)
        except Exception:
            pass   # fall back to whatever text1 had

    elapsed = round(time.time() - t0, 2)

    # ── 7. Return clean JSON ───────────────────────────────────────
    return json.dumps({
        'ok':           True,
        'answer':       final_text.strip(),
        'sources':      sources,
        'masail_count': len([l for l in final_text.split('\n') if re.search(r'masla\s*\d+', l, re.I)]),
        'elapsed':      elapsed
    }, ensure_ascii=False), 200, {'Content-Type': 'application/json; charset=utf-8'}



# ─── Playwright Session Cookie Fetcher ───────────────────────────────────────
@app.route('/fetch-cookie', methods=['POST'])
def fetch_cookie():
    """
    Launch a headless Chromium browser, visit the target URL,
    wait for the Vercel edge challenge to resolve, then return
    all cookies (especially __session / __client_uat etc.)
    """
    data = request.json or {}
    target_url = data.get('url', DEFAULT_CONFIG['origin'])

    try:
        from playwright.sync_api import sync_playwright
    except ImportError:
        return json.dumps({'error': 'Playwright not installed. Run: pip install playwright && python -m playwright install chromium'}), 500

    try:
        with sync_playwright() as p:
            browser = p.chromium.launch(
                headless=True,
                args=[
                    '--no-sandbox',
                    '--disable-blink-features=AutomationControlled',
                ]
            )
            context = browser.new_context(
                user_agent=DEFAULT_CONFIG['user_agent'],
                locale='en-US',
                viewport={'width': 1280, 'height': 800},
                extra_http_headers={
                    'Accept-Language': 'en-US,en;q=0.9',
                }
            )
            page = context.new_page()

            # Mask automation signals
            page.add_init_script("""
                Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
                Object.defineProperty(navigator, 'plugins', { get: () => [1,2,3] });
                window.chrome = { runtime: {} };
            """)

            # Visit the page and wait for network idle
            page.goto(target_url, wait_until='networkidle', timeout=30000)

            # Extra wait to let Vercel checkpoint complete
            page.wait_for_timeout(3000)

            # Collect all cookies
            cookies = context.cookies()
            browser.close()

            # Build a Cookie header string
            cookie_str = '; '.join([f"{c['name']}={c['value']}" for c in cookies])
            user_agent = DEFAULT_CONFIG['user_agent']

            return json.dumps({
                'success': True,
                'cookie_string': cookie_str,
                'cookies': cookies,
                'user_agent': user_agent,
                'collected_at': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
            })

    except Exception as e:
        return json.dumps({'error': str(e)}), 500


# ─── Main Chat Proxy ──────────────────────────────────────────────────────────
@app.route('/chat', methods=['POST'])
def chat():
    data = request.json

    endpoint      = data.get('endpoint', '').strip()
    prompt        = data.get('prompt', '').strip()
    cookie        = data.get('cookie', '').strip()
    model         = data.get('model', '').strip()
    system_prompt = data.get('system_prompt', '').strip()
    temperature   = data.get('temperature', 0.7)
    max_tokens    = data.get('max_tokens', 2048)
    extra_headers = data.get('extra_headers', {})
    payload_format= data.get('payload_format', 'standard')
    custom_payload= data.get('custom_payload', '')
    user_agent    = data.get('user_agent', DEFAULT_CONFIG['user_agent'])

    if not endpoint or not prompt:
        return json.dumps({'error': 'Endpoint and prompt are required'}), 400

    # Derive origin / referer from endpoint
    try:
        from urllib.parse import urlparse
        parsed = urlparse(endpoint)
        origin  = f"{parsed.scheme}://{parsed.netloc}"
        referer = origin + '/'
    except Exception:
        origin  = DEFAULT_CONFIG['origin']
        referer = DEFAULT_CONFIG['referer']

    # If brotli is not installed, fall back to gzip only to avoid
    # corrupted br-compressed bytes leaking into the stream.
    accept_encoding = 'gzip, deflate, br' if BROTLI_AVAILABLE else 'gzip, deflate'

    headers = {
        'Accept': 'text/event-stream, application/json',
        'Accept-Encoding': accept_encoding,
        'Accept-Language': 'en-US,en;q=0.9',
        'Content-Type': 'application/json',
        'User-Agent': user_agent,
        'Origin': origin,
        'Referer': referer,
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-origin',
    }

    if cookie:
        headers['Cookie'] = cookie

    if extra_headers and isinstance(extra_headers, dict):
        headers.update(extra_headers)

    # Build messages
    messages = []
    if system_prompt:
        messages.append({'role': 'system', 'content': system_prompt})
    messages.append({'role': 'user', 'content': prompt})

    # Build payload
    if custom_payload and custom_payload.strip():
        try:
            payload = json.loads(custom_payload)
        except Exception:
            payload = {'messages': messages, 'model': model, 'stream': True}
    elif payload_format == 'openai':
        payload = {
            'model': model,
            'messages': messages,
            'stream': True,
            'temperature': float(temperature),
            'max_tokens': int(max_tokens),
        }
    elif payload_format == 'anthropic':
        payload = {
            'model': model,
            'messages': [{'role': 'user', 'content': prompt}],
            'stream': True,
            'max_tokens': int(max_tokens),
        }
        if system_prompt:
            payload['system'] = system_prompt
    else:
        # askayatollah.com / generic format
        payload = {
            'messages': messages,
            'selectedModel': model,
            'model': model,
            'stream': True,
            'temperature': float(temperature),
            'max_tokens': int(max_tokens),
        }

    start_time = time.time()

    try:
        def strip_vercel_binary_envelope(raw_bytes):
            """
            Vercel AI SDK v1 wraps each frame in a binary envelope:
              [type:1byte][flags:1byte][reserved:1byte][length:4bytes-big-endian] + payload
            When brotli decompression works correctly this is invisible,
            but if partial decompression occurs the 8-byte header leaks as
            control characters before the actual frame content.

            This strips any leading non-printable / non-ASCII bytes that
            appear before a valid Vercel AI SDK frame character (0-9 or letter).
            """
            try:
                text = raw_bytes.decode('utf-8', errors='replace')
            except Exception:
                return ''
            # Remove leading bytes that are not part of a valid frame prefix
            # Valid frame starts: digit (0-9) or letter (a-z A-Z)
            cleaned = re.sub(r'^[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\xff]+', '', text)
            return cleaned

        def parse_vercel_frame(line_bytes):
            """Decode a raw iter_lines() byte line → (prefix, value_str) or (None, None)."""
            cleaned = strip_vercel_binary_envelope(line_bytes)
            if not cleaned:
                return None, None
            m = re.match(r'^([0-9a-zA-Z]+):(.+)$', cleaned, re.DOTALL)
            if m:
                return m.group(1), m.group(2)
            return None, cleaned  # prefix=None means raw/unknown

        def stream_one_request(req_payload):
            """
            POST req_payload to the endpoint, yield (prefix, value, raw_cleaned) tuples.
            Handles brotli decompression automatically via requests.
            """
            r = requests.post(
                endpoint,
                headers=headers,
                json=req_payload,
                stream=True,
                timeout=120
            )
            for line in r.iter_lines():
                if line:
                    cleaned = strip_vercel_binary_envelope(line)
                    if not cleaned:
                        continue
                    m = re.match(r'^([0-9a-zA-Z]+):(.+)$', cleaned, re.DOTALL)
                    if m:
                        yield m.group(1), m.group(2), cleaned
                    else:
                        yield None, cleaned, cleaned

        def generate():
            # ── Step 1: first POST ─────────────────────────────────────────
            first_r = requests.post(
                endpoint, headers=headers, json=payload,
                stream=True, timeout=120
            )
            meta = {
                'type': 'meta',
                'status_code': first_r.status_code,
                'brotli_available': BROTLI_AVAILABLE,
                'content_encoding': first_r.headers.get('Content-Encoding', 'none'),
                'headers': dict(first_r.headers),
                'elapsed_connect': round(time.time() - start_time, 3)
            }
            yield f"data: {json.dumps(meta)}\n\n"

            if first_r.status_code not in (200, 201):
                yield f"data: {json.dumps({'type':'done','total_chunks':0,'total_elapsed':round(time.time()-start_time,3)})}\n\n"
                return

            # Buffers for multi-step
            token_count  = 0
            tool_calls   = []
            tool_results = []
            finish_reason = 'stop'
            asst_text    = ''

            # ── Stream step 1 ──────────────────────────────────────────────
            for raw_line in first_r.iter_lines():
                if not raw_line:
                    continue
                cleaned = strip_vercel_binary_envelope(raw_line)
                if not cleaned:
                    continue

                # Forward every raw frame to client
                token_count += 1
                yield f"data: {json.dumps({'type':'chunk','data':cleaned,'token_index':token_count,'elapsed':round(time.time()-start_time,3)})}\n\n"

                # Parse for multi-step logic (use DOTALL so . matches \n inside JSON)
                m = re.match(r'^([0-9a-zA-Z]+):(.+)$', cleaned, re.DOTALL)
                if not m:
                    continue
                prefix, value = m.group(1), m.group(2)

                try:
                    if prefix == '0':
                        asst_text += json.loads(value)
                    elif prefix == '9':
                        tool_calls.append(json.loads(value))
                    elif prefix == 'a':
                        tool_results.append(json.loads(value))
                    elif prefix == 'e':
                        finish_reason = json.loads(value).get('finishReason', 'stop')
                    # d:, f:, epf:, 8:, b: → ignore
                except Exception:
                    pass

            # ── If step 1 ended with tool-calls, run step 2 ───────────────
            import sys
            print(f"[MULTI-STEP] finish_reason={finish_reason!r} tool_calls={len(tool_calls)} tool_results={len(tool_results)}", file=sys.stderr, flush=True)

            if finish_reason == 'tool-calls' and tool_calls:
                # Build messages for step 2 — Vercel AI SDK format
                step2_messages = list(payload.get('messages', []))

                # The Vercel AI SDK sends tool calls as assistant messages with
                # toolInvocations attached, then tool results inline.
                # Format: assistant msg has 'toolInvocations' array (Vercel SDK format)
                # NOT OpenAI tool_calls — the server uses its own schema.

                # Build assistant message with Vercel-style tool invocations
                tool_invocations = []
                for i, tc in enumerate(tool_calls):
                    tc_id = tc.get('toolCallId', f'tc_{i}')
                    result_obj = tool_results[i] if i < len(tool_results) else {}
                    result = result_obj.get('result', '') if isinstance(result_obj, dict) else result_obj
                    if not isinstance(result, str):
                        result = json.dumps(result)

                    tool_invocations.append({
                        'state': 'result',
                        'toolCallId': tc_id,
                        'toolName': tc.get('toolName', 'getInformation'),
                        'args': tc.get('args', {}),
                        'result': result
                    })

                step2_messages.append({
                    'role': 'assistant',
                    'content': asst_text or '',
                    'toolInvocations': tool_invocations
                })

                step2_payload = dict(payload)
                step2_payload['messages'] = step2_messages
                print(f"[MULTI-STEP] Firing step 2 with {len(step2_messages)} messages", file=sys.stderr, flush=True)

                second_r = requests.post(
                    endpoint, headers=headers, json=step2_payload,
                    stream=True, timeout=120
                )
                print(f"[MULTI-STEP] Step 2 status: {second_r.status_code}", file=sys.stderr, flush=True)

                if second_r.status_code in (200, 201):
                    for raw_line in second_r.iter_lines():
                        if not raw_line:
                            continue
                        cleaned = strip_vercel_binary_envelope(raw_line)
                        if not cleaned:
                            continue
                        token_count += 1
                        yield f"data: {json.dumps({'type':'chunk','data':cleaned,'token_index':token_count,'elapsed':round(time.time()-start_time,3)})}\n\n"
                else:
                    err_body = second_r.text[:500]
                    print(f"[MULTI-STEP] Step 2 error body: {err_body}", file=sys.stderr, flush=True)
                    err_data = '0:"[Could not fetch answer — step 2 HTTP ' + str(second_r.status_code) + ']"'
                    yield f"data: {json.dumps({'type':'chunk','data':err_data,'token_index':token_count,'elapsed':round(time.time()-start_time,3)})}\n\n"

            # ── Done ───────────────────────────────────────────────────────
            yield f"data: {json.dumps({'type':'done','total_chunks':token_count,'total_elapsed':round(time.time()-start_time,3)})}\n\n"




        return Response(
            generate(),
            mimetype='text/event-stream',
            headers={
                'Cache-Control': 'no-cache',
                'X-Accel-Buffering': 'no',
                'Connection': 'keep-alive'
            }
        )

    except requests.exceptions.Timeout:
        return json.dumps({'error': 'Request timed out after 120 seconds'}), 504
    except requests.exceptions.ConnectionError as e:
        return json.dumps({'error': f'Connection error: {str(e)}'}), 502
    except Exception as e:
        return json.dumps({'error': str(e)}), 500


# ─── HAR Export ──────────────────────────────────────────────────────────────
@app.route('/har', methods=['POST'])
def export_har():
    data = request.json
    har = {
        'log': {
            'version': '1.2',
            'creator': {'name': 'LLM API Tester — AskAyatollah Edition', 'version': '2.0'},
            'entries': data.get('entries', [])
        }
    }
    return Response(
        json.dumps(har, indent=2),
        mimetype='application/json',
        headers={'Content-Disposition': 'attachment; filename=session.har.json'}
    )


if __name__ == '__main__':
    app.run(debug=True, port=5000)
