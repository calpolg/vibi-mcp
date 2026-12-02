// Run after `npm start` (no paid Vibi generation is triggered).
const base = process.env.MCP_TEST_URL || 'http://127.0.0.1:10000';
const token = process.env.MCP_ACCESS_TOKEN;
if (!token) throw new Error('Set MCP_ACCESS_TOKEN for this test first.');

const health = await fetch(`${base}/health`);
if (!health.ok) throw new Error(`/health failed: HTTP ${health.status}`);
console.log('PASS: /health');

const noKey = await fetch(`${base}/mcp`, { method: 'POST', headers: {'Content-Type':'application/json'}, body:'{}' });
if (noKey.status !== 401) throw new Error(`Authentication test: expected 401, received ${noKey.status}`);
console.log('PASS: /mcp denies requests without authentication');

async function mcp(method, params, id) {
  const result = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'MCP-Protocol-Version': '2025-11-25',
      'Authorization': `Bearer ${token}`,
    },
    body: JSON.stringify({ jsonrpc:'2.0', method, ...(params ? {params} : {}), id }),
  });
  const body = await result.text();
  if (!result.ok) throw new Error(`${method} failed: HTTP ${result.status}: ${body.slice(0,700)}`);
  // The server is configured for JSON mode; also accept SSE for protocol compatibility.
  let message;
  try { message = JSON.parse(body); }
  catch {
    const line = body.split('\n').find(s => s.startsWith('data:'));
    if (!line) throw new Error(`${method}: unknown MCP response: ${body.slice(0,400)}`);
    message = JSON.parse(line.slice(5).trim());
  }
  if (message.error) throw new Error(`${method}: ${JSON.stringify(message.error)}`);
  return message.result;
}

const init = await mcp('initialize', {
  protocolVersion: '2025-11-25',
  capabilities: {},
  clientInfo: { name:'vibi-deployment-smoke-test', version:'1.0.0' },
}, 1);
if (!init?.serverInfo?.name) throw new Error('Initialize did not return serverInfo');
console.log('PASS: MCP initialize:', init.serverInfo.name);

const tools = await mcp('tools/list', {}, 2);
const names = tools?.tools?.map(t => t.name) ?? [];
for (const expected of ['vibi_get_credits', 'vibi_list_voices', 'vibi_text_to_speech', 'vibi_dialogue', 'vibi_voice_changer', 'vibi_speech_to_text', 'vibi_clone_voice', 'vibi_get_task']) {
  if (!names.includes(expected)) throw new Error(`Missing MCP tool: ${expected}`);
}
console.log('PASS: tools/list:', names.join(', '));


// Free call: proves the server's VIBI_API_KEY works (reads the balance only).
const credits = await mcp('tools/call', { name: 'vibi_get_credits', arguments: {} }, 3);
const text = credits?.content?.[0]?.text ?? '';
if (credits?.isError) console.log('FAIL (key): vibi_get_credits ->', text.slice(0, 300));
else console.log('PASS: vibi_get_credits ->', text);

// The paid tools must refuse without confirm_spend.
const guard = await mcp('tools/call', { name: 'vibi_text_to_speech', arguments: {
  voice_id: 'x', text: 'test', language_code: 'en', confirm_spend: false } }, 4);
if (!guard?.isError) throw new Error('vibi_text_to_speech ran without confirm_spend');
console.log('PASS: paid tools refuse without confirm_spend (no credits spent)');
