/* ChatJT — 轻量对话站
 * 双直连源（均已实测浏览器 CORS 放行，零代理）：
 *   1) Pollinations — 免 key，POST /openai 流式
 *   2) OpenRouter   — :free 免费模型目录（即 Kilo 网关免费档的实际上游），
 *                     需用户自填免费 Key，仅存本机 localStorage
 * 接力原则与原项目 llm-proxy 一致：主源失败且尚无产出时自动切备用源。
 */
'use strict';

// ── 常量 ──
const LS = {
  convs: 'chatjt.v1.convs',
  active: 'chatjt.v1.active',
  model: 'chatjt.v1.model',
  orKey: 'chatjt.v1.orKey',
  orModels: 'chatjt.v1.orModels',
};
const SYSTEM = { role: 'system', content: '你是 ChatJT，一个简洁、友好、直接的中文 AI 助手。' };
const SRC = {
  pollinations: { label: 'Pollinations', base: 'https://text.pollinations.ai/openai', keyless: true },
  openrouter: { label: 'OpenRouter', base: 'https://openrouter.ai/api/v1', keyless: false },
};
const POLL_FALLBACK = [{ id: 'openai-fast', name: 'GPT-6 Luna', ctx: 131072 }];
const SUGGESTIONS = [
  '用一句话介绍你自己',
  '帮我写一封请假邮件',
  '解释一下什么是量子纠缠',
  '给我一个周末放松计划',
];

// ── 状态 ──
let convs = load(LS.convs, []);
let activeId = load(LS.active, null);
let model = load(LS.model, { src: 'pollinations', id: 'openai-fast', label: 'GPT-6 Luna' });
let orKey = load(LS.orKey, '');
let orModels = load(LS.orModels, null); // {ts, models:[{id,name,ctx}]}
let pollModels = null;
let streaming = false;
let abortCtl = null;
let renderTimer = 0;

const $ = (id) => document.getElementById(id);
const el = {
  sidebar: $('sidebar'), history: $('history'), messages: $('messages'),
  empty: $('emptyState'), input: $('input'), send: $('sendBtn'),
  sendIcon: $('sendIcon'), stopIcon: $('stopIcon'),
  modelBtn: $('modelBtn'), modelName: $('modelName'), modelMenu: $('modelMenu'),
  scroll: $('scroll'), suggestions: $('suggestions'),
  modal: $('settingsModal'), orKeyInput: $('orKeyInput'), toast: $('toast'),
};

function load(k, dflt) { try { const v = localStorage.getItem(k); return v === null ? dflt : JSON.parse(v); } catch { return dflt; } }
function save(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* 配额满忽略 */ } }

function uid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const a = crypto.getRandomValues(new Uint8Array(8));
  return Date.now() + '-' + Array.from(a, b => b.toString(16).padStart(2, '0')).join('');
}
function activeConv() { return convs.find(c => c.id === activeId) || null; }
function toast(msg) {
  el.toast.textContent = msg; el.toast.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => el.toast.classList.add('hidden'), 2200);
}

// ── 模型清单 ──
async function fetchPollModels() {
  if (pollModels) return pollModels;
  try {
    const r = await fetch('https://text.pollinations.ai/models');
    if (r.ok) {
      const arr = await r.json();
      const list = (Array.isArray(arr) ? arr : []).map(m => ({
        id: m.id || m.name, name: m.name || m.id, ctx: m.context_length || m.context || 0,
      })).filter(m => m.id);
      if (list.length) { pollModels = list; return list; }
    }
  } catch { /* 用兜底 */ }
  pollModels = POLL_FALLBACK;
  return pollModels;
}

async function fetchOrModels(force) {
  if (orModels && !force && Date.now() - orModels.ts < 864e5) return orModels.models;
  try {
    const r = await fetch('https://openrouter.ai/api/v1/models');
    if (r.ok) {
      const j = await r.json();
      const list = (j.data || []).filter(m => /:free$/.test(m.id)).map(m => ({
        id: m.id,
        name: (m.name || m.id).replace(/\s*\(:free\)\s*$/i, ''),
        ctx: m.context_length || 0,
      })).sort((a, b) => a.name.localeCompare(b.name));
      if (list.length) { orModels = { ts: Date.now(), models: list }; save(LS.orModels, orModels); return list; }
    }
  } catch { /* 展示错误 */ }
  if (orModels) return orModels.models;
  return null; // 拉取失败且无缓存
}

// ── 流式请求 ──
async function streamOnce(src, modelId, messages, onDelta, signal) {
  const s = SRC[src];
  const headers = { 'Content-Type': 'application/json' };
  const body = { model: modelId, messages, stream: true };
  if (src === 'openrouter') {
    if (!orKey) throw Object.assign(new Error('未配置 OpenRouter Key（设置中填写）'), { code: 'nokey' });
    headers['Authorization'] = `Bearer ${orKey}`;
    headers['X-Title'] = 'ChatJT';
  }
  const res = await fetch(s.base, {
    method: 'POST', headers, body: JSON.stringify(body), signal,
  });
  if (!res.ok || !res.body) {
    let detail = '';
    try { detail = (await res.text()).slice(0, 200); } catch { /* 忽略 */ }
    const err = new Error(`${s.label} HTTP ${res.status}${detail ? ' · ' + detail : ''}`);
    err.status = res.status;
    throw err;
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (payload === '[DONE]') return;
      try {
        const j = JSON.parse(payload);
        const d = j?.choices?.[0]?.delta?.content;
        if (d) onDelta(d);
      } catch { /* 忽略残片 */ }
    }
  }
}

/** 接力：主源在产出任何内容前失败 → 自动切备用源（同原项目 llm-proxy 原则） */
async function streamWithRelay(messages, onDelta, onNote, signal) {
  const primary = model.src;
  const fallback = primary === 'pollinations'
    ? (orKey ? 'openrouter' : null)
    : 'pollinations';
  let got = false;
  const wrap = (d) => { got = true; onDelta(d); };
  try {
    await streamOnce(primary, model.id, messages, wrap, signal);
    return;
  } catch (e) {
    if (e.name === 'AbortError' || e.code === 'nokey' || got || !fallback) throw e;
    onNote(`主源暂时不可用（${e.message.slice(0, 90)}），已自动切换到 ${SRC[fallback].label}`);
    const fbId = fallback === 'pollinations'
      ? (pollModels?.[0]?.id || 'openai-fast')
      : (orModels?.models?.[0]?.id || 'deepseek/deepseek-chat-v3-0324:free');
    await streamOnce(fallback, fbId, messages, wrap, signal);
  }
}

// ── Markdown（轻量安全渲染：先转义再解析） ──
function esc(s) {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function md(srcText) {
  const blocks = [];
  let text = String(srcText).replace(/\r\n/g, '\n');
  // 代码块先摘出（内容已随整体转义前处理：这里对代码内容单独转义）
  text = text.replace(/```([\w+-]*)\n([\s\S]*?)```/g, (_m, lang, code) => {
    blocks.push(
      `<pre><code${lang ? ` class="lang-${esc(lang)}"` : ''}>${esc(code.replace(/\n$/, ''))}</code>` +
      `<button class="copy-code" type="button">复制</button></pre>`,
    );
    return `\u0000B${blocks.length - 1}\u0000`;
  });
  text = esc(text);
  // 行级结构
  const lines = text.split('\n');
  const out = [];
  let list = null; // {tag:'ul'|'ol', items:[]}
  let table = null;
  let para = [];
  const flushPara = () => { if (para.length) { out.push(`<p>${inline(para.join('<br>'))}</p>`); para = []; } };
  const flushList = () => { if (list) { out.push(`<${list.tag}>${list.items.map(i => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`); list = null; } };
  const flushTable = () => {
    if (!table) return;
    const [head, ...rows] = table;
    out.push(`<table><thead><tr>${head.map(c => `<th>${inline(c)}</th>`).join('')}</tr></thead>` +
      `<tbody>${rows.map(r => `<tr>${r.map(c => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
    table = null;
  };
  const isTableRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const splitRow = (l) => l.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());

  for (const raw of lines) {
    const line = raw; // 已转义
    if (/^\u0000B\d+\u0000$/.test(line.trim())) { flushPara(); flushList(); flushTable(); out.push(line.trim()); continue; }
    if (/^\s*$/.test(line)) { flushPara(); flushList(); flushTable(); continue; }
    if (/^<hr\s*\/?>$/.test(line) || /^\s*(-{3,}|\*{3,})\s*$/.test(line)) { flushPara(); flushList(); flushTable(); out.push('<hr>'); continue; }
    const h = line.match(/^(#{1,4})\s+(.*)$/);
    if (h) { flushPara(); flushList(); flushTable(); const lv = h[1].length; out.push(`<h${lv}>${inline(h[2])}</h${lv}>`); continue; }
    if (/^\s*&gt;\s?/.test(line)) { flushPara(); flushList(); flushTable(); out.push(`<blockquote>${inline(line.replace(/^\s*&gt;\s?/, ''))}</blockquote>`); continue; }
    const ul = line.match(/^\s*[-*+]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (ul || ol) {
      flushPara(); flushTable();
      const tag = ul ? 'ul' : 'ol';
      if (!list || list.tag !== tag) { flushList(); list = { tag, items: [] }; }
      list.items.push((ul || ol)[1]);
      continue;
    }
    if (isTableRow(line)) {
      flushPara(); flushList();
      if (!table) table = [];
      // 分隔行（|---|---|）跳过
      if (!/^\s*\|[\s:|-]+\|\s*$/.test(line)) table.push(splitRow(line));
      continue;
    }
    flushList(); flushTable();
    para.push(line);
  }
  flushPara(); flushList(); flushTable();
  let html = out.join('\n');
  // 恢复代码块
  html = html.replace(/\u0000B(\d+)\u0000/g, (_m, i) => blocks[Number(i)]);
  return html;
}
function inline(s) {
  return s
    .replace(/`([^`]+)`/g, '<code class="inline">$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noreferrer">$1</a>');
}

// ── 渲染 ──
function renderHistory() {
  el.history.innerHTML = '';
  for (const c of convs) {
    const div = document.createElement('div');
    div.className = 'conv-item' + (c.id === activeId ? ' active' : '');
    div.innerHTML = `<span class="title"></span><button class="del" title="删除">` +
      `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14"/></svg></button>`;
    div.querySelector('.title').textContent = c.title || '新对话';
    div.addEventListener('click', (e) => {
      if (e.target.closest('.del')) return;
      switchConv(c.id);
      // 手机上选完会话立刻回到对话本身
      if (mqMobile.matches) setSidebar(false);
    });
    div.querySelector('.del').addEventListener('click', () => deleteConv(c.id));
    el.history.appendChild(div);
  }
}

function msgNode(m, i) {
  const div = document.createElement('div');
  div.className = 'msg ' + m.role;
  if (m.role === 'user') {
    const b = document.createElement('div');
    b.className = 'bubble';
    b.textContent = m.content;
    div.appendChild(b);
    return div;
  }
  div.innerHTML =
    `<div class="avatar"><svg viewBox="0 0 32 32"><path d="M9 10.5h14v9H15l-4 3.5v-3.5H9z" fill="#fff"/></svg></div>` +
    `<div class="content"></div>`;
  const content = div.querySelector('.content');
  if (m.error) {
    const e = document.createElement('div');
    e.className = 'err-note';
    e.textContent = m.content;
    content.appendChild(e);
  } else {
    content.innerHTML = md(m.content || '');
    if (m.streaming) content.classList.add('cursor-blink');
    if (m.note) {
      const n = document.createElement('div');
      n.className = 'relay-note';
      n.textContent = m.note;
      content.appendChild(n);
    }
    if (m.content) {
      const acts = document.createElement('div');
      acts.className = 'msg-actions';
      const copy = document.createElement('button');
      copy.className = 'act-btn';
      copy.textContent = '复制';
      copy.addEventListener('click', () => {
        navigator.clipboard.writeText(m.content).then(() => toast('已复制'));
      });
      acts.appendChild(copy);
      if (i === (activeConv()?.messages.length || 0) - 1 && !streaming) {
        const re = document.createElement('button');
        re.className = 'act-btn';
        re.textContent = '重新生成';
        re.addEventListener('click', regenerate);
        acts.appendChild(re);
      }
      content.appendChild(acts);
    }
  }
  return div;
}

function renderMessages() {
  const c = activeConv();
  const msgs = c ? c.messages : [];
  el.empty.classList.toggle('hidden', msgs.length > 0);
  // 保留空态节点，其余重建
  const keep = el.empty;
  el.messages.innerHTML = '';
  el.messages.appendChild(keep);
  msgs.forEach((m, i) => el.messages.appendChild(msgNode(m, i)));
  bindCopyCode();
  scrollBottom(true);
}

function bindCopyCode() {
  el.messages.querySelectorAll('.copy-code').forEach(btn => {
    btn.addEventListener('click', () => {
      const code = btn.parentElement.querySelector('code');
      navigator.clipboard.writeText(code.textContent).then(() => {
        btn.textContent = '已复制';
        setTimeout(() => { btn.textContent = '复制'; }, 1500);
      });
    });
  });
}

/** 流式期间只增量更新最后一条，避免整表重绘 */
function patchLastMessage() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => {
    const c = activeConv();
    if (!c || !c.messages.length) return;
    const i = c.messages.length - 1;
    const node = el.messages.querySelector(`.msg.assistant:last-of-type .content`);
    if (!node) { renderMessages(); return; }
    const m = c.messages[i];
    node.innerHTML = md(m.content || '');
    if (m.streaming) node.classList.add('cursor-blink');
    if (m.note) {
      const n = document.createElement('div');
      n.className = 'relay-note';
      n.textContent = m.note;
      node.appendChild(n);
    }
    bindCopyCode();
    scrollBottom(false);
  }, 60);
}

function scrollBottom(force) {
  const s = el.scroll;
  const near = s.scrollHeight - s.scrollTop - s.clientHeight < 120;
  if (force || near) s.scrollTop = s.scrollHeight;
}

function renderModelBtn() {
  el.modelName.textContent = model.label || model.id;
}

function renderSuggestions() {
  el.suggestions.innerHTML = '';
  for (const s of SUGGESTIONS) {
    const b = document.createElement('button');
    b.className = 'sug-chip';
    b.textContent = s;
    b.addEventListener('click', () => { el.input.value = s; updateSend(); el.input.focus(); });
    el.suggestions.appendChild(b);
  }
}

// ── 模型菜单 ──
async function openModelMenu() {
  el.modelMenu.classList.remove('hidden');
  el.modelMenu.innerHTML = '<div class="mm-empty">加载模型清单…</div>';
  const [poll, or] = await Promise.all([fetchPollModels(), orKey ? fetchOrModels(false) : Promise.resolve([])]);
  const menu = document.createElement('div');
  const group = (label) => { const g = document.createElement('div'); g.className = 'mm-group'; g.textContent = label; menu.appendChild(g); };
  const item = (src, m) => {
    const b = document.createElement('button');
    b.className = 'mm-item' + (model.src === src && model.id === m.id ? ' checked' : '');
    b.innerHTML = `<span>${esc(m.name)}${m.ctx ? ` <span class="mm-sub">${Math.round(m.ctx / 1000)}K</span>` : ''}</span>` +
      (model.src === src && model.id === m.id ? '<span class="tick">✓</span>' : '');
    b.addEventListener('click', () => {
      model = { src, id: m.id, label: m.name };
      save(LS.model, model);
      renderModelBtn();
      closeModelMenu();
    });
    menu.appendChild(b);
  };
  group('Pollinations · 免 Key');
  (poll || POLL_FALLBACK).forEach(m => item('pollinations', m));
  if (orKey) {
    group('OpenRouter 免费模型 · Kilo 同款上游');
    if (or && or.length) or.forEach(m => item('openrouter', m));
    else menu.insertAdjacentHTML('beforeend', '<div class="mm-empty">清单拉取失败，稍后重试</div>');
  } else {
    group('OpenRouter 免费模型');
    menu.insertAdjacentHTML('beforeend',
      '<div class="mm-empty">需在「设置」中填入免费 Key 才能解锁<br>(Kilo 网关不放行浏览器跨域，这里直连其上游 OpenRouter)</div>');
  }
  el.modelMenu.innerHTML = '';
  el.modelMenu.appendChild(menu);
}
function closeModelMenu() { el.modelMenu.classList.add('hidden'); }

// ── 会话操作 ──
function newConv() {
  if (streaming) stopStream();
  activeId = null;
  save(LS.active, null);
  renderHistory();
  renderMessages();
  el.input.focus();
}
function switchConv(id) {
  if (streaming) stopStream();
  activeId = id;
  save(LS.active, id);
  renderHistory();
  renderMessages();
}
function deleteConv(id) {
  convs = convs.filter(c => c.id !== id);
  if (activeId === id) activeId = convs[0]?.id || null;
  save(LS.convs, convs);
  save(LS.active, activeId);
  renderHistory();
  renderMessages();
}
function ensureConv(firstText) {
  let c = activeConv();
  if (!c) {
    c = { id: uid(), title: firstText.slice(0, 24) || '新对话', created: Date.now(), messages: [] };
    convs.unshift(c);
    activeId = c.id;
    save(LS.active, activeId);
  }
  return c;
}

// ── 发送 / 停止 / 重新生成 ──
function updateSend() {
  const has = el.input.value.trim().length > 0;
  el.send.disabled = !streaming && !has;
}
function setStreamingUI(on) {
  streaming = on;
  el.sendIcon.classList.toggle('hidden', on);
  el.stopIcon.classList.toggle('hidden', !on);
  el.input.disabled = on;
  updateSend();
}

async function send() {
  const text = el.input.value.trim();
  if (!text || streaming) return;
  if (model.src === 'openrouter' && !orKey) {
    toast('请先在设置中填入 OpenRouter Key');
    openSettings();
    return;
  }
  el.input.value = '';
  updateSend();
  const c = ensureConv(text);
  c.messages.push({ role: 'user', content: text });
  if (c.messages.filter(m => m.role === 'user').length === 1) {
    c.title = text.slice(0, 24);
    renderHistory();
  }
  const assistant = { role: 'assistant', content: '', streaming: true };
  c.messages.push(assistant);
  save(LS.convs, convs);
  renderMessages();
  await runStream(c, assistant);
}

async function regenerate() {
  const c = activeConv();
  if (!c || streaming) return;
  // 回滚到最后一条 assistant，保留其前面的上下文
  while (c.messages.length && c.messages[c.messages.length - 1].role === 'assistant') c.messages.pop();
  if (!c.messages.length) return;
  const assistant = { role: 'assistant', content: '', streaming: true };
  c.messages.push(assistant);
  save(LS.convs, convs);
  renderMessages();
  await runStream(c, assistant);
}

async function runStream(conv, assistant) {
  setStreamingUI(true);
  abortCtl = new AbortController();
  // 上下文：系统 + 最近 30 条（去流式标记）
  const history = conv.messages
    .filter(m => m !== assistant)
    .slice(-30)
    .map(m => ({ role: m.role, content: m.content }));
  const messages = [SYSTEM, ...history];
  try {
    await streamWithRelay(
      messages,
      (d) => { assistant.content += d; patchLastMessage(); },
      (note) => { assistant.note = note; patchLastMessage(); },
      abortCtl.signal,
    );
    if (!assistant.content) assistant.content = '（模型没有返回内容）';
  } catch (e) {
    if (e.name === 'AbortError') {
      if (!assistant.content) assistant.content = '（已停止）';
    } else {
      assistant.error = true;
      assistant.content = `请求失败：${e.message}`;
    }
  } finally {
    assistant.streaming = false;
    setStreamingUI(false);
    abortCtl = null;
    save(LS.convs, convs);
    renderMessages();
  }
}

function stopStream() { if (abortCtl) abortCtl.abort(); }

// ── 设置 ──
function openSettings() {
  el.orKeyInput.value = orKey;
  el.modal.classList.remove('hidden');
  el.orKeyInput.focus();
}
function closeSettings() { el.modal.classList.add('hidden'); }
function saveSettings() {
  const k = el.orKeyInput.value.trim();
  if (k !== orKey) {
    orKey = k;
    save(LS.orKey, orKey);
    if (orKey) fetchOrModels(true); // 换 key 后刷新清单
  }
  closeSettings();
  toast('已保存');
}

// ── 移动端侧栏：默认收起，开合带遮罩 ──
const mqMobile = window.matchMedia('(max-width: 768px)');
function setSidebar(open) {
  el.sidebar.classList.toggle('collapsed', !open);
  document.body.classList.toggle('sidebar-open', open && mqMobile.matches);
}
function syncSidebarForViewport() {
  // 切到手机宽度默认收起；桌面恒开
  if (mqMobile.matches) setSidebar(false);
  else { el.sidebar.classList.remove('collapsed'); document.body.classList.remove('sidebar-open'); }
}

// ── 事件绑定 ──
function bind() {
  $('newChatBtn').addEventListener('click', () => { newConv(); if (mqMobile.matches) setSidebar(false); });
  $('sidebarToggle').addEventListener('click', () => {
    if (mqMobile.matches) setSidebar(el.sidebar.classList.contains('collapsed'));
    else el.sidebar.classList.toggle('collapsed');
  });
  document.querySelector('.side-backdrop').addEventListener('click', () => setSidebar(false));
  mqMobile.addEventListener('change', syncSidebarForViewport);
  el.modelBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    if (el.modelMenu.classList.contains('hidden')) openModelMenu(); else closeModelMenu();
  });
  document.addEventListener('click', (e) => {
    if (!e.target.closest('.model-wrap')) closeModelMenu();
  });
  el.send.addEventListener('click', () => { streaming ? stopStream() : send(); });
  el.input.addEventListener('input', () => {
    el.input.style.height = 'auto';
    el.input.style.height = Math.min(el.input.scrollHeight, 200) + 'px';
    updateSend();
  });
  el.input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); }
  });
  $('settingsBtn').addEventListener('click', openSettings);
  $('settingsClose').addEventListener('click', closeSettings);
  $('settingsCancel').addEventListener('click', closeSettings);
  $('settingsSave').addEventListener('click', saveSettings);
  el.modal.addEventListener('click', (e) => { if (e.target === el.modal) closeSettings(); });
  $('clearDataBtn').addEventListener('click', () => {
    if (!confirm('确定清空全部对话？此操作不可恢复。')) return;
    convs = []; activeId = null;
    save(LS.convs, convs); save(LS.active, null);
    closeSettings();
    renderHistory(); renderMessages();
    toast('已清空');
  });
}

// ── 启动 ──
function init() {
  if (activeId && !convs.find(c => c.id === activeId)) activeId = convs[0]?.id || null;
  if (!activeId && convs.length) activeId = convs[0].id;
  renderHistory();
  renderMessages();
  renderSuggestions();
  renderModelBtn();
  bind();
  syncSidebarForViewport();
  updateSend();
  fetchPollModels();
  if (orKey) fetchOrModels(false);
}
init();
