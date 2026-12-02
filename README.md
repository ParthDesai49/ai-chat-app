# AI Chat Assistant

A small ChatGPT-style web app. You type any question and a real AI model answers in a chat.

| Requirement | How it is done |
|---|---|
| Chat screen with conversation + Send box | `public/index.html`, `style.css`, `app.js` |
| Real answers from an AI model | `api/chat.js` calls the Groq API (Llama 3.3 70B). Google Gemini and OpenAI also work. |
| Earlier messages stay (and come back after refresh) | Saved in the browser's `localStorage`; "New chat" clears it |
| Clear message when the AI is slow or fails | Typing dots, a "taking longer than usual" notice after 8 s, a 25 s server timeout, friendly error card with **Try again** |
| Works on a phone | Responsive layout, 16 px input (no iPhone zoom), big tap targets, keyboard-aware, dark mode |

## How it works (short)

```
Browser (public/app.js)  --POST /api/chat-->  Serverless function (api/chat.js + lib/handler.js)  --HTTPS-->  Groq / Gemini API
        ^                                              |  holds the secret API key
        +------------------- { reply } ----------------+
```

* The **API key never reaches the browser**. It is an environment variable on the server.
* The browser sends the whole conversation each time, so the AI remembers earlier messages.
* If one AI model is unavailable or rate-limited, the server automatically tries the next model in its list.
* AI answers are shown with a small safe Markdown renderer (lists, bold, code blocks with a Copy button, tables, links). It builds DOM nodes with `textContent` only, so nothing the AI writes can run as HTML/JS.
* Extra protection: strict Content-Security-Policy, input validation, 4000-character message limit, simple per-IP rate limit (20 requests/minute).

## Files

```
public/index.html   the page            api/chat.js     POST /api/chat   (Vercel function)
public/style.css    styling             api/health.js   GET  /api/health (is the key set up?)
public/app.js       chat logic          lib/handler.js  all backend logic (shared)
server.js           local / Render      vercel.json     Vercel settings
.env.example        key template        package.json
```

## Deploy it (free) - about 10 minutes

### 1. Get a free AI key (Groq - no credit card)
1. Go to <https://console.groq.com/keys> and sign up.
2. Click **Create API Key**, copy it (starts with `gsk_`). Keep it private.

*(Prefer Google? Get a key at <https://aistudio.google.com/apikey> and use the name `GEMINI_API_KEY` below instead.)*

### 2. Put the code on GitHub
1. Create a new repository on <https://github.com/new> (public or private).
2. Click **uploading an existing file** and drag in **everything inside this folder** (`api`, `lib`, `public`, `package.json`, `server.js`, `vercel.json`, `.env.example`, `.gitignore`, `README.md`). Do **not** upload a `.env` file with your key.
3. Commit.

### 3. Deploy on Vercel
1. Go to <https://vercel.com>, sign up with GitHub.
2. **Add New... -> Project**, pick your repository, click **Import**.
3. Leave *Framework Preset* as **Other**. Open **Environment Variables** and add:
   * Name: `GROQ_API_KEY`  Value: *(your key)*
4. Click **Deploy**. When it finishes you get a link like `https://your-project.vercel.app`.

### 4. Check it BEFORE you submit
1. Open `https://your-project.vercel.app/api/health` - it must show `"configured":true`.
2. Open the main link in a **private / incognito window** (so you see what a stranger sees), ask a question, refresh the page, check the history is still there.
3. Open it on your phone too.

### Common mistakes
* **Added the key after deploying?** Vercel only applies environment variables to *new* deployments. Go to Deployments -> the latest one -> **... -> Redeploy**.
* **Health shows `configured:false`** -> the variable name is wrong (must be exactly `GROQ_API_KEY`) or it was not saved.
* **Submit the production link** (shown at the top of the project's *Overview* page, e.g. `your-project.vercel.app`). Some other Vercel preview links ask visitors to log in to Vercel.
* **Never** paste the key into `app.js` or any file in GitHub.

## Run it on your computer
```
cp .env.example .env      # then put your key after GROQ_API_KEY=
node server.js            # open http://localhost:3000
```
Needs Node 18+. No `npm install` is needed (there are no dependencies).

## Other hosts
* **Render**: New -> Web Service -> your repo. Build command: *(empty)*. Start command: `npm start`. Add the same environment variable. (Free Render services go to sleep, so the first load can take ~1 minute - Vercel is better for a submission.)

## Settings (optional environment variables)
| Name | Meaning |
|---|---|
| `GROQ_API_KEY` / `GEMINI_API_KEY` / `OPENAI_API_KEY` | the key (the provider is detected from whichever is set) |
| `AI_MODEL` | comma-separated model names to try in order |
| `AI_PROVIDER` | `groq`, `gemini`, `openai`, or `custom` (+ `AI_BASE_URL`, `AI_API_KEY`) |
| `AI_TIMEOUT_MS` | max wait for one answer (default 25000) |
| `RATE_LIMIT_PER_MIN` | per-IP limit (default 20) |

## Quick facts (handy for the questions after you submit)
* Built with: HTML, CSS, vanilla JavaScript (no framework), Node.js serverless functions, hosted on Vercel; written with the help of Claude (Anthropic) as the AI coding tool.
* AI model: Llama 3.3 70B via the Groq API (fallbacks: Llama 3.1 8B, GPT-OSS 20B). Gemini is also supported.
* History: `localStorage` in the browser (key `ai-chat-history-v1`), last 200 messages; the last 30 are sent to the AI as context.
* Slow/failed AI: typing indicator -> notice after 8 s -> server gives up after 25 s -> error card with **Try again**; separate messages for offline, busy (rate limit), bad key, empty answer.
* Mobile: responsive CSS (`100dvh` layout, safe-area padding), Enter = new line on phones, Send button, dark mode via `prefers-color-scheme`.
* Security: key only on the server, CSP header, no `innerHTML` for AI text, rate limiting, input limits.
