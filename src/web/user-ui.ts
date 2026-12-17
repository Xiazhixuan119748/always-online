/**
 * Clean, consumer-grade Personal Agent Chat UI served at `GET /`.
 * Looks and feels like a normal modern AI assistant — hides all 5-primitive internals
 * while offering a one-click switcher to `/admin` for architecture inspection.
 */
export const USER_UI_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Personal Agent</title>
  <style>
    :root {
      --bg: #ffffff;
      --surface: #f7f8fa;
      --surface-hover: #eef1f6;
      --border: #e5e7eb;
      --text: #111827;
      --muted: #6b7280;
      --user-bg: #111827;
      --user-text: #ffffff;
      --accent: #2563eb;
      --ok: #10b981;
      --urgent: #ef4444;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0f1117;
        --surface: #181b24;
        --surface-hover: #222633;
        --border: #272c3a;
        --text: #f3f4f6;
        --muted: #9ca3af;
        --user-bg: #2563eb;
        --user-text: #ffffff;
      }
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { height: 100%; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Hiragino Sans GB", sans-serif;
      background: var(--bg);
      color: var(--text);
      display: flex;
      flex-direction: row;
      height: 100vh;
      overflow: hidden;
    }
    .sidebar {
      width: 248px;
      flex-shrink: 0;
      background: var(--surface);
      border-right: 1px solid var(--border);
      display: flex;
      flex-direction: column;
      height: 100vh;
      transition: margin-left 0.2s ease;
    }
    body.sidebar-collapsed .sidebar {
      margin-left: -248px;
    }
    .sidebar-top {
      padding: 12px;
      border-bottom: 1px solid var(--border);
    }
    .new-chat-btn {
      width: 100%;
      background: var(--bg);
      border: 1px solid var(--border);
      color: var(--text);
      padding: 9px 12px;
      border-radius: 10px;
      font-size: 13.5px;
      font-weight: 500;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      transition: all 0.15s;
    }
    .new-chat-btn:hover {
      border-color: var(--accent);
      background: var(--surface-hover);
    }
    .sidebar-section {
      padding: 10px 14px 6px;
      font-size: 11.5px;
      color: var(--muted);
      font-weight: 500;
    }
    .session-list {
      flex: 1;
      overflow-y: auto;
      padding: 0 8px 14px;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .session-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 6px;
      padding: 8px 10px;
      border-radius: 9px;
      font-size: 13px;
      color: var(--text);
      cursor: pointer;
      transition: background 0.12s;
    }
    .session-item:hover {
      background: var(--surface-hover);
    }
    .session-item.active {
      background: rgba(37,99,235,0.12);
      color: var(--accent);
      font-weight: 500;
    }
    .session-title {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .session-del {
      opacity: 0;
      background: transparent;
      border: none;
      color: var(--muted);
      font-size: 13px;
      cursor: pointer;
      padding: 2px 5px;
      border-radius: 5px;
      line-height: 1;
    }
    .session-item:hover .session-del { opacity: 1; }
    .session-del:hover { color: var(--urgent); background: rgba(239,68,68,0.12); }
    .main-shell {
      flex: 1;
      min-width: 0;
      display: flex;
      flex-direction: column;
      height: 100vh;
      position: relative;
    }
    .sidebar-toggle {
      background: transparent;
      border: 1px solid var(--border);
      color: var(--text);
      width: 32px;
      height: 32px;
      border-radius: 8px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 15px;
    }
    .sidebar-toggle:hover { background: var(--surface-hover); }
    @media (max-width: 768px) {
      .sidebar { position: fixed; z-index: 60; left: 0; top: 0; bottom: 0; box-shadow: 4px 0 20px rgba(0,0,0,0.18); }
    }
    header {
      height: 56px;
      flex-shrink: 0;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: space-between;
      padding: 0 20px;
      background: var(--bg);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-weight: 600;
      font-size: 15px;
    }
    .online-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--ok);
      box-shadow: 0 0 8px var(--ok);
    }
    .status-pill {
      font-size: 12px;
      font-weight: 400;
      color: var(--muted);
    }
    .model-select {
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 4px 8px;
      font-size: 12px;
      cursor: pointer;
      outline: none;
    }
    .model-select:hover { border-color: var(--accent); }
    .fb-row {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      margin-left: 8px;
    }
    .fb-btn {
      background: transparent;
      border: 1px solid transparent;
      color: var(--muted);
      font-size: 12px;
      cursor: pointer;
      padding: 1px 5px;
      border-radius: 5px;
      transition: all 0.12s;
    }
    .fb-btn:hover { background: var(--surface-hover); color: var(--text); }
    .fb-btn.active { border-color: var(--accent); color: var(--accent); background: rgba(37,99,235,0.1); }
    .tool-pill {
      display: inline-block;
      font-size: 11.5px;
      color: var(--accent);
      background: rgba(37,99,235,0.1);
      border: 1px solid rgba(37,99,235,0.22);
      border-radius: 999px;
      padding: 2px 9px;
      margin-bottom: 6px;
      margin-right: 4px;
    }
    .header-actions {
      display: flex;
      align-items: center;
      gap: 8px;
    }
    .btn-ghost {
      background: transparent;
      border: 1px solid var(--border);
      color: var(--text);
      padding: 6px 12px;
      border-radius: 8px;
      font-size: 13px;
      cursor: pointer;
      text-decoration: none;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: background 0.15s;
    }
    .btn-ghost:hover { background: var(--surface-hover); }

    main {
      flex: 1;
      overflow-y: auto;
      padding: 24px 16px 180px;
    }
    .chat-container {
      max-width: 780px;
      margin: 0 auto;
      display: flex;
      flex-direction: column;
      gap: 18px;
    }
    .welcome {
      text-align: center;
      margin: 64px auto 20px;
      max-width: 560px;
    }
    .welcome h2 { font-size: 24px; font-weight: 600; margin-bottom: 8px; }
    .welcome p { color: var(--muted); font-size: 14px; margin-bottom: 24px; }
    .suggestions {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 10px;
      text-align: left;
    }
    @media (max-width: 600px) { .suggestions { grid-template-columns: 1fr; } }
    .suggestion-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px 14px;
      font-size: 13px;
      cursor: pointer;
      transition: all 0.15s;
    }
    .suggestion-card:hover {
      background: var(--surface-hover);
      border-color: var(--accent);
    }
    .suggestion-card span { display: block; color: var(--muted); font-size: 12px; margin-top: 2px; }

    .msg-row {
      display: flex;
      flex-direction: column;
      max-width: 85%;
    }
    .msg-row.user { align-self: flex-end; align-items: flex-end; }
    .msg-row.agent { align-self: flex-start; align-items: flex-start; }

    .bubble {
      padding: 12px 16px;
      border-radius: 16px;
      font-size: 14.5px;
      line-height: 1.65;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .msg-row.user .bubble {
      background: var(--user-bg);
      color: var(--user-text);
      border-bottom-right-radius: 4px;
    }
    .msg-row.agent .bubble {
      background: var(--surface);
      border: 1px solid var(--border);
      border-bottom-left-radius: 4px;
    }
    .msg-row.agent.urgent .bubble {
      border-left: 3px solid var(--urgent);
    }
    .bubble-title {
      font-weight: 600;
      font-size: 13.5px;
      margin-bottom: 6px;
      color: var(--text);
    }
    .bubble a { color: var(--accent); text-decoration: none; }
    .bubble a:hover { text-decoration: underline; }
    .bubble code {
      background: rgba(127,127,127,0.15);
      padding: 1px 5px;
      border-radius: 4px;
      font-size: 13px;
    }
    .msg-time {
      font-size: 11px;
      color: var(--muted);
      margin-top: 4px;
      padding: 0 4px;
    }
    .approval-bar {
      display: flex;
      gap: 8px;
      margin-top: 10px;
    }
    .approval-bar button {
      padding: 6px 14px;
      border-radius: 8px;
      border: none;
      font-size: 13px;
      cursor: pointer;
      color: #fff;
    }
    .btn-approve { background: #10b981; }
    .btn-reject { background: #ef4444; }

    .thinking {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      color: var(--muted);
      font-size: 13px;
    }
    .pulse {
      width: 6px; height: 6px; border-radius: 50%; background: var(--accent);
      animation: pulse 1.2s infinite ease-in-out;
    }
    @keyframes pulse { 0%, 100% { opacity: 0.25; } 50% { opacity: 1; } }

    .composer-wrap {
      position: absolute;
      bottom: clamp(48px, 7vh, 88px); left: 0; right: 0;
      background: transparent;
      padding: 0 16px;
      pointer-events: none;
      transition: bottom 0.2s ease;
    }
    .composer {
      pointer-events: auto;
    }
    body.empty-state main {
      display: flex;
      align-items: center;
      justify-content: center;
      padding-bottom: 180px;
    }
    body.empty-state .welcome {
      margin: 0 auto;
    }
    body.empty-state .composer-wrap {
      bottom: 24vh;
    }
    .composer {
      max-width: 780px;
      margin: 0 auto;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      padding: 8px 10px 8px 16px;
      display: flex;
      align-items: flex-end;
      gap: 10px;
      box-shadow: 0 4px 20px rgba(0,0,0,0.08);
    }
    .composer:focus-within { border-color: var(--accent); }
    .composer textarea {
      flex: 1;
      border: none;
      background: transparent;
      color: var(--text);
      font-size: 14.5px;
      line-height: 1.5;
      resize: none;
      max-height: 160px;
      min-height: 24px;
      padding: 6px 0;
      outline: none;
      font-family: inherit;
    }
    .send-btn {
      background: var(--accent);
      color: #fff;
      border: none;
      border-radius: 10px;
      padding: 8px 16px;
      font-size: 13.5px;
      font-weight: 500;
      cursor: pointer;
      flex-shrink: 0;
    }
    .send-btn:disabled { opacity: 0.5; cursor: not-allowed; }

    /* Unified JoyAI-Style Connector Store Modal */
    .modal-backdrop {
      position: fixed; inset: 0; background: rgba(0,0,0,0.55);
      display: none; align-items: center; justify-content: center; z-index: 100;
      padding: 16px;
    }
    .modal-backdrop.open { display: flex; }
    .store-sheet {
      width: 440px; max-width: 100%; height: min(720px, 88vh);
      background: var(--bg); border: 1px solid var(--border);
      border-radius: 20px; display: flex; flex-direction: column;
      overflow: hidden; box-shadow: 0 20px 60px rgba(0,0,0,0.45);
      position: relative;
    }
    .store-head {
      padding: 16px 18px 12px; display: flex; align-items: center; justify-content: space-between;
    }
    .store-head-title { font-size: 16px; font-weight: 600; }
    .icon-btn {
      width: 32px; height: 32px; border-radius: 50%; border: 1px solid var(--border);
      background: var(--surface); color: var(--text); cursor: pointer;
      display: inline-flex; align-items: center; justify-content: center; font-size: 14px;
    }
    .store-search {
      margin: 0 16px 12px; background: var(--surface); border: 1px solid var(--border);
      border-radius: 999px; padding: 8px 14px; display: flex; align-items: center; gap: 8px;
    }
    .store-search input {
      border: none; background: transparent; color: var(--text); outline: none;
      width: 100%; font-size: 13.5px;
    }
    .seg-tabs {
      margin: 0 16px 12px; background: var(--surface); padding: 3px;
      border-radius: 999px; display: grid; grid-template-columns: 1fr 1fr;
    }
    .seg-tab {
      text-align: center; padding: 6px 0; font-size: 13px; border-radius: 999px;
      cursor: pointer; color: var(--muted); font-weight: 500;
    }
    .seg-tab.active { background: var(--bg); color: var(--text); box-shadow: 0 1px 4px rgba(0,0,0,0.15); }
    .store-body { flex: 1; overflow-y: auto; padding: 4px 16px 24px; }
    .cat-title { font-size: 12px; color: var(--muted); margin: 12px 4px 6px; font-weight: 500; }
    .app-group {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: 14px; overflow: hidden;
    }
    .app-row {
      display: flex; align-items: center; justify-content: space-between;
      padding: 12px 14px; cursor: pointer; transition: background 0.12s;
      border-bottom: 1px solid var(--border);
    }
    .app-row:last-child { border-bottom: none; }
    .app-row:hover { background: var(--surface-hover); }
    .app-left { display: flex; align-items: center; gap: 12px; }
    .app-icon {
      width: 34px; height: 34px; border-radius: 9px; display: inline-flex;
      align-items: center; justify-content: center; font-size: 18px;
      background: var(--bg); border: 1px solid var(--border);
    }
    .app-name { font-size: 14px; font-weight: 500; }
    .app-action { font-size: 13px; color: var(--accent); font-weight: 500; }
    .app-action.connected { color: var(--ok); }

    /* Step 1 Consent Sheet & Step 2 Setup View inside store-sheet */
    .sub-overlay {
      position: absolute; inset: 0; background: rgba(0,0,0,0.45);
      display: none; align-items: flex-end; z-index: 10;
    }
    .sub-overlay.open { display: flex; }
    .consent-card {
      width: 100%; background: var(--bg); border-top: 1px solid var(--border);
      border-radius: 20px 20px 0 0; padding: 20px 20px 24px;
    }
    .consent-head { display: flex; align-items: center; gap: 12px; margin-bottom: 16px; }
    .consent-icon {
      width: 44px; height: 44px; border-radius: 12px; font-size: 24px;
      display: flex; align-items: center; justify-content: center;
      background: var(--surface); border: 1px solid var(--border);
    }
    .consent-sec { margin-bottom: 14px; font-size: 13px; }
    .consent-sec-title { font-weight: 600; margin-bottom: 4px; }
    .consent-sec-desc { color: var(--muted); font-size: 12.5px; line-height: 1.5; }
    .btn-full {
      width: 100%; padding: 11px; border-radius: 999px; border: none;
      background: var(--accent); color: #fff; font-size: 14.5px; font-weight: 600;
      cursor: pointer; margin-top: 8px;
    }
    .btn-cancel {
      width: 100%; padding: 10px; border: none; background: transparent;
      color: var(--muted); font-size: 14px; cursor: pointer; margin-top: 4px;
    }
    .setup-page {
      position: absolute; inset: 0; background: var(--bg);
      display: none; flex-direction: column; z-index: 20;
    }
    .setup-page.open { display: flex; }
    .setup-body { flex: 1; overflow-y: auto; padding: 12px 20px 28px; display: flex; flex-direction: column; gap: 14px; }
    .info-banner {
      background: rgba(37,99,235,0.1); border: 1px solid rgba(37,99,235,0.25);
      border-radius: 12px; padding: 12px 14px; font-size: 12.5px; color: var(--accent); line-height: 1.55;
    }
    .guide-box {
      background: var(--surface); border: 1px solid var(--border);
      border-radius: 14px; padding: 14px;
    }
    .field label { display: block; font-size: 12.5px; color: var(--muted); margin-bottom: 6px; }
    .field input, .field textarea {
      width: 100%; background: var(--surface); color: var(--text);
      border: 1px solid var(--border); border-radius: 10px;
      padding: 10px 12px; font-size: 13.5px; font-family: inherit; outline: none;
    }
    .field input:focus, .field textarea:focus { border-color: var(--accent); }
    .code-box {
      background: var(--surface); border: 1px solid var(--border); border-radius: 10px;
      padding: 10px 12px; font-size: 12px; font-family: ui-monospace, monospace;
      word-break: break-all; color: var(--muted);
    }
    .stream-cursor {
      display: inline-block;
      width: 7px;
      height: 15px;
      margin-left: 3px;
      vertical-align: text-bottom;
      background: #2563eb;
      border-radius: 2px;
      animation: blink-cursor 0.85s steps(2, start) infinite;
    }
    @keyframes blink-cursor {
      0%, 49% { opacity: 1; }
      50%, 100% { opacity: 0; }
    }
    .stream-reasoning {
      margin-bottom: 8px;
      padding: 8px 10px;
      border-radius: 8px;
      background: rgba(148, 163, 184, 0.12);
      border-left: 3px solid #94a3b8;
      font-size: 12.5px;
      color: #64748b;
      white-space: pre-wrap;
    }
    .stream-reasoning summary {
      cursor: pointer;
      font-weight: 500;
      user-select: none;
    }
  </style>
</head>
<body>
  <aside class="sidebar" id="sidebar">
    <div class="sidebar-top">
      <button class="new-chat-btn" onclick="startNewChat()">➕ 新建对话</button>
    </div>
    <div class="sidebar-section">固定视图</div>
    <div style="padding: 0 8px 4px">
      <div class="session-item" id="sessionMain" onclick="selectSession('main')" title="包含 7×24 主动提醒、简报与默认对话">
        <span class="session-title">🏠 主对话（含主动推送）</span>
      </div>
    </div>
    <div class="sidebar-section">历史会话</div>
    <div class="session-list" id="sessionList"></div>
  </aside>

  <div class="main-shell">
    <header>
      <div class="brand">
        <button class="sidebar-toggle" onclick="toggleSidebar()" title="展开/收起会话列表">☰</button>
        <span class="online-dot"></span>
        <span>Personal Agent</span>
        <select class="model-select" id="modelPicker" onchange="switchModel(this.value)" title="一键热切换主模型"></select>
        <span class="status-pill" id="modelStatus">7×24 在线</span>
      </div>
      <div class="header-actions">
        <button class="btn-ghost" onclick="startNewChat()">➕ 新对话</button>
        <button class="btn-ghost" onclick="clearCurrentChat()" title="清空当前对话的全部消息（保留待审批卡片）">🧹 清空对话</button>
        <button class="btn-ghost" onclick="openConnections()">🔌 连接数据源</button>
        <button class="btn-ghost" onclick="openSettings()">🎛️ 设置</button>
        <button class="btn-ghost" onclick="triggerDigest()">📰 今日简报</button>
        <a class="btn-ghost" href="/admin">⚙️ 架构视图</a>
      </div>
    </header>

    <main id="scrollArea">
      <div class="chat-container" id="chatContainer"></div>
    </main>

    <div class="composer-wrap">
      <div class="composer">
        <textarea id="input" rows="1" placeholder="随时发消息，比如：今天有什么新消息？/ 帮我定个提醒 / 记住我关注 AI Agent…" onkeydown="handleKey(event)" oninput="autoResize(this)"></textarea>
        <button class="send-btn" id="sendBtn" onclick="sendMessage()">发送</button>
      </div>
    </div>
  </div>

  <!-- Unified Connector Store Modal -->
  <div class="modal-backdrop" id="connModal" onclick="if(event.target===this) closeConnections()">
    <div class="store-sheet">
      <div class="store-head">
        <button class="icon-btn" onclick="closeConnections()">✕</button>
        <div class="store-head-title">连接器</div>
        <div style="width:32px"></div>
      </div>

      <div class="store-search">
        <span style="color:var(--muted)">🔍</span>
        <input id="storeSearch" placeholder="搜索应用" oninput="renderStoreList()" />
      </div>

      <div class="seg-tabs">
        <div class="seg-tab active" id="tabAvail" onclick="switchStoreTab('available')">可连接</div>
        <div class="seg-tab" id="tabConn" onclick="switchStoreTab('connected')">已连接</div>
      </div>

      <div class="store-body" id="storeBody"></div>

      <!-- Step 1: Consent / Intro Bottom Sheet -->
      <div class="sub-overlay" id="consentOverlay" onclick="if(event.target===this) closeConsent()">
        <div class="consent-card" id="consentCard"></div>
      </div>

      <!-- Step 2: Dedicated Per-App Setup Page -->
      <div class="setup-page" id="setupPage">
        <div class="store-head" style="border-bottom:1px solid var(--border)">
          <button class="btn-ghost" style="border:none;padding:4px 8px" onclick="closeSetup()">‹ 返回</button>
          <div class="store-head-title" id="setupTitle"></div>
          <div style="width:48px"></div>
        </div>
        <div class="setup-body" id="setupBody"></div>
      </div>
    </div>
  </div>

  <script>
    let lastRenderKey = '';
    let waitingReply = false;
    let isStreaming = false;
    let currentSessionId = localStorage.getItem('always_online_session_id') || 'main';
    let cachedSessions = [];

    function toggleSidebar() {
      document.body.classList.toggle('sidebar-collapsed');
    }

    function renderSessionList() {
      const mainEl = document.getElementById('sessionMain');
      if (mainEl) mainEl.classList.toggle('active', currentSessionId === 'main');
      const listEl = document.getElementById('sessionList');
      if (!listEl) return;
      if (!cachedSessions.length) {
        listEl.innerHTML = '<div style="padding:10px 12px;font-size:12px;color:var(--muted)">暂无独立会话，点上方「新建对话」开始</div>';
        return;
      }
      listEl.innerHTML = cachedSessions.map(s => \`
        <div class="session-item \${s.id === currentSessionId ? 'active' : ''}" onclick="selectSession('\${esc(s.id)}')">
          <span class="session-title" title="\${esc(s.title)}">\${s.origin === 'auto' ? '🔔' : '💬'} \${esc(s.title)}</span>
          <button class="session-del" title="删除会话" onclick="event.stopPropagation(); deleteSession('\${esc(s.id)}')">✕</button>
        </div>
      \`).join('');
    }

    async function loadSessions() {
      try {
        const res = await fetch('/api/v1/sessions');
        const data = await res.json();
        cachedSessions = data.sessions || [];
        if (currentSessionId !== 'main' && !cachedSessions.some(s => s.id === currentSessionId)) {
          currentSessionId = 'main';
          localStorage.setItem('always_online_session_id', 'main');
        }
        renderSessionList();
      } catch {}
    }

    async function selectSession(id) {
      if (isStreaming) return;
      currentSessionId = id;
      localStorage.setItem('always_online_session_id', id);
      lastRenderKey = '';
      waitingReply = false;
      renderSessionList();
      await loadHistory(true);
    }

    async function startNewChat() {
      if (isStreaming) return;
      const res = await fetch('/api/v1/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '新对话' }),
      });
      const data = await res.json();
      if (data.session?.id) {
        currentSessionId = data.session.id;
        localStorage.setItem('always_online_session_id', currentSessionId);
        lastRenderKey = '';
        waitingReply = false;
        await loadSessions();
        await loadHistory(true);
        document.getElementById('input')?.focus();
      }
    }

    async function clearCurrentChat() {
      if (isStreaming) return;
      const label = currentSessionId === 'main' ? '主对话' : '当前对话';
      if (!confirm('确定清空' + label + '的全部消息吗？\\n待审批的卡片会保留，清空后无法恢复。')) return;
      const res = await fetch('/api/v1/sessions/' + encodeURIComponent(currentSessionId) + '/clear', { method: 'POST' });
      if (res.ok) {
        lastRenderKey = '';
        waitingReply = false;
        await loadSessions();
        await loadHistory(true);
      }
    }

    async function deleteSession(id) {
      await fetch('/api/v1/sessions/' + encodeURIComponent(id), { method: 'DELETE' });
      if (currentSessionId === id) {
        currentSessionId = 'main';
        localStorage.setItem('always_online_session_id', 'main');
        lastRenderKey = '';
      }
      await loadSessions();
      await loadHistory(true);
    }

    async function loadModels() {
      try {
        const res = await fetch('/api/v1/models');
        const data = await res.json();
        const picker = document.getElementById('modelPicker');
        picker.innerHTML = (data.models || []).map(m =>
          \`<option value="\${esc(m)}" \${m === data.smartModel ? 'selected' : ''}>\${esc(m)}</option>\`
        ).join('');
      } catch {}
    }

    async function switchModel(model) {
      const res = await fetch('/api/v1/models', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ smartModel: model }),
      });
      if (res.ok) {
        document.getElementById('modelStatus').textContent = '✅ 已切换至 ' + model;
        setTimeout(() => loadHistory(false), 1200);
      }
    }

    async function sendFeedback(outboxId, rating) {
      await fetch('/api/v1/feedback', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ outboxId, rating }),
      });
      lastRenderKey = '';
      await loadHistory(false);
    }

    function autoResize(el) {
      el.style.height = 'auto';
      el.style.height = Math.min(el.scrollHeight, 160) + 'px';
    }

    function handleKey(e) {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        sendMessage();
      }
    }

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }

    function renderMarkdown(text) {
      let html = esc(text);
      html = html.replace(/\\[([^\\]]+)\\]\\((https?:\\/\\/[^)]+)\\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
      html = html.replace(/\\*\\*([^*]+)\\*\\*/g, '<strong>$1</strong>');
      html = html.replace(/\`([^\`]+)\`/g, '<code>$1</code>');
      return html;
    }

    function formatTime(iso) {
      try {
        return new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
      } catch { return ''; }
    }

    async function loadHistory(forceScroll = false) {
      if (isStreaming) return;
      try {
        const qs = '?sessionId=' + encodeURIComponent(currentSessionId);
        const res = await fetch('/api/v1/chat-history' + qs);
        const data = await res.json();
        const tok = data.usageToday ? ((data.usageToday.inputTokens + data.usageToday.outputTokens) / 1000).toFixed(1) + 'k tok' : '';
        document.getElementById('modelStatus').textContent = data.llmConfigured
          ? '7×24 在线' + (tok ? ' · 今日 ' + tok : '')
          : '7×24 在线 · 未配置模型';

        const key = JSON.stringify([
          data.messages.length,
          data.messages[data.messages.length - 1]?.id,
          data.messages.map(m => m.feedback || '').join(','),
          data.pendingCount,
          waitingReply
        ]);
        if (key === lastRenderKey && !forceScroll) return;
        lastRenderKey = key;

        const container = document.getElementById('chatContainer');
        if (data.messages.length === 0 && !waitingReply) {
          document.body.classList.add('empty-state');
          container.innerHTML = \`
            <div class="welcome">
              <h2>你好，我是你的 7×24 私人助理</h2>
              <p>我一直在后台替你留意重要资讯、邮件、日程和快递。有任何事随时发消息给我。</p>
              <div class="suggestions">
                <div class="suggestion-card" onclick="sendPreset('看看最近收到了什么值得关注的新消息？')">
                  📰 查看最新情报
                  <span>汇总近期抓取并筛选过的高价值内容</span>
                </div>
                <div class="suggestion-card" onclick="sendPreset('帮我查看目前的运行状态、定时器和追踪中的快递')">
                  📦 查看状态与快递
                  <span>检查今日提醒、包裹单号与系统健康</span>
                </div>
                <div class="suggestion-card" onclick="sendPreset('记住我最近重点关注 AI Agent 架构、MCP 和独立开发')">
                  🧠 更新个人偏好
                  <span>告诉我你关心什么，我会记住并越推越准</span>
                </div>
                <div class="suggestion-card" onclick="sendPreset('帮我定一个 3 分钟后的提醒，内容是喝口水休息一下')">
                  ⏰ 设定主动提醒
                  <span>到点自动唤醒并主动推送消息给你</span>
                </div>
              </div>
            </div>
          \`;
          return;
        }

        document.body.classList.remove('empty-state');
        const isDoneThinking = data.pendingCount === 0;
        if (isDoneThinking) waitingReply = false;

        let html = data.messages.map(m => {
          if (m.role === 'user') {
            return \`
              <div class="msg-row user">
                <div class="bubble">\${esc(m.content)}</div>
                <div class="msg-time">\${formatTime(m.createdAt)}</div>
              </div>
            \`;
          }
          const isUrgent = m.title && m.title.includes('🚨');
          const showTitle = m.title && m.title !== '🤖 Personal Agent';
          const approvalHtml = m.approvalId && m.approvalStatus === 'pending'
            ? \`<div class="approval-bar">
                 <button class="btn-approve" onclick="decideApproval('\${m.approvalId}','approved')">✅ 同意执行</button>
                 <button class="btn-reject" onclick="decideApproval('\${m.approvalId}','rejected')">❌ 拒绝</button>
               </div>\`
            : '';
          const fbHtml = m.outboxId
            ? \`<span class="fb-row"><button class="fb-btn \${m.feedback==='up'?'active':''}" onclick="sendFeedback('\${m.outboxId}','up')" title="有用">👍</button><button class="fb-btn \${m.feedback==='down'?'active':''}" onclick="sendFeedback('\${m.outboxId}','down')" title="不想看/优化画像">👎</button></span>\`
            : '';
          return \`<div class="msg-row agent \${isUrgent ? 'urgent' : ''}"><div class="bubble">\${showTitle ? \`<div class="bubble-title">\${esc(m.title)}</div>\` : ''}<div>\${renderMarkdown(m.content)}</div>\${approvalHtml}</div><div class="msg-time">\${formatTime(m.createdAt)}\${fbHtml}</div></div>\`;
        }).join('');

        if (waitingReply || data.pendingCount > 0) {
          html += \`
            <div class="msg-row agent">
              <div class="bubble"><span class="thinking"><span class="pulse"></span> 正在思考并处理中…</span></div>
            </div>
          \`;
        }

        container.innerHTML = html;
        const area = document.getElementById('scrollArea');
        area.scrollTop = area.scrollHeight;
      } catch (err) {
        console.error(err);
      }
    }

    async function sendPreset(text) {
      document.getElementById('input').value = text;
      await sendMessage();
    }

    async function sendMessage() {
      const el = document.getElementById('input');
      const text = el.value.trim();
      if (!text || isStreaming) return;
      el.value = '';
      autoResize(el);

      document.body.classList.remove('empty-state');
      const container = document.getElementById('chatContainer');
      const area = document.getElementById('scrollArea');
      if (container.querySelector('.welcome')) container.innerHTML = '';

      // Append user bubble immediately
      const userNode = document.createElement('div');
      userNode.className = 'msg-row user';
      userNode.innerHTML = \`<div class="bubble">\${esc(text)}</div><div class="msg-time">刚刚</div>\`;
      container.appendChild(userNode);

      // Append live streaming agent bubble
      const agentNode = document.createElement('div');
      agentNode.className = 'msg-row agent';
      agentNode.innerHTML = \`<div class="bubble"><div class="stream-tools"></div><details class="stream-reasoning" style="display:none" open><summary>💭 思考过程</summary><div class="reasoning-body" style="margin-top:4px"></div></details><div class="stream-text"><span class="thinking"><span class="pulse"></span> 思考中…</span></div></div>\`;
      container.appendChild(agentNode);
      area.scrollTop = area.scrollHeight;

      const toolsBox = agentNode.querySelector('.stream-tools');
      const reasoningBox = agentNode.querySelector('.stream-reasoning');
      const reasoningBody = agentNode.querySelector('.reasoning-body');
      const textBox = agentNode.querySelector('.stream-text');
      const sendBtn = document.getElementById('sendBtn');
      sendBtn.disabled = true;
      isStreaming = true;

      let accText = '';
      let renderedLen = 0;
      let reasoningText = '';
      let streamFinished = false;
      let rafId = null;
      const toolStates = new Map();

      const renderToolPills = () => {
        const pills = Array.from(toolStates.values());
        toolsBox.innerHTML = pills.map(t => \`<span class="tool-pill">\${esc(t)}</span>\`).join('');
      };

      const renderStreamFrame = () => {
        if (renderedLen < accText.length) {
          const backlog = accText.length - renderedLen;
          // Adaptive typewriter step: smooth on normal chunks, catches up smoothly on large bursts
          const step = backlog > 80 ? Math.ceil(backlog / 8) : backlog > 24 ? 4 : 2;
          renderedLen = Math.min(accText.length, renderedLen + step);
          const visible = accText.slice(0, renderedLen);
          textBox.innerHTML = renderMarkdown(visible) + (streamFinished && renderedLen >= accText.length ? '' : '<span class="stream-cursor"></span>');
          area.scrollTop = area.scrollHeight;
        }
        if (!streamFinished || renderedLen < accText.length) {
          rafId = requestAnimationFrame(renderStreamFrame);
        } else {
          rafId = null;
        }
      };

      const ensureRaf = () => {
        if (rafId === null) rafId = requestAnimationFrame(renderStreamFrame);
      };

      try {
        const res = await fetch('/api/v1/chat/stream', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, sessionId: currentSessionId }),
        });

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = '';

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const frames = buf.split('\\n\\n');
          buf = frames.pop() || '';

          for (const frame of frames) {
            let evName = 'message';
            let evData = '';
            for (const line of frame.split('\\n')) {
              if (line.startsWith('event:')) evName = line.slice(6).trim();
              else if (line.startsWith('data:')) evData += line.slice(5).trim();
            }
            if (!evData) continue;
            const payload = JSON.parse(evData);

            if (evName === 'delta' && payload.text) {
              accText += payload.text;
              ensureRaf();
            } else if (evName === 'reasoning' && payload.text) {
              reasoningText += payload.text;
              reasoningBox.style.display = 'block';
              reasoningBody.textContent = reasoningText;
              area.scrollTop = area.scrollHeight;
            } else if (evName === 'tool') {
              if (payload.status === 'calling') {
                toolStates.set(payload.name, '🔧 调用 ' + payload.name + '…');
              } else if (payload.status === 'done') {
                toolStates.set(payload.name, '✅ ' + payload.name);
              } else if (payload.status === 'deferred') {
                toolStates.set('approval', '🔐 已挂起等待审批');
              }
              renderToolPills();
              area.scrollTop = area.scrollHeight;
            } else if (evName === 'error') {
              streamFinished = true;
              textBox.innerHTML = '❌ ' + esc(payload.error || '出错了');
            }
          }
        }
      } catch (err) {
        textBox.innerHTML = '❌ 流式连接中断：' + esc(err.message || err);
      } finally {
        streamFinished = true;
        if (rafId !== null) {
          cancelAnimationFrame(rafId);
          rafId = null;
        }
        if (accText) {
          textBox.innerHTML = renderMarkdown(accText);
        }
        if (reasoningBox && reasoningText) {
          reasoningBox.open = false;
        }
        isStreaming = false;
        sendBtn.disabled = false;
        lastRenderKey = '';
        await loadSessions();
        await loadHistory(true);
      }
    }

    async function triggerDigest() {
      waitingReply = true;
      await fetch('/api/v1/digest/trigger', { method: 'POST' });
      await loadHistory(true);
    }

    async function decideApproval(id, decision) {
      waitingReply = true;
      await fetch('/api/v1/approvals/' + encodeURIComponent(id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision })
      });
      await loadHistory(true);
    }

    const CONNECTOR_CATALOG = [
      // 消息
      {
        id: 'wechat', category: '消息', name: '微信', subtitle: '微信 · Claw Bot 官方扫码', icon: '💬',
        canDoTitle: '在微信中交代任务',
        canDoDesc: '通过腾讯官方微信 Claw Bot（iLink 协议）扫码连接，随时在微信向 Agent 发指令。',
        authNote: '官方微信 ClawBot 通道，无需密码、零封号风险，随时可断开。',
        setupType: 'wechat-qr',
      },
      {
        id: 'qq', category: '消息', name: 'QQ', subtitle: 'QQ 机器人 · 扫码连接', icon: '🐧',
        canDoTitle: '在 QQ 中交代任务',
        canDoDesc: '手机 QQ 扫一扫即可绑定专属 AI 助手，在熟悉的 QQ 聊天窗口随时对话。',
        authNote: '走腾讯官方 QQ 机器人通道，扫码即可连接，无需输入任何密码或密钥。',
        setupType: 'qq-qr',
      },
      {
        id: 'feishu', category: '消息', name: '飞书', subtitle: '飞书 CLI 应用 · 一键创建', icon: '🕊️',
        canDoTitle: '在飞书中对话、接收消息和提醒',
        canDoDesc: '直接跳转飞书开放平台一键创建或选择已有 CLI 应用，自动完成配置。',
        authNote: '使用飞书官方 CLI 与长连接协议，无需公网 IP。',
        setupType: 'feishu-cli',
      },
      // 内容
      {
        id: 'douyin', category: '内容', name: '抖音', subtitle: '官方 CLI · 扫码授权', icon: '🎵',
        canDoTitle: '分析作品、收藏与评论互动',
        canDoDesc: '通过抖音官方 douyin-open-cli 扫码登录，读取你的收藏作品、视频文稿与评论。',
        authNote: '抖音官方扫码授权（24小时有效），全程无需输入任何密码或密钥。',
        setupType: 'douyin-qr',
      },
      {
        id: 'xiaohongshu', category: '内容', name: '小红书', subtitle: '扫码授权登录', icon: '📕',
        canDoTitle: '搜索笔记、追踪关注博主与评论',
        canDoDesc: '弹出小红书官方扫码窗口，手机小红书扫一扫即可完成本地安全授权。',
        authNote: '登录态仅保存在你本机，不上传账号密码，随时可断开清除。',
        setupType: 'xhs-qr',
      },
      // 邮箱
      {
        id: 'agent-mail', category: '邮箱', name: 'Agent Mail (QQ 邮箱)', subtitle: '官方 @agent.qq.com · 零授权码一键授权', icon: '⚡',
        canDoTitle: '专属 Agent 邮箱自动收发与监听',
        canDoDesc: '通过腾讯 QQ 邮箱官方 agently-cli 一键微信/QQ 授权，免开 IMAP、免填授权码，新邮件自动巡检处理，发邮件自动触发审批。',
        authNote: '腾讯官方 OAuth 授权，凭据保存在系统钥匙串中，绝不触碰你的登录密码。',
        setupType: 'agent-mail-oauth',
      },
      {
        id: 'qq-mail', category: '邮箱', name: 'QQ邮箱', subtitle: '收发邮件、查找重要信息', icon: '✉️',
        canDoTitle: '在对话里查看邮件',
        canDoDesc: '让 Agent 帮你读摘要、盯重要来信、提取账单与验证码。',
        authNote: '通过 QQ 邮箱官方 IMAP 授权码连接，不是你的 QQ 登录密码。',
        setupType: 'imap',
        officialUrl: 'https://mail.qq.com/', officialLabel: '打开 QQ 邮箱官网',
        banner: '开启 QQ 邮箱的 IMAP/SMTP 服务，填写邮箱地址和授权码，支持 qq.com、foxmail.com。'
      },
      {
        id: '163-mail', category: '邮箱', name: '网易邮箱', subtitle: '163 / 126 邮箱', icon: '📮',
        canDoTitle: '自动盯守网易邮箱重要邮件',
        canDoDesc: '自动过滤广告邮件，重要来信与验证码第一时间主动提醒你。',
        authNote: '使用网易邮箱 IMAP 客户端授权密码连接，随时可撤销。',
        setupType: 'imap',
        officialUrl: 'https://mail.163.com/', officialLabel: '打开网易邮箱官网',
        banner: '在网易邮箱「设置 → POP3/SMTP/IMAP」开启 IMAP 服务，复制授权密码填入下方。'
      },
      {
        id: 'gmail', category: '邮箱', name: 'Gmail', subtitle: 'Google 邮箱一键授权', icon: '📧',
        canDoTitle: '一键授权读取 Gmail',
        canDoDesc: '自动识别重要邮件、机票行程与订阅更新，支持在对话中检索历史邮件。',
        authNote: '通过 Composio 官方 OAuth 授权，不保存你的 Google 密码。',
        setupType: 'composio', composioSlug: 'gmail'
      },
      // 生活
      {
        id: 'kuaidi100', category: '生活', name: '快递100', subtitle: '查物流轨迹、预估时效和运费', icon: '📦',
        canDoTitle: '一句话查全部包裹到哪了',
        canDoDesc: '自动推送签收提醒，异常件第一时间告诉你。',
        authNote: '仅读取你的运单号与物流状态，请务必仔细监督。',
        setupType: 'token',
        officialUrl: 'https://api.kuaidi100.com/',
        officialLabel: '打开快递100官网',
        banner: '在快递100开放平台注册并开通物流 MCP Server / API，在管理后台复制授权 Key 粘贴到这里。',
        tokenLabel: '连接密钥（授权 Key）'
      },
    ];

    let storeState = { composioConfigured: false, connectedIds: [], ingestBase: '', ingestToken: '', rssFeeds: [] };
    let currentStoreTab = 'available';

    async function openConnections() {
      document.getElementById('connModal').classList.add('open');
      closeConsent();
      closeSetup();
      const res = await fetch('/api/v1/connector-store');
      storeState = await res.json();
      renderStoreList();
    }

    function closeConnections() {
      document.getElementById('connModal').classList.remove('open');
    }

    function switchStoreTab(tab) {
      currentStoreTab = tab;
      document.getElementById('tabAvail').classList.toggle('active', tab === 'available');
      document.getElementById('tabConn').classList.toggle('active', tab === 'connected');
      renderStoreList();
    }

    function renderStoreList() {
      const q = (document.getElementById('storeSearch').value || '').trim().toLowerCase();
      const connectedSet = new Set(storeState.connectedIds || []);
      const filtered = CONNECTOR_CATALOG.filter(item => {
        const isConn = connectedSet.has(item.id);
        if (currentStoreTab === 'connected' && !isConn) return false;
        if (currentStoreTab === 'available' && isConn) return false;
        if (q && !item.name.toLowerCase().includes(q) && !item.subtitle.toLowerCase().includes(q)) return false;
        return true;
      });

      if (filtered.length === 0) {
        document.getElementById('storeBody').innerHTML =
          '<div style="text-align:center;color:var(--muted);padding:48px 0;font-size:13.5px">' +
          (currentStoreTab === 'connected' ? '还没有已连接的应用，去「可连接」里挑一个吧' : '没有找到匹配的应用') + '</div>';
        return;
      }

      const groups = new Map();
      for (const item of filtered) {
        if (!groups.has(item.category)) groups.set(item.category, []);
        groups.get(item.category).push(item);
      }

      let html = '';
      for (const [cat, items] of groups.entries()) {
        html += \`<div class="cat-title">\${esc(cat)}</div><div class="app-group">\`;
        for (const it of items) {
          const isConn = connectedSet.has(it.id);
          html += \`
            <div class="app-row" onclick="openConsent('\${it.id}')">
              <div class="app-left">
                <div class="app-icon">\${it.icon}</div>
                <div class="app-name">\${esc(it.name)}</div>
              </div>
              <div class="app-action \${isConn ? 'connected' : ''}">\${isConn ? '查看' : '连接'}</div>
            </div>
          \`;
        }
        html += '</div>';
      }
      document.getElementById('storeBody').innerHTML = html;
    }

    function openConsent(id) {
      const item = CONNECTOR_CATALOG.find(x => x.id === id);
      if (!item) return;
      const isConn = (storeState.connectedIds || []).includes(id);
      document.getElementById('consentCard').innerHTML = \`
        <div class="consent-head">
          <div class="consent-icon">\${item.icon}</div>
          <div>
            <div style="font-size:16px;font-weight:600">\${isConn ? item.name : '连接' + item.name}</div>
            <div style="font-size:12.5px;color:var(--muted)">\${isConn ? '● 已连接' : esc(item.subtitle)}</div>
          </div>
        </div>
        <div class="consent-sec">
          <div class="consent-sec-title">⚡ \${esc(item.canDoTitle)}</div>
          <div class="consent-sec-desc">\${esc(item.canDoDesc)}</div>
        </div>
        <div class="consent-sec">
          <div class="consent-sec-title">🛡️ 授权说明</div>
          <div class="consent-sec-desc">\${esc(item.authNote)}</div>
        </div>
        \${isConn
          ? \`<button class="btn-full" onclick="openSetup('\${id}')">修改配置</button>
             <button class="btn-cancel" style="color:var(--urgent)" onclick="disconnectStoreItem('\${id}')">断开连接</button>\`
          : \`<button class="btn-full" onclick="proceedConnect('\${id}')">连接\${esc(item.name)}</button>
             <button class="btn-cancel" onclick="closeConsent()">取消</button>\`
        }
      \`;
      document.getElementById('consentOverlay').classList.add('open');
    }

    function closeConsent() {
      document.getElementById('consentOverlay').classList.remove('open');
    }

    function proceedConnect(id) {
      const item = CONNECTOR_CATALOG.find(x => x.id === id);
      if (!item) return;
      if (item.setupType === 'composio') {
        if (storeState.composioConfigured) {
          window.location.href = '/api/v1/composio/' + encodeURIComponent(item.composioSlug) + '/connect';
        } else {
          alert('服务端尚未配置 Composio API Key，请在服务器 .env 中配置 COMPOSIO_API_KEY 后即可一键跳转官方授权页。');
        }
        return;
      }
      openSetup(id);
    }

    function openSetup(id) {
      closeConsent();
      const item = CONNECTOR_CATALOG.find(x => x.id === id);
      if (!item) return;
      document.getElementById('setupTitle').textContent = item.name;
      let body = \`
        <div style="display:flex;align-items:center;gap:12px">
          <div class="consent-icon">\${item.icon}</div>
          <div>
            <div style="font-size:17px;font-weight:600">\${esc(item.name)}</div>
            <div style="font-size:12.5px;color:var(--muted)">\${esc(item.subtitle)}</div>
          </div>
        </div>
      \`;

      if (item.banner) {
        body += \`<div class="info-banner">\${esc(item.banner)}</div>\`;
      }
      if (item.officialUrl) {
        body += \`
          <div class="guide-box">
            <div style="font-size:13px;font-weight:600;margin-bottom:4px">先去官网获取授权信息</div>
            <div style="font-size:12px;color:var(--muted);margin-bottom:10px">登录后复制对应授权码或 Key 回来粘贴即可。</div>
            <a href="\${item.officialUrl}" target="_blank" style="text-decoration:none">
              <button class="btn-full" style="margin-top:0;border-radius:10px">\${esc(item.officialLabel)}</button>
            </a>
          </div>
        \`;
      }

      if (item.setupType === 'wechat-qr') {
        body += \`
          <div class="guide-box" style="text-align:center">
            <div id="wxQrStatus" style="font-size:13px;color:var(--urgent);margin-bottom:10px">● 正在加载官方微信 ClawBot 二维码…</div>
            <div id="wxQrBox" style="min-height:220px;display:flex;align-items:center;justify-content:center"></div>
            <div style="font-size:12px;color:var(--muted);margin-top:10px">使用手机微信「扫一扫」扫描上方二维码并确认授权</div>
            <button class="btn-ghost" style="margin-top:10px" onclick="loadWechatQr()">🔄 刷新二维码</button>
          </div>
        \`;
        document.getElementById('setupBody').innerHTML = body;
        document.getElementById('setupPage').classList.add('open');
        loadWechatQr();
        return;
      } else if (item.setupType === 'agent-mail-oauth') {
        body += \`
          <div class="guide-box" style="text-align:center">
            <div style="font-size:14px;font-weight:600;margin-bottom:6px">QQ 邮箱 Agent Mail 一键授权</div>
            <div style="font-size:12.5px;color:var(--muted);margin-bottom:14px">点击下方按钮生成官方授权链接，在浏览器中用微信/QQ 完成授权后将自动关闭并返回，无需填写任何授权码。</div>
            <button class="btn-full" id="amBtn" style="margin-top:0;border-radius:10px" onclick="launchAgentMail()">⚡ 去腾讯官方授权 Agent Mail</button>
            <div id="amMsg" style="font-size:12px;color:var(--muted);margin-top:10px;word-break:break-all"></div>
          </div>
        \`;
      } else if (item.setupType === 'feishu-cli') {
        body += \`
          <div class="guide-box" style="text-align:center">
            <div style="font-size:14px;font-weight:600;margin-bottom:6px">飞书开放平台一键授权</div>
            <div style="font-size:12.5px;color:var(--muted);margin-bottom:14px">点击下方按钮直接前往飞书开放平台，选择已有应用或一键创建 CLI 应用，无需手动填写任何密钥。</div>
            <button class="btn-full" id="feishuCliBtn" style="margin-top:0;border-radius:10px" onclick="launchFeishuCli()">🚀 去飞书开放平台授权</button>
            <div id="feishuCliMsg" style="font-size:12px;color:var(--muted);margin-top:10px"></div>
          </div>
        \`;
      } else if (item.setupType === 'douyin-qr') {
        body += \`
          <div class="guide-box" style="text-align:center">
            <div id="dyQrStatus" style="font-size:13px;color:var(--urgent);margin-bottom:10px">● 正在拉取抖音官方登录二维码…</div>
            <div id="dyQrBox" style="min-height:220px;display:flex;align-items:center;justify-content:center"></div>
            <div style="font-size:12px;color:var(--muted);margin-top:10px">使用手机「抖音 App」扫一扫确认授权</div>
            <button class="btn-ghost" style="margin-top:10px" onclick="loadDouyinQr()">🔄 刷新二维码</button>
          </div>
        \`;
        document.getElementById('setupBody').innerHTML = body;
        document.getElementById('setupPage').classList.add('open');
        loadDouyinQr();
        return;
      } else if (item.setupType === 'xhs-qr') {
        body += \`
          <div class="guide-box" style="text-align:center">
            <div id="xhsStatus" style="font-size:13.5px;font-weight:600;margin-bottom:6px">小红书扫码登录</div>
            <div style="font-size:12.5px;color:var(--muted);margin-bottom:14px">点击下方按钮自动弹出小红书官方扫码窗口，使用手机小红书 App 扫一扫后将自动完成连接。</div>
            <button class="btn-full" id="xhsBtn" style="margin-top:0;border-radius:10px" onclick="launchXhsLogin()">📕 弹出小红书扫码窗口</button>
          </div>
        \`;
      } else if (item.setupType === 'qq-qr') {
        body += \`
          <div class="guide-box" style="text-align:center">
            <div style="font-size:14px;font-weight:600;margin-bottom:6px">手机 QQ 扫码连接</div>
            <div style="font-size:12.5px;color:var(--muted);margin-bottom:14px">点击下方按钮进入腾讯官方 QQ 机器人快捷扫码页，使用手机 QQ 扫一扫即可完成创建与绑定。</div>
            <a href="https://q.qq.com/qqbot/openclaw/index.html" target="_blank" style="text-decoration:none">
              <button class="btn-full" style="margin-top:0;border-radius:10px">🐧 前往 QQ 官方扫码授权</button>
            </a>
          </div>
        \`;
      } else if (item.setupType === 'imap') {
        body += \`
          <div class="field"><label>邮箱地址</label><input id="f_email" placeholder="example@\${id==='qq-mail'?'qq.com':'163.com'}" /></div>
          <div class="field"><label>邮箱授权码</label><input id="f_code" type="password" placeholder="不是邮箱登录密码" /></div>
          <div id="setupErr" style="font-size:12px;color:var(--urgent)"></div>
          <button class="btn-full" onclick="submitSetup('\${id}')">保存并连接</button>
        \`;
      } else if (item.setupType === 'token') {
        body += \`
          <div class="field"><label>\${esc(item.tokenLabel || '连接密钥')}</label><input id="f_token" value="\${esc(item.defaultVal || '')}" placeholder="粘贴官网提供的内容" /></div>
          <div id="setupErr" style="font-size:12px;color:var(--urgent)"></div>
          <button class="btn-full" onclick="submitSetup('\${id}')">保存并连接</button>
        \`;
      }

      document.getElementById('setupBody').innerHTML = body;
      document.getElementById('setupPage').classList.add('open');
    }

    let wxPollTimer = null;

    function closeSetup() {
      if (wxPollTimer) { clearInterval(wxPollTimer); wxPollTimer = null; }
      document.getElementById('setupPage').classList.remove('open');
    }

    async function loadDouyinQr() {
      if (wxPollTimer) { clearInterval(wxPollTimer); wxPollTimer = null; }
      const statusEl = document.getElementById('dyQrStatus');
      const boxEl = document.getElementById('dyQrBox');
      statusEl.style.color = 'var(--muted)';
      statusEl.textContent = '● 正在拉取抖音官方登录二维码…';
      boxEl.innerHTML = '';
      try {
        const res = await fetch('/api/v1/douyin/qrcode');
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '获取失败');
        boxEl.innerHTML = \`<img src="\${data.qrDataUrl}" style="width:220px;height:220px;border-radius:12px;background:#fff;padding:8px" />\`;
        statusEl.style.color = 'var(--urgent)';
        statusEl.textContent = '● 等待抖音 App 扫码';
        wxPollTimer = setInterval(async () => {
          try {
            const stRes = await fetch('/api/v1/douyin/qrcode-status');
            const st = await stRes.json();
            if (st.connected) {
              clearInterval(wxPollTimer); wxPollTimer = null;
              statusEl.style.color = 'var(--ok)';
              statusEl.textContent = '✅ 抖音授权成功！';
              setTimeout(async () => {
                closeSetup();
                await openConnections();
                switchStoreTab('connected');
              }, 1000);
            } else if (st.status === 'expired') {
              clearInterval(wxPollTimer); wxPollTimer = null;
              statusEl.textContent = '⚠️ 二维码已过期，请点击刷新';
            }
          } catch {}
        }, 2000);
      } catch (err) {
        statusEl.textContent = '❌ ' + (err.message || err);
      }
    }

    async function launchXhsLogin() {
      if (wxPollTimer) { clearInterval(wxPollTimer); wxPollTimer = null; }
      const btn = document.getElementById('xhsBtn');
      const statusEl = document.getElementById('xhsStatus');
      btn.disabled = true;
      statusEl.textContent = '● 正在拉起小红书扫码登录窗口（首次约需 5~10 秒）…';
      try {
        const res = await fetch('/api/v1/xiaohongshu/login', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '启动失败');
        statusEl.textContent = '● 请在弹出的浏览器窗口中用小红书 App 扫码…';
        wxPollTimer = setInterval(async () => {
          try {
            const stRes = await fetch('/api/v1/xiaohongshu/status');
            const st = await stRes.json();
            if (st.connected) {
              clearInterval(wxPollTimer); wxPollTimer = null;
              statusEl.style.color = 'var(--ok)';
              statusEl.textContent = '✅ 小红书登录成功！';
              setTimeout(async () => {
                closeSetup();
                await openConnections();
                switchStoreTab('connected');
              }, 1000);
            } else if (st.error) {
              clearInterval(wxPollTimer); wxPollTimer = null;
              statusEl.style.color = 'var(--urgent)';
              statusEl.textContent = '❌ ' + st.error;
              btn.disabled = false;
            }
          } catch {}
        }, 2500);
      } catch (err) {
        statusEl.textContent = '❌ ' + (err.message || err);
        btn.disabled = false;
      }
    }

    async function loadWechatQr() {
      if (wxPollTimer) { clearInterval(wxPollTimer); wxPollTimer = null; }
      const statusEl = document.getElementById('wxQrStatus');
      const boxEl = document.getElementById('wxQrBox');
      statusEl.textContent = '● 正在请求腾讯微信 ClawBot 官方二维码…';
      boxEl.innerHTML = '';
      try {
        const res = await fetch('/api/v1/wechat/qrcode');
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '获取失败');
        boxEl.innerHTML = \`<img src="\${data.qrDataUrl}" style="width:220px;height:220px;border-radius:12px;background:#fff;padding:8px" />\`;
        statusEl.textContent = '● 等待微信扫码';
        wxPollTimer = setInterval(async () => {
          try {
            const stRes = await fetch('/api/v1/wechat/qrcode-status?qrcode=' + encodeURIComponent(data.qrcode));
            const st = await stRes.json();
            if (st.status === 'scaned') {
              statusEl.style.color = 'var(--accent)';
              statusEl.textContent = '● 已扫码，请在手机微信上点击确认授权…';
            } else if (st.status === 'confirmed') {
              clearInterval(wxPollTimer); wxPollTimer = null;
              statusEl.style.color = 'var(--ok)';
              statusEl.textContent = '✅ 微信 ClawBot 绑定成功！';
              setTimeout(async () => {
                closeSetup();
                await openConnections();
                switchStoreTab('connected');
              }, 1000);
            } else if (st.status === 'expired') {
              clearInterval(wxPollTimer); wxPollTimer = null;
              statusEl.textContent = '⚠️ 二维码已过期，请点击下方刷新';
            }
          } catch {}
        }, 2000);
      } catch (err) {
        statusEl.textContent = '❌ ' + (err.message || err);
      }
    }

    async function launchAgentMail() {
      if (wxPollTimer) { clearInterval(wxPollTimer); wxPollTimer = null; }
      const btn = document.getElementById('amBtn');
      const msg = document.getElementById('amMsg');
      btn.disabled = true;
      msg.style.color = 'var(--muted)';
      msg.textContent = '正在启动 agently-cli 获取官方授权链接…';
      try {
        const res = await fetch('/api/v1/agent-mail/login', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '拉起失败');
        msg.innerHTML = '请点击或复制以下链接在浏览器中完成授权：<div class="code-box" style="margin-top:6px"><a href="' + esc(data.authUrl) + '" target="_blank" style="color:var(--accent)">' + esc(data.authUrl) + '</a></div>';
        window.open(data.authUrl, '_blank');

        wxPollTimer = setInterval(async () => {
          try {
            const stRes = await fetch('/api/v1/agent-mail/status');
            const st = await stRes.json();
            if (st.connected) {
              clearInterval(wxPollTimer); wxPollTimer = null;
              msg.style.color = 'var(--ok)';
              msg.textContent = '✅ 邮箱 ' + (st.email || '') + ' 已授权成功！正在自动返回…';
              setTimeout(async () => {
                closeSetup();
                await openConnections();
                switchStoreTab('connected');
              }, 900);
            } else if (st.status === 'error') {
              clearInterval(wxPollTimer); wxPollTimer = null;
              msg.style.color = 'var(--urgent)';
              msg.textContent = '❌ ' + (st.error || '授权失败，请重试');
              btn.disabled = false;
            }
          } catch {}
        }, 2000);
      } catch (err) {
        msg.style.color = 'var(--urgent)';
        msg.textContent = '❌ ' + (err.message || err);
        btn.disabled = false;
      }
    }

    async function launchFeishuCli() {
      if (wxPollTimer) { clearInterval(wxPollTimer); wxPollTimer = null; }
      const btn = document.getElementById('feishuCliBtn');
      const msg = document.getElementById('feishuCliMsg');
      btn.disabled = true;
      msg.textContent = '正在拉起飞书官方 CLI 授权页，请稍候（首次约需 5~10 秒）…';
      try {
        const res = await fetch('/api/v1/feishu-cli/init', { method: 'POST' });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '拉起失败');
        msg.innerHTML = '● 等待你在飞书开放平台完成授权… 如未自动打开请点：<a href="' + esc(data.authUrl) + '" target="_blank" style="color:var(--accent)">打开飞书开放平台</a>';
        window.open(data.authUrl, '_blank');

        // Poll until Feishu CLI authorization finishes, then auto-close & switch to 已连接
        wxPollTimer = setInterval(async () => {
          try {
            const stRes = await fetch('/api/v1/feishu-cli/status');
            const st = await stRes.json();
            if (st.connected) {
              clearInterval(wxPollTimer); wxPollTimer = null;
              msg.style.color = 'var(--ok)';
              msg.textContent = '✅ 飞书授权成功！正在自动返回…';
              setTimeout(async () => {
                closeSetup();
                await openConnections();
                switchStoreTab('connected');
              }, 800);
            } else if (st.status === 'error') {
              clearInterval(wxPollTimer); wxPollTimer = null;
              msg.style.color = 'var(--urgent)';
              msg.textContent = '❌ ' + (st.error || '授权失败，请重试');
              btn.disabled = false;
            }
          } catch {}
        }, 2000);
      } catch (err) {
        msg.textContent = '❌ ' + (err.message || err);
        btn.disabled = false;
      }
    }

    async function saveComposioAndGo(slug) {
      const key = document.getElementById('f_comp_key').value.trim();
      if (!key) return;
      const res = await fetch('/api/v1/connector-store/composio/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: key }),
      });
      if (res.ok) {
        window.location.href = '/api/v1/composio/' + encodeURIComponent(slug) + '/connect';
      }
    }

    async function submitSetup(id) {
      const item = CONNECTOR_CATALOG.find(x => x.id === id);
      let payload = {};
      if (item.setupType === 'imap') {
        payload = { email: document.getElementById('f_email').value, authCode: document.getElementById('f_code').value };
      } else if (item.setupType === 'agent-mail-oauth') {
        body += \`
          <div class="guide-box" style="text-align:center">
            <div style="font-size:14px;font-weight:600;margin-bottom:6px">QQ 邮箱 Agent Mail 一键授权</div>
            <div style="font-size:12.5px;color:var(--muted);margin-bottom:14px">点击下方按钮生成官方授权链接，在浏览器中用微信/QQ 完成授权后将自动关闭并返回，无需填写任何授权码。</div>
            <button class="btn-full" id="amBtn" style="margin-top:0;border-radius:10px" onclick="launchAgentMail()">⚡ 去腾讯官方授权 Agent Mail</button>
            <div id="amMsg" style="font-size:12px;color:var(--muted);margin-top:10px;word-break:break-all"></div>
          </div>
        \`;
      } else if (item.setupType === 'feishu-cli') {
        payload = {
          appId: document.getElementById('f_appid').value,
          appSecret: document.getElementById('f_secret').value,
          chatId: document.getElementById('f_chatid').value,
        };
      } else if (item.setupType === 'qq-bot') {
        payload = {
          appId: document.getElementById('f_qq_appid').value,
          appSecret: document.getElementById('f_qq_secret').value,
        };
      } else if (item.setupType === 'token') {
        payload = { token: document.getElementById('f_token').value };
      }

      const res = await fetch('/api/v1/connector-store/' + encodeURIComponent(id) + '/connect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        const errEl = document.getElementById('setupErr');
        if (errEl) errEl.textContent = '❌ ' + (data.error || '连接失败');
        else alert(data.error || '连接失败');
        return;
      }
      closeSetup();
      await openConnections();
      switchStoreTab('connected');
    }

    async function disconnectStoreItem(id) {
      await fetch('/api/v1/connector-store/' + encodeURIComponent(id), { method: 'DELETE' });
      closeConsent();
      await openConnections();
    }

    // Auto-open connections toast if returning from OAuth redirect
    const params = new URLSearchParams(location.search);
    if (params.get('connected')) {
      history.replaceState({}, '', '/');
      openConnections();
    }

    loadSessions();
    loadModels();
    loadHistory(true);
    setInterval(() => loadHistory(false), 2000);
    setInterval(() => { if (!isStreaming) loadSessions(); }, 6000);

    async function openSettings() {
      let modal = document.getElementById('settingsModal');
      if (!modal) {
        modal = document.createElement('div');
        modal.id = 'settingsModal';
        modal.className = 'modal-mask';
        modal.style.display = 'none';
        modal.onclick = (e) => { if (e.target === modal) closeSettings(); };
        modal.innerHTML = \`
          <div class="modal-card" style="max-width:560px;width:92%;padding:22px 24px">
            <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:14px">
              <h3 style="margin:0;font-size:17px">🎛️ 系统运行设置（即时生效）</h3>
              <button class="btn-ghost" onclick="closeSettings()">✕</button>
            </div>
            <div style="display:flex;flex-direction:column;gap:14px;font-size:13.5px">
              <div style="padding:12px;border:1px solid #e5e7eb;border-radius:10px">
                <div style="font-weight:600;margin-bottom:8px">📧 QQ Agent Mail 自动回复</div>
                <label style="display:flex;align-items:center;gap:8px;margin-bottom:8px;cursor:pointer">
                  <input type="checkbox" id="cfgAutoReplyEnabled" />
                  <span>开启来信自动回复（非白名单走飞书/微信审批，自动防回环）</span>
                </label>
                <div style="color:#64748b;font-size:12px;margin-bottom:4px">信任白名单邮箱（免审批秒回，支持逗号/换行分隔及 *@domain.com 通配）：</div>
                <textarea id="cfgAutoReplyWhitelist" rows="2" style="width:100%;padding:8px;border:1px solid #cbd5e1;border-radius:8px;font-family:monospace;font-size:12.5px" placeholder="例如：lx-cs@foxmail.com, *@company.com"></textarea>
              </div>

              <div style="padding:12px;border:1px solid #e5e7eb;border-radius:10px">
                <div style="font-weight:600;margin-bottom:8px">🧠 上下文双水位异步压缩（256K 模型）</div>
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px">
                  <label>
                    <div style="color:#64748b;font-size:12px;margin-bottom:4px">高水位触发阈值 (Tokens)</div>
                    <input type="number" id="cfgHighWatermark" min="4000" max="200000" step="1000" style="width:100%;padding:7px;border:1px solid #cbd5e1;border-radius:8px" />
                  </label>
                  <label>
                    <div style="color:#64748b;font-size:12px;margin-bottom:4px">低水位保留阈值 (Tokens)</div>
                    <input type="number" id="cfgLowWatermark" min="1000" max="150000" step="1000" style="width:100%;padding:7px;border:1px solid #cbd5e1;border-radius:8px" />
                  </label>
                </div>
              </div>

              <div style="padding:12px;border:1px solid #e5e7eb;border-radius:10px">
                <div style="font-weight:600;margin-bottom:8px">🌙 静默免打扰 & 三级容错重试</div>
                <label style="display:flex;align-items:center;gap:8px;margin-bottom:8px;cursor:pointer">
                  <input type="checkbox" id="cfgQuietEnabled" />
                  <span>开启静默时段（拦截非紧急推送，P0 告警与审批始终放行）</span>
                </label>
                <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px">
                  <label>
                    <div style="color:#64748b;font-size:12px;margin-bottom:4px">静默开始</div>
                    <input type="time" id="cfgQuietStart" style="width:100%;padding:7px;border:1px solid #cbd5e1;border-radius:8px" />
                  </label>
                  <label>
                    <div style="color:#64748b;font-size:12px;margin-bottom:4px">静默结束</div>
                    <input type="time" id="cfgQuietEnd" style="width:100%;padding:7px;border:1px solid #cbd5e1;border-radius:8px" />
                  </label>
                  <label>
                    <div style="color:#64748b;font-size:12px;margin-bottom:4px">DLQ 前最大重试</div>
                    <input type="number" id="cfgMaxRetries" min="1" max="10" style="width:100%;padding:7px;border:1px solid #cbd5e1;border-radius:8px" />
                  </label>
                </div>
              </div>

              <div id="cfgMsg" style="font-size:12.5px;min-height:18px;color:#059669"></div>
              <div style="display:flex;justify-content:flex-end;gap:10px">
                <button class="btn-ghost" onclick="closeSettings()">取消</button>
                <button class="send-btn" onclick="saveSettings()">💾 保存并生效</button>
              </div>
            </div>
          </div>
        \`;
        document.body.appendChild(modal);
      }
      document.getElementById('cfgMsg').textContent = '';
      modal.style.display = 'flex';
      const res = await fetch('/api/v1/settings');
      const data = await res.json();
      if (data.settings) {
        const s = data.settings;
        document.getElementById('cfgAutoReplyEnabled').checked = !!s.autoReplyEnabled;
        document.getElementById('cfgAutoReplyWhitelist').value = s.autoReplyWhitelist || '';
        document.getElementById('cfgHighWatermark').value = s.contextHighWatermarkTokens;
        document.getElementById('cfgLowWatermark').value = s.contextLowWatermarkTokens;
        document.getElementById('cfgQuietEnabled').checked = !!s.quietHoursEnabled;
        document.getElementById('cfgQuietStart').value = s.quietHoursStart || '23:00';
        document.getElementById('cfgQuietEnd').value = s.quietHoursEnd || '08:00';
        document.getElementById('cfgMaxRetries').value = s.maxEventRetries || 3;
      }
    }

    function closeSettings() {
      const modal = document.getElementById('settingsModal');
      if (modal) modal.style.display = 'none';
    }

    async function saveSettings() {
      const payload = {
        autoReplyEnabled: document.getElementById('cfgAutoReplyEnabled').checked,
        autoReplyWhitelist: document.getElementById('cfgAutoReplyWhitelist').value,
        contextHighWatermarkTokens: Number(document.getElementById('cfgHighWatermark').value),
        contextLowWatermarkTokens: Number(document.getElementById('cfgLowWatermark').value),
        quietHoursEnabled: document.getElementById('cfgQuietEnabled').checked,
        quietHoursStart: document.getElementById('cfgQuietStart').value,
        quietHoursEnd: document.getElementById('cfgQuietEnd').value,
        maxEventRetries: Number(document.getElementById('cfgMaxRetries').value),
      };
      const res = await fetch('/api/v1/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      const msgEl = document.getElementById('cfgMsg');
      if (res.ok && data.ok) {
        msgEl.style.color = '#059669';
        msgEl.textContent = '✅ 设置已保存并即时生效！';
        setTimeout(() => closeSettings(), 700);
      } else {
        msgEl.style.color = '#dc2626';
        msgEl.textContent = '❌ 保存失败：' + (data.error || '未知错误');
      }
    }
  </script>
</body>
</html>`;
