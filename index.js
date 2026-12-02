// Vibi (vibi.pro) remote MCP gateway for Claude's browser connector.
// Built on the same pattern as calpolg/my-kie-mcp: MCP SDK v2, stateless
// Streamable HTTP, Node.js 22.16+, deployed on Render.
import { createServer } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import * as z from 'zod/v4';

const VIBI_API_KEY = process.env.VIBI_API_KEY;
const MCP_ACCESS_TOKEN = process.env.MCP_ACCESS_TOKEN;
const PORT = Number(process.env.PORT || 10000);

if (!VIBI_API_KEY) {
  console.error('Startup error: VIBI_API_KEY is missing. Set it in Render > Environment.');
  process.exit(1);
}
if (!MCP_ACCESS_TOKEN || MCP_ACCESS_TOKEN.length < 32) {
  console.error('Startup error: MCP_ACCESS_TOKEN must be a random secret of at least 32 characters.');
  process.exit(1);
}
if (!Number.isSafeInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error('Startup error: PORT must be a valid TCP port number.');
  process.exit(1);
}

const VIBI_API_BASE = process.env.VIBI_API_BASE || 'https://api.vibi.pro';
const MAX_UPLOAD_BYTES = 90 * 1024 * 1024; // largest Vibi limit (speech to text)

function toolResult(value, isError = false) {
  return {
    content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value) }],
    ...(isError ? { isError: true } : {}),
  };
}

function errorResult(error) {
  return toolResult(`Vibi request failed: ${error instanceof Error ? error.message : String(error)}`, true);
}

const NO_SPEND = 'Nothing submitted: confirm_spend must be true, and only after the user approved this exact generation.';

// body: plain object -> JSON; FormData -> multipart (fetch sets the boundary).
async function vibiRequest(path, { method = 'GET', body, query } = {}) {
  const url = new URL(path, VIBI_API_BASE);
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === '') continue;
      if (Array.isArray(value)) value.forEach(v => url.searchParams.append(key, String(v)));
      else url.searchParams.set(key, String(value));
    }
  }
  const isForm = body instanceof FormData;
  const response = await fetch(url, {
    method,
    headers: {
      'xi-api-key': VIBI_API_KEY,
      'Accept': 'application/json',
      ...(body && !isForm ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: isForm ? body : JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(isForm ? 180000 : 30000),
  });

  const raw = await response.text();
  let data;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(`HTTP ${response.status}: unexpected non-JSON response from Vibi: ${raw.slice(0, 200)}`);
  }
  if (!response.ok) {
    const detail = data?.detail ?? data?.message ?? data?.error ?? data;
    const text = typeof detail === 'string' ? detail : JSON.stringify(detail);
    throw new Error(`HTTP ${response.status}: ${text.slice(0, 400)}`);
  }
  return data;
}

// Remote server: files come in as public https URLs (Kie / Higgsfield / Frame.io
// download links), are fetched here and forwarded to Vibi as multipart uploads.
async function fetchFile(fileUrl) {
  const url = new URL(fileUrl);
  if (url.protocol !== 'https:') throw new Error('file URL must be https');
  const host = url.hostname.toLowerCase();
  if (host === 'localhost' || /^(\d+\.){3}\d+$/.test(host) || host.endsWith('.internal') || host.endsWith('.local')) {
    throw new Error('file URL must be a public https host name');
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(120000), redirect: 'follow' });
  if (!response.ok) throw new Error(`could not download file: HTTP ${response.status}`);
  const declared = Number(response.headers.get('content-length') || 0);
  if (declared > MAX_UPLOAD_BYTES) throw new Error(`file is ${declared} bytes, over the 90 MB limit`);
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_UPLOAD_BYTES) throw new Error('file is over the 90 MB limit');
  const type = response.headers.get('content-type') || 'application/octet-stream';
  const name = decodeURIComponent(url.pathname.split('/').pop() || 'audio') || 'audio';
  return new File([buffer], name, { type });
}

const TASK_PATHS = {
  tts: id => `/v1/history/${encodeURIComponent(id)}`,
  dialogue: id => `/v1/history/${encodeURIComponent(id)}`,
  voice_changer: id => `/v1/voice-changer/history/${encodeURIComponent(id)}`,
  speech_to_text: id => `/v1/speech-to-text/${encodeURIComponent(id)}`,
  dubbing: id => `/v1/aidubbing/history/${encodeURIComponent(id)}`,
};

const VOICE_PATHS = {
  elevenlabs_shared: '/v1/shared-voices',
  elevenlabs_default: '/v1/default-voices',
  minimax_system: '/v1/minimax/system-voices',
  minimax_cloned: '/v1/minimax/voices',
  capcut: '/v1/capcut/system-voices',
};

const providerEnum = z.enum(['elevenlabs', 'minimax', 'capcut']);
const voiceSettings = z.object({
  stability: z.number().min(0).max(1).optional(),
  similarity_boost: z.number().min(0).max(1).optional(),
  style: z.number().min(0).max(1).optional(),
  use_speaker_boost: z.boolean().optional(),
  speed: z.number().min(0.5).max(2).optional(),
  pitch: z.number().int().min(-12).max(12).optional(),
  vol: z.number().min(0.01).max(10).optional(),
}).optional();

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function buildMcpServer() {
  const server = new McpServer({ name: 'personal-vibi', version: '1.0.0' });

  server.registerTool('vibi_get_credits', {
    description: 'Check the remaining Vibi credit balance (read-only, no charge).',
  }, async () => {
    try {
      const me = await vibiRequest('/v1/auth/me');
      return toolResult({ credit_balance: me?.credit_balance, role: me?.role });
    } catch (error) {
      return errorResult(error);
    }
  });

  server.registerTool('vibi_list_models', {
    description: 'List the TTS model IDs Vibi accepts for a provider (read-only). ElevenLabs default eleven_v3; MiniMax speech-2.8-hd / speech-2.8-turbo; CapCut capcut.',
    inputSchema: z.object({ provider: providerEnum.optional() }),
  }, async ({ provider }) => {
    try {
      return toolResult(await vibiRequest('/v1/models', { query: { provider } }));
    } catch (error) {
      return errorResult(error);
    }
  });

  server.registerTool('vibi_list_languages', {
    description: 'List languages for a provider (read-only). ElevenLabs/CapCut use ISO codes (en), MiniMax full names (English).',
    inputSchema: z.object({ provider: providerEnum.optional() }),
  }, async ({ provider }) => {
    try {
      return toolResult(await vibiRequest('/v1/languages', { query: { provider } }));
    } catch (error) {
      return errorResult(error);
    }
  });

  server.registerTool('vibi_list_voices', {
    description: 'Browse voices (read-only). source: elevenlabs_shared (ElevenLabs public library; filters: search, gender male|female|neutral, age young|middle_aged|old, accent e.g. american, required_languages e.g. en, category high_quality, sort trending|cloned_by_count, "use_cases[]" e.g. advertisement, page, page_size<=100), elevenlabs_default (premade; search, page_size), minimax_system (search, gender Male|Female, language English, accent "EN-US (General)", age, use_cases, page, page_size), minimax_cloned (your clones, no filters), capcut (search, language en, gender, age Elderly|Middle-aged, emotion, accent, page, page_size). Vibi has NO voice design and cannot reach private voices in the user\'s own ElevenLabs account.',
    inputSchema: z.object({
      source: z.enum(['elevenlabs_shared', 'elevenlabs_default', 'minimax_system', 'minimax_cloned', 'capcut']),
      filters: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).optional(),
    }),
  }, async ({ source, filters }) => {
    try {
      return toolResult(await vibiRequest(VOICE_PATHS[source], { query: filters }));
    } catch (error) {
      return errorResult(error);
    }
  });

  server.registerTool('vibi_text_to_speech', {
    description: 'PAID (credits per character). Text to speech with one voice. Async: returns a task id; then call vibi_get_task with kind "tts". provider elevenlabs (default; model eleven_v3 default, also eleven_multilingual_v2, eleven_flash_v2_5; eleven_v3 stability only 0, 0.5 or 1; speed 0.7-1.2), minimax (speech-2.8-hd; language_code is a full name like "English"; speed 0.5-2, pitch, vol) or capcut. Text is sent exactly as given. Only call with confirm_spend=true after the user approved this generation.',
    inputSchema: z.object({
      voice_id: z.string().min(1),
      text: z.string().min(1),
      language_code: z.string().min(1),
      provider: providerEnum.optional(),
      model_id: z.string().optional(),
      voice_settings: voiceSettings,
      export_transcript: z.boolean().optional(),
      confirm_spend: z.boolean(),
    }),
  }, async ({ voice_id, confirm_spend, ...body }) => {
    if (!confirm_spend) return toolResult(NO_SPEND, true);
    try {
      return toolResult(await vibiRequest(`/v1/text-to-speech/${encodeURIComponent(voice_id)}`, { method: 'POST', body }));
    } catch (error) {
      return errorResult(error);
    }
  });

  server.registerTool('vibi_dialogue', {
    description: 'PAID. Multi-speaker dialogue in one file. text uses "Name: line" per turn (at least 2 speakers); speakers maps each Name to {provider, voice_id, model_id, language_code, voice_settings}. Async: then vibi_get_task with kind "dialogue". Only with confirm_spend=true after user approval.',
    inputSchema: z.object({
      text: z.string().min(1),
      speakers: z.record(z.string(), z.object({
        provider: providerEnum.optional(),
        voice_id: z.string().min(1),
        model_id: z.string().optional(),
        language_code: z.string().min(1),
        voice_settings: voiceSettings,
      })),
      pause_between_turns: z.number().min(0).max(3).optional(),
      confirm_spend: z.boolean(),
    }),
  }, async ({ confirm_spend, ...body }) => {
    if (!confirm_spend) return toolResult(NO_SPEND, true);
    try {
      return toolResult(await vibiRequest('/v1/dialogue', { method: 'POST', body }));
    } catch (error) {
      return errorResult(error);
    }
  });

  server.registerTool('vibi_voice_changer', {
    description: 'PAID (~1000 credits per minute). Speech-to-speech: re-voice an audio/video file into an ElevenLabs voice, timing kept. audio_url = public https link to the source (max 50 MB, 5 min). Async: then vibi_get_task with kind "voice_changer". Only with confirm_spend=true after user approval.',
    inputSchema: z.object({
      audio_url: z.url(),
      voice_id: z.string().min(1),
      model_id: z.string().optional(),
      remove_background_noise: z.boolean().optional(),
      voice_settings: z.object({
        stability: z.number().min(0).max(1).optional(),
        similarity_boost: z.number().min(0).max(1).optional(),
        style: z.number().min(0).max(1).optional(),
        use_speaker_boost: z.boolean().optional(),
      }).optional(),
      confirm_spend: z.boolean(),
    }),
  }, async ({ audio_url, voice_id, model_id, remove_background_noise, voice_settings, confirm_spend }) => {
    if (!confirm_spend) return toolResult(NO_SPEND, true);
    try {
      const form = new FormData();
      form.append('audio', await fetchFile(audio_url));
      form.append('voice_id', voice_id);
      if (model_id) form.append('model_id', model_id);
      if (remove_background_noise !== undefined) form.append('remove_background_noise', String(remove_background_noise));
      if (voice_settings) form.append('voice_settings', JSON.stringify(voice_settings));
      return toolResult(await vibiRequest('/v1/voice-changer', { method: 'POST', body: form }));
    } catch (error) {
      return errorResult(error);
    }
  });

  server.registerTool('vibi_speech_to_text', {
    description: 'PAID (by audio duration, refunded if it fails). Transcribe with ElevenLabs Scribe v2, word timestamps by default. file_url = public https link (max 90 MB). Optional: diarize, num_speakers, tag_audio_events, no_verbatim, keyterms (e.g. ["Nature Heart"]), additional_formats (e.g. ["srt"]). Async: then vibi_get_task with kind "speech_to_text". Only with confirm_spend=true after user approval.',
    inputSchema: z.object({
      file_url: z.url(),
      language_code: z.string().min(2),
      timestamps_granularity: z.enum(['none', 'word', 'character']).optional(),
      diarize: z.boolean().optional(),
      num_speakers: z.number().int().min(1).max(32).optional(),
      tag_audio_events: z.boolean().optional(),
      no_verbatim: z.boolean().optional(),
      keyterms: z.array(z.string().max(49)).optional(),
      additional_formats: z.array(z.string()).optional(),
      confirm_spend: z.boolean(),
    }),
  }, async ({ file_url, confirm_spend, ...fields }) => {
    if (!confirm_spend) return toolResult(NO_SPEND, true);
    try {
      const form = new FormData();
      form.append('file', await fetchFile(file_url));
      for (const [key, value] of Object.entries(fields)) {
        if (value === undefined) continue;
        if (Array.isArray(value)) value.forEach(v => form.append(key, v));
        else form.append(key, String(value));
      }
      return toolResult(await vibiRequest('/v1/speech-to-text', { method: 'POST', body: form }));
    } catch (error) {
      return errorResult(error);
    }
  });

  server.registerTool('vibi_clone_voice', {
    description: 'PAID. Clone a voice on MiniMax from a sample (public https link, 10 s to 5 min, max 80 MB). Only with the speaker\'s consent and confirm_spend=true after user approval. Check progress with vibi_list_voices source "minimax_cloned" until status is "done".',
    inputSchema: z.object({
      file_url: z.url(),
      voice_name: z.string().min(1),
      language_tag: z.string().optional(),
      gender: z.string().optional(),
      need_noise_reduction: z.boolean().optional(),
      preview_text: z.string().max(200).optional(),
      confirm_spend: z.boolean(),
    }),
  }, async ({ file_url, confirm_spend, ...fields }) => {
    if (!confirm_spend) return toolResult(NO_SPEND, true);
    try {
      const form = new FormData();
      form.append('file', await fetchFile(file_url));
      for (const [key, value] of Object.entries(fields)) {
        if (value !== undefined) form.append(key, String(value));
      }
      return toolResult(await vibiRequest('/v1/minimax/voices/clone', { method: 'POST', body: form }));
    } catch (error) {
      return errorResult(error);
    }
  });

  server.registerTool('vibi_get_task', {
    description: 'Status and result of a Vibi task (read-only). kind: tts, dialogue, voice_changer, speech_to_text or dubbing. Statuses: pending, processing, completed, failed; the audio is at result.audio_url. wait_seconds (0-50) keeps checking until the task finishes or the time runs out.',
    inputSchema: z.object({
      kind: z.enum(['tts', 'dialogue', 'voice_changer', 'speech_to_text', 'dubbing']),
      id: z.string().min(1),
      wait_seconds: z.number().int().min(0).max(50).optional(),
    }),
  }, async ({ kind, id, wait_seconds = 0 }) => {
    try {
      const deadline = Date.now() + wait_seconds * 1000;
      let task = await vibiRequest(TASK_PATHS[kind](id));
      while (['pending', 'processing'].includes(task?.status) && Date.now() + 3000 < deadline) {
        await sleep(3000);
        task = await vibiRequest(TASK_PATHS[kind](id));
      }
      return toolResult(task);
    } catch (error) {
      return errorResult(error);
    }
  });

  return server;
}

// SDK v2 creates a fresh server instance for each MCP request.
const mcpHandler = createMcpHandler(buildMcpServer, { responseMode: 'json' });
const nodeHandler = toNodeHandler(mcpHandler);

function constantTimeMatch(candidate, expected) {
  if (typeof candidate !== 'string') return false;
  const left = Buffer.from(candidate, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function allowedOrigin(req) {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  return [
    'https://claude.ai',
    'https://claude.com',
    'https://www.claude.ai',
    'https://www.claude.com',
  ].includes(origin);
}

function allowedHost(req) {
  const expected = process.env.RENDER_EXTERNAL_HOSTNAME;
  const extras = (process.env.MCP_ALLOWED_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean);
  if (!expected && extras.length === 0) return true;
  const host = (req.headers.host || '').split(':')[0].toLowerCase();
  return ['localhost', '127.0.0.1', expected, ...extras]
    .filter(Boolean).some(item => item.toLowerCase() === host);
}

const httpServer = createServer(async (req, res) => {
  const path = (req.url || '').split('?')[0];
  if (path === '/health' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify({ status: 'ok', service: 'personal-vibi' }));
    return;
  }
  if (path !== '/mcp') {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('Not found. MCP endpoint: /mcp');
    return;
  }
  if (!allowedHost(req) || !allowedOrigin(req)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    res.end('Forbidden host or origin');
    return;
  }
  const authorization = req.headers.authorization;
  const bearerToken = typeof authorization === 'string' && /^Bearer\s+/i.test(authorization)
    ? authorization.replace(/^Bearer\s+/i, '').trim()
    : undefined;
  const validToken = constantTimeMatch(bearerToken, MCP_ACCESS_TOKEN)
    || constantTimeMatch(req.headers['x-api-key'], MCP_ACCESS_TOKEN);
  if (!validToken) {
    res.writeHead(401, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
    res.end('Unauthorized: use Authorization: Bearer <MCP_ACCESS_TOKEN> or x-api-key');
    return;
  }
  try {
    await nodeHandler(req, res);
  } catch (error) {
    console.error('MCP request error:', error instanceof Error ? error.message : String(error));
    if (!res.headersSent) {
      res.writeHead(500, { 'Content-Type': 'text/plain' });
      res.end('Internal MCP error');
    }
  }
});

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`Personal Vibi MCP server listening on port ${PORT}; MCP endpoint /mcp`);
});

function shutdown() {
  httpServer.close(() => {
    void mcpHandler.close().finally(() => process.exit(0));
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
