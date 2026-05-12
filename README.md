# AskAyatollah API Tester & Chat Interface

> **Penetration Testing & Research Tool** — Built to analyze the `askayatollah.com` API and create a consumer-grade Islamic jurisprudence chatbot interface.

---

## 📋 Project Overview

This project was built in two phases:

1. **Phase 1 — Security Research**: A raw SSE API tester to reverse-engineer and analyze the `askayatollah.com` API endpoints, authentication mechanisms, and streaming protocol.

2. **Phase 2 — Consumer Application**: A beautiful marja.ai-style chat interface that uses the discovered API to deliver structured Islamic rulings (masail) with source citations.

---

## 🏗️ Project Structure

```
llm-api-tester/
│
├── server.py              # Flask backend — all API logic
├── requirements.txt       # Python dependencies
│
├── templates/
│   ├── chat.html          # Consumer chatbot UI (marja.ai style)
│   └── index.html         # Developer SSE tester UI
│
└── static/
    ├── chat.css            # Consumer UI styles
    ├── chat.js             # Consumer UI logic + markdown renderer
    ├── app.css             # Tester UI styles
    └── app.js              # Tester UI logic + SSE parser
```

---

## 🚀 Features

### Consumer Chat UI (`/`)
- **marja.ai-inspired design** — Clean light mode, green accents, professional layout
- **Sidebar** with conversation history (switchable between chats)
- **Structured masail output** — Each ruling rendered as a card with:
  - Masla number badge
  - Exact ruling text from Ayatollah Sistani's books
  - Clickable source badge linking to sistani.org
- **Summary section** after all masail
- **Typewriter effect** — Live character-by-character streaming
- **Search indicator** — Shows "Searching knowledge base…" during RAG retrieval
- **6 suggestion chips** for common Islamic jurisprudence topics
- **Auto cookie management** — Playwright handles Vercel JS challenge silently

### Developer SSE Tester (`/tester`)
- **Raw SSE frame viewer** — See every Vercel AI SDK frame in real-time
- **Rendered tab** — Human-readable view of the same stream
- **HAR export** — Download full session as HTTP Archive
- **Header inspector** — Full response header analysis
- **Custom endpoint / cookie / model** — Configurable for any target

### ESP32 / IoT Endpoint (`/ask`)
- Simple `POST /ask {"question":"..."}` or `GET /ask?q=...`
- Returns clean JSON: `{"ok": true, "answer": "...", "sources": [...], "elapsed": 6.2}`
- Cookie auto-cached for 30 minutes
- Works with Arduino, MicroPython, curl — any HTTP client

---

## 🔬 Technical Discoveries (Security Research)

### API Endpoint
```
POST https://askayatollah.com/api/chat
Content-Type: application/json
Cookie: [Vercel JS challenge session]
```

### Technology Stack Identified
| Component | Technology |
|---|---|
| Hosting | Vercel Edge Network |
| Framework | Next.js (App Router) |
| AI SDK | Vercel AI SDK v1 |
| LLM Provider | Groq Cloud |
| LLM Model | `meta-llama/llama-4-scout-17b-16e-instruct` |
| Auth Layer | Clerk.dev |
| Compression | Brotli (`Content-Encoding: br`) |
| Knowledge Base | RAG from sistani.org |

### Vercel AI SDK SSE Protocol Decoded
| Frame Prefix | Type | Content |
|---|---|---|
| `f:` / `epf:` | Message metadata | `{"messageId":"msg-..."}` |
| `9:` | Tool call | `{"toolCallId","toolName","args"}` |
| `a:` | Tool result | Full RAG knowledge base chunks |
| `0:` | Text token | Streaming LLM output |
| `e:` | Step finish | `{"finishReason":"stop\|tool-calls","usage":{...}}` |
| `d:` | Message done | Final token count |

### Multi-Step Agentic Flow
The API uses a 2-step RAG process:

```
Step 1: POST /api/chat with user question
  → Model calls getInformation() tool
  → Returns: finishReason: "tool-calls"
  → Contains: 10 knowledge base chunks from sistani.org

Step 2: POST /api/chat with tool results
  → Model reads retrieved chunks
  → Generates final answer
  → Returns: finishReason: "stop"
```

**Key finding**: Step 2 requires `toolInvocations` format (Vercel AI SDK), NOT OpenAI `tool_calls` format.

---

## 🛡️ Security Vulnerabilities Found

| ID | Finding | Severity | CVSS |
|---|---|---|---|
| VULN-001 | Vercel JS challenge bypass (no real auth) | **Critical** | 9.1 |
| VULN-002 | No rate limiting — billing exhaustion | **Critical** | 8.6 |
| VULN-003 | Full RAG knowledge base exposed in SSE | High | 7.5 |
| VULN-004 | Clerk auth not enforced on API route | High | 7.3 |
| VULN-005 | Tool call replay/injection attack | High | 6.8 |
| VULN-006 | Sensitive headers in responses | Medium | 5.3 |
| VULN-007 | Origin spoofing not detected | Medium | 4.3 |
| VULN-008 | Prompt injection surface | Low | 3.7 |
| VULN-009 | Cookie expiry not enforced | Low | 3.1 |

Full report: see `pentest_report.md`

---

## ⚙️ Installation & Setup

### Prerequisites
- Python 3.9+
- Node.js (for Playwright browser)

### Install
```bash
pip install -r requirements.txt
python -m playwright install chromium
```

### Run
```bash
python server.py
```

### Access
| URL | Interface |
|---|---|
| http://localhost:5000 | Consumer Chat UI |
| http://localhost:5000/tester | Developer SSE Tester |
| http://localhost:5000/ask | ESP32/IoT JSON API |

---

## 📡 ESP32 Usage Example

```cpp
#include <WiFi.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>

void askQuestion(String question) {
  HTTPClient http;
  http.begin("http://YOUR_PC_IP:5000/ask");
  http.addHeader("Content-Type", "application/json");
  http.setTimeout(60000);

  String body = "{\"question\":\"" + question + "\"}";
  int code = http.POST(body);

  if (code == 200) {
    String response = http.getString();
    DynamicJsonDocument doc(16384);
    deserializeJson(doc, response);
    Serial.println(doc["answer"].as<String>());
  }
  http.end();
}
```

---

## 🔧 API Reference

### `POST /ask` — IoT/Simple API
**Request:**
```json
{ "question": "What is kur water?" }
```
**Response:**
```json
{
  "ok": true,
  "answer": "Masla 1: Kur water refers to...",
  "sources": ["https://www.sistani.org/english/book/49/2402/"],
  "masail_count": 3,
  "elapsed": 7.4
}
```

### `POST /chat` — Full Streaming API
Used internally by the consumer UI. Returns SSE stream.

### `POST /fetch-cookie` — Cookie Refresh
Launches Playwright, visits the target, returns session cookies.

---

## 📦 Dependencies

```
flask         — Web framework
requests      — HTTP client with streaming
brotli        — Brotli decompression for Vercel responses
playwright    — Headless browser for Vercel JS challenge bypass
```

---

## ⚠️ Disclaimer

This tool was built for **authorized penetration testing and security research** purposes only. All testing was conducted with proper authorization. Do not use this tool against any system without explicit written permission from the system owner.

---

## 📄 License

MIT License — see LICENSE file.
