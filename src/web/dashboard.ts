/**
 * Zero-dependency, self-contained interactive Web Dashboard served at `GET /`.
 * Gives full live visibility into Anthropic's 5 Always-On Primitives:
 * Event Inbox, Timers, Memory, Permissions (Approvals), and Outbox,
 * plus an inline Chat tester & one-click Ingest simulator.
 */
export const DASHBOARD_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Always-On Personal Agent — 控制台</title>
  <style>
    :root {
      --bg: #0b0e14;
      --surface: #131924;
      --surface2: #1b2333;
      --border: #263147;
      --text: #e6edf7;
      --muted: #8b9bb4;
      --accent: #60a5fa;
      --p0: #f87171;
      --p1: #fbbf24;
      --p2: #64748b;
      --ok: #34d399;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      padding: 20px;
      max-width: 1400px;
      margin: 0 auto;
    }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 12px;
      margin-bottom: 20px;
      padding-bottom: 16px;
      border-bottom: 1px solid var(--border);
    }
    h1 { font-size: 20px; display: flex; align-items: center; gap: 10px; }
    .dot { width: 10px; height: 10px; border-radius: 50%; background: var(--ok); box-shadow: 0 0 10px var(--ok); display: inline-block; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; }
    button {
      background: var(--surface2);
      color: var(--text);
      border: 1px solid var(--border);
      padding: 7px 13px;
      border-radius: 8px;
      cursor: pointer;
      font-size: 13px;
      transition: all 0.15s;
    }
    button:hover { border-color: var(--accent); color: #fff; }
    button.primary { background: #2563eb; border-color: #2563eb; color: #fff; }
    button.primary:hover { background: #1d4ed8; }
    button.danger { background: #991b1b; border-color: #991b1b; color: #fff; }
    button.ok { background: #059669; border-color: #059669; color: #fff; }
    .stats {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .stat-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 14px 16px;
    }
    .stat-label { font-size: 12px; color: var(--muted); }
    .stat-val { font-size: 22px; font-weight: 700; margin-top: 4px; }
    .grid {
      display: grid;
      grid-template-columns: 1.15fr 1fr;
      gap: 16px;
    }
    @media (max-width: 960px) { .grid { grid-template-columns: 1fr; } }
    .panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 16px;
      margin-bottom: 16px;
    }
    .panel h2 {
      font-size: 15px;
      margin-bottom: 12px;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .tabs { display: flex; gap: 6px; margin-bottom: 12px; flex-wrap: wrap; }
    .tab { padding: 5px 11px; border-radius: 6px; font-size: 12px; background: var(--surface2); cursor: pointer; border: 1px solid transparent; }
    .tab.active { border-color: var(--accent); color: var(--accent); }
    .list { display: flex; flex-direction: column; gap: 8px; max-height: 400px; overflow-y: auto; }
    .item {
      background: var(--surface2);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 13px;
    }
    .item-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 4px; }
    .badge {
      display: inline-block;
      padding: 2px 7px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 600;
      background: #1e293b;
      color: var(--muted);
    }
    .badge.P0 { background: rgba(248,113,113,0.18); color: var(--p0); }
    .badge.P1 { background: rgba(251,191,36,0.18); color: var(--p1); }
    .badge.P2 { background: rgba(100,116,139,0.2); color: var(--p2); }
    .badge.sent, .badge.done, .badge.approved { background: rgba(52,211,153,0.18); color: var(--ok); }
    .badge.pending { background: rgba(96,165,250,0.18); color: var(--accent); }
    .badge.failed, .badge.dead_letter { background: rgba(248,113,113,0.22); color: var(--p0); }
    .meta { font-size: 11px; color: var(--muted); }
    .body-text { margin-top: 4px; white-space: pre-wrap; word-break: break-word; color: #cbd5e1; font-size: 12.5px; }
    input, textarea, select {
      width: 100%;
      background: #0d121c;
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 9px 11px;
      font-size: 13px;
      font-family: inherit;
    }
    textarea { min-height: 110px; resize: vertical; }
    .row { display: flex; gap: 8px; margin-top: 8px; }
    .empty { color: var(--muted); font-size: 13px; padding: 12px 0; text-align: center; }
    .toast {
      position: fixed; bottom: 20px; right: 20px;
      background: #1e293b; border: 1px solid var(--accent);
      padding: 10px 16px; border-radius: 8px; font-size: 13px;
      display: none; z-index: 99;
    }
  </style>
</head>
<body>
  <header>
    <h1><span class="dot"></span> Always-Online Personal Agent <span class="badge">5-Primitives Runtime</span></h1>
    <div class="actions">
      <a href="/" style="text-decoration:none"><button>💬 返回用户界面</button></a>
      <button onclick="triggerDigest()" class="primary">📰 立即生成简报</button>
      <button onclick="refreshState()">🔄 刷新状态</button>
    </div>
  </header>

  <div class="stats" id="stats"></div>

  <div class="grid">
    <!-- Left Column: Chat, Simulator, Event Inbox -->
    <div>
      <div class="panel">
        <h2>💬 在线对话测试（走 Event Inbox → Harness → Outbox）</h2>
        <div class="row" style="margin-top:0">
          <input id="chatInput" placeholder="输入指令，如：查看最近入库事件 / 帮我定个5分钟后提醒 / 记住我关注MCP" onkeydown="if(event.key==='Enter') sendChat()" />
          <button class="primary" onclick="sendChat()" style="white-space:nowrap">发送</button>
        </div>
        <div style="margin-top:10px; display:flex; gap:6px; flex-wrap:wrap">
          <button onclick="quickSim('pickup')">📦 模拟取件码短信(P0)</button>
          <button onclick="quickSim('express')">🚚 模拟顺丰发货单号</button>
          <button onclick="quickSim('qq')">🐧 模拟 QQ 群消息</button>
          <button onclick="quickSim('spam')">🗑️ 模拟促销广告(P2)</button>
        </div>
      </div>

      <div class="panel">
        <h2>📥 1. Event Inbox（事件收件箱） <span class="meta" id="inboxCount"></span></h2>
        <div class="list" id="inboxList"></div>
      </div>

      <div class="panel">
        <h2>📦 追踪中的快递单号 <span class="meta" id="pkgCount"></span></h2>
        <div class="list" id="pkgList"></div>
      </div>
    </div>

    <!-- Right Column: Outbox, Approvals, Timers, Memory -->
    <div>
      <div class="panel">
        <h2>📤 5. Outbox（出件箱 / 推送记录） <span class="meta" id="outboxCount"></span></h2>
        <div class="list" id="outboxList"></div>
      </div>

      <div class="panel">
        <h2>🔐 4. Permissions（待审批 Deferred Tool Calls） <span class="meta" id="approvalCount"></span></h2>
        <div class="list" id="approvalList"></div>
      </div>

      <div class="panel">
        <h2>⏰ 2. Timers（周期与自设定时器）</h2>
        <div class="list" id="timerList"></div>
      </div>

      <div class="panel">
        <h2>🧠 3. Memory & Skills（在线编辑实时生效）</h2>
        <div class="tabs" id="memoryTabs"></div>
        <textarea id="memoryEditor"></textarea>
        <div class="row" style="justify-content:space-between; align-items:center">
          <span class="meta" id="skillsSummary"></span>
          <button class="ok" onclick="saveMemory()">💾 保存记忆文件</button>
        </div>
      </div>
    </div>
  </div>

  <div class="toast" id="toast"></div>

  <script>
    let currentMemoryFile = 'PROFILE.md';
    let stateCache = null;
    let outboxVisibleLimit = 25;

    function renderOutbox() {
      const list = stateCache?.outbox || [];
      document.getElementById('outboxCount').textContent = list.length + ' 条';
      if (!list.length) {
        document.getElementById('outboxList').innerHTML = '<div class="empty">暂无推送</div>';
        return;
      }
      const visible = list.slice(0, outboxVisibleLimit);
      const remaining = list.length - visible.length;
      document.getElementById('outboxList').innerHTML = visible.map(o => \`
        <div class="item">
          <div class="item-head">
            <strong>\${esc(o.title)}</strong>
            <div>
              <span class="badge">\${esc(o.channel)}</span>
              <span class="badge \${o.status}">\${o.status}</span>
            </div>
          </div>
          <div class="body-text">\${esc(o.body)}</div>
          <div class="meta" style="margin-top:4px">\${new Date(o.created_at).toLocaleString('zh-CN')}</div>
        </div>
      \`).join('') + (remaining > 0 ? \`
        <button onclick="showMoreOutbox()" style="width:100%;margin-top:4px;padding:8px;background:#1e293b;border:1px solid #334155;color:#93c5fd;border-radius:8px;cursor:pointer;font-size:12px">
          显示更多（还有 \${remaining} 条）
        </button>\` : '');
    }

    function showMoreOutbox() {
      outboxVisibleLimit += 30;
      renderOutbox();
    }

    function showToast(msg) {
      const el = document.getElementById('toast');
      el.textContent = msg;
      el.style.display = 'block';
      setTimeout(() => { el.style.display = 'none'; }, 2800);
    }

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    }

    async function refreshState() {
      const res = await fetch('/api/v1/state');
      const data = await res.json();
      stateCache = data;

      document.getElementById('stats').innerHTML = [
        ['今日运行 Runs', data.usageToday.runs],
        ['今日 Tokens', (data.usageToday.inputTokens + data.usageToday.outputTokens).toLocaleString()],
        ['Inbox 事件数', data.inbox.length],
        ['待审批操作', data.approvals.filter(a => a.status === 'pending').length],
        ['死信队列 DLQ', (data.deadLetterCount ?? 0) > 0 ? '🚨 ' + data.deadLetterCount : '0'],
        ['Eval 满意度', data.feedbackStats ? data.feedbackStats.satisfactionRate + '% (👍' + data.feedbackStats.up + '/👎' + data.feedbackStats.down + ')' : '100%'],
        ['当前主模型', data.smartModel || (data.llmConfigured ? '✅ 已配置' : '⚠️ 回显模式')],
      ].map(([k, v]) => \`<div class="stat-card"><div class="stat-label">\${k}</div><div class="stat-val" style="font-size:18px">\${v}</div></div>\`).join('');

      document.getElementById('inboxCount').textContent = data.inbox.length + ' 条';
      document.getElementById('inboxList').innerHTML = data.inbox.length ? data.inbox.map(e => \`
        <div class="item">
          <div class="item-head">
            <strong>\${esc(e.title)}</strong>
            <div>
              <span class="badge">\${esc(e.source_type)}</span>
              \${e.priority ? \`<span class="badge \${e.priority}">\${e.priority}\${e.score!=null ? ' · '+e.score : ''}</span>\` : ''}
              <span class="badge \${e.status}">\${e.status}</span>
            </div>
          </div>
          <div class="body-text">\${esc(e.content.slice(0, 260))}</div>
          <div class="meta" style="margin-top:4px">\${e.triage_reason ? '初筛：'+esc(e.triage_reason)+' · ' : ''}\${new Date(e.created_at).toLocaleString('zh-CN')}</div>
        </div>
      \`).join('') : '<div class="empty">暂无事件</div>';

      renderOutbox();

      document.getElementById('approvalCount').textContent = data.approvals.length + ' 条';
      document.getElementById('approvalList').innerHTML = data.approvals.length ? data.approvals.map(a => \`
        <div class="item">
          <div class="item-head">
            <strong>\${esc(a.tool_name)}</strong>
            <span class="badge \${a.status}">\${a.status}</span>
          </div>
          <div class="body-text">原因：\${esc(a.reason)}\n参数：\${esc(a.tool_args)}</div>
          <div class="meta" style="margin-top:4px">发起：\${new Date(a.created_at).toLocaleString('zh-CN')}\${a.resolved_at ? ' · 处理：' + new Date(a.resolved_at).toLocaleString('zh-CN') : ''}</div>
          \${a.status === 'pending' ? \`
            <div class="row">
              <button class="ok" onclick="decideApproval('\${a.id}','approved')">✅ 批准执行</button>
              <button class="danger" onclick="decideApproval('\${a.id}','rejected')">❌ 拒绝</button>
            </div>\` : ''}
        </div>
      \`).join('') : '<div class="empty">暂无审批记录</div>';

      document.getElementById('timerList').innerHTML = data.timers.length ? data.timers.map(t => \`
        <div class="item">
          <div class="item-head">
            <strong>\${esc(t.name)}</strong>
            <div>
              <span class="badge">\${t.kind}</span>
              <button onclick="deleteTimer('\${t.id}')" style="padding:2px 8px;font-size:11px">删除</button>
            </div>
          </div>
          <div class="meta">下次唤醒：\${new Date(t.fire_at).toLocaleString('zh-CN')} · 创建者：\${t.created_by}</div>
        </div>
      \`).join('') : '<div class="empty">暂无定时器</div>';

      document.getElementById('pkgCount').textContent = data.packages.length + ' 个';
      document.getElementById('pkgList').innerHTML = data.packages.length ? data.packages.map(p => \`
        <div class="item">
          <div class="item-head">
            <strong>[\${esc(p.carrier)}] \${esc(p.tracking_number)}</strong>
            \${p.pickup_code ? \`<span class="badge P0">取件码：\${esc(p.pickup_code)}</span>\` : ''}
          </div>
          <div class="body-text">\${esc(p.last_status)}</div>
        </div>
      \`).join('') : '<div class="empty">暂未识别到快递单号（收到含顺丰/京东/中通等单号的短信会自动记录）</div>';

      document.getElementById('skillsSummary').textContent =
        '已加载 Skills: ' + (data.skills.map(s => s.name).join(', ') || '无');

      const tabs = document.getElementById('memoryTabs');
      tabs.innerHTML = data.memoryFiles.map(f => \`
        <div class="tab \${f === currentMemoryFile ? 'active' : ''}" onclick="loadMemory('\${esc(f)}')">\${esc(f)}</div>
      \`).join('');
    }

    async function loadMemory(file) {
      currentMemoryFile = file;
      const res = await fetch('/api/v1/memory?file=' + encodeURIComponent(file));
      const data = await res.json();
      document.getElementById('memoryEditor').value = data.content ?? '';
      if (stateCache) refreshState();
    }

    async function saveMemory() {
      const content = document.getElementById('memoryEditor').value;
      const res = await fetch('/api/v1/memory', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ file: currentMemoryFile, content })
      });
      if (res.ok) showToast('已保存 ' + currentMemoryFile);
      else showToast('保存失败');
    }

    async function sendChat() {
      const input = document.getElementById('chatInput');
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      await fetch('/api/v1/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text })
      });
      showToast('已写入 Event Inbox，正在唤醒 Agent…');
      setTimeout(refreshState, 900);
      setTimeout(refreshState, 3000);
    }

    async function quickSim(kind) {
      const presets = {
        pickup: {
          sourceType: 'sms', sourceId: 'ios-shortcut', sender: '10690000',
          title: '菜鸟驿站取件通知',
          content: '【菜鸟驿站】您的顺丰包裹 SF1234567890123 已到达小区东门驿站，凭取件码 8-2-1043 领取。'
        },
        express: {
          sourceType: 'sms', sourceId: 'ios-shortcut', sender: '95338',
          title: '顺丰速运发货通知',
          content: '您的快件 SF9988776655443 已由顺丰速运揽收，预计明日下午送达。'
        },
        qq: {
          sourceType: 'im_bridge', sourceId: 'onebot-qq', sender: '技术交流群',
          title: 'QQ 群新消息',
          content: '有人发了一个新的 TypeScript MCP 开源项目，值得看看。'
        },
        spam: {
          sourceType: 'sms', sourceId: 'ios-shortcut', sender: '10698888',
          title: '双十二限时特惠广告',
          content: '全场满300减50，退订回T。'
        }
      };
      await fetch('/api/v1/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(presets[kind])
      });
      showToast('已模拟推流，正在初筛…');
      setTimeout(refreshState, 900);
      setTimeout(refreshState, 2500);
    }

    async function decideApproval(id, decision) {
      await fetch('/api/v1/approvals/' + encodeURIComponent(id), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision })
      });
      showToast(decision === 'approved' ? '已批准，唤醒 Agent 执行' : '已拒绝');
      setTimeout(refreshState, 800);
    }

    async function deleteTimer(id) {
      await fetch('/api/v1/timers/' + encodeURIComponent(id), { method: 'DELETE' });
      showToast('定时器已删除');
      refreshState();
    }

    async function triggerDigest() {
      await fetch('/api/v1/digest/trigger', { method: 'POST' });
      showToast('已投递简报合成任务，请稍候查看 Outbox');
      setTimeout(refreshState, 1200);
      setTimeout(refreshState, 3500);
    }

    refreshState().then(() => loadMemory(currentMemoryFile));
    setInterval(refreshState, 5000);
  </script>
</body>
</html>`;
