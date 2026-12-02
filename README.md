# Vibi MCP gateway (vibi.pro) for Claude

A **remote Streamable HTTP MCP server** for Claude in the browser and the Claude apps, deployed on Render. Same build as the Kie connector (`calpolg/my-kie-mcp`): MCP SDK v2, Node.js 22.16+, one `index.js`.

Vibi (https://vibi.pro, API docs https://vibi.pro/docs, full reference https://vibi.pro/llms.txt) resells ElevenLabs, MiniMax and CapCut voices on one credit balance. It has **no voice design** and **no sound effects**, and it cannot reach the private voices in our own ElevenLabs account (e.g. the TNH VO voice "V1"). In the GBK system, hard line 1 still keeps voices and SFX on ElevenLabs: Vibi is for testing until that line changes.

## Tools

| Tool | Paid | What it does |
|---|---|---|
| `vibi_get_credits` | no | Credit balance |
| `vibi_list_models` | no | Model IDs per provider (elevenlabs / minimax / capcut) |
| `vibi_list_languages` | no | Languages per provider |
| `vibi_list_voices` | no | Browse voices: `elevenlabs_shared`, `elevenlabs_default`, `minimax_system`, `minimax_cloned`, `capcut`, with filters |
| `vibi_text_to_speech` | yes | One voice, one text (default ElevenLabs `eleven_v3`) |
| `vibi_dialogue` | yes | Multi-speaker script (`Name: line`) in one file |
| `vibi_voice_changer` | yes | Re-voice an audio/video file (public https URL) into an ElevenLabs voice, timing kept |
| `vibi_speech_to_text` | yes | ElevenLabs Scribe v2 transcript with word timestamps, optional SRT |
| `vibi_clone_voice` | yes | MiniMax clone from a 10 s – 5 min sample (consent required) |
| `vibi_get_task` | no | Status + `result.audio_url` of any task; `wait_seconds` (≤50) keeps checking |

Every paid tool needs `confirm_spend: true`, given only after the user approved that generation. Files go in as public https links (Kie, Higgsfield, Frame.io downloads); the server downloads them (max 90 MB) and uploads them to Vibi. Dubbing (chunked upload) is not wrapped yet; its tasks can still be read with `vibi_get_task` kind `dubbing`.

## 1. Secrets

Two environment variables on Render, never in the repo:

- `VIBI_API_KEY`: the key shown on https://vibi.pro/docs while signed in (sent to Vibi as the `xi-api-key` header).
- `MCP_ACCESS_TOKEN`: a separate random token of at least 32 characters (`openssl rand -hex 32`). This is what Claude sends; never the Vibi key.

## 2. Deploy on Render

- Render > New > Blueprint > this repo (`calpolg/vibi-mcp`), branch `main`: `render.yaml` sets everything and asks for both secrets. Or New > Web Service > this repo, Root Directory empty.
- Runtime Node, Build `npm install`, Start `npm start`, Health check `/health`.
- Environment: add `VIBI_API_KEY` and `MCP_ACCESS_TOKEN` (on an existing service, set them by hand in Render > service > Environment; Render ignores new `sync: false` entries on Blueprint updates).

Check `https://YOUR-SERVICE.onrender.com/health` returns `{"status":"ok","service":"personal-vibi"}`.

## 3. Connect in Claude

Settings > Connectors > Add custom connector:

- Name: `Vibi`
- Remote MCP URL: `https://YOUR-SERVICE.onrender.com/mcp`
- Authentication: No sign in
- Request header: the built-in **Authorization** header, value `Bearer YOUR_MCP_ACCESS_TOKEN` (or the built-in **x-api-key** header with the raw token).

## 4. Smoke test (spends nothing)

```bash
MCP_ACCESS_TOKEN=... MCP_TEST_URL=https://YOUR-SERVICE.onrender.com node smoke-test.mjs
```

Checks `/health`, that `/mcp` refuses requests without the token, `initialize`, `tools/list`, a free `vibi_get_credits` call (proves the Vibi key works) and that a paid tool refuses without `confirm_spend`. Locally: `npm install`, then `VIBI_API_KEY=... MCP_ACCESS_TOKEN=... npm start` and run the test against `http://127.0.0.1:10000`.

## Notes

- `GET /` is 404 and `GET /mcp` without the token is 401 on purpose.
- Startup errors print one `Startup error:` line (missing env variables, wrong root directory).
- Render's starter plan stays awake; the free plan sleeps and the first call after a pause takes ~30 s.
