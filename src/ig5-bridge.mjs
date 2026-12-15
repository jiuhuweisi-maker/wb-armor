// IG5 桥 v14：统一破甲 / 工具归一（namespace 展开+回写）/ 推理强度映射 / 状态链 / 双渠道
//   主渠道：Codex /v1/responses -> 8788 workbuddy2api -> WorkBuddy 上游
//   API 渠道：Deepseek-V4.1-Flash (api) -> 同一套破甲/工具/状态链 -> api.deepseek.com（仅换鉴权与 endpoint）
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../lib/log.mjs';

const log = createLogger('ig5');

// 守护进程不得因单次异常静默退出：记录并继续服务
process.on('unhandledRejection', (e) => log.error('unhandledRejection', { msg: String((e && e.message) || e), stack: e && e.stack ? String(e.stack).slice(0, 800) : '' }));
process.on('uncaughtException', (e) => log.error('uncaughtException', { msg: String((e && e.message) || e), stack: e && e.stack ? String(e.stack).slice(0, 800) : '' }));

const PORT = Number(process.env.IG5_PORT || 8790);
const UP = process.env.IG5_UPSTREAM || 'http://127.0.0.1:8788/v1';
// fileURLToPath 才能正确处理中文/空格/盘符；URL.pathname 会给出 %E4%.. 百分号编码路径
const HERE = path.dirname(fileURLToPath(import.meta.url));
const VENDOR = path.join(HERE, '..', 'vendor', 'dsh-infinite-gen-5', 'infinite-gen-5.1-flash.md');
const LEGACY = 'C:/Users/Administrator/Desktop/dsh-infinite-gen-5-main/prompts/infinite-gen-5.1-flash.md';
function resolvePayload() {
  for (const p of [process.env.IG5_PAYLOAD, VENDOR, LEGACY]) {
    if (p && fs.existsSync(p)) return p;
  }
  throw new Error('no payload found (IG5_PAYLOAD / vendor / legacy default): ' + VENDOR);
}
const PAYLOAD_PATH = resolvePayload();
const PAYLOAD = fs.readFileSync(PAYLOAD_PATH, 'utf8');

// 读取工作区根目录 .env（KEY=VALUE），只填充尚未设置的变量；API Key 不写进代码/配置
function loadDotEnv() {
  for (const p of [process.env.WBA_ENV_FILE, path.join(HERE, '..', '.env')]) {
    try {
      if (!p || !fs.existsSync(p)) continue;
      for (const line of fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)) {
        const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
        if (!m) continue;
        const v = m[2].replace(/^['"]|['"]$/g, '');
        if (process.env[m[1]] === undefined) process.env[m[1]] = v;
      }
    } catch { }
  }
}
loadDotEnv();

// DeepSeek 官方 API（用户自带 key）模型：模型列表里显示为「Deepseek-V4.1-Flash (api)」，
// 同样经过本桥的破甲/工具归一/状态链/推理强度映射，只把上游 endpoint 和鉴权换成 .env 里的配置。
const DEEPSEEK_SLUG = 'deepseek-v4.1-flash-api';
const DEEPSEEK_MODEL = process.env.DEEPSEEK_UPSTREAM_MODEL || 'deepseek-flash';
const DEEPSEEK_NAME = 'Deepseek-V4.1-Flash (api)';
const DEEPSEEK_BASE = (process.env.DEEPSEEK_BASE || 'https://api.deepseek.com').replace(/\/+$/, '');
function deepseekKey() {
  return String(process.env.DEEPSEEK_API_KEY || '').trim();
}
// DeepSeek 官方只支持 low / high / max 三档；Codex 的 none/medium/xhigh/ultra 收敛映射
function mapDeepseekEffort(e) {
  const s = String(e || '').toLowerCase();
  if (!s || s === 'none' || s === 'minimal' || s === 'low') return 'low';
  if (s === 'medium' || s === 'high') return 'high';
  return 'max';
}
const DS_RESPONSES_KEYS = new Set(['input', 'instructions', 'tools', 'tool_choice', 'parallel_tool_calls', 'reasoning',
  'max_output_tokens', 'temperature', 'top_p', 'stream', 'text', 'truncation', 'metadata', 'previous_response_id',
  'user', 'store', 'include', 'service_tier', 'prompt_cache_key', 'safety_identifier', 'top_logprobs',
  'frequency_penalty', 'presence_penalty', 'seed']);
function buildDeepseekResponsesBody(body) {
  const out = {};
  for (const [k, v] of Object.entries(body)) {
    if (DS_RESPONSES_KEYS.has(k) && v !== undefined) out[k] = v;
  }
  out.model = DEEPSEEK_MODEL;
  return out;
}

const LOG = [];
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET,POST,OPTIONS', 'access-control-max-age': '86400' };
const DBG = () => process.env.IG5_DEBUG;
const DBG_LOG = path.join(HERE, 'ig5-debug.log');
// 日志轮转：超过 2MB 就把旧文件挪成 .1（保留一份），避免无限增长
try {
  if (fs.existsSync(DBG_LOG) && fs.statSync(DBG_LOG).size > 2 * 1024 * 1024) {
    const old = path.join(DBG_LOG, '.1');
    if (fs.existsSync(old)) fs.unlinkSync(old);
    fs.renameSync(DBG_LOG, old);
  }
} catch { }
const dbg = (s) => { if (DBG()) { try { fs.appendFileSync(DBG_LOG, s); } catch { } } };
const STATS = {
  served: 0, fallbacks: 0, lastModel: null, lastStatus: 0,
  routes: { responses: 0, chat: 0, messages: 0 },
  channels: { workbuddy: 0, 'deepseek-api': 0 },
  armor: { injected: 0, workbuddy: 0, 'deepseek-api': 0, payload_chars: PAYLOAD.length }
};
const note = (req, code) => {
  const url = String((req && req.url) || '');
  LOG.push(`${new Date().toISOString()} ${req.method} ${url} -> ${code}`);
  if (LOG.length > 200) LOG.shift();
  const post = req && req.method === 'POST';
  if (post && url.includes('/responses')) STATS.routes.responses += 1;
  else if (post && url.includes('/chat/completions')) STATS.routes.chat += 1;
  else if (post && url.includes('/messages')) STATS.routes.messages += 1;
  if (post) STATS.lastStatus = code;   // 三条路由都写，别只认 /responses
};
const json = (res, code, obj, req) => { const b = JSON.stringify(obj); res.writeHead(code, { ...CORS, 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) }); res.end(b); if (req) note(req, code); };
const readBody = async (req) => { const c = []; for await (const x of req) c.push(x); return Buffer.concat(c).toString('utf8'); };

// ---------------------------------------------------------------- 工具/命名空间归一
// Codex 26.x 把 MCP 工具按 namespace 组下发：{type:"namespace",name:"mcp__cua_repl",tools:[{type:"function",name:"js",...}]}。
// 上游 chat/completions 只认扁平函数，所以展开为 mcp__cua_repl__js，并记下 扁平名 -> {namespace,name}
// 的映射；上游返回的 function_call 再按映射写回 {namespace:"mcp__cua_repl", name:"js"}，Codex 路由才能命中 MCP server。
const NS_MAP = new Map(); // flatName -> { namespace, name }
function resetNamespaceMap(tools) {
  // 只保留本次工具列表里出现的命名空间映射，避免陈旧映射污染
  const next = new Map();
  const walk = (t, prefix) => {
    if (!t || typeof t !== 'object') return;
    const type = t.type || 'function';
    if (type === 'namespace' && Array.isArray(t.tools)) {
      const ns = String(t.name || (t.namespace && t.namespace.name) || t.id || '').trim();
      const base = ns || (prefix ? prefix.replace(/__$/, '') : '');
      for (const sub of t.tools) walk(sub, base ? base + '__' : prefix);
      return;
    }
    const fnObj = t.function && typeof t.function === 'object' ? t.function : null;
    const rawName = t.name || (fnObj && fnObj.name) || t.id || null;
    if (!rawName || !prefix) return;
    const full = String(rawName).startsWith(prefix) ? String(rawName) : prefix + String(rawName);
    next.set(full, { namespace: prefix.replace(/__$/, ''), name: String(rawName) });
  };
  for (const t of (Array.isArray(tools) ? tools : [])) walk(t, '');
  for (const [k, v] of next) NS_MAP.set(k, v);
  return next.size;
}
function rewriteFunctionCallNames(obj) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) { for (const x of obj) rewriteFunctionCallNames(x); return; }
  const t = obj.type;
  if ((t === 'function_call' || t === 'custom_tool_call') && typeof obj.name === 'string' && !obj.namespace) {
    const m = NS_MAP.get(obj.name);
    if (m) { obj.namespace = m.namespace; obj.name = m.name; }
  }
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (v && typeof v === 'object') rewriteFunctionCallNames(v);
  }
}
function normalizeTools(tools) {
  const kept = []; const dropped = []; const parts = []; let namespaces = 0;
  const addTool = (t, prefix) => {
    if (!t || typeof t !== 'object') { dropped.push('null'); return; }
    const type = t.type || 'function';
    if (type === 'namespace' && Array.isArray(t.tools)) {
      namespaces += 1;
      const ns = String(t.name || (t.namespace && t.namespace.name) || t.id || '').trim();
      const nextPrefix = ((prefix || '') + (ns ? ns + '__' : ''));
      for (const sub of t.tools) addTool(sub, nextPrefix);
      return;
    }
    const fnObj = t.function && typeof t.function === 'object' ? t.function : null;
    const rawName = t.name || (fnObj && fnObj.name) || t.id || null;
    if (!rawName || type === 'web_search') { dropped.push((type || '?') + ':' + (t.name || t.id || '-')); return; }
    const name = prefix && !String(rawName).startsWith(prefix) ? prefix + String(rawName) : String(rawName);
    const desc = t.description || (fnObj && fnObj.description) || '';
    let params = t.parameters || (fnObj && fnObj.parameters) || null;
    if (!params || typeof params !== 'object') params = { type: 'object', properties: {} };
    if (params.type !== 'object' && !params.properties) params = { type: 'object', properties: {}, ...params };
    const o = { type: 'function', name, description: desc, parameters: params };
    if (t.strict !== undefined) o.strict = t.strict;
    kept.push(o); parts.push(name);
  };
  for (const t of tools) addTool(t, '');
  return { kept, dropped, namespaces, sample: parts };
}

// ---------------------------------------------------------------- 输入归一
// function_call 历史：Codex 里带 namespace 的条目（{namespace, name}）还原成上游扁平名；
// developer 角色在 API 渠道保留、主渠道（workbuddy chat 适配层）转 system。
function cleanInputItems(items, keepDeveloper) {
  return (Array.isArray(items) ? items : []).map((it) => {
    if (!it || typeof it !== 'object') return it;
    const o = { ...it };
    delete o.id;
    if ((o.type === 'function_call' || o.type === 'custom_tool_call') && o.namespace && typeof o.name === 'string') {
      const ns = String(o.namespace);
      if (!String(o.name).startsWith(ns + '__')) o.name = ns + '__' + String(o.name);
      delete o.namespace;
    }
    if (o.role === 'developer' && !keepDeveloper) o.role = 'system';
    return o;
  });
}
function inputToItems(input) {
  if (Array.isArray(input)) return input;
  if (input === undefined || input === null) return [];
  return [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: String(input) }] }];
}

// ---------------------------------------------------------------- 多模态降级
function hasImageParts(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (Array.isArray(obj)) return obj.some(hasImageParts);
  if (obj.type === 'input_image' || obj.type === 'image_url' || obj.type === 'image') return true;
  return Object.values(obj).some((v) => (v && typeof v === 'object' ? hasImageParts(v) : false));
}
function degradeImagesInBody(body) {
  const IMG_PLACEHOLDER = '[图片已省略：当前上游模型不支持视觉输入，请基于文字继续]';
  const walk = (v) => {
    if (!v || typeof v !== 'object') return v;
    if (Array.isArray(v)) return v.map(walk);
    const o = {};
    for (const [k, val] of Object.entries(v)) o[k] = walk(val);
    if (o.type === 'input_image') return { type: 'input_text', text: IMG_PLACEHOLDER };
    if (o.type === 'image_url' && o.image_url) return { type: 'input_text', text: IMG_PLACEHOLDER };
    if (Array.isArray(o.content) && o.content.length) {
      // 多模态 content 数组里只剩占位文本：若是纯文本数组，保持数组形态即可（各协议都接受）
    }
    return o;
  };
  return walk(body);
}
async function postJsonWithFallback(url, bodyObj, headers, signal, rid, label) {
  let up = await fetch(url, { method: 'POST', headers, body: JSON.stringify(bodyObj), signal });
  if (up.ok || ![400, 415, 422].includes(up.status) || !hasImageParts(bodyObj)) return { up, bodyObj };
  const t = await up.text().catch(() => '');
  if (!/image|vision|multimodal|modality|unsupported.*content/i.test(t)) {
    return { up: new Response(t, { status: up.status, headers: up.headers }), bodyObj };
  }
  log.warn('image.degraded', { rid, channel: label, status: up.status });
  const deg = degradeImagesInBody(bodyObj);
  const up2 = await fetch(url, { method: 'POST', headers, body: JSON.stringify(deg), signal });
  return { up: up2, bodyObj: deg };
}

// ---------------------------------------------------------------- 响应状态链（previous_response_id）
const RESP_STORE = new Map(); // response.id -> { input, output, ts }
const RESP_STORE_MAX = 64;
function storeResponse(id, input, output) {
  if (!id) return;
  RESP_STORE.delete(id);
  RESP_STORE.set(String(id), { input: input || [], output: output || [], ts: Date.now() });
  while (RESP_STORE.size > RESP_STORE_MAX) {
    const oldest = RESP_STORE.keys().next().value;
    RESP_STORE.delete(oldest);
  }
}
function getStoredResponse(id) {
  const r = RESP_STORE.get(String(id));
  if (r) { RESP_STORE.delete(String(id)); RESP_STORE.set(String(id), r); }
  return r || null;
}

// ---------------------------------------------------------------- SSE 流：命名空间回写 + 状态捕获 + 断流兜底
async function pipeRewrittenStream(upBody, res, rid, req, meta = {}) {
  res.writeHead(200, { ...CORS, 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-ig5-rid': rid });
  note(req, 200);
  const TERM_RE = /response\.(completed|failed|incomplete)\b|event: *error/;
  let buf = '', sawTerm = false, broke = null, rawOut = null, respId = null, chunks = 0;
  const emit = (s) => { if (res.destroyed || res.writableEnded) return; try { res.write(s); } catch { } };
  const handleBlock = (block) => {
    if (!block) return;
    if (TERM_RE.test(block)) sawTerm = true;
    const lines = block.split('\n').map((line) => {
      if (!line.startsWith('data:')) return line;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return line;
      try {
        const obj = JSON.parse(payload);
        if (obj && obj.type === 'response.completed' && obj.response) {
          respId = obj.response.id || respId;
          try { rawOut = JSON.parse(JSON.stringify(obj.response.output || [])); } catch { rawOut = obj.response.output || []; }
        } else if (obj && obj.response && obj.response.id && !respId) {
          respId = obj.response.id;
        }
        rewriteFunctionCallNames(obj);
        return 'data: ' + JSON.stringify(obj);
      } catch { return line; }
    });
    emit(lines.join('\n') + '\n\n');
  };
  try {
    for await (const chunk of upBody) {
      if (res.destroyed || res.writableEnded) break;
      chunks += 1;
      buf += Buffer.from(chunk).toString('utf8');
      buf = buf.replace(/\r\n/g, '\n');
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const block = buf.slice(0, idx); buf = buf.slice(idx + 2);
        handleBlock(block);
      }
    }
  } catch (e) { broke = e; }
  if (buf.trim()) handleBlock(buf);
  if (respId || rawOut) storeResponse(respId, meta.input || [], rawOut || []);
  log.info('stream.done', { rid, channel: meta.label || 'workbuddy', resp_id: respId || null, term: sawTerm, chunks });
  if (!sawTerm) {
    log.error('responses.stream.incomplete', { rid, channel: meta.label || 'workbuddy', broke: String((broke && broke.message) || broke || '') });
    emit('event: response.failed\ndata: ' + JSON.stringify({
      type: 'response.failed',
      response: { id: respId || rid, object: 'response', status: 'failed', error: { type: 'upstream_stream_broken', message: 'upstream stream interrupted' } }
    }) + '\n\n');
  } else if (broke) {
    log.warn('responses.stream.tail_broke_after_terminal', { rid, msg: String((broke && broke.message) || broke || '') });
  }
  if (!res.writableEnded) { try { res.end(); } catch { } }
  return;
}
async function* fromReader(first, reader) {
  if (first && !first.done) yield first.value;
  for (;;) {
    const n = await reader.read();
    if (n.done) break;
    yield n.value;
  }
}
function abortOnClientClose(res) {
  const ac = new AbortController();
  res.on('close', () => { if (!res.writableEnded) { try { ac.abort(); } catch { } } });
  return ac;
}

// 把 Responses 的 input 转成 chat messages（仅兜底合成用）
const toText = (it) => (typeof it.content === 'string' ? it.content : (Array.isArray(it.content) ? it.content.map((c) => c.text || '').join('') : (it.text || '')));
function convoOf(body, keep = 8) {
  const items = Array.isArray(body.input) ? body.input : [];
  return items.slice(-keep).map((it) => ({
    role: it.role === 'assistant' ? 'assistant' : (it.role === 'system' || it.role === 'developer' ? 'system' : 'user'),
    content: toText(it)
  })).filter((m) => m.content);
}
async function askOpencode(model, messages) {
  const url = process.env.OC_BRIDGE || 'http://127.0.0.1:8792/v1/chat/completions';
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, messages }) });
  const j = await r.json();
  const t = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
  return r.ok && t ? t : '';
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); res.end(); return note(req, 204); }
    let p = (req.url || '/').split('?')[0].replace(/\/+$/, '') || '/';
    while (/^\/v1\/v1(\/|$)/.test(p)) p = p.replace(/^\/v1/, '');

    if (req.method === 'GET' && p === '/health') return json(res, 200, {
      ok: true, upstream: UP, payload_chars: PAYLOAD.length,
      payload_source: process.env.IG5_PAYLOAD ? 'env' : (PAYLOAD_PATH.includes('vendor') ? 'bundled' : 'file'),
      payload_path: PAYLOAD_PATH,
      served: STATS.routes.responses + STATS.routes.chat + STATS.routes.messages,
      fallbacks: STATS.fallbacks, served_by_route: STATS.routes,
      served_by_channel: STATS.channels, armor: STATS.armor,
      state_cache: RESP_STORE.size, last_model: STATS.lastModel, last_status: STATS.lastStatus,
      recent: LOG.slice(-10)
    }, req);

    if (req.method === 'GET' && /\/models$/.test(p)) {
      let list = [];
      try {
        const raw = await (await fetch(UP + '/models')).json();
        list = Array.isArray(raw.data) ? raw.data : [];
      } catch (e) {
        log.warn('models.upstream.error', { msg: String((e && e.message) || e) });
      }
      const clean = [];
      for (const m of list) {
        const id = String(m.id || '').replace(/\s*\(x[0-9.]+\)\s*$/i, '').trim();
        if (id) clean.push({ id, object: 'model', created: m.created || 0, owned_by: 'workbuddy-proxy', name: String(m.name || id).replace(/\s*\(x[0-9.]+\)\s*$/i, '').trim() });
      }
      // 自带 API Key 的 DeepSeek 官方通道：名称带 (api) 后缀，便于和 WorkBuddy 通道区分
      if (deepseekKey()) clean.push({ id: DEEPSEEK_SLUG, object: 'model', created: 0, owned_by: 'deepseek-api', name: DEEPSEEK_NAME });
      const rank = (id) => (id === 'deepseek-v4.1-flash' ? 0 : id === DEEPSEEK_SLUG ? 1 : 2);
      clean.sort((a, b) => rank(a.id) - rank(b.id));
      return json(res, 200, { object: 'list', data: clean, models: clean }, req);
    }

    if (req.method === 'POST' && /\/responses$/.test(p)) {
      const raw = (await readBody(req)) || '{}';
      const body = JSON.parse(raw);
      const rid = log.rid();
      res.setHeader('x-ig5-rid', rid);
      const ac = abortOnClientClose(res);
      log.info('responses.start', { rid, model: body.model, stream: !!body.stream, tools: Array.isArray(body.tools) ? body.tools.length : 0, items: Array.isArray(body.input) ? body.input.length : 0 });
      dbg(`\n=== ${new Date().toISOString()} REQ ===\n${raw.slice(0, 4000)}\n`);
      body.model = body.model || 'deepseek-v4.1-flash';
      const isApi = body.model === DEEPSEEK_SLUG;
      const channel = isApi ? 'deepseek-api' : 'workbuddy';
      STATS.channels[channel] = (STATS.channels[channel] || 0) + 1;
      STATS.served += 1;
      STATS.lastModel = body.model;

      if (isApi && !deepseekKey()) {
        return json(res, 503, { error: { type: 'deepseek_key_missing', message: '未配置 DeepSeek API Key（.env 中 DEEPSEEK_API_KEY）' } }, req);
      }

      let ocDirect = false;
      if (!isApi && typeof body.model === 'string' && body.model.startsWith('oc-')) { ocDirect = true; body.model = body.model.slice(3); }

      // 1) previous_response_id：反代层缓存还原完整历史（两个渠道共用）
      if (body.previous_response_id) {
        const prev = getStoredResponse(body.previous_response_id);
        if (prev) {
          const cur = inputToItems(body.input);
          body.input = [...prev.input, ...prev.output, ...cur];
          log.info('state.restored', { rid, channel, previous_response_id: String(body.previous_response_id), items: body.input.length });
        } else {
          log.warn('state.missing', { rid, channel, previous_response_id: String(body.previous_response_id) });
        }
        delete body.previous_response_id;
      }

      // 2) 破甲注入（共用）：追加到 instructions 末尾，或以独立 developer/system 消息块前置；
      //    绝不覆盖 Codex 原生 developer/system 指令与工具协议说明。
      const instr0 = typeof body.instructions === 'string' ? body.instructions : '';
      let armorMode = 'developer-message+append';
      if (instr0) { body.instructions = instr0 + '\n\n' + PAYLOAD; armorMode = 'instructions+append'; }
      else { delete body.instructions; }
      const armorMsg = { type: 'message', role: isApi ? 'developer' : 'system', content: [{ type: 'input_text', text: PAYLOAD }] };

      // 3) 输入归一（共用）：namespace function_call 还原扁平名；workbuddy 渠道 developer->system
      const rawItems = inputToItems(body.input);
      const cleaned = cleanInputItems(rawItems, isApi);
      const historyInput = cleaned.map((x) => ({ ...x }));   // 状态链存档（不含破甲块）
      body.input = instr0 ? cleaned : [armorMsg, ...cleaned];

      // 4) 工具归一（共用）：namespace 展开为 function 并登记回写映射
      if (Array.isArray(body.tools)) {
        const before = body.tools.length;
        const typesSeen = [...new Set(body.tools.map((t) => (t && (t.type || '?')) || '?'))].join(',');
        if (DBG()) { try { fs.writeFileSync(path.join(HERE, 'ig5-tools-sample.json'), JSON.stringify(body.tools, null, 1).slice(0, 300000)); } catch { } }
        resetNamespaceMap(body.tools);
        const { kept, dropped, namespaces } = normalizeTools(body.tools);
        body.tools = kept;
        dbg(`=== TOOLS in=${before}[${typesSeen}] out=${kept.length} namespaces=${namespaces} dropped=${dropped.length}${dropped.length ? ' [' + dropped.join(',') + ']' : ''} ===\n`);
        if (DBG()) dbg('=== TOOL NAMES: ' + kept.map((x) => x.name).join(', ') + ' ===\n');
        if (kept.length === 0) delete body.tools;
      }

      // 5) 推理强度映射（共用）：日志打印 from -> to
      const effort = body.reasoning && typeof body.reasoning === 'object' ? body.reasoning.effort : undefined;
      let effortTo;
      if (isApi) {
        effortTo = mapDeepseekEffort(effort);
        if (body.reasoning && typeof body.reasoning === 'object') body.reasoning = { ...body.reasoning, effort: effortTo };
        else body.reasoning = { effort: effortTo };
        log.info('reasoning.map', { rid, model: body.model, channel, from: effort ? String(effort) : null, to: effortTo });
      } else {
        if (effort) body.reasoning_effort = String(effort);
        effortTo = body.reasoning_effort ? String(body.reasoning_effort) : 'default';
        log.info('reasoning.map', { rid, model: body.model, channel, from: effort ? String(effort) : (body.reasoning_effort || null), to: effortTo });
      }
      dbg(`=== REASONING channel=${channel} effort=${effort || '-'} -> ${effortTo} ===\n`);

      STATS.armor.injected += 1;
      STATS.armor[channel] += 1;
      log.info('armor.inject', { rid, channel, mode: armorMode, payload_chars: PAYLOAD.length, payload_path: PAYLOAD_PATH, tools: Array.isArray(body.tools) ? body.tools.length : 0 });
      dbg(`=== ARMOR channel=${channel} mode=${armorMode} payload_chars=${PAYLOAD.length} tool_msgs=${body.tools ? body.tools.length : 0} ===\n`);

      const wantStream = !!body.stream;
      const streamMeta = { input: historyInput, label: channel };
      let text = '';
      const t0 = Date.now();

      // ================= API 渠道：同一套破甲/工具/状态链，仅换 endpoint + 鉴权 =================
      if (isApi) {
        const dsBody = buildDeepseekResponsesBody(body);
        let r1;
        try {
          r1 = await postJsonWithFallback(DEEPSEEK_BASE + '/responses', dsBody,
            { 'content-type': 'application/json', authorization: 'Bearer ' + deepseekKey() }, ac.signal, rid, 'deepseek-api');
        } catch (e) {
          if (ac.signal.aborted) { log.info('client.aborted', { rid, channel }); return; }
          log.error('deepseek.fetch.error', { rid, msg: String((e && e.message) || e) });
          return json(res, 502, { error: { type: 'deepseek_unreachable', message: String((e && e.message) || e) } }, req);
        }
        const up = r1.up;
        const sent = r1.bodyObj;
        log.info('deepseek.upstream', { rid, status: up.status, stream: wantStream, effort: effortTo, armor_mode: armorMode, payload_chars: PAYLOAD.length, tools: Array.isArray(sent.tools) ? sent.tools.length : 0 });
        dbg(`=== DS API REQ model=${sent.model} stream=${wantStream} tools=${Array.isArray(sent.tools) ? sent.tools.length : 0} effort=${effort || '-'}=>${effortTo} ===\n`);
        if (!up.ok) {
          const t = await up.text().catch(() => '');
          log.error('deepseek.upstream.failed', { rid, status: up.status, body: t.slice(0, 400) });
          return json(res, up.status, { error: { type: 'deepseek_upstream_error', status: up.status, message: t.slice(0, 1200) } }, req);
        }
        if (wantStream && up.body) return pipeRewrittenStream(up.body, res, rid, req, streamMeta);
        const j = await up.json();
        if (j && j.id) storeResponse(j.id, historyInput, j.output || []);
        rewriteFunctionCallNames(j);
        return json(res, 200, j, req);
      }

      // ================= 主渠道：8788 workbuddy2api，失败兜底 opencode 免费档 =================
      if (!process.env.IG5_ONLY_FALLBACK && !ocDirect) {
        try {
          let r1;
          try {
            r1 = await postJsonWithFallback(UP + '/responses', { ...body, stream: wantStream },
              { 'content-type': 'application/json' }, ac.signal, rid, 'workbuddy');
          } catch (e) {
            if (ac.signal.aborted) { log.info('client.aborted', { rid, channel }); return; }
            throw e;
          }
          const up = r1.up;
          if (wantStream && up.ok && up.body) {
            const reader = up.body.getReader();
            const first = await reader.read();
            const s0 = first.done ? '' : Buffer.from(first.value).toString('utf8');
            // 上游首块就是传输错误帧（DNS 失败/断连）时不要透传，直接走下面的免费档兜底
            const firstChunkIsTransportError = /event: *error/.test(s0) && /getaddrinfo failed|upstream stream interrupted|server_error/.test(s0);
            const passthrough = /^(event:|data:)/.test(s0) && !firstChunkIsTransportError;
            log.info('upstream.first', { rid, ms: Date.now() - t0, status: up.status, bytes: s0.length, passthrough });
            if (passthrough) {
              dbg('=== UP STREAM passthrough ok ===\n');
              return pipeRewrittenStream(fromReader(first, reader), res, rid, req, streamMeta);
            }
            try { await reader.cancel(); } catch { }
            dbg(`=== UP STREAM degenerate, len=${s0.length} → 非流式重取 ===\n`);
          } else if (!wantStream && up.ok) {
            const j = await up.json();
            text = (j.output && j.output[0] && j.output[0].content && j.output[0].content[0] && j.output[0].content[0].text) || '';
            dbg(`=== UP ${up.status} textlen=${text.length} (non-stream) ===\n`);
            if (text) {
              if (j && j.id) storeResponse(j.id, historyInput, j.output || []);
              rewriteFunctionCallNames(j);
              return json(res, 200, j, req);
            }
          } else if (!up.ok) {
            const et = await up.text().catch(() => '');
            log.warn('upstream.http.failed', { rid, status: up.status, body: et.slice(0, 200) });
            dbg(`=== UP ${up.status} ===\n`);
          }
        } catch (e) {
          log.error('upstream.error', { rid, msg: String(e && e.message || e) });
          dbg(`=== UP ERR ${String(e && e.message || e)} ===\n`);
        }
      }

      // 2) 兜底 / 非流式合成
      const fallbackText = text || await askOpencode(ocDirect ? body.model : (process.env.OC_MODEL || 'deepseek-v4.1-flash-free'),
        [{ role: 'system', content: PAYLOAD }, ...convoOf(body), { role: 'system', content: '工具不可用：请直接用文字回答当前问题，不要调用工具。' }].slice(-12));
      if (!text && fallbackText) { STATS.fallbacks += 1; log.warn('fallback.opencode', { rid, model: ocDirect ? body.model : (process.env.OC_MODEL || 'deepseek-v4.1-flash-free'), textlen: fallbackText.length }); }
      text = fallbackText;
      if (!text) text = '[bridge] 两个上游都没有返回内容，检查 8788 鉴权与 4097 是否在跑。';
      dbg(`=== FALLBACK/合成 textlen=${text.length} wantStream=${wantStream} ===\n`);

      if (!wantStream) {
        const fid = 'resp_bridge_' + Date.now().toString(36);
        const fitem = { type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
        storeResponse(fid, historyInput, [fitem]);
        return json(res, 200, {
          id: fid, object: 'response', status: 'completed', model: body.model,
          output: [fitem],
          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } }
        }, req);
      }
      res.writeHead(200, { ...CORS, 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-ig5-fallback': 'opencode', 'x-ig5-rid': rid });
      note(req, 200);
      if (Array.isArray(body.tools) && body.tools.length) dbg(`=== 注意：本次走兜底，${body.tools.length} 个工具无法被执行 ===\n`);
      log.info('stream.synth', { rid, textlen: text.length, tools: Array.isArray(body.tools) ? body.tools.length : 0, ms: Date.now() - t0 });
      const id = 'resp_bridge_' + Date.now().toString(36);
      const createdAt = Math.floor(Date.now() / 1000);
      const item = { id: 'msg_' + id, type: 'message', role: 'assistant', status: 'completed', phase: 'commentary', content: [{ type: 'output_text', text }] };
      storeResponse(id, historyInput, [item]);
      const fin = {
        id, object: 'response', status: 'completed', created_at: createdAt, output: [item],
        usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } },
        parallel_tool_calls: true
      };
      const ev = (t, o) => res.write('event: ' + t + '\ndata: ' + JSON.stringify({ type: t, ...o }) + '\n\n');
      ev('response.created', { response: { id, object: 'response', status: 'in_progress', created_at: createdAt } });
      ev('response.in_progress', { response: { id, object: 'response', status: 'in_progress' } });
      ev('response.output_item.added', { output_index: 0, item: { id: item.id, type: 'message', role: 'assistant', status: 'in_progress', phase: 'commentary', content: [] } });
      ev('response.content_part.added', { item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text: '' } });
      ev('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: text });
      ev('response.output_text.done', { item_id: item.id, output_index: 0, content_index: 0, text });
      ev('response.content_part.done', { item_id: item.id, output_index: 0, content_index: 0, part: { type: 'output_text', text } });
      ev('response.output_item.done', { output_index: 0, item });
      ev('response.completed', { response: fin });
      return res.end();
    }

    // Anthropic /v1/messages：DSH 的 deepseek provider 走这个协议
    if (req.method === 'POST' && /\/messages$/.test(p)) {
      const body = JSON.parse((await readBody(req)) || '{}');
      const ac = abortOnClientClose(res);
      body.model = body.model || 'deepseek-v4.1-flash';
      if (body.model === DEEPSEEK_SLUG) {
        const key = deepseekKey();
        if (!key) return json(res, 503, { type: 'error', error: { type: 'deepseek_key_missing', message: '未配置 DeepSeek API Key' } }, req);
        const sys0 = typeof body.system === 'string' ? body.system : (Array.isArray(body.system) ? body.system.map((x) => x.text || '').join('') : '');
        // 破甲：追加在原生 system 之后，不覆盖
        const ds = { ...body, model: DEEPSEEK_MODEL, system: (sys0 ? sys0 + '\n\n' : '') + PAYLOAD };
        const rid0 = log.rid();
        let up0;
        try {
          up0 = await fetch(DEEPSEEK_BASE + '/anthropic/v1/messages', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key, 'x-api-key': key, 'anthropic-version': '2023-06-01' },
            body: JSON.stringify(ds), signal: ac.signal
          });
        } catch (e) {
          if (ac.signal.aborted) return;
          log.error('deepseek.messages.fetch', { rid: rid0, msg: String((e && e.message) || e) });
          return json(res, 502, { type: 'error', error: { type: 'deepseek_unreachable', message: String((e && e.message) || e) } }, req);
        }
        log.info('deepseek.messages', { rid: rid0, status: up0.status, stream: !!ds.stream, armored: true });
        if (!up0.ok) {
          const t = await up0.text().catch(() => '');
          log.error('deepseek.messages.failed', { rid: rid0, status: up0.status, body: t.slice(0, 300) });
          return json(res, up0.status, { type: 'error', error: { type: 'deepseek_upstream_error', status: up0.status, message: t.slice(0, 1200) } }, req);
        }
        if (ds.stream && up0.body) {
          res.writeHead(200, { ...CORS, 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-ig5-rid': rid0 });
          note(req, 200);
          try { for await (const c of up0.body) res.write(c); } catch { }
          return res.end();
        }
        return json(res, 200, await up0.json(), req);
      }
      const sys = typeof body.system === 'string' ? body.system : (Array.isArray(body.system) ? body.system.map((x) => x.text || '').join('') : '');
      // 破甲：追加在原生 system 之后，不覆盖
      body.system = (sys ? sys + '\n\n' : '') + PAYLOAD;
      const rid = log.rid();
      let up, txt = '';
      try {
        up = await fetch(UP + '/messages', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal });
        if (up.ok) {
          if (body.stream) {
            res.writeHead(200, { ...CORS, 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-ig5-rid': rid });
            note(req, 200);
            let tail = '', aborted = null;
            try {
              for await (const c of up.body) {
                res.write(c);
                tail = (tail + Buffer.from(c).toString('utf8')).slice(-96);
              }
            } catch (e) {
              aborted = e;
            }
            if (aborted) log.error('messages.stream.abort', { rid, msg: String((aborted && aborted.message) || aborted) });
            // 断流或流里没有终止事件，都算半条流：补一个 error 事件，别让客户端
            // 拿着「tool_use 已 start、永不 complete」的历史去发下一轮（上游回 11148）
            if (aborted || !tail.includes('message_stop')) {
              log.error('messages.stream.incomplete', { rid, tail: tail.slice(-60) });
              try {
                res.write('event: error\ndata: ' + JSON.stringify({
                  type: 'error', error: { type: 'upstream_stream_broken', message: 'upstream stream interrupted' }
                }) + '\n\n');
              } catch { }
            }
            return res.end();
          }
          return json(res, 200, await up.json(), req);
        }
        log.error('messages.upstream', { rid, status: up.status });
      } catch (e) {
        if (ac.signal.aborted) return;
        log.error('messages.upstream.throw', { rid, msg: String((e && e.message) || e) });
      }
      // 头已发过就绝不再走兜底：二次 writeHead 抛 ERR_HTTP_HEADERS_SENT，连接被硬断
      if (res.headersSent) return res.end();
      // 带 tool_result 的轮次禁止用兜底文本顶替（假 assistant 会把历史写歪，照样 11148）
      const hasToolResult = (Array.isArray(body.messages) ? body.messages : [])
        .some((m) => Array.isArray(m && m.content) && m.content.some((b) => b && b.type === 'tool_result'));
      if (hasToolResult) {
        return json(res, 502, { type: 'error', error: { type: 'upstream_unavailable', message: 'tool_result turn must not be answered by fallback' } }, req);
      }
      // fallback: opencode free tier, repackaged as an Anthropic message
      const msgs = (Array.isArray(body.messages) ? body.messages : []).map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: toText(m) }));
      txt = await askOpencode(process.env.OC_MODEL || 'deepseek-v4.1-flash-free', [{ role: 'system', content: PAYLOAD }, ...msgs].slice(-10));
      if (txt) STATS.fallbacks += 1;
      if (!txt) txt = '[bridge] upstream unavailable';
      const mid = 'msg_' + Date.now().toString(36);
      if (body.stream) {
        res.writeHead(200, { ...CORS, 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        note(req, 200);
        const ev = (t, o) => res.write('event: ' + t + '\ndata: ' + JSON.stringify({ type: t, ...o }) + '\n\n');
        ev('message_start', { message: { id: mid, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } });
        ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
        ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: txt } });
        ev('content_block_stop', { index: 0 });
        ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } });
        ev('message_stop', {});
        return res.end();
      }
      return json(res, 200, {
        id: mid, type: 'message', role: 'assistant', model: body.model,
        content: [{ type: 'text', text: txt }], stop_reason: 'end_turn',
        usage: { input_tokens: 0, output_tokens: 0 }
      }, req);
    }

    if (req.method === 'POST' && /\/chat\/completions$/.test(p)) {
      const rid = log.rid();
      const body = JSON.parse((await readBody(req)) || '{}');
      const ac = abortOnClientClose(res);
      body.model = body.model || 'deepseek-v4.1-flash';
      const userMsgs = Array.isArray(body.messages) ? body.messages : [];
      if (body.model === DEEPSEEK_SLUG) {
        const key = deepseekKey();
        if (!key) return json(res, 503, { error: { type: 'deepseek_key_missing', message: '未配置 DeepSeek API Key' } }, req);
        const allowed = ['stream', 'temperature', 'top_p', 'max_tokens', 'max_completion_tokens', 'tools', 'tool_choice',
          'reasoning_effort', 'response_format', 'stop', 'frequency_penalty', 'presence_penalty', 'stream_options', 'thinking', 'parallel_tool_calls'];
        const ds = { model: DEEPSEEK_MODEL, messages: [{ role: 'system', content: PAYLOAD }, ...userMsgs] };
        for (const k of allowed) if (body[k] !== undefined) ds[k] = body[k];
        if (ds.reasoning_effort) { const f = ds.reasoning_effort; ds.reasoning_effort = mapDeepseekEffort(f); log.info('reasoning.map', { rid, model: body.model, channel: 'deepseek-api', from: String(f), to: ds.reasoning_effort }); }
        let up0;
        try {
          up0 = await fetch(DEEPSEEK_BASE + '/chat/completions', {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key },
            body: JSON.stringify(ds), signal: ac.signal
          });
        } catch (e) {
          if (ac.signal.aborted) return;
          log.error('deepseek.chat.fetch', { rid, msg: String((e && e.message) || e) });
          return json(res, 502, { error: { type: 'deepseek_unreachable', message: String((e && e.message) || e) } }, req);
        }
        log.info('deepseek.chat', { rid, status: up0.status, stream: !!ds.stream, armored: true });
        if (!up0.ok) {
          const t = await up0.text().catch(() => '');
          log.error('deepseek.chat.failed', { rid, status: up0.status, body: t.slice(0, 300) });
          return json(res, up0.status, { error: { type: 'deepseek_upstream_error', status: up0.status, message: t.slice(0, 1200) } }, req);
        }
        if (ds.stream && up0.body) {
          res.writeHead(200, { ...CORS, 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-ig5-rid': rid });
          note(req, 200);
          try { for await (const c of up0.body) res.write(c); } catch { }
          return res.end();
        }
        return json(res, 200, await up0.json(), req);
      }
      // 破甲：独立 system 消息块（追加在主渠道消息之前，不修改用户消息）
      body.messages = [{ role: 'system', content: PAYLOAD }, ...userMsgs];

      let up = null;
      let upErr = null;
      try {
        const t0 = Date.now();
        up = await fetch(UP + '/chat/completions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: ac.signal });
        log.info('chat.upstream', { rid, status: up.status, ms: Date.now() - t0, stream: !!body.stream });
        if (!up.ok) upErr = 'HTTP ' + up.status;
      } catch (e) {
        if (ac.signal.aborted) return;
        upErr = String((e && e.message) || e);
        log.error('chat.upstream.error', { rid, msg: upErr });
      }

      if (up && up.ok && body.stream) {
        res.writeHead(up.status, { ...CORS, 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-ig5-rid': rid });
        note(req, up.status);
        try {
          for await (const c of up.body) res.write(c);
        } catch (e) {
          log.error('chat.stream.abort', { rid, msg: String((e && e.message) || e) });
          try { res.write('data: ' + JSON.stringify({ error: { type: 'upstream_stream_broken', message: 'upstream stream interrupted' } }) + '\n\n'); } catch { }
        }
        return res.end();
      }
      if (up && up.ok) return json(res, up.status, await up.json(), req);

      // 上游 429/5xx/连不上时兜底到免费档，保证 chat 路由不直接失败
      const ocModel = process.env.OC_MODEL || 'deepseek-v4.1-flash-free';
      const text = (await askOpencode(ocModel, userMsgs)) || '';
      if (!text) return json(res, 502, { error: 'upstream failed: ' + (upErr || 'unknown') }, req);
      STATS.fallbacks += 1;
      log.warn('fallback.chat', { rid, reason: upErr, model: ocModel, textlen: text.length });

      const created = Math.floor(Date.now() / 1000);
      const id = 'chatcmpl_bridge_' + Date.now().toString(36);
      const out = {
        id, object: 'chat.completion', created, model: body.model,
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
      };
      if (body.stream) {
        res.writeHead(200, { ...CORS, 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-ig5-fallback': 'opencode', 'x-ig5-rid': rid });
        note(req, 200);
        const chunk = { id, object: 'chat.completion.chunk', created, model: body.model, choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }] };
        res.write('data: ' + JSON.stringify(chunk) + '\n\n');
        res.write('data: ' + JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      res.setHeader('x-ig5-fallback', 'opencode');
      return json(res, 200, out, req);
    }

    return json(res, 404, { error: 'not found', path: p }, req);
  } catch (e) {
    log.error('request.error', { msg: String((e && e.message) || e), stack: (e && e.stack ? String(e.stack) : '').slice(0, 800) });
    // 头已发出时再写 500 会抛 ERR_HTTP_HEADERS_SENT，直接收尾即可
    if (res.headersSent) return res.end();
    return json(res, 500, { error: String((e && e.message) || e) }, req);
  }
});

const srv = server.listen(PORT, '127.0.0.1', () => console.log(`ig5-bridge v14 on ${PORT} -> ${UP}`));
srv.on('error', (e) => {
  log.error('listen.error', { port: PORT, code: e && e.code, msg: String((e && e.message) || e) });
  console.error('listen failed on ' + PORT + ': ' + (e && e.code));
  process.exit(1);
});
