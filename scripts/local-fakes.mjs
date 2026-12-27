// A fake Salla, WhatsApp (Meta) and Groq for local tests. It records every call it gets.
//   GET  /_calls            all recorded calls
//   POST /_mode {...}       {"meta":500} makes WhatsApp fail; {"voice":"text"} sets the next transcription
//   GET  /salla-dashboard   a page that opens Fareeq in a frame, like Salla does
import http from 'node:http';

const MERCHANT = 1234567;
const calls = [];
const mode = { meta: 200, voice: 'hello' };
let messages = 0;

http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8');
  const path = req.url.split('?')[0];
  const send = (status, body) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (path === '/_calls') return send(200, calls);
  if (path === '/_mode') return send(200, Object.assign(mode, JSON.parse(raw)));
  if (path === '/salla-dashboard') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    return res.end(`<body style="margin:0;font-family:sans-serif"><p style="background:#004956;color:#fff;margin:0;padding:10px">FAKE Salla dashboard (local test) - <b id="s">loading</b></p>
<iframe id="f" src="http://localhost:3100/?token=good-local" style="width:100%;height:92vh;border:0"></iframe><script>
addEventListener('message', (e) => {
  if (e.data?.event === 'embedded::iframe.ready') e.source.postMessage({ event: 'embedded::context.provide', payload: { layout: { theme: 'light', locale: 'en', width: 900 } }, timestamp: Date.now(), source: 'merchant-dashboard' }, '*');
  if (e.data?.event === 'embedded::ready') s.textContent = 'app is ready';
});</script></body>`);
  }

  let body = raw;
  if (req.headers['content-type']?.includes('json')) body = JSON.parse(raw);
  else if (path.startsWith('/groq')) body = `<${raw.length} characters of audio form data>`;
  else if (path.startsWith('/oauth')) body = '<token form, not recorded>';
  const answer = (() => {
    if (path === '/introspect') {
      const ok = body.token?.startsWith('good') && req.headers['s-source'] === 'local-app';
      return ok
        ? [200, { status: 200, success: true, data: { merchant_id: MERCHANT, user_id: 77, exp: new Date(Date.now() + 600_000).toISOString() } }]
        : [401, { status: 401, success: false }];
    }
    if (path === '/oauth/token') return [200, { access_token: 'local-access-2', refresh_token: 'local-refresh-2', expires_in: 1_209_600 }];
    if (path.startsWith('/salla/orders/')) return [200, { status: 200, success: true, data: {} }];
    if (/^\/meta\/[^/]+\/messages$/.test(path)) return [mode.meta, mode.meta === 200 ? { messages: [{ id: `wamid.local-${++messages}` }] } : { error: {} }];
    if (path === '/media') return [200, 'fake audio'];
    if (path.startsWith('/meta/')) return [200, { url: `http://${req.headers.host}/media` }];
    if (path.endsWith('/audio/transcriptions')) return [200, { text: mode.voice }];
    if (path.endsWith('/chat/completions')) {
      const said = /said: "([^]*?)"\n/.exec(body.messages[0].content)?.[1] ?? '';
      const intent = /human|موظف/i.test(said) ? 'talk_to_human' : /sales|مبيعات/i.test(said) ? 'sales_today' : 'unknown';
      return [200, { choices: [{ message: { role: 'assistant', content: JSON.stringify({ intent, confidence: 0.9 }) } }] }];
    }
    return [404, { error: 'this fake has no such address' }];
  })();
  calls.push({ n: calls.length + 1, at: new Date().toISOString(), method: req.method, path, status: answer[0], body });
  console.log(JSON.stringify(calls.at(-1)));
  send(...answer);
}).listen(4000, () => console.log('fakes listening on 4000'));
