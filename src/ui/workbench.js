// 4-Tab Workbench UI Modal for TT-Memory ("岁时记"):
// Tab 1: 现场与状态 (Scene + Auto-hide/Cadence + RPG Tracker)
// Tab 2: 人物与关系网 (Interactive SVG Force Graph + Dossier + Bi-temporal Relationship Evolution)
// Tab 3: 记忆时间线 (Searchable Episodes + Verbatim Quotes + Pin + Open Hooks + Inline Edit)
// Tab 4: 后勤与抢救 (Logistics LLM API + Optional Vector API + Legacy Backfill + Prompt Preview)

import {
  applyFactUpdate,
  getActiveFactsAtTurn,
  getEffectiveAutoHide,
  getEffectiveInterval,
  getEffectiveKeepVisible,
  getRelationTimeline,
  registerAlias,
  resolveCanonicalName,
} from '../core/state.js';
import { renderRelationGraphSvg } from './relation-graph.js';

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export class MemoryWorkbenchUI {
  constructor(controller) {
    this.ctrl = controller;
    this.activeTab = 'scene';
    this.selectedGraphItem = null; // { type: 'node'|'edge', ... }
    this.episodeQuery = '';
    this.episodeFilter = 'all'; // 'all' | 'pinned' | 'hooks'
    this.editingEpisodeId = null;
    this.backfillState = { running: false, text: '', batchSize: 8, includeHidden: true, rangeStart: 1, rangeEnd: '' };
    this.confirmResetArmed = false;
    this.confirmResetTimer = null;
    this.fetchedModels = { chat: [], embedding: [], rerank: [] };
    this.dbInspection = null;
    this.inspectReqId = 0;
    this.statusMessage = '';
    this.overlay = null;
    this.settingsDraft = null;
  }

  mountMenuTriggers() {
    if (!document.getElementById('ttm-ext-menu-item')) {
      const extMenu = document.getElementById('extensionsMenu');
      if (extMenu) {
        const item = document.createElement('div');
        item.id = 'ttm-ext-menu-item';
        item.className = 'list-group-item flex-container flexGap5 interactable';
        item.title = '打开岁时记记忆工作台';
        item.innerHTML = '<div class="fa-solid fa-book-bookmark extensionsMenuExtensionButton"></div><span>岁时记 · 记忆工作台</span>';
        item.addEventListener('click', () => this.open());
        extMenu.appendChild(item);
      }
    }

    // Also add an entry inside #extensions_settings2 drawer so users find it in Extensions sidebar too
    if (!document.getElementById('ttm-settings-drawer-card')) {
      const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
      if (container) {
        const card = document.createElement('div');
        card.id = 'ttm-settings-drawer-card';
        card.className = 'inline-drawer';
        card.innerHTML = `
          <div class="inline-drawer-toggle inline-drawer-header">
            <b>岁时记 (TT-Memory)</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
          </div>
          <div class="inline-drawer-content" style="padding:8px 4px;">
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              <button type="button" class="menu_button" id="ttm-open-workbench-btn">📖 打开记忆工作台面板</button>
              <button type="button" class="menu_button" id="ttm-quick-extract-btn">⚡ 立即记账一次</button>
            </div>
          </div>
        `;
        container.appendChild(card);
        card.querySelector('#ttm-open-workbench-btn')?.addEventListener('click', () => this.open());
        card.querySelector('#ttm-quick-extract-btn')?.addEventListener('click', async () => {
          try {
            await this.ctrl.manualExtractNow();
            this.refreshIfOpen();
          } catch (err) {
            this.open();
            this.setStatus(`记账失败：${err.message}`);
          }
        });
      }
    }
  }

  setStatus(msg) {
    this.statusMessage = String(msg || '');
    const bar = this.overlay?.querySelector('#ttm-status-banner');
    if (bar) {
      bar.textContent = this.statusMessage;
      bar.style.display = this.statusMessage ? 'block' : 'none';
    }
  }

  open() {
    if (!this.overlay) {
      this.overlay = document.createElement('div');
      this.overlay.id = 'ttm-workbench-overlay';
      this.overlay.className = 'ttm-overlay';
      this.overlay.addEventListener('click', (ev) => {
        if (ev.target === this.overlay) this.close();
      });
      document.body.appendChild(this.overlay);
    }
    this.overlay.style.display = 'flex';
    this.render();
  }

  close() {
    if (this.overlay) this.overlay.style.display = 'none';
  }

  refreshIfOpen() {
    if (this.overlay && this.overlay.style.display !== 'none') {
      this.render();
    }
  }

  render() {
    if (!this.overlay) return;
    const ledger = this.ctrl.ledger;
    const settings = this.ctrl.settings;
    const currentTurn = this.ctrl.getCurrentTurnIndex();
    const hasChat = Boolean(ledger && this.ctrl.chatHandle);
    const mode = ledger?.mode || settings.defaultMode;
    const epCount = ledger?.episodes?.length || 0;
    const lastFloor = ledger && ledger.lastExtractedTurn >= 0 ? `#${ledger.lastExtractedTurn + 1}` : '未归档';

    this.overlay.innerHTML = `
      <div class="ttm-modal" role="dialog" aria-label="岁时记记忆工作台">
        <header class="ttm-header">
          <div class="ttm-title-wrap">
            <span class="ttm-logo">📖 岁时记</span>
            <span class="ttm-subtitle">${hasChat ? `已归档至 ${lastFloor} · ${epCount} 条事件 · 当前共 ${currentTurn + 1} 楼` : '当前未打开聊天存档'}</span>
          </div>
          <div class="ttm-header-actions">
            ${hasChat ? `
              <div class="ttm-mode-switch" title="切换模式只改变注入与抽取侧重，绝不删除已有背包/数值数据">
                <button type="button" class="ttm-mode-btn ${mode === 'story' ? 'active' : ''}" data-mode="story">🎭 沉浸剧情档</button>
                <button type="button" class="ttm-mode-btn ${mode === 'rpg' ? 'active' : ''}" data-mode="rpg">⚔️ RPG·养成档</button>
              </div>
              <button type="button" class="ttm-btn ttm-btn-primary" id="ttm-hdr-extract">⚡ 立即记账</button>
            ` : ''}
            <button type="button" class="ttm-btn ttm-btn-ghost" id="ttm-hdr-close" aria-label="关闭">✕</button>
          </div>
        </header>

        <div id="ttm-status-banner" class="ttm-status-banner" style="display:${this.statusMessage ? 'block' : 'none'}">${esc(this.statusMessage)}</div>

        <nav class="ttm-tabs">
          <button type="button" class="ttm-tab ${this.activeTab === 'scene' ? 'active' : ''}" data-tab="scene">🎬 现场与状态</button>
          <button type="button" class="ttm-tab ${this.activeTab === 'relations' ? 'active' : ''}" data-tab="relations">🕸️ 人物与关系网</button>
          <button type="button" class="ttm-tab ${this.activeTab === 'episodes' ? 'active' : ''}" data-tab="episodes">📜 记忆时间线 (${epCount})</button>
          <button type="button" class="ttm-tab ${this.activeTab === 'tools' ? 'active' : ''}" data-tab="tools">⚙️ 后勤与旧档抢救</button>
        </nav>

        <main class="ttm-body" id="ttm-tab-body"></main>
      </div>
    `;

    this.overlay.querySelector('#ttm-hdr-close')?.addEventListener('click', () => this.close());
    this.overlay.querySelector('#ttm-hdr-extract')?.addEventListener('click', async () => {
      this.setStatus('正在调用后勤小秘书提炼最新对话...');
      try {
        const res = await this.ctrl.manualExtractNow();
        this.setStatus(res?.message || '记账完成');
      } catch (err) {
        this.setStatus(`记账失败：${err.message}`);
      }
      this.render();
    });

    this.overlay.querySelectorAll('.ttm-mode-btn').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!ledger) return;
        ledger.mode = btn.dataset.mode === 'rpg' ? 'rpg' : 'story';
        ledger.modeManuallySet = true;
        await this.ctrl.persistLedger();
        this.setStatus(ledger.mode === 'rpg' ? '已切换至【RPG·养成档】（属性/行囊面板已激活）' : '已切换至【沉浸剧情档】（RPG面板已暂停注入，数据完整保留）');
        this.render();
      });
    });

    this.overlay.querySelectorAll('.ttm-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeTab = btn.dataset.tab;
        this.render();
      });
    });

    const body = this.overlay.querySelector('#ttm-tab-body');
    if (!hasChat && this.activeTab !== 'tools') {
      body.innerHTML = '<div class="ttm-empty-hint">请先打开一个角色聊天存档，或前往「⚙️ 后勤与旧档抢救」配置 API。</div>';
      return;
    }

    if (this.activeTab === 'scene') this.renderSceneTab(body);
    else if (this.activeTab === 'relations') this.renderRelationsTab(body);
    else if (this.activeTab === 'episodes') this.renderEpisodesTab(body);
    else this.renderToolsTab(body);
  }

  renderSceneTab(container) {
    const ledger = this.ctrl.ledger;
    const settings = this.ctrl.settings;
    const interval = getEffectiveInterval(ledger, settings);
    const autoHide = getEffectiveAutoHide(ledger, settings);
    const keepVisible = getEffectiveKeepVisible(ledger, settings);
    const sc = ledger.scene || {};
    const rpg = ledger.rpg || {};

    container.innerHTML = `
      <section class="ttm-card">
        <div class="ttm-card-header">
          <h3>⏱️ 当前存档记账节奏与自动瘦身</h3>
        </div>
        <div class="ttm-grid-3">
          <label class="ttm-field-inline">
            <input type="checkbox" id="ttm-chat-auto-extract" ${ledger.autoExtract !== false ? 'checked' : ''}>
            <span>后台自动记账</span>
          </label>
          <label class="ttm-field">
            <span>每隔几楼更新一次 (1~30)</span>
            <input type="number" id="ttm-chat-interval" min="1" max="30" value="${interval}">
          </label>
          <label class="ttm-field-inline">
            <input type="checkbox" id="ttm-chat-autohide" ${autoHide ? 'checked' : ''}>
            <span>自动隐藏已归档老楼层</span>
          </label>
          <label class="ttm-field">
            <span>保留最近几楼原文可见</span>
            <input type="number" id="ttm-chat-keep-visible" min="4" max="200" value="${keepVisible}">
          </label>
          <div class="ttm-field" style="justify-content:flex-end;">
            <button type="button" class="ttm-btn" id="ttm-save-cadence">💾 应用节奏与隐藏设置</button>
          </div>
          <div class="ttm-field" style="justify-content:flex-end;">
            <button type="button" class="ttm-btn ttm-btn-ghost" id="ttm-unhide-all">👁️ 一键恢复全部隐藏楼层</button>
          </div>
        </div>
      </section>

      <section class="ttm-card">
        <div class="ttm-card-header">
          <h3>📍 即时现场与在场人物衣着状态</h3>
          <button type="button" class="ttm-btn ttm-btn-primary" id="ttm-save-scene">💾 保存现场修改</button>
        </div>
        <div class="ttm-grid-2">
          <label class="ttm-field">
            <span>当前时间与地点</span>
            <input type="text" id="ttm-sc-timeplace" placeholder="如：永和三年秋·城南破庙夜雨" value="${esc(sc.timeAndPlace)}">
          </label>
          <label class="ttm-field">
            <span>现场氛围</span>
            <input type="text" id="ttm-sc-atmo" placeholder="如：篝火将熄、暗流涌动" value="${esc(sc.atmosphere)}">
          </label>
        </div>
        <label class="ttm-field" style="margin-top:8px;">
          <span>眼前悬念 / 正在进行的动作（每行一条）</span>
          <textarea id="ttm-sc-hooks" rows="2" placeholder="每行一条即时悬念">${esc((sc.immediateHooks || []).join('\n'))}</textarea>
        </label>

        <div class="ttm-subhead">
          <span>在场名册（防止脱了外套又掏口袋 / 不在场人物突然插话）</span>
          <button type="button" class="ttm-btn ttm-btn-sm" id="ttm-add-roster">+ 添加在场人</button>
        </div>
        <div id="ttm-roster-list" class="ttm-rows">
          ${(sc.presentRoster || []).map((p, i) => `
            <div class="ttm-row-3" data-idx="${i}">
              <input type="text" class="ttm-r-name" placeholder="人名" value="${esc(p.name)}">
              <input type="text" class="ttm-r-attire" placeholder="当前衣着/外貌" value="${esc(p.attire)}">
              <div style="display:flex;gap:6px;">
                <input type="text" class="ttm-r-status" style="flex:1" placeholder="当前状态/伤势/动作" value="${esc(p.status)}">
                <button type="button" class="ttm-btn ttm-btn-sm ttm-btn-danger ttm-del-roster">删</button>
              </div>
            </div>
          `).join('')}
        </div>
      </section>

      <section class="ttm-card ${ledger.mode !== 'rpg' ? 'ttm-card-muted' : ''}">
        <div class="ttm-card-header">
          <h3>⚔️ RPG 状态与行囊面板 ${ledger.mode !== 'rpg' ? '<small>（当前为沉浸剧情档，此面板暂停向 AI 注入，切到 RPG 档即生效）</small>' : ''}</h3>
          <button type="button" class="ttm-btn ttm-btn-primary" id="ttm-save-rpg">💾 保存 RPG 面板</button>
        </div>
        <div class="ttm-grid-2">
          <label class="ttm-field">
            <span>面板世界观标题</span>
            <input type="text" id="ttm-rpg-label" placeholder="如：修仙道途 / 调查员状态" value="${esc(rpg.worldLabel)}">
          </label>
          <label class="ttm-field">
            <span>属性/状态（每行 键: 值，如 境界: 筑基初期）</span>
            <textarea id="ttm-rpg-stats" rows="3">${esc(Object.entries(rpg.stats || {}).map(([k, v]) => `${k}: ${v}`).join('\n'))}</textarea>
          </label>
          <label class="ttm-field">
            <span>资源/数值（每行 键: 值，如 灵石: 320）</span>
            <textarea id="ttm-rpg-res" rows="3">${esc(Object.entries(rpg.resources || {}).map(([k, v]) => `${k}: ${v}`).join('\n'))}</textarea>
          </label>
          <label class="ttm-field">
            <span>随身物品（每行 物品名 | 数量 | 说明）</span>
            <textarea id="ttm-rpg-inv" rows="3">${esc((rpg.inventory || []).map((it) => `${it.name} | ${it.qty ?? 1} | ${it.desc || ''}`).join('\n'))}</textarea>
          </label>
        </div>
        <label class="ttm-field" style="margin-top:8px;">
          <span>任务与目标（每行 任务名 | active/done/failed | 进展说明）</span>
          <textarea id="ttm-rpg-quests" rows="2">${esc((rpg.quests || []).map((q) => `${q.name} | ${q.status || 'active'} | ${q.desc || ''}`).join('\n'))}</textarea>
        </label>
      </section>
    `;

    container.querySelector('#ttm-save-cadence')?.addEventListener('click', async () => {
      ledger.autoExtract = container.querySelector('#ttm-chat-auto-extract').checked;
      ledger.extractInterval = Math.min(30, Math.max(1, Number(container.querySelector('#ttm-chat-interval').value) || 4));
      ledger.autoHide = container.querySelector('#ttm-chat-autohide').checked;
      ledger.keepVisibleTurns = Math.min(200, Math.max(4, Number(container.querySelector('#ttm-chat-keep-visible').value) || 20));
      await this.ctrl.persistLedger();
      await this.ctrl.applyAutoHideNow();
      this.setStatus('已保存记账节奏并同步楼层隐藏范围');
      this.render();
    });

    container.querySelector('#ttm-unhide-all')?.addEventListener('click', async () => {
      ledger.autoHide = false;
      await this.ctrl.persistLedger();
      const restored = await this.ctrl.restoreHiddenFloorsNow();
      this.setStatus(`已恢复插件自动隐藏的 ${restored} 层对话（你手动隐藏的楼层未受影响）`);
      this.render();
    });

    container.querySelector('#ttm-add-roster')?.addEventListener('click', () => {
      const row = document.createElement('div');
      row.className = 'ttm-row-3';
      row.innerHTML = '<input type="text" class="ttm-r-name" placeholder="人名"><input type="text" class="ttm-r-attire" placeholder="当前衣着/外貌"><div style="display:flex;gap:6px;"><input type="text" class="ttm-r-status" placeholder="当前状态/伤势/动作"><button type="button" class="ttm-btn ttm-btn-sm ttm-btn-danger">删</button></div>';
      row.querySelector('button').addEventListener('click', () => row.remove());
      container.querySelector('#ttm-roster-list').appendChild(row);
    });

    container.querySelectorAll('.ttm-del-roster').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        const row = ev.currentTarget.closest('.ttm-row-3');
        row?.remove();
      });
    });

    container.querySelector('#ttm-save-scene')?.addEventListener('click', async () => {
      ledger.scene.timeAndPlace = container.querySelector('#ttm-sc-timeplace').value.trim();
      ledger.scene.atmosphere = container.querySelector('#ttm-sc-atmo').value.trim();
      ledger.scene.immediateHooks = container.querySelector('#ttm-sc-hooks').value
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const roster = [];
      container.querySelectorAll('#ttm-roster-list .ttm-row-3').forEach((row) => {
        const name = resolveCanonicalName(ledger.aliases, row.querySelector('.ttm-r-name').value);
        if (!name) return;
        roster.push({
          name,
          attire: row.querySelector('.ttm-r-attire').value.trim(),
          status: row.querySelector('.ttm-r-status').value.trim(),
        });
      });
      ledger.scene.presentRoster = roster;
      await this.ctrl.persistLedger();
      this.setStatus('现场与在场名册已保存');
      this.render();
    });

    container.querySelector('#ttm-save-rpg')?.addEventListener('click', async () => {
      const parseKv = (txt) => {
        const out = {};
        for (const line of txt.split('\n')) {
          const idx = line.search(/[:：]/);
          if (idx <= 0) continue;
          const k = line.slice(0, idx).trim();
          const rawV = line.slice(idx + 1).trim();
          if (!k) continue;
          const num = Number(rawV);
          out[k] = rawV !== '' && Number.isFinite(num) && String(num) === rawV ? num : rawV;
        }
        return out;
      };
      ledger.rpg.initialized = true;
      ledger.rpg.worldLabel = container.querySelector('#ttm-rpg-label').value.trim();
      ledger.rpg.stats = parseKv(container.querySelector('#ttm-rpg-stats').value);
      ledger.rpg.resources = parseKv(container.querySelector('#ttm-rpg-res').value);
      ledger.rpg.inventory = container.querySelector('#ttm-rpg-inv').value
        .split('\n')
        .map((l) => l.split('|').map((x) => x.trim()))
        .filter(([name]) => Boolean(name))
        .map(([name, qty, desc]) => ({
          name,
          qty: Number.isFinite(Number(qty)) && qty !== '' ? Number(qty) : (qty || 1),
          desc: desc || '',
        }));
      ledger.rpg.quests = container.querySelector('#ttm-rpg-quests').value
        .split('\n')
        .map((l) => l.split('|').map((x) => x.trim()))
        .filter(([name]) => Boolean(name))
        .map(([name, status, desc]) => ({
          name,
          status: ['active', 'done', 'failed'].includes(status) ? status : 'active',
          desc: desc || '',
        }));
      await this.ctrl.persistLedger();
      this.setStatus('RPG 状态面板已保存');
      this.render();
    });
  }

  renderRelationsTab(container) {
    const ledger = this.ctrl.ledger;
    const currentTurn = this.ctrl.getCurrentTurnIndex();
    const protag = this.ctrl.getUserName();

    container.innerHTML = `
      <section class="ttm-card">
        <div class="ttm-card-header">
          <h3>🕸️ 人物关系连线网（可拖拽节点 · 点击人物或连线查看演变历史）</h3>
          <span class="ttm-badge">双时序防覆盖：旧印象自动留存历史轨迹</span>
        </div>
        <div id="ttm-svg-graph-wrap" class="ttm-graph-box"></div>
      </section>

      <section class="ttm-card" id="ttm-graph-inspector"></section>

      <section class="ttm-card">
        <div class="ttm-card-header">
          <h3>➕ 手动新增/更新人物关系、设定事实或别名归并</h3>
        </div>
        <div class="ttm-grid-3">
          <input type="text" id="ttm-nf-subj" placeholder="主体人名 (如 沈清秋)">
          <input type="text" id="ttm-nf-target" placeholder="对象人名 (非关系设定可留空)">
          <select id="ttm-nf-trend">
            <option value="">关系温度 (可选)</option>
            <option value="生死相托">生死相托</option>
            <option value="亲密">亲密</option>
            <option value="信赖">信赖</option>
            <option value="缓和">缓和</option>
            <option value="陌生">陌生</option>
            <option value="戒备">戒备</option>
            <option value="敌视">敌视</option>
            <option value="破裂">破裂</option>
          </select>
          <input type="text" id="ttm-nf-pred" placeholder="属性/谓词 (如 态度 / 真实身份 / 弱点)">
          <input type="text" id="ttm-nf-obj" placeholder="具体内容 (如 表面冷淡实则暗中护短)">
          <button type="button" class="ttm-btn ttm-btn-primary" id="ttm-nf-add">写入双时序事实</button>
        </div>
        <div class="ttm-grid-3" style="margin-top:10px;padding-top:10px;border-top:1px solid rgba(255,255,255,0.08);">
          <input type="text" id="ttm-al-from" placeholder="别称/外号 (如 沈仙师)">
          <input type="text" id="ttm-al-to" placeholder="归并到标准真名 (如 沈清秋)">
          <button type="button" class="ttm-btn" id="ttm-al-add">🔗 绑定别名归并</button>
        </div>
        ${Object.keys(ledger.aliases || {}).length > 0 ? `
          <div class="ttm-chip-list" style="margin-top:8px;">
            ${Object.entries(ledger.aliases).map(([a, c]) => `
              <span class="ttm-chip">${esc(a)} → <b>${esc(c)}</b> <button type="button" class="ttm-chip-del" data-alias="${esc(a)}">×</button></span>
            `).join('')}
          </div>
        ` : ''}
      </section>
    `;

    const graphBox = container.querySelector('#ttm-svg-graph-wrap');
    renderRelationGraphSvg(graphBox, ledger, {
      protagonistName: protag,
      currentTurn,
      selectedKey: this.selectedGraphItem?.key || '',
      onSelect: (sel) => {
        this.selectedGraphItem = sel;
        this.renderRelationsTab(container);
      },
    });

    this.renderGraphInspector(container.querySelector('#ttm-graph-inspector'), currentTurn);

    container.querySelector('#ttm-nf-add')?.addEventListener('click', async () => {
      const subject = container.querySelector('#ttm-nf-subj').value.trim();
      const target = container.querySelector('#ttm-nf-target').value.trim() || null;
      const trend = container.querySelector('#ttm-nf-trend').value || null;
      const predicate = container.querySelector('#ttm-nf-pred').value.trim() || (target ? '态度' : '设定');
      const object = container.querySelector('#ttm-nf-obj').value.trim();
      if (!subject || !object) {
        this.setStatus('请至少填写「主体人名」和「具体内容」');
        return;
      }
      applyFactUpdate(ledger, {
        subject,
        target,
        isRelation: Boolean(target),
        predicate,
        object,
        trend,
      }, Math.max(0, currentTurn));
      await this.ctrl.persistAndSyncGraph();
      this.selectedGraphItem = { type: 'node', key: `node:${resolveCanonicalName(ledger.aliases, subject)}`, name: resolveCanonicalName(ledger.aliases, subject) };
      this.setStatus('已写入事实/关系（旧状态已自动归档至历史演变轴）');
      this.render();
    });

    container.querySelector('#ttm-al-add')?.addEventListener('click', async () => {
      const from = container.querySelector('#ttm-al-from').value.trim();
      const to = container.querySelector('#ttm-al-to').value.trim();
      if (!registerAlias(ledger, from, to)) {
        this.setStatus('别名绑定无效（不能使用“她/老婆/先生”等泛称或自指）');
        return;
      }
      await this.ctrl.persistLedger();
      this.setStatus(`已将「${from}」归并至标准名「${to}」`);
      this.render();
    });

    container.querySelectorAll('.ttm-chip-del').forEach((btn) => {
      btn.addEventListener('click', async () => {
        delete ledger.aliases[btn.dataset.alias];
        await this.ctrl.persistLedger();
        this.render();
      });
    });
  }

  renderGraphInspector(box, currentTurn) {
    const ledger = this.ctrl.ledger;
    const sel = this.selectedGraphItem;

    if (!sel) {
      const activeFacts = getActiveFactsAtTurn(ledger, currentTurn);
      box.innerHTML = `
        <div class="ttm-card-header"><h3>📋 当前生效的全部人物印象与事实 (${activeFacts.length})</h3></div>
        ${activeFacts.length === 0 ? '<div class="ttm-empty-hint">点击上方关系图中的人物或连线可查看详细档案与演变轴</div>' : `
          <div class="ttm-fact-list">
            ${activeFacts.map((f) => `
              <div class="ttm-fact-item">
                <div>
                  <b>${esc(f.subject)}${f.target ? ` → ${esc(f.target)}` : ''}</b>
                  <span class="ttm-tag">${esc(f.predicate)}</span>
                  ${f.trend ? `<span class="ttm-tag ttm-tag-accent">${esc(f.trend)}</span>` : ''}
                  <span>${esc(f.object)}</span>
                  <small class="ttm-muted">(#${f.validFromTurn + 1}起)</small>
                </div>
                <div style="display:flex;gap:6px;">
                  <button type="button" class="ttm-btn ttm-btn-sm ${f.pinned ? 'ttm-btn-primary' : ''}" data-pin-fact="${esc(f.id)}">📌</button>
                  <button type="button" class="ttm-btn ttm-btn-sm ttm-btn-danger" data-del-fact="${esc(f.id)}">删</button>
                </div>
              </div>
            `).join('')}
          </div>
        `}
      `;
    } else if (sel.type === 'edge') {
      const timeline = getRelationTimeline(ledger, sel.a, sel.b, currentTurn);
      box.innerHTML = `
        <div class="ttm-card-header">
          <h3>💞 【${esc(sel.a)} ↔ ${esc(sel.b)}】关系演变时间轴</h3>
          <button type="button" class="ttm-btn ttm-btn-sm" id="ttm-clear-sel">返回全部列表</button>
        </div>
        <div class="ttm-fact-list">
          ${timeline.map((f) => `
            <div class="ttm-fact-item ${f.validUntilTurn !== null ? 'is-historical' : ''}">
              <div>
                <span class="ttm-badge">${f.validUntilTurn === null ? `现行 (#${f.validFromTurn + 1}至今)` : `历史 (#${f.validFromTurn + 1}~#${f.validUntilTurn})`}</span>
                <b>${esc(f.subject)} → ${esc(f.target)}</b> (${esc(f.predicate)})：
                ${f.trend ? `<span class="ttm-tag ttm-tag-accent">${esc(f.trend)}</span>` : ''}
                <span>${esc(f.object)}</span>
              </div>
              <button type="button" class="ttm-btn ttm-btn-sm ttm-btn-danger" data-del-fact="${esc(f.id)}">删</button>
            </div>
          `).join('')}
        </div>
      `;
    } else {
      const name = sel.name;
      const dossier = ledger.dossiers?.[name] || { name, summary: '', tags: [] };
      const allPersonFacts = ledger.facts
        .filter((f) => f.validFromTurn <= currentTurn && (
          resolveCanonicalName(ledger.aliases, f.subject) === name
          || (f.target && resolveCanonicalName(ledger.aliases, f.target) === name)
        ))
        .sort((a, b) => b.validFromTurn - a.validFromTurn);

      box.innerHTML = `
        <div class="ttm-card-header">
          <h3>👤 【${esc(name)}】人物档案与关系演变</h3>
          <button type="button" class="ttm-btn ttm-btn-sm" id="ttm-clear-sel">返回全部列表</button>
        </div>
        <div class="ttm-grid-2" style="margin-bottom:10px;">
          <label class="ttm-field">
            <span>人物核心画像</span>
            <input type="text" id="ttm-dos-sum" value="${esc(dossier.summary)}" placeholder="一句话人物性格与近期处境">
          </label>
          <div class="ttm-field">
            <span>标签（逗号分隔）</span>
            <div style="display:flex;gap:6px;">
              <input type="text" id="ttm-dos-tags" style="flex:1" value="${esc((dossier.tags || []).join(', '))}">
              <button type="button" class="ttm-btn ttm-btn-primary" id="ttm-dos-save">保存档案</button>
            </div>
          </div>
        </div>
        <div class="ttm-fact-list">
          ${allPersonFacts.map((f) => `
            <div class="ttm-fact-item ${f.validUntilTurn !== null ? 'is-historical' : ''}">
              <div>
                <span class="ttm-badge">${f.validUntilTurn === null ? `现行 (#${f.validFromTurn + 1}起)` : `曾于 #${f.validFromTurn + 1}~#${f.validUntilTurn}`}</span>
                <b>${esc(f.subject)}${f.target ? ` → ${esc(f.target)}` : ''}</b>
                <span class="ttm-tag">${esc(f.predicate)}</span>
                ${f.trend ? `<span class="ttm-tag ttm-tag-accent">${esc(f.trend)}</span>` : ''}
                <span>${esc(f.object)}</span>
              </div>
              <div style="display:flex;gap:6px;">
                <button type="button" class="ttm-btn ttm-btn-sm ${f.pinned ? 'ttm-btn-primary' : ''}" data-pin-fact="${esc(f.id)}">📌</button>
                <button type="button" class="ttm-btn ttm-btn-sm ttm-btn-danger" data-del-fact="${esc(f.id)}">删</button>
              </div>
            </div>
          `).join('')}
        </div>
      `;

      box.querySelector('#ttm-dos-save')?.addEventListener('click', async () => {
        ledger.dossiers[name] = {
          name,
          summary: box.querySelector('#ttm-dos-sum').value.trim(),
          tags: box.querySelector('#ttm-dos-tags').value.split(/[,，]/).map((s) => s.trim()).filter(Boolean),
          updatedAtTurn: Math.max(0, currentTurn),
        };
        await this.ctrl.persistLedger();
        this.setStatus(`已保存【${name}】人物档案`);
        this.render();
      });
    }

    box.querySelector('#ttm-clear-sel')?.addEventListener('click', () => {
      this.selectedGraphItem = null;
      this.render();
    });

    box.querySelectorAll('[data-pin-fact]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const f = ledger.facts.find((x) => x.id === btn.dataset.pinFact);
        if (f) {
          f.pinned = !f.pinned;
          await this.ctrl.persistAndSyncGraph();
          this.render();
        }
      });
    });

    box.querySelectorAll('[data-del-fact]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        ledger.facts = ledger.facts.filter((x) => x.id !== btn.dataset.delFact);
        ledger.indexMeta.dirty = true;
        await this.ctrl.persistAndSyncGraph();
        this.render();
      });
    });
  }

  renderEpisodesTab(container) {
    const ledger = this.ctrl.ledger;
    const q = this.episodeQuery.trim().toLowerCase();

    const filtered = [...(ledger.episodes || [])]
      .reverse()
      .filter((ep) => {
        if (this.episodeFilter === 'pinned' && !ep.pinned) return false;
        if (this.episodeFilter === 'hooks' && !(ep.hook && !ep.hookResolved)) return false;
        if (!q) return true;
        const hay = `${ep.title} ${ep.summary} ${(ep.quotes || []).join(' ')} ${(ep.entities || []).join(' ')} ${ep.hook || ''}`.toLowerCase();
        return hay.includes(q);
      });

    container.innerHTML = `
      <section class="ttm-card">
        <div class="ttm-toolbar">
          <input type="search" id="ttm-ep-search" placeholder="🔍 搜索事件标题、经过、原话金句、人名或伏笔..." value="${esc(this.episodeQuery)}" style="flex:1;">
          <div class="ttm-filter-group">
            <button type="button" class="ttm-btn ttm-btn-sm ${this.episodeFilter === 'all' ? 'ttm-btn-primary' : ''}" data-epf="all">全部</button>
            <button type="button" class="ttm-btn ttm-btn-sm ${this.episodeFilter === 'pinned' ? 'ttm-btn-primary' : ''}" data-epf="pinned">📌 已钉住永不忘</button>
            <button type="button" class="ttm-btn ttm-btn-sm ${this.episodeFilter === 'hooks' ? 'ttm-btn-primary' : ''}" data-epf="hooks">🪝 未回收伏笔</button>
          </div>
          <button type="button" class="ttm-btn" id="ttm-ep-new">+ 手动记一条</button>
        </div>
      </section>

      <div class="ttm-ep-list">
        ${filtered.length === 0 ? '<div class="ttm-empty-hint">没有匹配的事件记忆卡</div>' : filtered.map((ep) => {
          const isEditing = this.editingEpisodeId === ep.id;
          const floorText = ep.startTurn === ep.endTurn ? `#${ep.startTurn + 1}` : `#${ep.startTurn + 1}~#${ep.endTurn + 1}`;
          if (isEditing) {
            return `
              <div class="ttm-card ttm-ep-card">
                <div class="ttm-grid-2">
                  <label class="ttm-field"><span>事件标题</span><input type="text" id="ttm-ed-title" value="${esc(ep.title)}"></label>
                  <label class="ttm-field"><span>关联人物/道具（逗号分隔）</span><input type="text" id="ttm-ed-ent" value="${esc((ep.entities || []).join(', '))}"></label>
                </div>
                <label class="ttm-field" style="margin-top:6px;"><span>具体经过</span><textarea id="ttm-ed-sum" rows="3">${esc(ep.summary)}</textarea></label>
                <label class="ttm-field" style="margin-top:6px;"><span>原话金句（每行一句）</span><textarea id="ttm-ed-quotes" rows="2">${esc((ep.quotes || []).join('\n'))}</textarea></label>
                <label class="ttm-field" style="margin-top:6px;"><span>未完伏笔（无则留空）</span><input type="text" id="ttm-ed-hook" value="${esc(ep.hook)}"></label>
                <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:8px;">
                  <button type="button" class="ttm-btn ttm-btn-ghost" id="ttm-ed-cancel">取消</button>
                  <button type="button" class="ttm-btn ttm-btn-primary" data-save-ep="${esc(ep.id)}">💾 保存修改</button>
                </div>
              </div>
            `;
          }
          return `
            <div class="ttm-card ttm-ep-card ${ep.pinned ? 'is-pinned' : ''}">
              <div class="ttm-ep-head">
                <div>
                  <span class="ttm-badge">${floorText}</span>
                  <b>${esc(ep.title)}</b>
                  ${ep.importance === 'milestone' ? '<span class="ttm-tag ttm-tag-accent">⭐ 里程碑</span>' : ''}
                </div>
                <div style="display:flex;gap:6px;">
                  <button type="button" class="ttm-btn ttm-btn-sm ${ep.pinned ? 'ttm-btn-primary' : ''}" data-pin-ep="${esc(ep.id)}" title="钉住后每轮必带，永不遗忘">📌 ${ep.pinned ? '已钉住' : '钉住'}</button>
                  <button type="button" class="ttm-btn ttm-btn-sm" data-edit-ep="${esc(ep.id)}">✏️ 改字</button>
                  <button type="button" class="ttm-btn ttm-btn-sm ttm-btn-danger" data-del-ep="${esc(ep.id)}">🗑️ 删</button>
                </div>
              </div>
              <p class="ttm-ep-summary">${esc(ep.summary)}</p>
              ${(ep.quotes || []).length > 0 ? `<div class="ttm-ep-quotes">${ep.quotes.map((qt) => `「${esc(qt)}」`).join(' · ')}</div>` : ''}
              <div class="ttm-ep-foot">
                <div class="ttm-chip-list">
                  ${(ep.entities || []).map((e) => `<span class="ttm-tag">${esc(e)}</span>`).join('')}
                  ${ep.hook ? `<button type="button" class="ttm-tag ${ep.hookResolved ? 'ttm-tag-muted' : 'ttm-tag-warn'}" data-toggle-hook="${esc(ep.id)}" title="点击切换伏笔回收状态">🪝 ${ep.hookResolved ? '已回收：' : '伏笔：'}${esc(ep.hook)}</button>` : ''}
                </div>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    `;

    const searchInput = container.querySelector('#ttm-ep-search');
    searchInput?.addEventListener('input', () => {
      this.episodeQuery = searchInput.value;
      this.renderEpisodesTab(container);
      const nextInput = container.querySelector('#ttm-ep-search');
      if (nextInput) {
        nextInput.focus();
        nextInput.setSelectionRange(nextInput.value.length, nextInput.value.length);
      }
    });

    container.querySelectorAll('[data-epf]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.episodeFilter = btn.dataset.epf;
        this.renderEpisodesTab(container);
      });
    });

    container.querySelector('#ttm-ep-new')?.addEventListener('click', async () => {
      const turn = Math.max(0, this.ctrl.getCurrentTurnIndex());
      const id = `ep-${ledger.nextSeq++}`;
      ledger.episodes.push({
        id,
        title: '手动补充记忆',
        summary: '在此填写需要 AI 记住的事件细节...',
        quotes: [],
        startTurn: turn,
        endTurn: turn,
        entities: [],
        concepts: [],
        hook: '',
        hookResolved: false,
        importance: 'high',
        pinned: true,
        causedBy: [],
      });
      this.editingEpisodeId = id;
      this.episodeFilter = 'all';
      await this.ctrl.persistAndSyncGraph();
      this.renderEpisodesTab(container);
    });

    container.querySelectorAll('[data-pin-ep]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const ep = ledger.episodes.find((x) => x.id === btn.dataset.pinEp);
        if (ep) {
          ep.pinned = !ep.pinned;
          await this.ctrl.persistAndSyncGraph();
          this.renderEpisodesTab(container);
        }
      });
    });

    container.querySelectorAll('[data-toggle-hook]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const ep = ledger.episodes.find((x) => x.id === btn.dataset.toggleHook);
        if (ep) {
          ep.hookResolved = !ep.hookResolved;
          await this.ctrl.persistAndSyncGraph();
          this.renderEpisodesTab(container);
        }
      });
    });

    container.querySelectorAll('[data-edit-ep]').forEach((btn) => {
      btn.addEventListener('click', () => {
        this.editingEpisodeId = btn.dataset.editEp;
        this.renderEpisodesTab(container);
      });
    });

    container.querySelector('#ttm-ed-cancel')?.addEventListener('click', () => {
      this.editingEpisodeId = null;
      this.renderEpisodesTab(container);
    });

    container.querySelectorAll('[data-save-ep]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const ep = ledger.episodes.find((x) => x.id === btn.dataset.saveEp);
        if (!ep) return;
        ep.title = container.querySelector('#ttm-ed-title').value.trim() || '未命名事件';
        ep.summary = container.querySelector('#ttm-ed-sum').value.trim();
        ep.entities = container.querySelector('#ttm-ed-ent').value
          .split(/[,，]/)
          .map((s) => resolveCanonicalName(ledger.aliases, s))
          .filter(Boolean);
        ep.quotes = container.querySelector('#ttm-ed-quotes').value
          .split('\n')
          .map((s) => s.trim())
          .filter(Boolean);
        ep.hook = container.querySelector('#ttm-ed-hook').value.trim();
        // Keep the old node ID so sync can remove its obsolete text/vector and edges.
        ledger.indexMeta.dirty = true;
        this.editingEpisodeId = null;
        await this.ctrl.persistAndSyncGraph();
        this.setStatus('事件记忆卡已更新并同步至检索库');
        this.renderEpisodesTab(container);
      });
    });

    container.querySelectorAll('[data-del-ep]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        ledger.episodes = ledger.episodes.filter((x) => x.id !== btn.dataset.delEp);
        ledger.indexMeta.dirty = true;
        await this.ctrl.persistAndSyncGraph();
        this.renderEpisodesTab(container);
      });
    });
  }

  renderModelSelectHtml(selectId, list, currentModel) {
    if (!Array.isArray(list) || list.length === 0) return '';
    return `
      <select id="${selectId}" class="ttm-model-picker" style="margin-top:5px;">
        <option value="">▼ 已拉取 ${list.length} 个模型，点击此处展开选择...</option>
        ${list.map((m) => `<option value="${esc(m)}" ${m === currentModel ? 'selected' : ''}>${esc(m)}</option>`).join('')}
      </select>
    `;
  }

  renderToolsTab(container) {
    const settings = this.settingsDraft || this.ctrl.settings;
    const logi = settings.logisticsApi;
    const emb = settings.embeddingApi;
    const rerank = settings.rerankApi || {};
    const lastPreview = this.ctrl.recallCoordinator.lastCommit;

    container.innerHTML = `
      <section class="ttm-card">
        <div class="ttm-card-header">
          <h3>🤖 独立后台小秘书 API（负责幕后记笔记，不占主写作模型算力）</h3>
          <label class="ttm-field-inline">
            <input type="checkbox" id="ttm-global-enabled" ${settings.enabled ? 'checked' : ''}>
            <span>启用岁时记插件</span>
          </label>
        </div>
        <div class="ttm-grid-3">
          <div class="ttm-field">
            <span>连接来源</span>
            <select id="ttm-logi-source">
              <option value="custom" ${logi.source === 'custom' ? 'selected' : ''}>独立自定义 API (推荐便宜快模型)</option>
              <option value="st_current" ${logi.source === 'st_current' ? 'selected' : ''}>直接复用酒馆当前主连接</option>
            </select>
          </div>
          <div class="ttm-field">
            <span>接口协议格式</span>
            <select id="ttm-logi-format">
              <option value="openai" ${logi.format === 'openai' ? 'selected' : ''}>OpenAI 兼容 (DeepSeek/硅基/各类中转)</option>
              <option value="gemini" ${logi.format === 'gemini' ? 'selected' : ''}>Google Gemini 原生</option>
              <option value="claude" ${logi.format === 'claude' ? 'selected' : ''}>Anthropic Claude 原生</option>
            </select>
          </div>
          <label class="ttm-field-inline" style="align-self:end;padding-bottom:6px;">
            <input type="checkbox" id="ttm-logi-proxy" ${logi.useTtProxy !== false ? 'checked' : ''}>
            <span>走 tt-server 后端代理（免跨域报错）</span>
          </label>
          <div class="ttm-field">
            <span>API 地址 (Base URL)</span>
            <input type="text" id="ttm-logi-url" placeholder="如 https://api.siliconflow.cn/v1" value="${esc(logi.baseUrl)}">
          </div>
          <div class="ttm-field">
            <span>API 密钥 (Key)</span>
            <input type="password" id="ttm-logi-key" placeholder="sk-..." value="${esc(logi.apiKey)}">
          </div>
          <div class="ttm-field">
            <span>小秘书模型名称（可手填，或点拉取后在下拉框选）</span>
            <div style="display:flex;gap:6px;">
              <input type="text" id="ttm-logi-model" style="flex:1" placeholder="如 gemini-2.5-flash / deepseek-chat" value="${esc(logi.model)}">
              <button type="button" class="ttm-btn ttm-btn-sm" id="ttm-logi-fetch-models">🔄 拉取模型</button>
            </div>
            ${this.renderModelSelectHtml('ttm-logi-model-select', this.fetchedModels.chat, logi.model)}
          </div>
        </div>
        <div style="display:flex;gap:8px;margin-top:10px;justify-content:flex-end;">
          <button type="button" class="ttm-btn" id="ttm-logi-test">⚡ 测试小秘书连接</button>
          <button type="button" class="ttm-btn ttm-btn-primary" id="ttm-save-api">💾 保存全部 API 设置</button>
        </div>
      </section>

      <section class="ttm-card">
        <div class="ttm-card-header">
          <h3>🧭 可选增强 1：语义向量 Embedding API（不填也能用，填了开启语义联想）</h3>
          <label class="ttm-field-inline">
            <input type="checkbox" id="ttm-emb-enabled" ${emb.enabled ? 'checked' : ''}>
            <span>开启语义向量检索 ${emb.dims > 0 ? `(当前维度: ${emb.dims})` : ''}</span>
          </label>
        </div>
        <div class="ttm-grid-3">
          <div class="ttm-field">
            <span>向量接口格式</span>
            <select id="ttm-emb-format">
              <option value="openai" ${emb.format === 'openai' ? 'selected' : ''}>OpenAI 兼容 (硅基 bge-m3 / Qwen3 等)</option>
              <option value="gemini" ${emb.format === 'gemini' ? 'selected' : ''}>Google Gemini Embedding</option>
            </select>
          </div>
          <div class="ttm-field">
            <span>向量 Base URL（留空复用上方小秘书地址）</span>
            <input type="text" id="ttm-emb-url" placeholder="留空自动复用上方地址" value="${esc(emb.baseUrl)}">
          </div>
          <div class="ttm-field">
            <span>向量 API Key（留空复用上方小秘书 Key）</span>
            <input type="password" id="ttm-emb-key" placeholder="留空自动复用上方 Key" value="${esc(emb.apiKey)}">
          </div>
          <div class="ttm-field">
            <span>向量模型名称</span>
            <div style="display:flex;gap:6px;">
              <input type="text" id="ttm-emb-model" style="flex:1" placeholder="如 BAAI/bge-m3 或 Qwen/Qwen3-Embedding-8B" value="${esc(emb.model)}">
              <button type="button" class="ttm-btn ttm-btn-sm" id="ttm-emb-fetch-models">🔄 拉取模型</button>
            </div>
            ${this.renderModelSelectHtml('ttm-emb-model-select', this.fetchedModels.embedding, emb.model)}
          </div>
          <div class="ttm-field" style="justify-content:flex-end;">
            <button type="button" class="ttm-btn" id="ttm-emb-test">⚡ 测试并自动识别向量维度</button>
          </div>
          <div class="ttm-field" style="justify-content:flex-end;">
            <button type="button" class="ttm-btn" id="ttm-emb-rebuild">🔁 一键重建当前存档向量索引</button>
          </div>
        </div>
      </section>

      <section class="ttm-card">
        <div class="ttm-card-header">
          <h3>🎯 可选增强 2：精排 Reranker API（千楼长聊强烈推荐，把粗筛候选二次精挑防跑偏）</h3>
          <label class="ttm-field-inline">
            <input type="checkbox" id="ttm-rerank-enabled" ${rerank.enabled ? 'checked' : ''}>
            <span>开启 Reranker 二次精排</span>
          </label>
        </div>
        <div class="ttm-grid-3">
          <div class="ttm-field">
            <span>重排 Base URL（留空复用向量/小秘书地址）</span>
            <input type="text" id="ttm-rerank-url" placeholder="如 https://api.siliconflow.cn/v1" value="${esc(rerank.baseUrl)}">
          </div>
          <div class="ttm-field">
            <span>重排 API Key（留空复用向量/小秘书 Key）</span>
            <input type="password" id="ttm-rerank-key" placeholder="留空自动复用上方 Key" value="${esc(rerank.apiKey)}">
          </div>
          <div class="ttm-field">
            <span>重排模型名称</span>
            <div style="display:flex;gap:6px;">
              <input type="text" id="ttm-rerank-model" style="flex:1" placeholder="如 BAAI/bge-reranker-v2-m3" value="${esc(rerank.model)}">
              <button type="button" class="ttm-btn ttm-btn-sm" id="ttm-rerank-fetch-models">🔄 拉取模型</button>
            </div>
            ${this.renderModelSelectHtml('ttm-rerank-model-select', this.fetchedModels.rerank, rerank.model)}
          </div>
        </div>
        <div style="display:flex;gap:12px;margin-top:10px;align-items:center;justify-content:space-between;flex-wrap:wrap;">
          <label class="ttm-field-inline" title="把已隐藏/归档老楼层的对话原文按约 220 字切片存入 TriviumDB，万一小秘书摘要漏记了某个桌角小道具，提到时也能直接捞出原文兜底！">
            <input type="checkbox" id="ttm-raw-chunk-enabled" ${settings.enableRawChunkFallback !== false ? 'checked' : ''}>
            <span>📄 开启隐藏老楼层「原文切片入库兜底」（防小秘书漏记冷门细节，记得点上方保存 API 设置生效）</span>
          </label>
          <button type="button" class="ttm-btn" id="ttm-rerank-test">⚡ 测试重排连接</button>
        </div>
      </section>

      ${this.ctrl.ledger ? `
        <section class="ttm-card">
          <div class="ttm-card-header">
            <h3>🛠️ 旧存档扫描补建 · 指定区间补救 · 一键清空记忆</h3>
            <span class="ttm-muted" id="ttm-bf-watermark">进度：已归档 ${Math.max(0, this.ctrl.ledger.lastExtractedTurn + 1)} / ${Math.max(0, this.ctrl.getCurrentTurnIndex() + 1)} 楼 · 当前共 ${this.ctrl.ledger.episodes.length} 条事件</span>
          </div>
          <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:10px;">
            <label class="ttm-field-inline">
              <span>每批扫描楼层数：</span>
              <input type="number" id="ttm-bf-batch" min="2" max="25" value="${esc(this.backfillState.batchSize ?? 8)}" style="width:68px;">
            </label>
            <label class="ttm-field-inline" title="若旧存档之前用过小白X或其他插件自动隐藏了老楼层，务必勾选此项，否则灰色隐藏楼层会被跳过！">
              <input type="checkbox" id="ttm-bf-include-hidden" ${this.backfillState.includeHidden !== false ? 'checked' : ''}>
              <span>包含并接管已被旧插件隐藏的灰色楼层（推荐勾选）</span>
            </label>
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <button type="button" class="ttm-btn ttm-btn-primary" id="ttm-bf-start" ${this.backfillState.running ? 'disabled' : ''}>▶️ 从上次进度继续补齐旧楼层</button>
            <button type="button" class="ttm-btn ttm-btn-danger" id="ttm-bf-stop" ${!this.backfillState.running ? 'disabled' : ''}>⏹️ 停止扫描</button>
            <button type="button" class="ttm-btn ttm-btn-danger" id="ttm-reset-ledger" ${this.backfillState.running ? 'disabled' : ''} style="margin-left:auto;">
              ${this.confirmResetArmed ? '⚠️ 再点一次确认清空全部记忆！' : '🗑️ 一键清空当前存档全部记忆'}
            </button>
          </div>

          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:10px;padding-top:10px;border-top:1px solid rgba(255,255,255,0.08);">
            <span class="ttm-muted">误删了某几楼记忆？单独补扫区间：</span>
            <input type="number" id="ttm-bf-range-start" min="1" placeholder="起始楼" value="${esc(this.backfillState.rangeStart || 1)}" style="width:82px;">
            <span>~</span>
            <input type="number" id="ttm-bf-range-end" min="1" placeholder="结束楼" value="${esc(this.backfillState.rangeEnd || Math.max(1, this.ctrl.getCurrentTurnIndex() + 1))}" style="width:82px;">
            <button type="button" class="ttm-btn" id="ttm-bf-rescan-range" ${this.backfillState.running ? 'disabled' : ''}>🔄 重新提炼该区间楼层</button>
          </div>
          <div id="ttm-bf-progress" class="ttm-muted" style="margin-top:8px;">${esc(this.backfillState.text)}</div>
        </section>

        <section class="ttm-card">
          <div class="ttm-card-header">
            <h3>🔍 本轮喂给主 AI 的真实记忆预览 ${lastPreview ? `(约 ${lastPreview.tokens} tokens · 注入深度 Depth ${lastPreview.depth})` : ''}</h3>
            <button type="button" class="ttm-btn ttm-btn-sm" id="ttm-preview-now">🔄 立即试算本轮召回预览</button>
          </div>
          ${lastPreview ? `
            <div class="ttm-chip-list" style="margin-bottom:8px;">
              ${(() => {
                const rr = lastPreview.rerankReport;
                if (!rr || rr.status === 'off') {
                  return '<span class="ttm-badge">🎯 Reranker：未开启（当前为 TriviumDB + 本地联想 RRF 排序）</span>';
                }
                if (rr.status === 'applied') {
                  return `<span class="ttm-tag ttm-tag-accent">🎯 Reranker 已生效 (${esc(rr.model)})：粗筛 ${rr.candidateEpisodes} 事件 + ${rr.candidateChunks} 原文片 → 精排保留 ${rr.keptEpisodes} 事件 + ${rr.keptChunks} 原文片 · 最高分 ${rr.topScore}</span>`;
                }
                if (rr.status === 'error') {
                  return `<span class="ttm-tag ttm-tag-warn">⚠️ Reranker 调用异常已回退 RRF：${esc(rr.error)}</span>`;
                }
                return `<span class="ttm-badge">🎯 Reranker 待命 (${esc(rr.model)})：本轮无需要重排的历史候选</span>`;
              })()}
              <span class="ttm-badge">📜 召回事件卡：${(lastPreview.episodes || []).length} 条</span>
              <span class="ttm-badge">📄 原文切片兜底：${settings.enableRawChunkFallback !== false ? `命中 ${(lastPreview.rawChunks || []).length} 段` : '已关闭'}</span>
            </div>
          ` : ''}
          <pre class="ttm-preview-box">${esc(lastPreview?.text || '点击右上角「立即试算本轮召回预览」或发送一条消息即可查看实际注入给大模型的记忆文本。')}</pre>
        </section>

        <section class="ttm-card">
          <div class="ttm-card-header">
            <h3>🗄️ TriviumDB 原生数据库实时透视（tt-server 纯后端引擎 · 前端直连检视）</h3>
            <button type="button" class="ttm-btn ttm-btn-sm" id="ttm-inspect-db">🔎 刷新查看底层数据库节点与统计</button>
          </div>
          ${this.dbInspection ? `
            <div class="ttm-muted" style="margin-bottom:8px;font-size:12px;">
              服务端物理目录：<code>${esc(this.dbInspection.physicalDirHint)}</code>（多设备连同一 tt-server 网址天然实时共享；跨独立端离线同步请在 TT-Sync 选 Full）
            </div>
            <div class="ttm-chip-list" style="margin-bottom:8px;">
              <span class="ttm-tag ttm-tag-accent">总节点：${this.dbInspection.stats?.nodeCount ?? 0}</span>
              <span class="ttm-tag">图谱连线 (Edges)：${this.dbInspection.stats?.graph?.edgeCount ?? 0}</span>
              <span class="ttm-badge">向量维度 dim：${this.dbInspection.stats?.dim ?? 1}</span>
              <span class="ttm-badge">📜 事件节点：${this.dbInspection.breakdown?.episodes ?? 0}</span>
              <span class="ttm-badge">💞 事实节点：${this.dbInspection.breakdown?.facts ?? 0}</span>
              <span class="ttm-badge">👤 人物实体：${this.dbInspection.breakdown?.entities ?? 0}</span>
              <span class="ttm-badge">📄 原文切片：${this.dbInspection.breakdown?.rawChunks ?? 0}</span>
              <span class="ttm-badge">内存估算：${((this.dbInspection.stats?.estimatedMemoryBytes || 0) / 1024).toFixed(1)} KB</span>
            </div>
            ${(this.dbInspection.sampleNodes || []).length > 0 ? `
              <div class="ttm-fact-list" style="max-height:210px;overflow-y:auto;">
                ${this.dbInspection.sampleNodes.map((n) => {
                  const p = n.payload || {};
                  const kind = p.kind || 'unknown';
                  const desc = kind === 'episode'
                    ? `(#${(p.startTurn ?? 0) + 1}) 《${p.title || ''}》${p.summary || ''}`
                    : kind === 'fact'
                      ? `(#${(p.validFromTurn ?? 0) + 1}起) ${p.subject || ''}${p.target ? ` → ${p.target}` : ''} [${p.predicate || ''}]：${p.object || ''}`
                      : kind === 'raw_chunk'
                        ? `(#${(p.turn ?? 0) + 1} ${p.speaker || ''}) 「${p.text || ''}」`
                        : `${p.name || JSON.stringify(p)}`;
                  return `
                    <div class="ttm-fact-item">
                      <div style="font-size:12px;">
                        <span class="ttm-badge">#Node ${n.id}</span>
                        <span class="ttm-tag">${esc(kind)}</span>
                        <span class="ttm-muted">(连线 ${n.edgeCount} 条)</span>
                        <span>${esc(String(desc).slice(0, 140))}</span>
                      </div>
                    </div>
                  `;
                }).join('')}
              </div>
            ` : '<div class="ttm-empty-hint">当前数据库暂无节点，归档过至少一批对话后即可在此检视底层图节点。</div>'}
          ` : '<div class="ttm-empty-hint">TriviumDB 运行在 tt-server 后端本地磁盘中，平时无独立网页后台；点击右上角「🔎 刷新查看底层数据库节点与统计」即可直接透视当前存档的所有图节点与切片！</div>'}
        </section>
      ` : ''}
    `;

    const collectDraftSettings = () => {
      const useProxy = container.querySelector('#ttm-logi-proxy').checked;
      const logiUrl = container.querySelector('#ttm-logi-url').value.trim();
      const logiKey = container.querySelector('#ttm-logi-key').value.trim();
      const embUrl = container.querySelector('#ttm-emb-url').value.trim() || logiUrl;
      const embKey = container.querySelector('#ttm-emb-key').value.trim() || logiKey;
      const rerankUrl = container.querySelector('#ttm-rerank-url').value.trim() || embUrl || logiUrl;
      const rerankKey = container.querySelector('#ttm-rerank-key').value.trim() || embKey || logiKey;

      return {
        ...settings,
        enabled: container.querySelector('#ttm-global-enabled').checked,
        enableRawChunkFallback: container.querySelector('#ttm-raw-chunk-enabled')
          ? container.querySelector('#ttm-raw-chunk-enabled').checked
          : settings.enableRawChunkFallback !== false,
        logisticsApi: {
          ...settings.logisticsApi,
          source: container.querySelector('#ttm-logi-source').value,
          format: container.querySelector('#ttm-logi-format').value,
          useTtProxy: useProxy,
          baseUrl: logiUrl,
          apiKey: logiKey,
          model: container.querySelector('#ttm-logi-model').value.trim(),
        },
        embeddingApi: {
          ...settings.embeddingApi,
          enabled: container.querySelector('#ttm-emb-enabled').checked,
          format: container.querySelector('#ttm-emb-format').value,
          useTtProxy: useProxy,
          baseUrl: embUrl,
          apiKey: embKey,
          model: container.querySelector('#ttm-emb-model').value.trim(),
        },
        rerankApi: {
          ...(settings.rerankApi || {}),
          enabled: container.querySelector('#ttm-rerank-enabled').checked,
          format: 'openai',
          useTtProxy: useProxy,
          baseUrl: rerankUrl,
          apiKey: rerankKey,
          model: container.querySelector('#ttm-rerank-model').value.trim(),
        },
      };
    };

    // Drafts must never change the live generation connection before Save succeeds.
    const applyDraftBackToSettingsMemory = (draft) => {
      this.settingsDraft = draft;
    };

    const bindModelSelect = (selectId, inputId) => {
      const sel = container.querySelector(selectId);
      const inp = container.querySelector(inputId);
      sel?.addEventListener('change', () => {
        if (sel.value && inp) {
          inp.value = sel.value;
        }
      });
    };
    bindModelSelect('#ttm-logi-model-select', '#ttm-logi-model');
    bindModelSelect('#ttm-emb-model-select', '#ttm-emb-model');
    bindModelSelect('#ttm-rerank-model-select', '#ttm-rerank-model');

    container.querySelector('#ttm-logi-fetch-models')?.addEventListener('click', async () => {
      const draft = collectDraftSettings();
      applyDraftBackToSettingsMemory(draft);
      this.setStatus('正在拉取小秘书模型列表...');
      try {
        const models = await this.ctrl.fetchModelsForDraft(draft.logisticsApi, 'chat');
        this.fetchedModels.chat = models;
        if (models[0] && !draft.logisticsApi.model) {
          draft.logisticsApi.model = models[0];
        }
        this.setStatus(`成功拉取 ${models.length} 个模型，请点击模型输入框下方的下拉列表选择`);
        this.render();
      } catch (err) {
        this.setStatus(`拉取小秘书模型失败：${err.message}`);
      }
    });

    container.querySelector('#ttm-emb-fetch-models')?.addEventListener('click', async () => {
      const draft = collectDraftSettings();
      applyDraftBackToSettingsMemory(draft);
      this.setStatus('正在拉取向量 Embedding 模型列表...');
      try {
        const models = await this.ctrl.fetchModelsForDraft(draft.embeddingApi, 'embedding');
        this.fetchedModels.embedding = models;
        if (models[0] && !draft.embeddingApi.model) {
          draft.embeddingApi.model = models[0];
        }
        this.setStatus(`成功拉取 ${models.length} 个模型（向量模型已自动置顶），请在下方下拉框选择`);
        this.render();
      } catch (err) {
        this.setStatus(`拉取向量模型失败：${err.message}`);
      }
    });

    container.querySelector('#ttm-rerank-fetch-models')?.addEventListener('click', async () => {
      const draft = collectDraftSettings();
      applyDraftBackToSettingsMemory(draft);
      this.setStatus('正在拉取重排 Reranker 模型列表...');
      try {
        const models = await this.ctrl.fetchModelsForDraft(draft.rerankApi, 'rerank');
        this.fetchedModels.rerank = models;
        if (models[0] && !draft.rerankApi.model) {
          draft.rerankApi.model = models[0];
        }
        this.setStatus(`成功拉取 ${models.length} 个模型（Rerank 模型已自动置顶），请在下方下拉框选择`);
        this.render();
      } catch (err) {
        this.setStatus(`拉取重排模型失败：${err.message}`);
      }
    });

    container.querySelector('#ttm-logi-test')?.addEventListener('click', async () => {
      const draft = collectDraftSettings();
      this.setStatus('正在测试后勤小秘书连接...');
      try {
        const res = await this.ctrl.testLogisticsDraft(draft.logisticsApi);
        this.setStatus(`小秘书连接成功！响应预览：${res.preview}`);
      } catch (err) {
        this.setStatus(`小秘书连接失败：${err.message}`);
      }
    });

    container.querySelector('#ttm-emb-test')?.addEventListener('click', async () => {
      const draft = collectDraftSettings();
      this.setStatus('正在测试向量接口并探测维度...');
      try {
        const res = await this.ctrl.testEmbeddingDraft(draft.embeddingApi);
        draft.embeddingApi.dims = res.dims;
        draft.embeddingApi.enabled = true;
        await this.ctrl.updateSettings(draft);
        this.settingsDraft = null;
        this.setStatus(`向量接口连接成功！已自动锁定维度 ${res.dims} 并保存配置`);
        this.render();
      } catch (err) {
        this.setStatus(`向量连接失败：${err.message}`);
      }
    });

    container.querySelector('#ttm-rerank-test')?.addEventListener('click', async () => {
      const draft = collectDraftSettings();
      this.setStatus('正在测试重排 Reranker 接口...');
      try {
        const res = await this.ctrl.testRerankDraft(draft.rerankApi);
        draft.rerankApi.enabled = true;
        await this.ctrl.updateSettings(draft);
        this.settingsDraft = null;
        this.setStatus(`重排接口连接成功！（测试相关性得分 ${res.topScore}，已自动开启并保存）`);
        this.render();
      } catch (err) {
        this.setStatus(`重排连接失败：${err.message}`);
      }
    });

    container.querySelector('#ttm-save-api')?.addEventListener('click', async () => {
      const draft = collectDraftSettings();
      try {
        const previous = this.ctrl.settings.embeddingApi;
        const profileChanged = ['baseUrl', 'model', 'format'].some((key) => previous[key] !== draft.embeddingApi[key]);
        if (draft.embeddingApi.enabled && (!draft.embeddingApi.dims || profileChanged)) {
          this.setStatus('正在校验向量维度...');
          const res = await this.ctrl.testEmbeddingDraft(draft.embeddingApi);
          draft.embeddingApi.dims = res.dims;
        }
        await this.ctrl.updateSettings(draft);
        this.settingsDraft = null;
        this.setStatus('API 配置已全局保存');
        this.render();
      } catch (err) {
        this.setStatus(`API 配置未保存：${err.message}`);
      }
    });

    container.querySelector('#ttm-emb-rebuild')?.addEventListener('click', async () => {
      this.setStatus('正在从已有事件与事实笔记重建 TriviumDB 索引...');
      try {
        await this.ctrl.rebuildVectorIndexNow();
        this.setStatus('TriviumDB 记忆图谱与向量索引重建完成！');
      } catch (err) {
        this.setStatus(`重建索引失败：${err.message}`);
      }
      this.render();
    });

    const ensureLogisticsReadyBeforeScan = async () => {
      const draft = collectDraftSettings();
      const savedLogi = this.ctrl.settings.logisticsApi;
      const logiDirty = ['source', 'format', 'useTtProxy', 'baseUrl', 'apiKey', 'model']
        .some((k) => savedLogi[k] !== draft.logisticsApi[k]);
      if (logiDirty) {
        if (draft.logisticsApi.source === 'custom' && !draft.logisticsApi.model) {
          throw new Error('请先在上方填写并保存「小秘书模型名称」后再启动扫描');
        }
        await this.ctrl.updateSettings({
          ...this.ctrl.settings,
          enabled: draft.enabled,
          logisticsApi: draft.logisticsApi,
        });
        this.settingsDraft = null;
      } else if (savedLogi.source === 'custom' && !savedLogi.model) {
        throw new Error('请先在上方配置「后台小秘书 API」并填写模型名称');
      }
    };

    const updateLiveBackfillDom = (txt) => {
      this.backfillState.text = txt;
      this.setStatus(txt);
      const progEl = this.overlay?.querySelector('#ttm-bf-progress');
      if (progEl) progEl.textContent = txt;
      const wmEl = this.overlay?.querySelector('#ttm-bf-watermark');
      if (wmEl && this.ctrl.ledger) {
        wmEl.textContent = `进度：已归档 ${Math.max(0, this.ctrl.ledger.lastExtractedTurn + 1)} / ${Math.max(0, this.ctrl.getCurrentTurnIndex() + 1)} 楼 · 当前共 ${this.ctrl.ledger.episodes.length} 条事件`;
      }
    };

    container.querySelector('#ttm-bf-start')?.addEventListener('click', async () => {
      const batchSize = Math.min(25, Math.max(2, Number(container.querySelector('#ttm-bf-batch').value) || 8));
      const includeHidden = Boolean(container.querySelector('#ttm-bf-include-hidden')?.checked);
      this.backfillState = { ...this.backfillState, batchSize, includeHidden, running: true, text: '准备开始扫描...' };
      this.render();
      try {
        await ensureLogisticsReadyBeforeScan();
        const stats = await this.ctrl.runLegacyBackfill({
          batchSize,
          includeHidden,
          onProgress: updateLiveBackfillDom,
        });
        const doneMsg = `补齐完成！共调用 ${stats.totalBatches} 批（${stats.totalEligible} 层对话），新增 ${stats.totalEpisodes} 条事件、${stats.totalFacts} 条关系/事实。`;
        this.backfillState = { ...this.backfillState, running: false, text: doneMsg };
        this.setStatus(doneMsg);
      } catch (err) {
        const errMsg = err?.message || String(err);
        this.backfillState = { ...this.backfillState, running: false, text: `未完成：${errMsg}` };
        this.setStatus(`扫描提示：${errMsg}`);
      }
      this.render();
    });

    container.querySelector('#ttm-bf-rescan-range')?.addEventListener('click', async () => {
      const batchSize = Math.min(25, Math.max(2, Number(container.querySelector('#ttm-bf-batch').value) || 8));
      const includeHidden = Boolean(container.querySelector('#ttm-bf-include-hidden')?.checked);
      const rangeStart = Number(container.querySelector('#ttm-bf-range-start').value) || 1;
      const rangeEnd = Number(container.querySelector('#ttm-bf-range-end').value) || (this.ctrl.getCurrentTurnIndex() + 1);
      this.backfillState = { ...this.backfillState, batchSize, includeHidden, rangeStart, rangeEnd, running: true, text: `准备重扫 #${rangeStart}~#${rangeEnd} 楼...` };
      this.render();
      try {
        await ensureLogisticsReadyBeforeScan();
        const stats = await this.ctrl.rescanTurnRange({
          startFloor: rangeStart,
          endFloor: rangeEnd,
          batchSize,
          includeHidden,
          onProgress: updateLiveBackfillDom,
        });
        const doneMsg = `区间 #${rangeStart}~#${rangeEnd} 补扫完成！新增/更新 ${stats.totalEpisodes} 条事件。`;
        this.backfillState = { ...this.backfillState, running: false, text: doneMsg };
        this.setStatus(doneMsg);
      } catch (err) {
        const errMsg = err?.message || String(err);
        this.backfillState = { ...this.backfillState, running: false, text: `区间补扫中止：${errMsg}` };
        this.setStatus(`区间补扫失败：${errMsg}`);
      }
      this.render();
    });

    container.querySelector('#ttm-reset-ledger')?.addEventListener('click', async () => {
      if (!this.confirmResetArmed) {
        this.confirmResetArmed = true;
        clearTimeout(this.confirmResetTimer);
        this.confirmResetTimer = setTimeout(() => {
          this.confirmResetArmed = false;
          this.refreshIfOpen();
        }, 4500);
        this.setStatus('⚠️ 请在 4 秒内再次点击红色按钮，确认清空当前存档的全部记忆与索引！');
        this.render();
        return;
      }
      clearTimeout(this.confirmResetTimer);
      this.confirmResetArmed = false;
      this.setStatus('正在清空当前存档记忆并恢复隐藏楼层...');
      try {
        const res = await this.ctrl.resetCurrentChatMemory();
        this.backfillState = { ...this.backfillState, running: false, text: '记忆已清空，可随时点击「▶️ 从上次进度继续补齐旧楼层」从 #1 楼重新扫描。' };
        this.setStatus(`已彻底清空当前存档全部记忆与检索节点（同时恢复了 ${res.restoredFloors} 层自动隐藏对话）！`);
      } catch (err) {
        this.setStatus(`清空记忆失败：${err.message}`);
      }
      this.render();
    });

    container.querySelector('#ttm-bf-stop')?.addEventListener('click', () => {
      this.ctrl.stopLegacyBackfill();
      this.backfillState = { ...this.backfillState, running: false, text: '已请求停止' };
      this.render();
    });

    container.querySelector('#ttm-preview-now')?.addEventListener('click', async () => {
      this.setStatus('正在试算当前楼层的联想召回结果...');
      try {
        await this.ctrl.previewRecallNow();
        this.setStatus('本轮召回试算完成');
      } catch (err) {
        this.setStatus(`试算失败：${err.message}`);
      }
      this.render();
    });

    container.querySelector('#ttm-inspect-db')?.addEventListener('click', async () => {
      const reqId = ++this.inspectReqId;
      const epoch = this.ctrl.chatEpoch;
      const sid = this.ctrl.stableId;
      this.setStatus('正在读取 TriviumDB 原生图谱节点与统计信息...');
      try {
        const snap = await this.ctrl.inspectDatabaseNow(25);
        if (this.inspectReqId !== reqId || this.ctrl.chatEpoch !== epoch || this.ctrl.stableId !== sid) return;
        this.dbInspection = snap;
        this.setStatus(`已加载 TriviumDB 底层快照（共 ${snap.stats?.nodeCount ?? 0} 个节点）`);
      } catch (err) {
        if (this.inspectReqId !== reqId || this.ctrl.chatEpoch !== epoch || this.ctrl.stableId !== sid) return;
        this.setStatus(`读取数据库状态失败：${err.message}`);
      }
      this.render();
    });
  }
}
