// 岁时记 · four-tab memory workbench. Shared glass surfaces and host isolation live in style.css.

import { resolveEffectiveSubApi } from '../ai/llm-client.js';
import { getEffectiveChapters, syncLocalChapters } from '../core/chapters.js';
import { isAdoptableHidden } from '../core/hide-manager.js';
import {
  applyFactUpdate,
  cleanName,
  dossierSources,
  effectiveParallelTags,
  getEffectiveHookStatus,
  getEffectiveAutoHide,
  getEffectiveInterval,
  getEffectiveKeepVisible,
  inventoryKey,
  normalizeIgnoreTags,
  normalizeMaxTokens,
  normalizeParallelBudget,
  perspectiveLabel,
  planRescan,
  registerAlias,
  resolveCanonicalName,
} from '../core/state.js';
import { buildGraphData, renderRelationGraphSvg } from './relation-graph.js';

const ICON_CLOSE = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 4l8 8M12 4l-8 8"/></svg>';
const ICON_SEARCH = '<svg class="ttm-svg-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="M10.5 10.5L14 14"/></svg>';
const ICON_ALERT = '<svg class="ttm-svg-icon" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 5v3.5M8 11h.01"/></svg>';

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

const AUTHORITY_CATEGORIES = { world: '世界', identity: '身份', plot: '主线', rule: '规则' };
const QUEST_STATUS = { active: '进行中', done: '已完成', failed: '已失败' };
const EPISODE_PAGE_SIZE = 50;
const STATE_GROUPS = {
  authority: ['权威常驻状态', { category: '类别', key: '键', value: '值' }],
  stats: ['核心属性', { key: '属性', value: '数值 / 状态' }],
  resources: ['资源', { key: '资源', value: '数值' }],
  companions: ['同行 / 重要 NPC', { name: '姓名', title: '头衔', realm: '境界', affinity: '好感 / 关系', status: '当前状态', gear: '关键装备（顿号分隔）', note: '备注' }],
  inventory: ['随身背包', { name: '物品名', qty: '数量', quality: '品质', owner: '归属者', note: '备注' }],
  quests: ['任务进度', { name: '任务名', status: '状态', stage: '阶段', progress: '进度', deadline: '期限', note: '备注' }],
};

function triggerLabel({ type, subject, key, value, target }) {
  if (type === 'state_enter') return `${subject || ''}${key} = ${value}`;
  if (type === 'item_gain') return `${subject || ''}获得${target}`;
  return type === 'entity_return' ? `${target}回归` : `抵达${target}`;
}

function isMetric(kind) {
  return kind === 'stats' || kind === 'resources';
}

function stateRows(ledger, kind) {
  if (kind === 'authority') return ledger.authority || [];
  const rpg = ledger.rpg;
  if (!isMetric(kind)) return rpg[kind] || [];
  const locked = new Set(rpg.lockedFields?.[kind]);
  return Object.entries(rpg[kind] || {}).map(([key, value]) => ({ key, value, locked: locked.has(key) }));
}

function stateField(row, key, kind) {
  if (key === 'name' && kind === 'quests') return row.title || row.name || '';
  if (key === 'note') return row.note === 0 ? 0 : row.note || row.desc || '';
  if (key === 'gear' && Array.isArray(row.gear)) return row.gear.join('、');
  return row[key] ?? (key === 'qty' ? 1 : '');
}

function stateEditor(kind, row) {
  const fields = Object.entries(STATE_GROUPS[kind][1]).map(([key, label]) => {
    const value = stateField(row, key, kind);
    const options = key === 'category' ? AUTHORITY_CATEGORIES : kind === 'quests' && key === 'status' ? QUEST_STATUS : null;
    const control = options
      ? `<select name="${key}">${Object.entries(options).map(([k, text]) => `<option value="${k}" ${value === k ? 'selected' : ''}>${text}</option>`).join('')}</select>`
      : ['name', 'key', 'owner', 'quality', 'qty'].includes(key)
        ? `<input type="text" name="${key}" value="${esc(value)}" ${key === 'qty' ? 'inputmode="decimal"' : ''}>`
        : `<textarea name="${key}" rows="2">${esc(value)}</textarea>`;
    return `<label class="ttm-field"><span>${label}</span>${control}</label>`;
  });
  return `<div class="ttm-state-fields">${fields.join('')}</div>
    <div class="ttm-state-actions"><button type="button" class="ttm-btn" data-action="cancel">取消</button>
    <button type="button" class="ttm-btn primary" data-action="save">保存</button></div>`;
}

function stateSummary(kind, row) {
  const tag = (value, tone = '', prefix = '') => value || value === 0
    ? `<span class="ttm-tag ${tone}">${prefix}${esc(value)}</span>` : '';
  if (isMetric(kind)) return `<span class="ttm-muted">${esc(row.key)}</span><strong class="ttm-metric">${esc(row.value)}</strong>`;
  if (kind === 'authority') return `<div class="ttm-chip-list">${tag(AUTHORITY_CATEGORIES[row.category] || '世界', 'ttm-tag-accent')}
    <strong>${esc(row.key)}</strong></div><div>${esc(row.value)}</div>`;
  let tags;
  if (kind === 'companions') {
    tags = tag(row.title) + tag(row.realm, 'ttm-tag-accent') + tag(row.affinity, 'ttm-rose', '好感 · ') + tag(row.status);
  } else if (kind === 'inventory') {
    tags = tag(row.quality, 'ttm-tag-accent') + tag(row.owner, '', '归属 · ');
  } else {
    const tone = row.status === 'failed' ? 'ttm-rose' : row.status === 'done' ? 'ttm-mint' : 'ttm-tag-accent';
    tags = tag(QUEST_STATUS[row.status] || '进行中', tone) + tag(row.stage) + tag(row.progress) + tag(row.deadline, 'ttm-deadline', '期限 · ');
  }
  const gear = stateField(row, 'gear', kind);
  const note = stateField(row, 'note', kind);
  return `<strong>${esc(stateField(row, 'name', kind))}${kind === 'inventory' ? ` × ${esc(row.qty ?? 1)}` : ''}</strong>
    ${tags ? `<div class="ttm-chip-list">${tags}</div>` : ''}
    ${gear || gear === 0 ? `<div>装备 · ${esc(gear)}</div>` : ''}${note || note === 0 ? `<div class="ttm-state-note">${esc(note)}</div>` : ''}`;
}

function stateGroup(kind, rows) {
  const title = STATE_GROUPS[kind][0];
  return `<div id="ttm-state-${kind}" class="ttm-state-group">
    <div class="ttm-state-head"><h3>${title} <small>${rows.length}</small></h3>
      <button type="button" class="ttm-btn ttm-btn-sm" data-action="add">＋ 新增</button></div>
    <div class="ttm-state-editor" hidden></div>
    <div class="ttm-state-grid ${isMetric(kind) ? 'ttm-metrics' : ''}">${rows.map((row, i) => {
      const hint = row.locked ? '已锁定，防止 AI 改写' : '可自动更新';
      return `<article class="ttm-state-card" data-index="${i}">
        <div class="ttm-state-info">${stateSummary(kind, row)}</div>
        <div class="ttm-state-actions">
          <button type="button" class="ttm-btn ttm-btn-sm ttm-lock" data-action="lock" aria-pressed="${Boolean(row.locked)}" title="${hint}" aria-label="${hint}，点击${row.locked ? '解锁' : '锁定'}">${row.locked ? '🔒' : '🔓'}${kind === 'authority' ? hint : ''}</button>
          <button type="button" class="ttm-btn ttm-btn-sm ttm-btn-ghost" data-action="edit">编辑</button>
          <button type="button" class="ttm-btn ttm-btn-sm ttm-btn-ghost ttm-btn-danger" data-action="delete">删除</button>
        </div><div class="ttm-state-editor" hidden></div>
      </article>`;
    }).join('')}</div>
  </div>`;
}

function checkedName(raw) {
  const name = cleanName(raw);
  if (!name || ['__proto__', 'constructor', 'prototype'].includes(name)) throw new Error('请填写有效名称');
  return name;
}

function metricValue(raw) {
  if (/^[+-]?(?:nan|infinity)$/i.test(raw)) throw new Error('数值无效');
  const num = Number(raw);
  return raw !== '' && Number.isFinite(num) && String(num) === raw ? num : raw;
}

function itemQuantity(raw) {
  const qty = Number(raw);
  if (!(qty > 0 && qty <= Number.MAX_SAFE_INTEGER)) throw new Error('数量无效');
  return qty;
}

// Quote only cells that would not round-trip through a single trimmed text column.
function quickCell(value) {
  const text = String(value ?? '');
  return /["\\\r\n:：|]/.test(text) || text.trim() !== text ? JSON.stringify(text) : text;
}

function quickRows(text, columns) {
  const separator = columns === 2 ? /[:：]/ : /\|/;
  return text.split('\n').filter(line => line.trim()).map(line => {
    const cells = [];
    let rest = line.trim();
    for (;;) {
      if (rest.startsWith('"')) {
        const quoted = rest.match(/^"(?:\\.|[^"\\])*"/);
        if (!quoted) throw new Error('引号未闭合');
        cells.push(JSON.parse(quoted[0]));
        rest = rest.slice(quoted[0].length).trimStart();
      } else {
        const end = rest.search(separator);
        cells.push((end < 0 ? rest : rest.slice(0, end)).trim());
        rest = end < 0 ? '' : rest.slice(end);
      }
      if (!rest) break;
      if (!separator.test(rest[0]) || cells.length >= columns) throw new Error('分隔符异常，请用双引号包住含分隔符的字段');
      rest = rest.slice(1).trimStart();
    }
    if (cells.length !== columns) throw new Error(`每行应有 ${columns} 列`);
    return cells;
  });
}

function quickMetrics(fields) {
  return Object.entries(fields || {}).map(([k, v]) => `${quickCell(k)}: ${quickCell(v)}`).join('\n');
}

function clearEditedSources(next, prev) {
  if (!next.sources) return;
  for (const key of Object.keys(next.sources)) if (next[key] !== prev[key]) delete next.sources[key];
}

// Resolve the displayed identity again inside the write lock: archive publication can reorder rows.
function editRpgCard(ledger, kind, row, action, patch, turn) {
  const { rpg } = ledger;
  rpg.initialized = true;
  if (isMetric(kind)) {
    const key = row?.key || checkedName(patch.key);
    const fields = rpg[kind];
    if (Object.hasOwn(fields, key) !== Boolean(row)) throw new Error('键已存在或已移除');
    const locks = new Set(rpg.lockedFields[kind]);
    const locked = locks.delete(key);
    if (action === 'lock') {
      if (!locked) locks.add(key);
    } else {
      const previous = fields[key];
      const source = rpg.sources[kind][key];
      if (action === 'delete' || patch.key !== undefined) {
        delete fields[key];
        delete rpg.sources[kind][key];
      }
      if (action === 'save') {
        const next = checkedName(patch.key ?? key);
        if (next !== key && Object.hasOwn(fields, next)) throw new Error('键已存在');
        if (locked) locks.add(next);
        if (locked && next !== key) {
          for (const { snapshot } of [...ledger.undoLog, ...ledger.sparseCheckpoints]) {
            const past = snapshot.rpg;
            if (!Object.hasOwn(past[kind], key)) continue;
            if (Object.hasOwn(past[kind], next)) throw new Error('历史快照已有同名键');
            past[kind][next] = past[kind][key];
            delete past[kind][key];
            const sources = past.sources[kind];
            if (sources[key]) sources[next] = sources[key];
            else delete sources[next];
            delete sources[key];
            past.lockedFields[kind] = past.lockedFields[kind].map(k => k === key ? next : k);
          }
        }
        fields[next] = patch.value === undefined ? previous : metricValue(patch.value);
        if (patch.value === undefined && source) rpg.sources[kind][next] = source;
        else delete rpg.sources[kind][next];
      }
    }
    rpg.lockedFields[kind] = [...locks];
    return;
  }
  const rows = rpg[kind];
  const identity = kind === 'inventory' ? inventoryKey : item => stateField(item, 'name', kind);
  const key = row && identity(row);
  const index = row ? rows.findIndex(item => identity(item) === key) : -1;
  const prev = rows[index];
  if (row && !prev) throw new Error('记录已移除，请刷新后重试');
  if (action === 'delete') { rows.splice(index, 1); return; }
  if (action === 'lock') { prev.locked = !prev.locked; return; }
  if (!prev && kind === 'companions' && rows.length >= 12) throw new Error('同行人数已达 12 人上限');
  const next = { ...prev, ...patch, lastChangedTurn: turn };
  if (kind === 'inventory') next.sources ??= {};
  next.name = checkedName(patch.name ?? stateField(prev, 'name', kind));
  if (kind === 'quests') next.title = next.name;
  if (kind === 'inventory') {
    if (patch.qty !== undefined) next.qty = itemQuantity(patch.qty);
    for (const k of ['owner', 'quality']) if (next[k]) next[k] = checkedName(next[k]);
  }
  if (patch.affinity === '') delete next.affinity;
  else if (patch.affinity !== undefined) next.affinity = metricValue(patch.affinity);
  if (patch.gear !== undefined) next.gear = patch.gear.split(/[,，、]/).map(s => s.trim()).filter(Boolean).map(checkedName);
  if (patch.note !== undefined && prev?.desc && (!prev.note || !patch.note)) {
    next.desc = patch.note;
    delete next.note;
  }
  const nextKey = identity(next);
  if (rows.some(item => item !== prev && identity(item) === nextKey)) throw new Error('同名记录已存在');
  if (prev?.locked && nextKey !== key) {
    for (const { snapshot } of [...ledger.undoLog, ...ledger.sparseCheckpoints]) {
      const past = snapshot.rpg[kind];
      const i = past.findIndex(item => identity(item) === key);
      if (i < 0) continue;
      if (past.some(item => identity(item) === nextKey)) throw new Error('历史快照已有同名记录');
      const renamed = { ...past[i], name: next.name };
      if (kind === 'quests') renamed.title = next.name;
      if (kind === 'inventory') {
        for (const k of ['owner', 'quality']) {
          if (next[k]) renamed[k] = next[k];
          else delete renamed[k];
        }
      }
      clearEditedSources(renamed, past[i]);
      past[i] = renamed;
    }
  }
  clearEditedSources(next, prev);
  if (prev) rows[index] = next;
  else rows.push(next);
}

// Release only the submitted form, never changes typed while its save was pending.
function captureDraft(root) {
  const fields = Array.from(root?.querySelectorAll?.('input, textarea, select, [data-ttm-draft]') || []);
  const values = fields.map(field => [field.value, field.checked, field.childElementCount]);
  return () => {
    if (fields.some((field, i) => !field.isConnected || field.value !== values[i][0]
      || field.checked !== values[i][1] || field.childElementCount !== values[i][2])) return false;
    for (const field of fields) field.removeAttribute('data-ttm-draft');
    return true;
  };
}

function triggerBlobDownload(filename, jsonText) {
  if (typeof Blob === 'undefined' || typeof URL === 'undefined' || typeof document === 'undefined') return;
  const content = typeof jsonText === 'string' ? jsonText : JSON.stringify(jsonText ?? {}, null, 2);
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename || 'tt-memory-export.json';
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export class MemoryWorkbenchUI {
  constructor(controller) {
    this.ctrl = controller;
    this.activeTab = 'scene';
    this.selectedGraphItem = null; // { type: 'node'|'edge', ... }
    this.episodeQuery = '';
    this.episodeFilter = 'all'; // 'all' | 'pinned' | 'hooks'
    this.editingEpisodeId = null;
    this.newEpisodeDraft = null;
    this.resetChatStatus();
    this.confirmResetTarget = null;
    this.confirmResetTimer = null;
    this.fetchedModels = { chat: [], embedding: [], rerank: [] };
    this.dbInspection = null;
    this.inspectReqId = 0;
    this.overlay = null;
    this.settingsDraft = null;
    this.pendingBackgroundRefresh = false;
    this.apiActionBusy = false;
    this.openDisclosures = { emb: null, rerank: null, parallel: false, preview: null, db: null, relMaint: false };
    this.lastRenderedTab = null;
    this.invokerEl = null;
    this.isDraggingGraph = false;
    this.relationGraphHandle = null;
    this.isFullscreen = false;
    this.relEditDrawerOpen = false;
    this.dossierEditing = false;
    this.viewportSyncHandler = null;
    this.modalKeyHandler = null;
  }

  resetChatStatus() {
    this.episodeLimit = EPISODE_PAGE_SIZE;
    this.backfillState = { running: false, text: '', batchSize: 8, includeHidden: false, rangeStart: 1, rangeEnd: '' };
    this.statusMessage = '';
    this.adoptionTask = null;
  }

  get adoptionBusy() {
    return this.adoptionTask !== null;
  }

  clearResetConfirm() {
    clearTimeout(this.confirmResetTimer);
    this.confirmResetTimer = null;
    this.confirmResetTarget = null;
  }

  isCurrentChatContext(epoch, ledger) {
    return this.ctrl?.chatEpoch === epoch && this.ctrl?.ledger === ledger;
  }

  syncHeaderCounts() {
    if (!this.overlay) return;
    const ledger = this.ctrl?.ledger;
    const hasChat = Boolean(ledger && this.ctrl?.chatHandle);
    const epCount = ledger?.episodes?.length || 0;
    const currentTurn = this.ctrl?.getCurrentTurnIndex?.() ?? -1;
    const lastFloor = ledger && ledger.lastExtractedTurn >= 0 ? `#${ledger.lastExtractedTurn + 1}` : '未归档';
    const sub = this.overlay.querySelector('.ttm-subtitle');
    if (sub) {
      sub.textContent = hasChat ? `已归档 ${lastFloor} / 共 ${Math.max(0, currentTurn + 1)} 楼 · ${epCount} 条事件` : '当前未打开聊天存档';
    }
    const badge = this.overlay.querySelector('.ttm-tab[data-tab="episodes"] .ttm-tab-count');
    if (badge) badge.textContent = String(epCount);
  }

  updateHealthIndicator() {
    if (typeof document === 'undefined') return;
    const hasError = this.ctrl?.syncHealth?.state === 'error';
    const menuEl = document.getElementById('ttm-ext-menu-item');
    const btnEl = document.getElementById('ttm-open-workbench-btn');
    if (menuEl) menuEl.classList.toggle('has-error', hasError);
    if (btnEl) btnEl.classList.toggle('has-error', hasError);
    this.updateInputStatusBar();
  }

  ensureInputStatusBar() {
    if (typeof document === 'undefined') return null;
    const sendForm = document.getElementById('send_form');
    const formSheld = document.getElementById('form_sheld');
    if (!sendForm && !formSheld) return null;

    let bar = document.getElementById('ttm-input-status-bar');
    if (!bar) {
      bar = document.createElement('button');
      bar.id = 'ttm-input-status-bar';
      bar.type = 'button';
      bar.className = 'ttm-input-bar';
      bar.style.display = 'none';
      bar.innerHTML = '<span class="ttm-input-bar-dot" aria-hidden="true"></span><span class="ttm-input-bar-brand">岁时记</span><span class="ttm-input-bar-text"></span><span class="ttm-input-bar-meta"></span>';
      bar.addEventListener('click', () => {
        const state = this.ctrl?.getLiveStatusBarState?.();
        if (state?.openPreview) this.openDisclosures.preview = true;
        this.open(state?.actionTab || 'tools');
      });
    }

    // Mount once before #send_form without fighting sibling extensions on every update
    if (sendForm && sendForm.parentElement) {
      if (!bar.isConnected || bar.parentElement !== sendForm.parentElement) {
        sendForm.parentElement.insertBefore(bar, sendForm);
      }
    } else if (formSheld && (!bar.isConnected || bar.parentElement !== formSheld)) {
      formSheld.insertBefore(bar, formSheld.firstChild);
    }
    return bar;
  }

  updateInputStatusBar() {
    if (typeof document === 'undefined') return;
    const state = this.ctrl?.getLiveStatusBarState?.();
    const bar = this.ensureInputStatusBar();
    if (!bar) return;
    if (!state || !state.visible) {
      bar.style.display = 'none';
      return;
    }
    bar.style.display = 'flex';
    bar.dataset.tone = state.tone || 'idle';
    const textEl = bar.querySelector('.ttm-input-bar-text');
    const metaEl = bar.querySelector('.ttm-input-bar-meta');
    if (textEl) textEl.textContent = state.text || '';
    if (metaEl) metaEl.textContent = state.meta || '';
    bar.title = `${state.text || ''}${state.meta ? `（${state.meta}）` : ''}`;
  }

  updateVectorProgressDom() {
    this.updateInputStatusBar();
    if (!this.overlay || this.overlay.style.display === 'none') return;
    const vs = this.ctrl?.vectorSyncState;
    if (!vs) return;
    const fill = this.overlay.querySelector('#ttm-vec-prog-fill');
    const safePct = Number.isFinite(Number(vs.pct)) ? Math.max(0, Math.min(100, Number(vs.pct))) : 0;
    if (fill) fill.style.width = `${safePct}%`;
    for (const selector of ['#ttm-vec-prog-text', '#ttm-vec-integrity', '#ttm-vec-summary']) {
      const el = this.overlay.querySelector(selector);
      if (el) el.textContent = vs.text || '';
    }
  }

  mountMenuTriggers() {
    if (typeof document === 'undefined') return;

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
              <button type="button" class="menu_button" id="ttm-open-workbench-btn">打开记忆工作台</button>
              <button type="button" class="menu_button" id="ttm-quick-extract-btn">立即归档</button>
            </div>
          </div>
        `;
        container.appendChild(card);
        card.querySelector('#ttm-open-workbench-btn')?.addEventListener('click', () => this.open());
        card.querySelector('#ttm-quick-extract-btn')?.addEventListener('click', async () => {
          const { chatEpoch, ledger } = this.ctrl;
          try {
            await this.ctrl.manualExtractNow();
            if (this.isCurrentChatContext(chatEpoch, ledger)) this.refreshIfOpen();
          } catch (err) {
            if (!this.isCurrentChatContext(chatEpoch, ledger)) return;
            if (!this.overlay || this.overlay.style.display === 'none') this.open();
            this.setStatus(`归档失败：${err.message}`);
          }
        });
      }
    }

    this.updateHealthIndicator();
  }

  setStatus(msg) {
    this.statusMessage = String(msg || '');
    const bar = this.overlay?.querySelector('#ttm-status-banner');
    if (bar) {
      bar.textContent = this.statusMessage;
      bar.style.display = this.statusMessage ? 'block' : 'none';
      this.syncOverlayViewport();
    }
  }

  syncOverlayViewport() {
    if (!this.overlay || this.overlay.style.display === 'none' || typeof window === 'undefined') return;
    const vv = window.visualViewport;
    if (vv && Number(vv.height) > 0) {
      this.overlay.style.top = `${Math.max(0, Math.round(vv.offsetTop || 0))}px`;
      this.overlay.style.height = `${Math.round(vv.height)}px`;
    } else {
      this.overlay.style.top = '0px';
      this.overlay.style.height = '';
    }
    const modal = this.overlay.querySelector('.ttm-modal');
    if (!modal) return;
    const availH = modal.clientHeight || this.overlay.clientHeight || window.innerHeight || 720;
    const chromeH = Array.from(modal.children || [])
      .filter((el) => !el.classList?.contains('ttm-body'))
      .reduce((sum, el) => {
        const cs = typeof window.getComputedStyle === 'function' ? window.getComputedStyle(el) : null;
        const mt = cs ? (parseFloat(cs.marginTop) || 0) : 0;
        const mb = cs ? (parseFloat(cs.marginBottom) || 0) : 0;
        return sum + (el.offsetHeight || 0) + mt + mb;
      }, 0);
    // Switch to single-surface modal scrolling when chrome leaves too little room for body (e.g. iPhone landscape / short MacBook)
    modal.classList?.toggle?.('ttm-scroll-all', availH > 0 && (availH - chromeH) < 220);
  }

  open(tab) {
    if (tab) this.activeTab = tab;
    if (typeof document !== 'undefined' && (!this.overlay || this.overlay.style.display === 'none')) {
      this.invokerEl = document.activeElement;
    }
    if (!this.overlay) {
      this.overlay = document.createElement('div');
      this.overlay.id = 'ttm-workbench-overlay';
      this.overlay.className = 'ttm-overlay';
      let downOnBackdrop = false;
      this.overlay.addEventListener('pointerdown', (ev) => {
        downOnBackdrop = ev.target === this.overlay;
      });
      this.overlay.addEventListener('click', (ev) => {
        if (downOnBackdrop && ev.target === this.overlay) this.close();
        downOnBackdrop = false;
      });
      this.overlay.addEventListener('focusout', () => {
        setTimeout(() => {
          if (this.pendingBackgroundRefresh && !this.isUserEditingInput() && !this.isDraggingGraph) {
            this.refreshIfOpen();
          }
        }, 0);
      });
      document.body.appendChild(this.overlay);
    }
    this.overlay.style.display = 'flex';
    if (typeof window !== 'undefined' && !this.viewportSyncHandler) {
      this.viewportSyncHandler = () => this.syncOverlayViewport();
      window.visualViewport?.addEventListener?.('resize', this.viewportSyncHandler);
      window.visualViewport?.addEventListener?.('scroll', this.viewportSyncHandler);
      window.addEventListener?.('resize', this.viewportSyncHandler);
    }
    if (typeof document !== 'undefined' && !this.modalKeyHandler) {
      this.modalKeyHandler = (ev) => {
        if (!this.overlay || this.overlay.style.display === 'none') return;
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === 'Escape') {
          ev.preventDefault();
          ev.stopPropagation();
          this.close();
          return;
        }
        if (ev.key === 'Tab') {
          const focusables = Array.from(this.overlay.querySelectorAll?.(
            'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"])',
          ) || []).filter((el) => el.offsetParent !== null);
          if (focusables.length === 0) return;
          const first = focusables[0];
          const last = focusables[focusables.length - 1];
          if (ev.shiftKey && (document.activeElement === first || !this.overlay.contains(document.activeElement))) {
            ev.preventDefault();
            last.focus();
          } else if (!ev.shiftKey && (document.activeElement === last || !this.overlay.contains(document.activeElement))) {
            ev.preventDefault();
            first.focus();
          }
        }
      };
      document.addEventListener('keydown', this.modalKeyHandler, true);
    }
    this.render();
    (this.overlay.querySelector('.ttm-tab.active') || this.overlay.querySelector('#ttm-hdr-close'))?.focus?.({ preventScroll: true });
  }

  close() {
    this.clearResetConfirm();
    this.episodeLimit = EPISODE_PAGE_SIZE;
    this.isDraggingGraph = false;
    this.editingEpisodeId = null;
    this.newEpisodeDraft = null;
    this.episodeEditDraft = null;
    if (typeof window !== 'undefined' && this.viewportSyncHandler) {
      window.visualViewport?.removeEventListener?.('resize', this.viewportSyncHandler);
      window.visualViewport?.removeEventListener?.('scroll', this.viewportSyncHandler);
      window.removeEventListener?.('resize', this.viewportSyncHandler);
      this.viewportSyncHandler = null;
    }
    if (typeof document !== 'undefined' && this.modalKeyHandler) {
      document.removeEventListener('keydown', this.modalKeyHandler, true);
      this.modalKeyHandler = null;
    }
    if (this.overlay) this.overlay.style.display = 'none';
    const invoker = this.invokerEl;
    this.invokerEl = null;
    if (invoker && invoker.isConnected && typeof invoker.focus === 'function') {
      try { invoker.focus({ preventScroll: true }); } catch { /* ignore */ }
    }
  }

  isUserEditingInput() {
    if (typeof document === 'undefined' || !this.overlay || this.overlay.style.display === 'none') return false;
    const active = document.activeElement;
    return Boolean(active && this.overlay.contains?.(active) && /^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName || ''));
  }

  refreshIfOpen({ force = false } = {}) {
    this.updateHealthIndicator();
    if (!this.overlay || this.overlay.style.display === 'none') return;
    const editingState = this.overlay.querySelector?.('.ttm-state-editor:not([hidden]), #ttm-rpg-quick[open], #ttm-rel-edit-drawer:not([hidden]), .ttm-dos-edit-box, .ttm-tl-edit, [data-ttm-draft]');
    if (!force && (editingState || this.isUserEditingInput() || this.apiActionBusy || this.isDraggingGraph)) {
      this.pendingBackgroundRefresh = true;
      const health = this.ctrl?.syncHealth;
      if (!this.ctrl?.vectorSyncState?.running && health && (health.state === 'error' || health.state === 'retrying') && health.message) {
        this.setStatus(health.message);
      }
      return;
    }
    this.pendingBackgroundRefresh = false;
    this.render();
  }

  render() {
    this.updateHealthIndicator();
    if (!this.overlay) return;
    this.pendingBackgroundRefresh = false;

    const prevGraphBox = this.overlay.querySelector('#ttm-svg-graph-wrap');
    if (prevGraphBox?._ttmGraphResizeObserver) {
      try { prevGraphBox._ttmGraphResizeObserver.disconnect(); } catch { /* ignore */ }
      prevGraphBox._ttmGraphResizeObserver = null;
    }
    this.relationGraphHandle = null;

    const prevTabsScrollLeft = this.overlay.querySelector('.ttm-tabs')?.scrollLeft ?? 0;
    const sameTab = this.lastRenderedTab === this.activeTab;
    const prevBodyScrollTop = sameTab ? (this.overlay.querySelector('#ttm-tab-body')?.scrollTop ?? 0) : 0;
    const prevModalScrollTop = sameTab ? (this.overlay.querySelector('.ttm-modal')?.scrollTop ?? 0) : 0;
    const activeEl = typeof document !== 'undefined' && this.overlay.contains?.(document.activeElement)
      ? document.activeElement
      : null;
    const prevFocusId = activeEl?.id || '';
    const prevGraphKey = activeEl?.getAttribute?.('data-graph-key') || '';
    this.lastRenderedTab = this.activeTab;

    const ledger = this.ctrl.ledger;
    const settings = this.ctrl.settings;
    const currentTurn = this.ctrl.getCurrentTurnIndex();
    const hasChat = Boolean(ledger && this.ctrl.chatHandle);
    const mode = ledger?.mode || settings.defaultMode;
    const epCount = ledger?.episodes?.length || 0;
    const lastFloor = ledger && ledger.lastExtractedTurn >= 0 ? `#${ledger.lastExtractedTurn + 1}` : '未归档';
    const health = this.ctrl.syncHealth;
    const showHealth = Boolean(health && (health.state === 'error' || health.state === 'retrying'));

    this.overlay.innerHTML = `
      <div class="ttm-modal ${this.isFullscreen ? 'is-fullscreen' : ''}" role="dialog" aria-modal="true" aria-label="岁时记记忆工作台">
        <header class="ttm-header">
          <div class="ttm-title-wrap">
            <span class="ttm-logo">岁时记</span>
            <span class="ttm-subtitle">${hasChat ? `已归档 ${lastFloor} / 共 ${Math.max(0, currentTurn + 1)} 楼 · ${epCount} 条事件` : '当前未打开聊天存档'}</span>
          </div>
          <div class="ttm-header-actions">
            ${hasChat ? `
              <div class="ttm-mode-switch" title="切换模式仅改变注入与抽取侧重，不删除已有状态或行囊数据">
                <button type="button" class="ttm-mode-btn ${mode === 'story' ? 'active' : ''}" data-mode="story">沉浸剧情</button>
                <button type="button" class="ttm-mode-btn ${mode === 'rpg' ? 'active' : ''}" data-mode="rpg">RPG 养成</button>
              </div>
              <button type="button" class="ttm-tbtn" id="ttm-hdr-extract">立即归档</button>
            ` : ''}
            <button type="button" class="ttm-tbtn" id="ttm-hdr-fullscreen" aria-pressed="${this.isFullscreen ? 'true' : 'false'}">${this.isFullscreen ? '退出全屏' : '全屏'}</button>
            <button type="button" class="ttm-icon-close" id="ttm-hdr-close" aria-label="关闭">${ICON_CLOSE}</button>
          </div>
        <nav class="ttm-tabs" aria-label="工作台分区">
          <button type="button" class="ttm-tab ${this.activeTab === 'scene' ? 'active' : ''}" data-tab="scene" ${this.activeTab === 'scene' ? 'aria-current="page"' : ''}>现场状态</button>
          <button type="button" class="ttm-tab ${this.activeTab === 'relations' ? 'active' : ''}" data-tab="relations" ${this.activeTab === 'relations' ? 'aria-current="page"' : ''}>人物关系</button>
          <button type="button" class="ttm-tab ${this.activeTab === 'episodes' ? 'active' : ''}" data-tab="episodes" ${this.activeTab === 'episodes' ? 'aria-current="page"' : ''}>记忆纪事${hasChat ? `<span class="ttm-tab-count">${epCount}</span>` : ''}</button>
          <button type="button" class="ttm-tab ${this.activeTab === 'tools' ? 'active' : ''}" data-tab="tools" ${this.activeTab === 'tools' ? 'aria-current="page"' : ''}>接口与维护</button>
        </nav>
        </header>

        ${showHealth ? `
          <div id="ttm-health-banner" class="ttm-health-banner" data-state="${esc(health.state)}">
            <div class="ttm-health-text">
              ${ICON_ALERT}
              <span>${esc(health.message || (health.state === 'retrying' ? '后台归档正在重试...' : '后台自动归档出现异常'))}</span>
            </div>
            ${health.state === 'error' && (health.scope !== 'extract' || health.failedRange) ? '<button type="button" class="ttm-btn ttm-btn-sm ttm-btn-danger" id="ttm-health-retry">重试归档</button>' : ''}
          </div>
        ` : ''}

        <div id="ttm-status-banner" role="status" class="ttm-status-banner" style="display:${this.statusMessage ? 'block' : 'none'}">${esc(this.statusMessage)}</div>


        <main class="ttm-body" id="ttm-tab-body"></main>
      </div>
    `;

    this.overlay.querySelector('#ttm-hdr-close')?.addEventListener('click', () => this.close());

    this.overlay.querySelector('#ttm-hdr-fullscreen')?.addEventListener('click', () => {
      this.toggleFullscreen();
    });

    this.overlay.querySelector('#ttm-hdr-extract')?.addEventListener('click', async () => {
      this.setStatus('正在调用后勤模型提炼最新对话...');
      try {
        const res = await this.ctrl.manualExtractNow();
        if (this.ctrl.chatEpoch !== renderedEpoch) return;
        this.setStatus(res?.message || '归档完成');
      } catch (err) {
        if (this.ctrl.chatEpoch !== renderedEpoch) return;
        this.setStatus(`归档失败：${err.message}`);
      }
      this.refreshIfOpen();
    });

    this.overlay.querySelector('#ttm-health-retry')?.addEventListener('click', async () => {
      if (health !== this.ctrl.syncHealth) return;
      if ((health.failedRange?.includeHidden || health.scope === 'embedding') && !this.checkVectorDraft()) return;
      this.setStatus('正在重试失败的归档任务...');
      try {
        const res = await this.ctrl.retryFailedExtraction?.();
        if (this.ctrl.chatEpoch !== renderedEpoch) return;
        this.setStatus(res?.message || '重试归档完成');
      } catch (err) {
        if (this.ctrl.chatEpoch !== renderedEpoch) return;
        this.setStatus(`重试归档失败：${err.message}`);
      }
      this.refreshIfOpen();
    });

    const renderedEpoch = this.ctrl.chatEpoch;
    this.overlay.querySelectorAll?.('.ttm-mode-btn')?.forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!ledger || !this.isCurrentChatContext(renderedEpoch, ledger)) return;
        try {
          const mode = btn.dataset.mode === 'rpg' ? 'rpg' : 'story';
          await this.ctrl.mutateAndPersistLedger(cand => {
            cand.mode = mode;
            cand.modeManuallySet = true;
          });
          if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
          this.setStatus(ledger.mode === 'rpg' ? '已切换至 RPG 养成模式（属性与行囊面板已激活）' : '已切换至沉浸剧情模式（RPG 面板暂停注入，数据完整保留）');
          this.refreshIfOpen();
        } catch (err) {
          if (this.isCurrentChatContext(renderedEpoch, ledger)) this.setStatus(`切换模式失败：${err.message}`);
        }
      });
    });

    this.overlay.querySelectorAll?.('.ttm-tab')?.forEach((btn) => {
      btn.addEventListener('click', () => {
        this.activeTab = btn.dataset.tab;
        this.render();
        this.overlay?.querySelector('.ttm-tab.active')?.focus?.({ preventScroll: true });
      });
    });

    this.collectDraftSettings = null;
    const body = this.overlay.querySelector('#ttm-tab-body');
    // A blurred form is still a draft. Inline editors have their own save/cancel lifecycle.
    const markDraft = ({ target }) => {
      if (!target.closest('.ttm-state-editor, #ttm-rel-edit-drawer, .ttm-dos-edit-box, .ttm-tl-edit, #ttm-ep-search')) {
        target.setAttribute('data-ttm-draft', '');
      }
    };
    body.addEventListener?.('input', markDraft);
    body.addEventListener?.('change', markDraft);
    if (!hasChat && this.activeTab !== 'tools') {
      body.innerHTML = '<div class="ttm-empty-hint">请先打开一个角色聊天存档，或前往「接口与维护」配置后勤模型接口。</div>';
    } else if (this.activeTab === 'scene') {
      this.renderSceneTab(body);
    } else if (this.activeTab === 'relations') {
      this.renderRelationsTab(body);
    } else if (this.activeTab === 'episodes') {
      this.renderEpisodesTab(body);
    } else {
      this.renderToolsTab(body);
    }

    // Restore tab horizontal scroll & body scroll position; keep active tab visible within strip without scrolling host page
    const tabsEl = this.overlay.querySelector('.ttm-tabs');
    if (tabsEl) {
      tabsEl.scrollLeft = prevTabsScrollLeft;
      const activeTabEl = tabsEl.querySelector('.ttm-tab.active');
      if (activeTabEl && tabsEl.clientWidth > 0) {
        const left = activeTabEl.offsetLeft;
        const right = left + activeTabEl.offsetWidth;
        if (left < tabsEl.scrollLeft) tabsEl.scrollLeft = Math.max(0, left - 12);
        else if (right > tabsEl.scrollLeft + tabsEl.clientWidth) tabsEl.scrollLeft = right - tabsEl.clientWidth + 12;
      }
    }
    this.syncOverlayViewport();
    if (body && sameTab && prevBodyScrollTop > 0) {
      body.scrollTop = prevBodyScrollTop;
    }
    if (sameTab && prevModalScrollTop > 0) {
      const modalEl = this.overlay.querySelector('.ttm-modal');
      if (modalEl) modalEl.scrollTop = prevModalScrollTop;
    }
    if (prevFocusId) {
      this.overlay.querySelector(`#${prevFocusId}`)?.focus?.({ preventScroll: true });
    } else if (prevGraphKey) {
      const targetGraphEl = Array.from(this.overlay.querySelectorAll?.('[data-graph-key]') || [])
        .find((el) => el.getAttribute?.('data-graph-key') === prevGraphKey);
      targetGraphEl?.focus?.({ preventScroll: true });
    }
  }

  bindStateGroup(group, kind, rows, epoch, ledger) {
    const keys = Object.keys(STATE_GROUPS[kind][1]);
    let initial;
    group.addEventListener('click', async ev => {
      const btn = ev.target.closest('button[data-action]');
      if (!btn || !this.isCurrentChatContext(epoch, ledger)) return;
      const action = btn.dataset.action;
      const card = btn.closest('.ttm-state-card');
      const row = card && rows[card.dataset.index];
      const editor = (card || group).querySelector('.ttm-state-editor');
      if (action === 'cancel') {
        editor.hidden = true;
        editor.innerHTML = '';
        if (this.pendingBackgroundRefresh) this.refreshIfOpen();
        return;
      }
      const open = this.overlay?.querySelector('.ttm-state-editor:not([hidden]), #ttm-rpg-quick[open]');
      if (open && (open !== editor || action !== 'save')) {
        this.setStatus('请先保存或关闭当前编辑');
        open.scrollIntoView({ block: 'nearest' });
        return;
      }
      if (action === 'add' || action === 'edit') {
        editor.innerHTML = stateEditor(kind, row || {});
        editor.hidden = false;
        initial = keys.map(key => editor.querySelector(`[name="${key}"]`).value);
        editor.querySelector('input')?.focus?.();
        return;
      }
      if (action === 'delete' && !window.confirm(`删除「${row.key || stateField(row, 'name', kind)}」？`)) return;
      const patch = {};
      const release = action === 'save' && captureDraft(editor);
      if (release) {
        keys.forEach((key, i) => {
          const value = editor.querySelector(`[name="${key}"]`).value;
          if (!row || value !== initial[i]) patch[key] = value.trim();
        });
      }
      btn.disabled = true;
      try {
        let result;
        if (kind === 'authority') {
          if (action === 'delete') result = await this.ctrl.removeAuthorityEntry(row.id);
          else {
            const entry = row ? { id: row.id } : { id: `authority:${crypto.getRandomValues(new Uint32Array(3)).join('-')}`, locked: true };
            result = await this.ctrl.upsertAuthorityEntry(action === 'lock' ? { ...entry, locked: !row.locked } : { ...entry, ...patch });
          }
        } else {
          const turn = Math.max(0, this.ctrl.getCurrentTurnIndex());
          result = await this.ctrl.mutateAndPersistLedger(cand => editRpgCard(cand, kind, row, action, patch, turn));
        }
        if (!this.isCurrentChatContext(epoch, ledger)) return;
        if (!result.changed) throw new Error('请检查键值、重复项或 20 条上限');
        this.setStatus(`${STATE_GROUPS[kind][0]}已更新`);
        if (release && release()) {
          editor.hidden = true;
          editor.innerHTML = '';
        }
        this.refreshIfOpen();
      } catch (err) {
        if (this.isCurrentChatContext(epoch, ledger)) this.setStatus(`更新失败：${err.message}`);
      } finally {
        btn.disabled = false;
      }
    });
  }

  renderSceneTab(container) {
    const ledger = this.ctrl.ledger;
    const settings = this.ctrl.settings;
    const interval = getEffectiveInterval(ledger, settings);
    const autoHide = getEffectiveAutoHide(ledger, settings);
    const keepVisible = getEffectiveKeepVisible(ledger, settings);
    const sc = ledger.scene || {};
    const rpg = ledger.rpg || {};
    const showVariants = rpg.inventory?.some(it => it.owner || it.quality);
    const kinds = ledger.mode === 'rpg' ? Object.keys(STATE_GROUPS) : ['authority'];
    const groups = kinds.map(kind => [kind, stateRows(ledger, kind)]);

    container.innerHTML = `
      ${ledger.storyClock ? `<span class="ttm-tag ttm-tag-accent">剧情时钟 · ${esc(ledger.storyClock.label)}</span>` : ''}
      <section class="ttm-section ttm-authority">${stateGroup(...groups[0])}
        <p class="ttm-section-desc">最多 20 条 · 新增默认锁定，解锁后允许 AI 随剧情更新。</p>
      </section>
      ${ledger.mode === 'rpg' ? `<section class="ttm-section ttm-dashboard">
        <div class="ttm-state-head"><h3>${esc(rpg.worldLabel || 'RPG 养成')}</h3><span class="ttm-muted">锁定后仅可手动修改</span></div>
        ${groups.slice(1).map(group => stateGroup(...group)).join('')}
      </section>` : ''}
      <section class="ttm-section">
        <div class="ttm-section-head">
          <div>
            <h3>归档节奏与楼层瘦身</h3>
            <p class="ttm-section-desc">控制当前聊天存档的后台提取频率与旧楼层自动折叠策略。</p>
          </div>
          <div class="ttm-state-actions">
            <button type="button" class="ttm-btn ttm-btn-ghost" id="ttm-unhide-all">恢复全部隐藏楼层</button>
            <button type="button" class="ttm-btn ttm-btn-primary" id="ttm-save-cadence">应用设置</button>
          </div>
        </div>
        <div class="ttm-grid-2">
          <div class="ttm-setting-strip">
            <label class="ttm-field-inline">
              <input type="checkbox" class="ttm-switch" id="ttm-chat-auto-extract" ${ledger.autoExtract !== false ? 'checked' : ''}>
              <span>后台自动归档</span>
            </label>
            <label class="ttm-field-inline" style="gap:6px;">
              <span class="ttm-muted">间隔楼层</span>
              <input type="number" id="ttm-chat-interval" min="1" max="30" value="${interval}" style="width:68px;">
            </label>
          </div>
          <div class="ttm-setting-strip">
            <label class="ttm-field-inline">
              <input type="checkbox" class="ttm-switch" id="ttm-chat-autohide" ${autoHide ? 'checked' : ''}>
              <span>自动隐藏已归档旧楼层</span>
            </label>
            <label class="ttm-field-inline" style="gap:6px;">
              <span class="ttm-muted">保留可见楼层</span>
              <input type="number" id="ttm-chat-keep-visible" min="4" max="200" value="${keepVisible}" style="width:68px;">
            </label>
          </div>
        </div>
      </section>

      <section class="ttm-section">
        <div class="ttm-section-head">
          <div>
            <h3>即时现场与在场名册</h3>
            <p class="ttm-section-desc">锚定当前时空、氛围与在场人物衣着状态，避免连续性穿帮。</p>
          </div>
          <button type="button" class="ttm-btn ttm-btn-primary" id="ttm-save-scene">保存现场</button>
        </div>
        <div class="ttm-grid-2">
          <label class="ttm-field">
            <span>当前时间与地点</span>
            <input type="text" id="ttm-sc-timeplace" placeholder="如：永和三年秋 · 城南破庙夜雨" value="${esc(sc.timeAndPlace)}">
          </label>
          <label class="ttm-field">
            <span>现场氛围</span>
            <input type="text" id="ttm-sc-atmo" placeholder="如：篝火将熄、暗流涌动" value="${esc(sc.atmosphere)}">
          </label>
        </div>
        <label class="ttm-field" style="margin-top:10px;">
          <span>眼前悬念 / 正在进行的动作（每行一条）</span>
          <textarea id="ttm-sc-hooks" rows="3" placeholder="每行一条即时悬念">${esc((sc.immediateHooks || []).join('\n'))}</textarea>
        </label>

        <div class="ttm-subhead">
          <span>在场名册</span>
          <button type="button" class="ttm-btn ttm-btn-sm" id="ttm-add-roster">+ 添加在场人</button>
        </div>
        <div id="ttm-roster-list" class="ttm-rows">
          ${(sc.presentRoster || []).map((p, i) => `
            <div class="ttm-row-3" data-idx="${i}">
              <input type="text" class="ttm-r-name" placeholder="人名" value="${esc(p.name)}">
              <input type="text" class="ttm-r-attire" placeholder="当前衣着 / 外貌" value="${esc(p.attire)}">
              <div style="display:flex;gap:6px;">
                <input type="text" class="ttm-r-status" style="flex:1" placeholder="当前状态 / 伤势 / 动作" value="${esc(p.status)}">
                <button type="button" class="ttm-btn ttm-btn-sm ttm-btn-ghost ttm-btn-danger ttm-del-roster">移除</button>
              </div>
            </div>
          `).join('')}
        </div>
      </section>

      <details class="ttm-section ttm-disclosure" id="ttm-rpg-quick">
        <summary>RPG 快速编辑 · 批量文本</summary>
        <p class="ttm-section-desc">含分隔符或换行的字段用 JSON 双引号包住，换行写作 \\n。锁定项请在卡片中修改。</p>
        <div class="ttm-section-head">
          <div>
            ${ledger.mode !== 'rpg' ? '<p class="ttm-section-desc">当前处于沉浸剧情模式，此面板暂停向主模型注入，切换至 RPG 养成模式即生效。</p>' : ''}
          </div>
          <button type="button" class="ttm-btn ttm-btn-primary" id="ttm-save-rpg">保存面板</button>
        </div>
        <div class="ttm-grid-2">
          <label class="ttm-field">
            <span>面板世界观标题</span>
            <input type="text" id="ttm-rpg-label" placeholder="如：修仙道途 / 调查员状态" value="${esc(quickCell(rpg.worldLabel))}">
          </label>
          <label class="ttm-field">
            <span>属性 / 状态（每行 键: 值）</span>
            <textarea id="ttm-rpg-stats" rows="3">${esc(quickMetrics(rpg.stats))}</textarea>
          </label>
          <label class="ttm-field">
            <span>资源 / 数值（每行 键: 值）</span>
            <textarea id="ttm-rpg-res" rows="3">${esc(quickMetrics(rpg.resources))}</textarea>
          </label>
          <label class="ttm-field">
            <span>随身物品（每行 物品名 | 数量 | ${showVariants ? '持有人 | 品质 | ' : ''}说明）</span>
            <textarea id="ttm-rpg-inv" rows="3">${esc((rpg.inventory || []).map(it => [it.name, it.qty ?? 1, ...(showVariants ? [it.owner, it.quality] : []), stateField(it, 'note', 'inventory')].map(quickCell).join(' | ')).join('\n'))}</textarea>
          </label>
        </div>
        <label class="ttm-field" style="margin-top:10px;">
          <span>任务与目标（每行 任务名 | active/done/failed | 进展说明）</span>
          <textarea id="ttm-rpg-quests" rows="2">${esc((rpg.quests || []).map(q => [q.title || q.name, q.status || 'active', stateField(q, 'note', 'quests')].map(quickCell).join(' | ')).join('\n'))}</textarea>
        </label>
      </details>
    `;

    const renderedEpoch = this.ctrl.chatEpoch;
    for (const [kind, rows] of groups) this.bindStateGroup(container.querySelector(`#ttm-state-${kind}`), kind, rows, renderedEpoch, ledger);
    container.querySelector('#ttm-rpg-quick')?.addEventListener('toggle', ev => {
      if (!ev.target.open && this.pendingBackgroundRefresh) this.refreshIfOpen();
    });

    container.querySelector('#ttm-save-cadence')?.addEventListener('click', async ev => {
      if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
      try {
        const release = captureDraft(ev?.currentTarget.closest('.ttm-section'));
        const cadence = {
          autoExtract: container.querySelector('#ttm-chat-auto-extract').checked,
          extractInterval: Math.min(30, Math.max(1, Number(container.querySelector('#ttm-chat-interval').value) || 4)),
          autoHide: container.querySelector('#ttm-chat-autohide').checked,
          keepVisibleTurns: Math.min(200, Math.max(4, Number(container.querySelector('#ttm-chat-keep-visible').value) || 20)),
        };
        await this.ctrl.mutateAndPersistLedger(cand => Object.assign(cand, cadence));
        if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
        await this.ctrl.applyAutoHideNow();
        if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
        this.setStatus('已保存归档节奏并同步楼层隐藏范围');
        release();
        this.refreshIfOpen();
      } catch (err) {
        if (this.isCurrentChatContext(renderedEpoch, ledger)) this.setStatus(`保存归档设置失败：${err.message}`);
      }
    });

    container.querySelector('#ttm-unhide-all')?.addEventListener('click', async () => {
      if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
      try {
        await this.ctrl.mutateAndPersistLedger(cand => { cand.autoHide = false; });
        if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
        const restored = await this.ctrl.restoreHiddenFloorsNow();
        if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
        this.setStatus(`已恢复插件自动隐藏的 ${restored} 层对话（手动隐藏楼层未受影响）`);
        this.refreshIfOpen();
      } catch (err) {
        if (this.isCurrentChatContext(renderedEpoch, ledger)) this.setStatus(`恢复隐藏楼层失败：${err.message}`);
      }
    });

    const rosterList = container.querySelector('#ttm-roster-list');
    const removeRoster = row => {
      rosterList.setAttribute('data-ttm-draft', '');
      row?.remove();
    };
    container.querySelector('#ttm-add-roster')?.addEventListener('click', () => {
      const row = document.createElement('div');
      row.className = 'ttm-row-3';
      row.innerHTML = '<input type="text" class="ttm-r-name" placeholder="人名"><input type="text" class="ttm-r-attire" placeholder="当前衣着 / 外貌"><div style="display:flex;gap:6px;"><input type="text" class="ttm-r-status" style="flex:1" placeholder="当前状态 / 伤势 / 动作"><button type="button" class="ttm-btn ttm-btn-sm ttm-btn-ghost ttm-btn-danger">移除</button></div>';
      row.querySelector('button').addEventListener('click', () => removeRoster(row));
      rosterList.appendChild(row);
      rosterList.setAttribute('data-ttm-draft', '');
    });

    container.querySelectorAll?.('.ttm-del-roster')?.forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        const row = ev.currentTarget.closest('.ttm-row-3');
        removeRoster(row);
      });
    });

    container.querySelector('#ttm-save-scene')?.addEventListener('click', async ev => {
      if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
      try {
        const release = captureDraft(ev?.currentTarget.closest('.ttm-section'));
        const timeAndPlace = container.querySelector('#ttm-sc-timeplace').value.trim();
        const atmosphere = container.querySelector('#ttm-sc-atmo').value.trim();
        const immediateHooks = container.querySelector('#ttm-sc-hooks').value.split('\n').map(s => s.trim()).filter(Boolean);
        const roster = [];
        container.querySelectorAll?.('#ttm-roster-list .ttm-row-3')?.forEach((row) => {
          const name = resolveCanonicalName(ledger.aliases, row.querySelector('.ttm-r-name').value);
          if (!name) return;
          roster.push({
            name,
            attire: row.querySelector('.ttm-r-attire').value.trim(),
            status: row.querySelector('.ttm-r-status').value.trim(),
          });
        });
        await this.ctrl.mutateAndPersistLedger(cand => {
          const patch = { timeAndPlace, atmosphere, immediateHooks, presentRoster: roster };
          for (const [key, value] of Object.entries(patch)) {
            if (JSON.stringify(value) === JSON.stringify(sc[key])) continue;
            cand.scene[key] = value;
            (cand.scene.sources ||= {})[key] = 'manual';
          }
        });
        if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
        this.setStatus('即时现场与在场名册已保存');
        release();
        this.refreshIfOpen();
      } catch (err) {
        if (this.isCurrentChatContext(renderedEpoch, ledger)) this.setStatus(`保存即时现场失败：${err.message}`);
      }
    });

    container.querySelector('#ttm-save-rpg')?.addEventListener('click', async () => {
      if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
      const quick = container.querySelector('#ttm-rpg-quick');
      const release = captureDraft(quick);
      const changed = id => {
        const input = container.querySelector(id);
        return input.value !== input.defaultValue;
      };
      const parseKv = (txt) => {
        const out = {};
        for (const [key, rawV] of quickRows(txt, 2)) {
          const k = checkedName(key);
          if (Object.hasOwn(out, k)) throw new Error(`${k} 重复`);
          out[k] = metricValue(rawV);
        }
        return out;
      };
      const parseRows = (id, columns) => quickRows(container.querySelector(id).value, columns);
      try {
        const label = container.querySelector('#ttm-rpg-label').value.trim();
        const worldLabel = label.startsWith('"') ? JSON.parse(label) : label;
        const stats = changed('#ttm-rpg-stats') ? parseKv(container.querySelector('#ttm-rpg-stats').value) : null;
        const resources = changed('#ttm-rpg-res') ? parseKv(container.querySelector('#ttm-rpg-res').value) : null;
        const curTurn = Math.max(0, this.ctrl.getCurrentTurnIndex?.() ?? 0);
        const items = changed('#ttm-rpg-inv') ? parseRows('#ttm-rpg-inv', showVariants ? 5 : 3) : null;
        const goals = changed('#ttm-rpg-quests') ? parseRows('#ttm-rpg-quests', 3) : null;
        await this.ctrl.mutateAndPersistLedger(cand => {
          const target = cand.rpg;
          target.initialized = true;
          if (worldLabel !== rpg.worldLabel) {
            target.worldLabel = worldLabel;
            delete target.sources.worldLabel;
          }
          for (const [kind, values] of Object.entries({ stats, resources })) {
            if (!values) continue;
            const locks = new Set(target.lockedFields[kind]);
            for (const key of new Set([...Object.keys(rpg[kind]), ...Object.keys(values)])) {
              const exists = Object.hasOwn(values, key);
              if (exists && Object.hasOwn(rpg[kind], key) && String(values[key]) === String(rpg[kind][key])) continue;
              if (locks.has(key)) throw new Error(`${key} 已锁定，请用卡片编辑`);
              if (exists) target[kind][key] = values[key];
              else delete target[kind][key];
              delete target.sources[kind][key];
            }
          }
          // Keep rows added during archive I/O and untouched values that changed since render.
          for (const [kind, rows, keyOf] of [['inventory', items, inventoryKey], ['quests', goals, q => q.title || q.name]]) {
            if (!rows) continue;
            const original = new Map(rpg[kind].map(row => [keyOf(row), row]));
            const current = new Map(target[kind].map(row => [keyOf(row), row]));
            if (original.size !== rpg[kind].length || current.size !== target[kind].length) throw new Error('存在重复记录');
            const merged = [];
            const seen = new Set();
            for (const [rawName, value, ...rest] of rows) {
              const name = checkedName(rawName);
              const item = { name };
              if (kind === 'inventory' && showVariants) {
                for (const field of ['owner', 'quality']) {
                  const text = rest.shift();
                  if (text) item[field] = checkedName(text);
                }
              }
              const key = keyOf(item), old = original.get(key), live = current.get(key);
              if (seen.has(key)) throw new Error(`${name} 重复`);
              seen.add(key);
              const next = { ...live, ...item };
              if (kind === 'inventory') {
                if (!old || String(old.qty ?? 1) !== value) next.qty = itemQuantity(value);
              } else {
                if (!live) next.title = name;
                if (!Object.hasOwn(QUEST_STATUS, value)) throw new Error('任务状态无效');
                if (old?.status !== value) next.status = value;
              }
              const [note] = rest;
              if (!old || note !== String(stateField(old, 'note', kind))) next[live?.note ? 'note' : 'desc'] = note;
              if (old && !live) {
                if (next.qty !== undefined || next.status !== undefined || next.desc !== undefined) throw new Error(`${name} 已移除，请刷新后重试`);
                continue;
              }
              if (!live || Object.keys(next).some(k => next[k] !== live[k])) {
                if (live?.locked) throw new Error(`${name} 已锁定，请用卡片编辑`);
                clearEditedSources(next, live);
                if (kind === 'inventory') next.sources ??= {};
                next.lastChangedTurn = curTurn;
              }
              merged.push(next);
              current.delete(key);
            }
            for (const [key, row] of current) {
              if (!original.has(key)) merged.push(row);
              else if (row.locked) throw new Error(`${row.name} 已锁定，请用卡片编辑`);
            }
            target[kind] = merged;
          }
        });
        if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
        this.setStatus('RPG 状态面板已保存');
        if (release()) quick.open = false;
        this.refreshIfOpen();
      } catch (err) {
        if (this.isCurrentChatContext(renderedEpoch, ledger)) this.setStatus(`保存 RPG 状态失败：${err.message}`);
      }
    });
  }

  toggleFullscreen() {
    this.isFullscreen = !this.isFullscreen;
    const modal = this.overlay?.querySelector('.ttm-modal');
    modal?.classList?.toggle?.('is-fullscreen', this.isFullscreen);
    const hdrBtn = this.overlay?.querySelector('#ttm-hdr-fullscreen');
    if (hdrBtn) {
      hdrBtn.setAttribute('aria-pressed', this.isFullscreen ? 'true' : 'false');
      hdrBtn.textContent = this.isFullscreen ? '退出全屏' : '全屏';
    }
    const relBtn = this.overlay?.querySelector('#ttm-rel-fullscreen');
    if (relBtn) {
      relBtn.setAttribute('aria-pressed', this.isFullscreen ? 'true' : 'false');
      relBtn.textContent = this.isFullscreen ? '退出全屏' : '全屏查看';
    }
    this.syncOverlayViewport();
  }

  renderRelationsTab(container) {
    const ledger = this.ctrl.ledger;
    const currentTurn = this.ctrl.getCurrentTurnIndex();
    const protag = this.ctrl.getUserName();
    const graphData = buildGraphData(ledger, protag, currentTurn);
    const people = graphData.nodes.map((n) => n.id);

    // Default selection to protagonist or first character so the 2-column dossier view is immediately populated
    let activePerson = this.selectedGraphItem?.name || '';
    if (!activePerson || !people.includes(activePerson)) {
      activePerson = people[0] || '';
      this.selectedGraphItem = activePerson ? { type: 'node', key: `node:${activePerson}`, name: activePerson } : null;
    }

    container.innerHTML = `
      <div class="ttm-rel">
        <div class="ttm-rel-left">
          <div class="ttm-sec-h">
            <span>人物关系</span>
            <div class="ttm-rel-actions">
              <button type="button" class="ttm-tbtn" id="ttm-rel-fullscreen" aria-pressed="${this.isFullscreen ? 'true' : 'false'}">${this.isFullscreen ? '退出全屏' : '全屏查看'}</button>
              <button type="button" class="ttm-tbtn" id="ttm-rel-toggle-edit" aria-pressed="false">编辑关系</button>
            </div>
          </div>

          <div class="ttm-edit-drawer" id="ttm-rel-edit-drawer" hidden>
            <div class="ttm-field">
              <label for="ttm-nf-subj">主体人名</label>
              <input type="text" id="ttm-nf-subj" placeholder="如：华仔" value="${esc(activePerson)}">
            </div>
            <div class="ttm-field">
              <label for="ttm-nf-target">对象（个人设定可留空）</label>
              <input type="text" id="ttm-nf-target" placeholder="对方人名">
            </div>
            <div class="ttm-field">
              <label for="ttm-nf-trend">关系温度</label>
              <select id="ttm-nf-trend">
                <option value="">不指定</option>
                <option value="生死相托">生死相托</option>
                <option value="亲密">亲密</option>
                <option value="信赖">信赖</option>
                <option value="投缘">投缘</option>
                <option value="缓和">缓和</option>
                <option value="陌生">陌生</option>
                <option value="戒备">戒备</option>
                <option value="敌视">敌视</option>
                <option value="破裂">破裂</option>
              </select>
            </div>
            <div class="ttm-field">
              <label for="ttm-nf-pred">属性 / 谓词</label>
              <input type="text" id="ttm-nf-pred" placeholder="态度 / 身份">
            </div>
            <label class="ttm-field"><span>认知类型</span>
              <select id="ttm-nf-epistemic">
                <option value="fact">客观事实</option><option value="rumor">传闻</option>
                <option value="secret">秘辛</option><option value="belief">个人认知</option>
              </select>
            </label>
            <label class="ttm-field"><span>知情者 / 持此看法的人</span>
              <input type="text" id="ttm-nf-known-by" placeholder="多人用顿号或逗号分隔">
            </label>
            <div class="ttm-field" style="grid-column:1 / -1;">
              <label for="ttm-nf-obj">关系描述 / 事实内容</label>
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                <input type="text" id="ttm-nf-obj" style="flex:1 1 200px;" placeholder="如：表面仗义实则另有图谋">
                <button type="button" class="ttm-btn primary" id="ttm-nf-add">写入关系</button>
              </div>
            </div>
          </div>

          ${people.length > 0 ? `
            <div class="ttm-chips" id="ttm-rel-chips">
              ${people.map((name) => `
                <button type="button" class="ttm-chip" data-rel-person="${esc(name)}" aria-pressed="${name === activePerson ? 'true' : 'false'}">
                  <span class="ttm-chip-av" aria-hidden="true">${esc(name.slice(0, 1))}</span>
                  <span>${esc(name)}</span>
                </button>
              `).join('')}
            </div>
          ` : ''}

          ${people.length ? `<div class="ttm-graph-tools">
            <span class="ttm-graph-legend"><span>向外</span><span>向内</span> · 拖动节点，点按切换</span>
            <div class="ttm-state-actions">
              <button type="button" class="ttm-btn" id="ttm-graph-less" aria-label="缩小图谱">−</button>
              <button type="button" class="ttm-btn" id="ttm-graph-reset">复位</button>
              <button type="button" class="ttm-btn" id="ttm-graph-more" aria-label="放大图谱">＋</button>
            </div></div>` : ''}
          <div id="ttm-svg-graph-wrap"></div>
        </div>

        <aside class="ttm-rel-right" id="ttm-graph-inspector"></aside>
      </div>
    `;

    const inspectorBox = container.querySelector('#ttm-graph-inspector');
    const graphBox = container.querySelector('#ttm-svg-graph-wrap');
    const chipsWrap = container.querySelector('#ttm-rel-chips');
    const subjInput = container.querySelector('#ttm-nf-subj');
    let subjTouched = false;
    subjInput?.addEventListener('input', () => {
      subjTouched = Boolean(subjInput.value.trim());
    });

    const syncSelectedPerson = (personName, { relayoutGraph = false } = {}) => {
      if (!personName) return;
      this.selectedGraphItem = { type: 'node', key: `node:${personName}`, name: personName };
      this.dossierEditing = false;
      chipsWrap?.querySelectorAll?.('[data-rel-person]')?.forEach((btn) => {
        btn.setAttribute('aria-pressed', btn.dataset.relPerson === personName ? 'true' : 'false');
      });
      if (subjInput && !subjTouched) subjInput.value = personName;
      if (relayoutGraph) {
        this.relationGraphHandle?.setFocusPerson?.(personName, { relayout: true });
      }
      this.renderGraphInspector(inspectorBox, this.ctrl.getCurrentTurnIndex(), people, syncSelectedPerson);
    };

    this.relationGraphHandle = renderRelationGraphSvg(graphBox, graphData, {
      selectedPersonName: activePerson,
      selectedKey: this.selectedGraphItem?.key || '',
      onDragStateChange: (dragging) => {
        this.isDraggingGraph = Boolean(dragging);
        if (!dragging && this.pendingBackgroundRefresh && !this.isUserEditingInput()) {
          setTimeout(() => {
            if (!this.isDraggingGraph && this.pendingBackgroundRefresh && !this.isUserEditingInput()) {
              this.refreshIfOpen();
            }
          }, 0);
        }
      },
      onSelect: (sel) => {
        if (sel?.name) syncSelectedPerson(sel.name, { relayoutGraph: false });
      },
    });
    container.querySelector('#ttm-graph-less')?.addEventListener('click', () => this.relationGraphHandle?.zoom(-0.25));
    container.querySelector('#ttm-graph-more')?.addEventListener('click', () => this.relationGraphHandle?.zoom(0.25));
    container.querySelector('#ttm-graph-reset')?.addEventListener('click', () => this.relationGraphHandle?.reset());

    this.renderGraphInspector(inspectorBox, currentTurn, people, syncSelectedPerson);

    chipsWrap?.querySelectorAll?.('[data-rel-person]')?.forEach((btn) => {
      btn.addEventListener('click', () => {
        syncSelectedPerson(btn.dataset.relPerson, { relayoutGraph: true });
      });
    });

    container.querySelector('#ttm-rel-fullscreen')?.addEventListener('click', () => {
      this.toggleFullscreen();
    });

    const drawer = container.querySelector('#ttm-rel-edit-drawer');
    const toggle = container.querySelector('#ttm-rel-toggle-edit');
    const add = container.querySelector('#ttm-nf-add');
    this.relEditDrawerOpen = false;
    let editingId = null;
    const setDrawer = (open, fact = null) => {
      this.relEditDrawerOpen = open;
      drawer.hidden = !open;
      toggle.setAttribute('aria-pressed', String(open));
      toggle.textContent = open ? '取消编辑' : '编辑关系';
      editingId = fact?.id ?? null;
      add.textContent = fact ? '保存修改' : '写入关系';
      subjTouched = Boolean(fact);
      subjInput.value = fact?.subject || this.selectedGraphItem?.name || '';
      container.querySelector('#ttm-nf-target').value = fact?.target || '';
      container.querySelector('#ttm-nf-pred').value = fact?.predicate || '';
      container.querySelector('#ttm-nf-obj').value = fact?.object || '';
      container.querySelector('#ttm-nf-trend').value = fact?.trend || '';
      container.querySelector('#ttm-nf-epistemic').value = fact?.epistemic || 'fact';
      container.querySelector('#ttm-nf-known-by').value = fact?.knownBy?.join('、') || '';
      if (open) drawer.scrollIntoView?.({ block: 'nearest' });
      else if (this.pendingBackgroundRefresh) this.refreshIfOpen();
    };
    toggle.addEventListener('click', () => setDrawer(!this.relEditDrawerOpen));
    inspectorBox.addEventListener('click', ev => {
      const btn = ev.target.closest('[data-edit-fact]');
      if (!btn) return;
      const fact = ledger.facts.find(f => f.id === btn.dataset.editFact);
      if (fact) setDrawer(true, fact);
    });

    const renderedEpoch = this.ctrl.chatEpoch;
    add.addEventListener('click', async () => {
      if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
      const release = captureDraft(drawer);
      const subject = container.querySelector('#ttm-nf-subj').value.trim();
      const target = container.querySelector('#ttm-nf-target').value.trim() || null;
      const trend = container.querySelector('#ttm-nf-trend').value || null;
      const predicate = container.querySelector('#ttm-nf-pred').value.trim() || (target ? '态度' : '设定');
      const object = container.querySelector('#ttm-nf-obj').value.trim();
      const epistemic = container.querySelector('#ttm-nf-epistemic').value;
      const knownBy = container.querySelector('#ttm-nf-known-by').value.split(/[,，、]/).map(cleanName).filter(Boolean);
      const factId = editingId;
      if (!subject || !object) {
        this.setStatus('请至少填写「主体人名」和「关系描述 / 事实内容」');
        return;
      }
      try {
        const syncRes = await this.ctrl.mutateAndPersistLedger(cand => {
          const old = factId && cand.facts.find(f => f.id === factId && f.validUntilTurn === null);
          if (factId && !old) return false;
          const turn = Math.max(0, currentTurn);
          const count = cand.facts.length;
          const next = applyFactUpdate(cand, {
            subject, target, predicate, object, trend, epistemic, knownBy, pinned: old?.pinned,
          }, turn, { trustedUserEdit: true });
          if (!next) return false;
          // Changing scope must not silently replace an independent fact in the destination scope.
          if (old && old !== next && old.validUntilTurn === null) {
            if (next.evolvedFrom || cand.facts.length === count) throw new Error('目标视角已有同类事实，请直接编辑该条');
            old.validUntilTurn = turn;
            old.supersededBy = next.id;
            next.evolvedFrom = old.id;
          }
          syncLocalChapters(cand, this.ctrl.getChatArray());
          return true;
        }, { syncGraph: true });
        if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
        if (!syncRes.changed) {
          this.setStatus('写入事实未生效，请检查输入内容');
          return;
        }
        const canon = resolveCanonicalName(ledger.aliases, subject);
        this.selectedGraphItem = { type: 'node', key: `node:${canon}`, name: canon };
        if (editingId === factId && release()) {
          this.relEditDrawerOpen = false;
          drawer.hidden = true;
        }
        this.setStatus(syncRes?.synced === false
          ? '已写入事实到本地，但检索库同步未完成（可稍后重试）'
          : '已写入关系事实，旧状态已自动归入历史记录');
        this.refreshIfOpen();
      } catch (err) {
        if (this.isCurrentChatContext(renderedEpoch, ledger)) this.setStatus(`写入事实失败：${err.message}`);
      }
    });
  }

  renderBondRowHtml(f, labelName, { showPin = true, showTurns = false } = {}) {
    const desc = f.predicate && f.predicate !== '态度' && f.predicate !== '关系' && f.target
      ? `${f.object}（${f.predicate}）`
      : f.object;
    const turnBadge = showTurns
      ? `<span class="ttm-muted" style="margin-right:6px;font-variant-numeric:tabular-nums;">[${esc(f.validUntilTurn !== null ? `#${f.validFromTurn + 1}–#${f.validUntilTurn}` : `#${f.validFromTurn + 1}起`)}]</span>`
      : '';
    const perspective = perspectiveLabel(f).slice(1, -1).replace('·', ' · ');
    const badge = perspective ? `<span class="ttm-tag ttm-perspective" data-epistemic="${esc(f.epistemic || 'fact')}">${esc(perspective)}</span>` : '';
    return `
      <div class="ttm-bond">
        <span class="ttm-bond-who">${f.predicate === '心结' ? '<span class="ttm-tag ttm-rose">心结</span>' : esc(labelName)}：</span>
        <span class="ttm-bond-desc">${turnBadge}${badge}${esc(desc)}</span>
        <span class="ttm-bond-end">
          ${f.trend ? `<span class="ttm-trend" data-trend="${esc(f.trend)}">${esc(f.trend)}</span>` : ''}
          ${!showTurns ? `<button type="button" class="ttm-act" data-edit-fact="${esc(f.id)}" aria-label="编辑事实">编辑</button>` : ''}
          ${showPin ? `<button type="button" class="ttm-act ${f.pinned ? 'is-pinned' : ''}" data-pin-fact="${esc(f.id)}" title="${f.pinned ? '取消钉住' : '钉住此事实'}" aria-label="${f.pinned ? '取消钉住' : '钉住'}">${f.pinned ? '★' : '☆'}</button>` : ''}
          <button type="button" class="ttm-act" data-del-fact="${esc(f.id)}" title="删除此条记录" aria-label="删除">×</button>
        </span>
      </div>
    `;
  }

  renderGraphInspector(box, currentTurn, peopleList = null, onPickPerson = null) {
    if (!box) return;
    const ledger = this.ctrl.ledger;
    const protag = this.ctrl.getUserName();
    const people = Array.isArray(peopleList) ? peopleList : buildGraphData(ledger, protag, currentTurn).nodes.map((n) => n.id);
    const name = this.selectedGraphItem?.name && people.includes(this.selectedGraphItem.name)
      ? this.selectedGraphItem.name
      : (people[0] || '');

    if (!name) {
      box.innerHTML = `
        <div class="ttm-sec-h"><span>人物档案</span></div>
        <div class="ttm-empty">暂无人物档案，对话归档或手动录入事实后将在此呈现。</div>
      `;
      return;
    }

    const dossier = ledger.dossiers?.[name] || { name, summary: '', tags: [] };
    const isFactActiveAt = (f) => f.validFromTurn <= currentTurn && (f.validUntilTurn === null || f.validUntilTurn > currentTurn);

    const relatedFacts = (ledger.facts || [])
      .filter((f) => f.validFromTurn <= currentTurn && (
        resolveCanonicalName(ledger.aliases, f.subject) === name
        || (f.target && resolveCanonicalName(ledger.aliases, f.target) === name)
      ))
      .sort((a, b) => b.validFromTurn - a.validFromTurn);

    const activeRelated = relatedFacts.filter(isFactActiveAt);
    const historicalRelated = relatedFacts.filter((f) => !isFactActiveAt(f));

    const outbound = activeRelated.filter((f) => f.isRelation && f.target && resolveCanonicalName(ledger.aliases, f.subject) === name);
    const inbound = activeRelated.filter((f) => f.isRelation && f.target && resolveCanonicalName(ledger.aliases, f.target) === name);
    const selfTraits = activeRelated.filter((f) => !f.isRelation || !f.target);

    const keyMoments = (ledger.episodes || [])
      .filter((ep) => (ep.endTurn ?? ep.startTurn) <= currentTurn && (ep.entities || []).some((e) => resolveCanonicalName(ledger.aliases, e) === name))
      .slice(-4)
      .reverse();

    const personAliases = Object.entries(ledger.aliases || {})
      .filter(([, canon]) => canon === name);

    box.innerHTML = `
      <div class="ttm-sec-h">
        <span>人物档案</span>
        <button type="button" class="ttm-tbtn" id="ttm-dos-toggle-edit" aria-pressed="${this.dossierEditing ? 'true' : 'false'}">${this.dossierEditing ? '取消' : '编辑'}</button>
      </div>

      <select class="ttm-dos-select" id="ttm-dos-picker" aria-label="选择人物档案">
        ${people.map((p) => `<option value="${esc(p)}" ${p === name ? 'selected' : ''}>${esc(p)}</option>`).join('')}
      </select>

      <h2 class="ttm-dos-name">${esc(name)}</h2>

      ${this.dossierEditing ? `
        <div class="ttm-dos-edit-box">
          <div class="ttm-field">
            <label for="ttm-dos-core">核心身份（常驻记忆，不被日常近况覆盖）</label>
            <input type="text" id="ttm-dos-core" value="${esc(dossier.core || '')}" placeholder="如：清静峰峰主，幼年曾救过主角">
          </div>
          <div class="ttm-field" style="margin-top:8px;">
            <label for="ttm-dos-sum">当前处境 / 最新近况</label>
            <input type="text" id="ttm-dos-sum" value="${esc(dossier.summary)}" placeholder="如：主动守护母亲的边界">
          </div>
          <div class="ttm-field" style="margin-top:8px;">
            <label for="ttm-dos-tags">标签（逗号分隔）</label>
            <div style="display:flex;gap:8px;">
              <input type="text" id="ttm-dos-tags" style="flex:1;" value="${esc((dossier.tags || []).join(', '))}" placeholder="性格、身份标签">
              <button type="button" class="ttm-btn primary" id="ttm-dos-save">保存档案</button>
            </div>
          </div>
        </div>
      ` : `
        <p class="ttm-dos-sum">${esc(
          dossier.core && dossier.summary && dossier.core !== dossier.summary
            ? `${dossier.core}｜近况：${dossier.summary}`
            : (dossier.core || dossier.summary || (dossier.tags?.length ? dossier.tags.join(' · ') : '暂无人物核心画像'))
        )}</p>
      `}

      ${keyMoments.length > 0 ? `
        <div class="ttm-moments-head">关键时刻</div>
        <ul class="ttm-moments">
          ${keyMoments.map((ep) => `
            <li><span class="t">#${ep.startTurn + 1}</span>${esc(ep.title || ep.summary.slice(0, 28))}</li>
          `).join('')}
        </ul>
      ` : ''}

      <div class="ttm-bond-h">${esc(name)}对别人的羁绊:</div>
      ${outbound.length > 0 ? `
        <div class="ttm-bonds">
          ${outbound.map((f) => this.renderBondRowHtml(f, resolveCanonicalName(ledger.aliases, f.target))).join('')}
        </div>
      ` : '<div class="ttm-empty">暂无关系记录</div>'}

      <div class="ttm-bond-h">别人对${esc(name)}的羁绊:</div>
      ${inbound.length > 0 ? `
        <div class="ttm-bonds">
          ${inbound.map((f) => this.renderBondRowHtml(f, resolveCanonicalName(ledger.aliases, f.subject))).join('')}
        </div>
      ` : '<div class="ttm-empty">暂无关系记录</div>'}

      ${selfTraits.length > 0 ? `
        <div class="ttm-bond-h">个人设定与状态:</div>
        <div class="ttm-bonds">
          ${selfTraits.map((f) => this.renderBondRowHtml(f, f.predicate)).join('')}
        </div>
      ` : ''}

      <details class="ttm-disc" id="ttm-disc-rel-maint" ${this.openDisclosures.relMaint ? 'open' : ''}>
        <summary>称呼与别名${personAliases.length > 0 ? ` <span class="ttm-count">(${personAliases.length})</span>` : ''}</summary>
        <div class="ttm-disc-body">
          ${personAliases.length > 0 ? `
            <div class="ttm-alias-list">
              ${personAliases.map(([a, c]) => `
                <span class="ttm-alias-tag">${esc(a)} → ${esc(c)} <button type="button" class="ttm-chip-del" data-alias="${esc(a)}" aria-label="移除别名">×</button></span>
              `).join('')}
            </div>
          ` : '<div class="ttm-muted" style="margin-bottom:8px;">暂无与该人物绑定的称呼或外号</div>'}
          <div class="ttm-alias-form">
            <input type="text" id="ttm-al-from" placeholder="别称 / 外号" aria-label="别称或外号">
            <input type="text" id="ttm-al-to" placeholder="归并标准名" aria-label="归并标准名" value="${esc(name)}">
            <button type="button" class="ttm-btn" id="ttm-al-add">绑定</button>
          </div>
        </div>
      </details>

      ${historicalRelated.length > 0 ? `
        <details class="ttm-disc">
          <summary>历史演变记录 <span class="ttm-count">(${historicalRelated.length})</span></summary>
          <div class="ttm-disc-body">
            ${historicalRelated.map((f) => this.renderBondRowHtml(
              f,
              f.target
                ? `${resolveCanonicalName(ledger.aliases, f.subject)}→${resolveCanonicalName(ledger.aliases, f.target)}`
                : f.predicate,
              { showPin: true, showTurns: true },
            )).join('')}
          </div>
        </details>
      ` : ''}
    `;

    const renderedEpoch = this.ctrl.chatEpoch;
    const picker = box.querySelector('#ttm-dos-picker');
    picker?.addEventListener('change', () => {
      if (picker.value) {
        if (onPickPerson) onPickPerson(picker.value, { relayoutGraph: true });
        else {
          this.selectedGraphItem = { type: 'node', key: `node:${picker.value}`, name: picker.value };
          this.render();
        }
        this.overlay?.querySelector('#ttm-dos-picker')?.focus?.({ preventScroll: true });
      }
    });

    box.querySelector('#ttm-dos-toggle-edit')?.addEventListener('click', () => {
      this.dossierEditing = !this.dossierEditing;
      this.renderGraphInspector(box, currentTurn, people, onPickPerson);
      if (this.dossierEditing) box.querySelector('#ttm-dos-sum')?.focus?.();
      else if (this.pendingBackgroundRefresh) this.refreshIfOpen();
    });

    box.querySelector('#ttm-dos-save')?.addEventListener('click', async () => {
      if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
      try {
        const editor = box.querySelector('.ttm-dos-edit-box');
        const release = captureDraft(editor);
        const nextCore = box.querySelector('#ttm-dos-core')?.value.trim() ?? (dossier.core || '');
        const nextSum = box.querySelector('#ttm-dos-sum').value.trim();
        const nextTags = box.querySelector('#ttm-dos-tags').value.split(/[,，]/).map((s) => s.trim()).filter(Boolean).slice(-12);
        const nextEntry = {
          name,
          core: nextCore,
          summary: nextSum,
          tags: nextTags,
          updatedAtTurn: Math.max(0, currentTurn),
          sources: { ...dossierSources(dossier) },
        };
        for (const key of ['core', 'summary']) {
          if (nextEntry[key] !== (dossier[key] || '')) delete nextEntry.sources[key];
        }
        for (const tag of dossier.tags || []) if (!nextTags.includes(tag)) delete nextEntry.sources[`tag:${tag}`];
        await this.ctrl.mutateAndPersistLedger(cand => { cand.dossiers[name] = nextEntry; });
        if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
        if (!release()) return;
        this.dossierEditing = false;
        editor.remove();
        this.setStatus(`已保存「${name}」人物档案`);
        this.refreshIfOpen();
      } catch (err) {
        if (this.isCurrentChatContext(renderedEpoch, ledger)) this.setStatus(`保存档案失败：${err.message}`);
      }
    });

    const aliasDisc = box.querySelector('#ttm-disc-rel-maint');
    aliasDisc?.addEventListener?.('toggle', () => {
      this.openDisclosures.relMaint = Boolean(aliasDisc.open);
    });

    box.querySelector('#ttm-al-add')?.addEventListener('click', async () => {
      if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
      const release = captureDraft(aliasDisc);
      const from = box.querySelector('#ttm-al-from').value.trim();
      const to = box.querySelector('#ttm-al-to').value.trim();
      try {
        const { changed } = await this.ctrl.mutateAndPersistLedger(cand => registerAlias(cand, from, to), { syncGraph: true });
        if (!changed) {
          this.setStatus('别名绑定无效（不能使用代词泛称或自指）');
          return;
        }
        if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
        this.setStatus(`已将「${from}」归并至「${to}」`);
        release();
        this.refreshIfOpen();
      } catch (err) {
        if (this.isCurrentChatContext(renderedEpoch, ledger)) this.setStatus(`保存别名失败：${err.message}`);
      }
    });

    box.querySelectorAll?.('.ttm-chip-del')?.forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
        try {
          await this.ctrl.mutateAndPersistLedger(cand => { delete cand.aliases[btn.dataset.alias]; }, { syncGraph: true });
          if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
          this.refreshIfOpen();
        } catch (err) {
          if (this.isCurrentChatContext(renderedEpoch, ledger)) this.setStatus(`移除别名失败：${err.message}`);
        }
      });
    });

    box.querySelectorAll?.('[data-pin-fact]')?.forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
        try {
          await this.ctrl.mutateAndPersistLedger(cand => {
            const f = cand.facts.find(x => x.id === btn.dataset.pinFact);
            if (!f) return false;
            f.pinned = !f.pinned;
            f.userLocked = true;
          }, { syncGraph: true });
          if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
          this.refreshIfOpen();
        } catch (err) {
          if (this.isCurrentChatContext(renderedEpoch, ledger)) this.setStatus(`更新钉住状态失败：${err.message}`);
        }
      });
    });

    box.querySelectorAll?.('[data-del-fact]')?.forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
        const fact = ledger.facts.find(f => f.id === btn.dataset.delFact);
        if (!fact || !window.confirm(`确定删除人物事实「${fact.subject}·${fact.predicate}：${fact.object}」？此操作无法撤销。`)) return;
        try {
          await this.ctrl.mutateAndPersistLedger(cand => {
            cand.facts = cand.facts.filter(x => x.id !== btn.dataset.delFact);
            syncLocalChapters(cand, this.ctrl.getChatArray());
            cand.indexMeta.dirty = true;
          }, { syncGraph: true });
          if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
          this.refreshIfOpen();
        } catch (err) {
          if (this.isCurrentChatContext(renderedEpoch, ledger)) this.setStatus(`删除事实失败：${err.message}`);
        }
      });
    });
  }

  renderEpisodesTab(container) {
    const ledger = this.ctrl.ledger;
    const renderedEpoch = this.ctrl.chatEpoch;
    const chapters = getEffectiveChapters(ledger, this.ctrl.getChatArray?.() || null);
    const localChapters = chapters.filter((c) => c?.status === 'local');
    const lastCons = Array.isArray(ledger.consolidationLog) && ledger.consolidationLog.length > 0
      ? ledger.consolidationLog[ledger.consolidationLog.length - 1]
      : null;
    const lastConsFloor = lastCons && Number.isInteger(lastCons.atTurn) ? lastCons.atTurn + 1 : 1;
    const lastConsCount = lastCons && Array.isArray(lastCons.ops) ? lastCons.ops.length : 0;

    container.innerHTML = `
      <div class="ttm-toolbar">
        <div class="ttm-search-wrap">
          ${ICON_SEARCH}
          <input type="search" id="ttm-ep-search" aria-label="搜索记忆纪事" placeholder="搜索纪事标题、经过、原话、人名或伏笔..." value="${esc(this.episodeQuery)}">
        </div>
        <div class="ttm-filter-group">
          <button type="button" class="ttm-filter-pill ${this.episodeFilter === 'all' ? 'active' : ''}" data-epf="all" aria-pressed="${this.episodeFilter === 'all' ? 'true' : 'false'}">全部</button>
          <button type="button" class="ttm-filter-pill ${this.episodeFilter === 'pinned' ? 'active' : ''}" data-epf="pinned" aria-pressed="${this.episodeFilter === 'pinned' ? 'true' : 'false'}">已钉住</button>
          <button type="button" class="ttm-filter-pill ${this.episodeFilter === 'hooks' ? 'active' : ''}" data-epf="hooks" aria-pressed="${this.episodeFilter === 'hooks' ? 'true' : 'false'}">未完伏笔</button>
        </div>
        <button type="button" class="ttm-btn" id="ttm-ep-new">+ 新增纪事</button>
      </div>
      ${localChapters.length > 0 ? `
        <div class="ttm-chapter-banner" id="ttm-chapter-upgrade-bar">
          <span>已自动划分 <strong>${esc(chapters.length)}</strong> 章（其中 ${esc(localChapters.length)} 章为免 API 本地梗概，可随时润色）</span>
          <button type="button" class="ttm-btn ttm-btn-sm" id="ttm-polish-chapters">AI 润色章节梗概</button>
        </div>
      ` : ''}
      ${lastCons ? `
        <div class="ttm-chapter-banner" id="ttm-consolidation-bar">
          <span>上次后台整理（#${esc(lastConsFloor)} 楼）：已优化 ${esc(lastConsCount)} 条旧事实/伏笔</span>
          <button type="button" class="ttm-btn ttm-btn-sm ttm-btn-ghost" id="ttm-undo-consolidation" data-run-id="${esc(lastCons.runId)}">撤销本次整理</button>
        </div>
      ` : ''}
      <div id="ttm-ep-list-wrap"></div>
    `;

    const undoConsBtn = container.querySelector('#ttm-undo-consolidation');
    undoConsBtn?.addEventListener?.('click', async () => {
      if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
      undoConsBtn.disabled = true;
      try {
        const res = await this.ctrl.undoLastConsolidationNow(undoConsBtn.dataset.runId);
        if (res.undone) {
          this.setStatus(`已撤销本次后台整理，恢复 ${res.restoredCount} 项状态`);
        }
      } catch (err) {
        this.setStatus(`撤销整理失败：${err?.message || err}`);
      } finally {
        undoConsBtn.disabled = false;
      }
    });

    const polishBtn = container.querySelector('#ttm-polish-chapters');
    polishBtn?.addEventListener?.('click', async () => {
      if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
      polishBtn.disabled = true;
      const origLabel = polishBtn.textContent;
      try {
        const res = await this.ctrl.polishAllLocalChaptersNow(({ current, total }) => {
          polishBtn.textContent = `润色中 ${current}/${total}...`;
        });
        if (res.polished > 0) {
          this.setStatus(`已润色 ${res.polished}/${res.total} 个章节梗概`);
        } else if (res.total > 0) {
          this.setStatus('章节润色未通过校验或后勤模型接口未配置，已保留本地梗概');
        }
      } catch (err) {
        this.setStatus(`章节润色失败：${err?.message || err}`);
      } finally {
        polishBtn.disabled = false;
        polishBtn.textContent = origLabel;
      }
    });

    const listWrap = container.querySelector('#ttm-ep-list-wrap');
    const searchInput = container.querySelector('#ttm-ep-search');
    const applySearch = () => {
      if (!searchInput || searchInput.value === this.episodeQuery) return;
      this.episodeQuery = searchInput.value;
      this.episodeLimit = EPISODE_PAGE_SIZE;
    };
    let searchTimer;
    const renderList = () => {
      clearTimeout(searchTimer);
      const q = this.episodeQuery.trim().toLowerCase();
      const episodes = ledger.episodes || [];
      const filtered = !q && this.episodeFilter === 'all' ? episodes : episodes.filter((ep) => {
        if (this.episodeFilter === 'pinned' && !ep.pinned) return false;
        if (this.episodeFilter === 'hooks' && getEffectiveHookStatus(ep) !== 'open') return false;
        if (!q) return true;
        const hay = `${ep.title} ${ep.summary} ${(ep.quotes || []).join(' ')} ${(ep.entities || []).join(' ')} ${ep.hook || ''}`.toLowerCase();
        return hay.includes(q);
      });
      const remaining = Math.max(0, filtered.length - this.episodeLimit);
      const displayList = filtered.slice(remaining).reverse();
      if (this.newEpisodeDraft) displayList.unshift(this.newEpisodeDraft);

      // Map each chapter's newest episode (in reverse-chronological display) to render a subtle chapter divider above it
      const chapterByAnchorEp = new Map();
      if (!q && this.episodeFilter === 'all' && chapters.length > 0) {
        chapters.forEach((ch, idx) => {
          const ids = Array.isArray(ch?.sourceEpIds) ? ch.sourceEpIds : [];
          const lastId = ids[ids.length - 1];
          if (lastId) chapterByAnchorEp.set(lastId, { ch, num: idx + 1 });
        });
      }

      listWrap.innerHTML = displayList.length === 0
        ? '<div class="ttm-empty-hint">暂无匹配的记忆纪事。</div>'
        : `
          <ol class="ttm-timeline">
            ${displayList.map((ep) => {
              const chAnchor = chapterByAnchorEp.get(ep.id);
              const chapterDividerHtml = chAnchor ? `
                <li class="ttm-chapter-divider">
                  <div class="ttm-chapter-head">
                    <span class="ttm-chapter-num">第 ${chAnchor.num} 章</span>
                    <strong class="ttm-chapter-title">《${esc(chAnchor.ch.title)}》</strong>
                    <span class="ttm-muted">#${chAnchor.ch.startTurn + 1}–#${chAnchor.ch.endTurn + 1}</span>
                    <span class="ttm-badge">${chAnchor.ch.status === 'llm' ? 'AI 梗概' : chAnchor.ch.status === 'user' ? '手动编辑' : '本地梗概'}</span>
                  </div>
                  ${chAnchor.ch.synopsis ? `<p class="ttm-chapter-syn">${esc(chAnchor.ch.synopsis)}</p>` : ''}
                </li>
              ` : '';
              const isEditing = this.editingEpisodeId === ep.id;
              const hookStatus = getEffectiveHookStatus(ep);
              const floorText = ep.startTurn === ep.endTurn ? `#${ep.startTurn + 1}` : `#${ep.startTurn + 1}–#${ep.endTurn + 1}`;
              const itemClasses = [
                'ttm-tl-item',
                ep.pinned ? 'is-pinned' : '',
                !ep.pinned && ep.importance === 'milestone' ? 'is-milestone' : '',
              ].filter(Boolean).join(' ');

              return `${chapterDividerHtml}
                <li class="${itemClasses}">
                  <div class="ttm-tl-meta">
                    <span class="ttm-tl-floor">${floorText}</span>
                    ${ep.pinned ? '<span class="ttm-tl-mark ttm-tag ttm-tag-warn">已置顶</span>' : ''}
                    ${ep.importance === 'milestone' ? '<span class="ttm-tl-mark is-milestone">里程碑</span>' : ''}
                  </div>
                  <div class="ttm-tl-main">
                    ${isEditing ? `
                      <div class="ttm-tl-edit">
                        <div class="ttm-grid-2">
                          <label class="ttm-field"><span>事件标题</span><input type="text" id="ttm-ed-title" value="${esc(this.episodeEditDraft?.id === ep.id ? this.episodeEditDraft.title : ep.title)}"></label>
                          <label class="ttm-field"><span>关联人物 / 事物（逗号分隔）</span><input type="text" id="ttm-ed-ent" value="${esc(this.episodeEditDraft?.id === ep.id ? this.episodeEditDraft.entities : (ep.entities || []).join(', '))}"></label>
                        </div>
                        <label class="ttm-field" style="margin-top:8px;"><span>具体经过</span><textarea id="ttm-ed-sum" rows="3" placeholder="在此填写需要保留的事件细节...">${esc(this.episodeEditDraft?.id === ep.id ? this.episodeEditDraft.summary : ep.summary)}</textarea></label>
                        <label class="ttm-field" style="margin-top:8px;"><span>原话摘录（每行一句）</span><textarea id="ttm-ed-quotes" rows="2">${esc(this.episodeEditDraft?.id === ep.id ? this.episodeEditDraft.quotes : (ep.quotes || []).join('\n'))}</textarea></label>
                        <label class="ttm-field" style="margin-top:8px;"><span>未完伏笔（无则留空）</span><input type="text" id="ttm-ed-hook" value="${esc(this.episodeEditDraft?.id === ep.id ? this.episodeEditDraft.hook : ep.hook)}"></label>
                        <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:10px;">
                          <button type="button" class="ttm-btn ttm-btn-ghost" id="ttm-ed-cancel">取消</button>
                          <button type="button" class="ttm-btn ttm-btn-primary" data-save-ep="${esc(ep.id)}">保存修改</button>
                        </div>
                      </div>
                    ` : `
                      <div class="ttm-tl-head">
                        <h4 class="ttm-tl-title">${esc(ep.title)}</h4>
                      </div>
                      <p class="ttm-tl-summary">${esc(ep.summary)}</p>
                      ${(ep.quotes || []).map(qt => `<blockquote class="ttm-tl-quotes">${esc(qt)}</blockquote>`).join('')}
                      <div class="ttm-tl-foot">
                        <div class="ttm-tl-tags">
                          ${(ep.entities || []).map((e) => `<span class="ttm-tl-entity">${esc(e)}</span>`).join('')}
                          ${hookStatus ? `<button type="button" class="ttm-tag ${hookStatus === 'open' ? 'ttm-tag-warn' : 'ttm-tag-muted'}" data-toggle-hook="${esc(ep.id)}" aria-pressed="${hookStatus === 'resolved'}" title="点击切换伏笔回收状态">${hookStatus === 'resolved' ? '已回收' : hookStatus === 'abandoned' ? '已搁置' : '未完伏笔'} · ${esc(ep.hook)}</button>` : ''}
                          ${ep.trigger ? `<span class="ttm-tag ttm-tag-accent">触发 · ${esc(triggerLabel(ep.trigger))}</span>` : ''}
                        </div>
                        <div class="ttm-tl-actions">
                          <button type="button" class="ttm-btn ttm-btn-sm ttm-btn-ghost ${ep.pinned ? 'ttm-btn-primary' : ''}" data-pin-ep="${esc(ep.id)}" title="钉住后每轮常驻注入">${ep.pinned ? '取消钉住' : '钉住'}</button>
                          <button type="button" class="ttm-btn ttm-btn-sm ttm-btn-ghost" data-edit-ep="${esc(ep.id)}">编辑</button>
                          <button type="button" class="ttm-btn ttm-btn-sm ttm-btn-ghost ttm-btn-danger" data-del-ep="${esc(ep.id)}">删除</button>
                        </div>
                      </div>
                    `}
                  </div>
                </li>
              `;
            }).join('')}
          </ol>
          ${remaining && !this.editingEpisodeId ? `<button type="button" class="ttm-btn" id="ttm-ep-more">加载更多（剩余 ${remaining} 条）</button>` : ''}
        `;

      listWrap.querySelector('#ttm-ep-more')?.addEventListener('click', () => {
        if (this.editingEpisodeId) return;
        this.episodeLimit += EPISODE_PAGE_SIZE;
        renderList();
      });

      listWrap.querySelectorAll?.('[data-pin-ep]')?.forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
          try {
            await this.ctrl.mutateAndPersistLedger(cand => {
              const ep = cand.episodes.find(x => x.id === btn.dataset.pinEp);
              if (!ep) return false;
              ep.pinned = !ep.pinned;
              ep.userLocked = true;
            }, { syncGraph: true });
            if (this.isCurrentChatContext(renderedEpoch, ledger)) this.refreshIfOpen();
          } catch (err) {
            if (this.isCurrentChatContext(renderedEpoch, ledger)) this.setStatus(`更新钉住状态失败：${err.message}`);
          }
        });
      });

      listWrap.querySelectorAll?.('[data-toggle-hook]')?.forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
          try {
            await this.ctrl.mutateAndPersistLedger(cand => {
              const ep = cand.episodes.find(x => x.id === btn.dataset.toggleHook);
              if (!ep) return false;
              ep.hookResolved = getEffectiveHookStatus(ep) === 'open';
              delete ep.hookStatus;
              ep.hookResolvedAtTurn = ep.hookResolved ? Math.max(0, this.ctrl.getCurrentTurnIndex()) : null;
              ep.userLocked = true;
              // Consolidation undo must not revert an explicit user decision.
              delete ep.resolvedBy;
              delete ep.dormant;
              delete ep.dormantBy;
              delete ep.dormantAtTurn;
            }, { syncGraph: true });
            if (this.isCurrentChatContext(renderedEpoch, ledger)) this.refreshIfOpen();
          } catch (err) {
            if (this.isCurrentChatContext(renderedEpoch, ledger)) this.setStatus(`更新伏笔状态失败：${err.message}`);
          }
        });
      });

      listWrap.querySelectorAll?.('[data-edit-ep]')?.forEach((btn) => {
        btn.addEventListener('click', () => {
          this.newEpisodeDraft = null;
          this.episodeEditDraft = null;
          this.editingEpisodeId = btn.dataset.editEp;
          renderList();
        });
      });

      // Persist live episode edit draft on input so blur + background refresh never clears unsaved text (#21)
      const saveBtnInEdit = listWrap.querySelector('[data-save-ep]');
      if (saveBtnInEdit) {
        const draftId = saveBtnInEdit.dataset.saveEp;
        const captureDraft = () => {
          this.episodeEditDraft = {
            id: draftId,
            title: listWrap.querySelector('#ttm-ed-title')?.value ?? '',
            entities: listWrap.querySelector('#ttm-ed-ent')?.value ?? '',
            summary: listWrap.querySelector('#ttm-ed-sum')?.value ?? '',
            quotes: listWrap.querySelector('#ttm-ed-quotes')?.value ?? '',
            hook: listWrap.querySelector('#ttm-ed-hook')?.value ?? '',
          };
        };
        for (const sel of ['#ttm-ed-title', '#ttm-ed-ent', '#ttm-ed-sum', '#ttm-ed-quotes', '#ttm-ed-hook']) {
          listWrap.querySelector(sel)?.addEventListener('input', captureDraft);
        }
      }

      listWrap.querySelector('#ttm-ed-cancel')?.addEventListener('click', () => {
        this.editingEpisodeId = null;
        this.newEpisodeDraft = null;
        this.episodeEditDraft = null;
        applySearch();
        renderList();
        if (this.pendingBackgroundRefresh) this.refreshIfOpen();
      });

      listWrap.querySelectorAll?.('[data-save-ep]')?.forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
          const editor = btn.closest('.ttm-tl-edit');
          const release = captureDraft(editor);
          const isDraft = btn.dataset.saveEp === '__draft__';
          const title = listWrap.querySelector('#ttm-ed-title').value.trim() || '未命名事件';
          const summary = listWrap.querySelector('#ttm-ed-sum').value.trim();
          const entities = listWrap.querySelector('#ttm-ed-ent').value
            .split(/[,，]/)
            .map((s) => resolveCanonicalName(ledger.aliases, s))
            .filter(Boolean);
          const quotes = listWrap.querySelector('#ttm-ed-quotes').value
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean);
          const hook = listWrap.querySelector('#ttm-ed-hook').value.trim();
          if (!summary) {
            this.setStatus('请填写事件「具体经过」后再保存');
            return;
          }

          const draftSnapshot = isDraft && this.newEpisodeDraft ? { ...this.newEpisodeDraft } : null;
          const targetEpId = btn.dataset.saveEp;
          const applyEpisodeEdit = (cand) => {
            if (isDraft && draftSnapshot) {
              const id = `ep-${cand.nextSeq++}`;
              cand.episodes.push({
                ...draftSnapshot,
                id,
                title,
                summary,
                entities,
                quotes,
                hook,
                userLocked: true,
              });
            } else {
              const ep = cand.episodes.find((x) => x.id === targetEpId);
              if (!ep) return false;
              ep.title = title;
              ep.summary = summary;
              ep.entities = entities;
              ep.quotes = quotes;
              if (hook !== ep.hook) {
                delete ep.trigger;
                delete ep.previousTriggerTurns;
                delete ep.storyDay;
              }
              ep.hook = hook;
              ep.userLocked = true;
            }
            syncLocalChapters(cand, this.ctrl.getChatArray?.() || null);
            cand.indexMeta.dirty = true;
            return true;
          };

          btn.disabled = true;
          try {
            const { changed, synced } = await this.ctrl.mutateAndPersistLedger(applyEpisodeEdit, { syncGraph: true });
            if (!changed || !this.isCurrentChatContext(renderedEpoch, ledger)) return;
            if (!release()) return;
            if (isDraft) this.newEpisodeDraft = null;
            this.editingEpisodeId = null;
            this.episodeEditDraft = null;
            applySearch();
            this.setStatus(!synced
              ? '纪事已保存到本地，但检索库同步未完成（可稍后重试）'
              : '纪事已更新并同步至检索库');
            this.syncHeaderCounts();
            editor.remove();
            this.refreshIfOpen();
          } catch (err) {
            if (this.isCurrentChatContext(renderedEpoch, ledger)) {
              this.setStatus(`保存纪事失败：${err.message}`);
            }
          } finally {
            btn.disabled = false;
          }
        });
      });

      listWrap.querySelectorAll?.('[data-del-ep]')?.forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
          const delId = btn.dataset.delEp;
          const ep = ledger.episodes.find(x => x.id === delId);
          if (!ep || !window.confirm(`确定删除 #${ep.startTurn + 1} 楼纪事「${ep.title}」？此操作无法撤销。`)) return;
          btn.disabled = true;
          try {
            const applyDel = (cand) => {
              cand.episodes = cand.episodes.filter((x) => x.id !== delId);
              syncLocalChapters(cand, this.ctrl.getChatArray?.() || null);
              cand.indexMeta.dirty = true;
            };
            await this.ctrl.mutateAndPersistLedger(applyDel, { syncGraph: true });
            if (!this.isCurrentChatContext(renderedEpoch, ledger)) return;
            this.syncHeaderCounts();
            this.refreshIfOpen();
          } catch (err) {
            if (this.isCurrentChatContext(renderedEpoch, ledger)) {
              this.setStatus(`删除纪事失败：${err.message}`);
            }
          } finally {
            btn.disabled = false;
          }
        });
      });
    };

    let imeComposing = false;
    const scheduleSearch = () => {
      if (imeComposing || this.editingEpisodeId) return;
      clearTimeout(searchTimer);
      searchTimer = setTimeout(() => {
        if (searchInput.isConnected === false || !this.isCurrentChatContext(renderedEpoch, ledger)) return;
        applySearch();
        renderList();
      }, 150);
    };
    searchInput?.addEventListener('compositionstart', () => {
      imeComposing = true;
      clearTimeout(searchTimer);
    });
    searchInput?.addEventListener('compositionend', () => {
      imeComposing = false;
      scheduleSearch();
    });
    searchInput?.addEventListener('input', scheduleSearch);

    container.querySelectorAll?.('[data-epf]')?.forEach((btn) => {
      btn.addEventListener('click', () => {
        if (this.editingEpisodeId) return;
        applySearch();
        this.episodeFilter = btn.dataset.epf;
        this.episodeLimit = EPISODE_PAGE_SIZE;
        container.querySelectorAll?.('[data-epf]')?.forEach((p) => {
          const active = p.dataset.epf === this.episodeFilter;
          p.classList?.toggle?.('active', active);
          p.setAttribute?.('aria-pressed', active ? 'true' : 'false');
        });
        renderList();
      });
    });

    container.querySelector('#ttm-ep-new')?.addEventListener('click', () => {
      const turn = Math.max(0, this.ctrl.getCurrentTurnIndex());
      this.newEpisodeDraft = {
        id: '__draft__',
        title: '手动补充纪事',
        summary: '',
        quotes: [],
        startTurn: turn,
        endTurn: turn,
        entities: [],
        concepts: [],
        hook: '',
        hookResolved: false,
        hookResolvedAtTurn: null,
        importance: 'high',
        pinned: false,
        causedBy: [],
      };
      this.editingEpisodeId = '__draft__';
      this.episodeQuery = '';
      if (searchInput) searchInput.value = '';
      this.episodeFilter = 'all';
      this.episodeLimit = EPISODE_PAGE_SIZE;
      container.querySelectorAll?.('[data-epf]')?.forEach((p) => p.classList?.toggle?.('active', p.dataset.epf === 'all'));
      renderList();
    });

    renderList();
  }

  renderModelSelectHtml(selectId, list, currentModel) {
    if (!Array.isArray(list) || list.length === 0) return '';
    return `
      <select id="${selectId}" class="ttm-model-picker" aria-label="从已拉取模型中选择" style="margin-top:5px;">
        <option value="">已拉取 ${list.length} 个模型，展开选择...</option>
        ${list.map((m) => `<option value="${esc(m)}" ${m === currentModel ? 'selected' : ''}>${esc(m)}</option>`).join('')}
      </select>
    `;
  }

  vectorSettingsChanged(draft) {
    const saved = this.ctrl.settings;
    if (!draft || draft === saved) return false;
    const current = resolveEffectiveSubApi(saved.embeddingApi, saved.logisticsApi);
    const next = resolveEffectiveSubApi(draft.embeddingApi, draft.logisticsApi);
    return draft.enabled !== saved.enabled || draft.enableRawChunkFallback !== saved.enableRawChunkFallback
      || JSON.stringify(draft.ignoreTags) !== JSON.stringify(saved.ignoreTags)
      || Object.keys(current).some(key => current[key] !== next[key]);
  }

  checkVectorDraft() {
    if (this.collectDraftSettings) this.settingsDraft = this.collectDraftSettings();
    if (!this.vectorSettingsChanged(this.settingsDraft)) return true;
    this.setStatus('向量或 L1 设置尚未保存，请先点击「保存全部接口设置」。');
    return false;
  }

  renderToolsTab(container) {
    const settings = this.settingsDraft || this.ctrl.settings;
    const logi = settings.logisticsApi;
    const emb = settings.embeddingApi;
    const rerank = settings.rerankApi || {};
    const lastPreview = this.ctrl.recallCoordinator?.lastPreview || this.ctrl.recallCoordinator?.lastCommit;

    const savedEmb = this.ctrl.settings?.embeddingApi || emb;
    const resolveDraftEmb = (draft) => resolveEffectiveSubApi(draft.embeddingApi, draft.logisticsApi);
    const embDraftDirty = this.vectorSettingsChanged(settings);
    const verified = (s) => s?.complete && !s.needsVerify && !s.unloadedCount;
    const integrity = this.ctrl.getVectorIndexIntegrity?.() || null;
    const excludedHidden = integrity?.excludedHiddenTotal > 0;
    const { chatEpoch, ledger } = this.ctrl;
    const parallel = settings.parallelMemory;
    const vecSync = this.ctrl.vectorSyncState || { running: false, done: 0, total: 0, pct: 0, text: '' };
    const embError = this.ctrl.syncHealth?.scope === 'embedding' && this.ctrl.syncHealth?.state === 'error'
      ? this.ctrl.syncHealth.message
      : '';

    const resolveDisclosure = (key, autoOpen) => (
      this.openDisclosures[key] === null ? Boolean(autoOpen) : Boolean(this.openDisclosures[key])
    );
    const embOpen = resolveDisclosure(
      'emb',
      emb.enabled
        || savedEmb.enabled
        || vecSync.running
        || embError
        || excludedHidden
        || integrity?.unloadedCount
        || (integrity && savedEmb.enabled && integrity.missingTotal > 0)
        || this.fetchedModels.embedding.length,
    );
    const rerankOpen = resolveDisclosure('rerank', rerank.enabled || this.fetchedModels.rerank.length);
    const previewOpen = resolveDisclosure('preview', Boolean(lastPreview));
    const dbOpen = resolveDisclosure('db', Boolean(this.dbInspection));
    const isResetArmed = Boolean(
      this.confirmResetTarget
      && this.confirmResetTarget.epoch === this.ctrl.chatEpoch
      && this.confirmResetTarget.stableId === this.ctrl.stableId,
    );

    const embSummaryMeta = vecSync.running
      ? `<span id="ttm-vec-summary">${esc(vecSync.text)}</span>`
      : savedEmb.enabled
        ? (integrity && integrity.vectorMissing > 0
          ? `<span class="ttm-vec-warn-text">已开启 · 缺漏 ${integrity.vectorMissing} 条待补齐</span>`
          : (integrity && integrity.missingTotal > 0
            ? `已开启 · 待本地同步 ${integrity.missingTotal} 条`
            : (integrity && integrity.unloadedCount > 0
              ? `已开启 · ${integrity.unloadedCount} 条待加载`
              : (integrity && integrity.needsVerify
                ? `已开启 · ${integrity.dim} 维 · 待核验`
                : (verified(integrity) && integrity.totalExpected > 0
                  ? `已开启 · ${integrity.dim} 维 · 完整 ${integrity.totalIndexed}/${integrity.totalExpected}`
                  : `已开启${savedEmb.dims > 0 ? ` · ${savedEmb.dims} 维` : ''}`)))))
        : '未开启';

    container.innerHTML = `
      <section class="ttm-section">
        <div class="ttm-section-head">
          <div>
            <h3>后勤模型接口</h3>
            <p class="ttm-section-desc">独立承担幕后摘要、实体抽取与关系推断，不占用主写作模型上下文。</p>
          </div>
          <label class="ttm-field-inline">
            <input type="checkbox" class="ttm-switch" id="ttm-global-enabled" ${settings.enabled ? 'checked' : ''}>
            <span>启用岁时记</span>
          </label>
        </div>
        <div class="ttm-grid-3">
          <label class="ttm-field">
            <span>连接来源</span>
            <select id="ttm-logi-source">
              <option value="custom" ${logi.source === 'custom' ? 'selected' : ''}>独立自定义接口</option>
              <option value="st_current" ${logi.source === 'st_current' ? 'selected' : ''}>复用酒馆当前主连接</option>
            </select>
          </label>
          <label class="ttm-field">
            <span>协议格式</span>
            <select id="ttm-logi-format">
              <option value="openai" ${logi.format === 'openai' ? 'selected' : ''}>OpenAI 兼容</option>
              <option value="gemini" ${logi.format === 'gemini' ? 'selected' : ''}>Google Gemini 原生</option>
              <option value="claude" ${logi.format === 'claude' ? 'selected' : ''}>Anthropic Claude 原生</option>
            </select>
          </label>
          <label class="ttm-field-inline" style="align-self:end;padding-bottom:6px;">
            <input type="checkbox" class="ttm-switch" id="ttm-logi-proxy" ${logi.useTtProxy !== false ? 'checked' : ''}>
            <span>通过 tt-server 代理请求</span>
          </label>
          <label class="ttm-field">
            <span>接口地址 (Base URL)</span>
            <input type="text" id="ttm-logi-url" placeholder="如 https://api.siliconflow.cn/v1" value="${esc(logi.baseUrl)}">
          </label>
          <label class="ttm-field">
            <span>接口密钥 (API Key)</span>
            <input type="password" id="ttm-logi-key" placeholder="sk-..." value="${esc(logi.apiKey)}">
          </label>
          <div class="ttm-field">
            <label for="ttm-logi-model">后勤模型名称</label>
            <div style="display:flex;gap:6px;">
              <input type="text" id="ttm-logi-model" style="flex:1" placeholder="如 gemini-2.5-flash / deepseek-chat" value="${esc(logi.model)}">
              <button type="button" class="ttm-btn ttm-btn-sm" id="ttm-logi-fetch-models">拉取模型</button>
            </div>
            ${this.renderModelSelectHtml('ttm-logi-model-select', this.fetchedModels.chat, logi.model)}
          </div>
          <label class="ttm-field">
            <span>思考等级</span>
            <select id="ttm-logi-reasoning">
              <option value="" ${!logi.reasoningEffort ? 'selected' : ''}>模型默认</option>
              <option value="low" ${logi.reasoningEffort === 'low' ? 'selected' : ''}>低 · 推荐思考模型</option>
              <option value="medium" ${logi.reasoningEffort === 'medium' ? 'selected' : ''}>中</option>
              <option value="high" ${logi.reasoningEffort === 'high' ? 'selected' : ''}>高</option>
            </select>
          </label>
          <label class="ttm-field">
            <span>最大输出 Token</span>
            <input type="number" id="ttm-logi-max-tokens" min="0" max="65536" placeholder="0 = 自动不限" value="${esc(logi.maxTokens || '')}">
          </label>
        </div>
        <label class="ttm-field">
          <span>忽略的自定义标签（逗号分隔）</span>
          <input type="text" id="ttm-ignore-tags" placeholder="平行世界, 幕后剧场, 小剧场" value="${esc(Array.isArray(settings.ignoreTags) ? settings.ignoreTags.join(', ') : settings.ignoreTags)}">
          <small>匹配 &lt;标签&gt;...&lt;/标签&gt; 整块过滤，不进主线纪事、状态栏、L1 原文或主线召回；留空即关闭。</small>
        </label>
        <div class="ttm-setting-strip" style="margin-top:12px;gap:10px;">
          <strong style="width:100%;">异地平行视角记忆</strong>
          <label class="ttm-field-inline"><input type="checkbox" class="ttm-switch" id="ttm-par-enabled" ${parallel.enabled ? 'checked' : ''}>记录平行视角内容</label>
          <label class="ttm-field-inline"><input type="checkbox" class="ttm-switch" id="ttm-par-inject" ${parallel.injectionEnabled ? 'checked' : ''}>注入给主模型续写参考</label>
          <div style="display:flex;gap:12px;width:100%;flex-wrap:wrap;">
            <label class="ttm-field" style="flex:1 1 160px;">平行视角标签<input type="text" id="ttm-par-tags" value="${esc(parallel.tags.join(', '))}"></label>
            <label class="ttm-field">独立预算 Token<input type="number" id="ttm-par-budget" min="60" max="400" value="${esc(parallel.maxTokens)}" style="width:110px;"></label>
          </div>
          <small class="ttm-muted">只有同时列入上方「忽略标签」的标签才生效。记录时另调后勤模型，不做向量化。<span id="ttm-par-warning" class="ttm-vec-warn-text" aria-live="polite"></span></small>
        </div>
        <div style="display:flex;gap:8px;margin-top:14px;justify-content:flex-end;">
          <button type="button" class="ttm-btn" id="ttm-logi-test">测试连接</button>
          <button type="button" class="ttm-btn ttm-btn-primary" id="ttm-save-api">保存全部接口设置</button>
        </div>
      </section>

      <section class="ttm-section">
        <div class="ttm-section-head">
          <div>
            <h3>可选检索增强 (Embedding & Reranker)</h3>
            <p class="ttm-section-desc">不配置亦可依靠关键词与图谱检索；开启后支持跨词汇语义联想与长对话二次精排。</p>
          </div>
        </div>

        <div class="ttm-setting-strip" style="margin-bottom:8px;display:flex;flex-direction:column;gap:10px;">
          <div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;">
            <label class="ttm-field-inline" title="将已归档旧楼层原文按约 220 字切片存入 TriviumDB，防止摘要遗漏细枝末节">
              <input type="checkbox" class="ttm-switch" id="ttm-raw-chunk-enabled" ${settings.enableRawChunkFallback !== false ? 'checked' : ''}>
              <span>开启旧楼层原文切片兜底入库</span>
            </label>
            <label class="ttm-field-inline" title="控制每轮注入给主模型的记忆篇幅总量，无需手动调各项 token">
              <span>记忆篇幅</span>
              <select id="ttm-memory-scale" style="width:auto;min-width:110px;">
                <option value="compact" ${settings.memoryScale === 'compact' ? 'selected' : ''}>紧凑 (省 Token)</option>
                <option value="standard" ${(!settings.memoryScale || settings.memoryScale === 'standard') ? 'selected' : ''}>标准 (推荐)</option>
                <option value="rich" ${settings.memoryScale === 'rich' ? 'selected' : ''}>充裕 (超长文)</option>
              </select>
            </label>
          </div>
          <label class="ttm-field-inline" title="每积累约 50 楼形成新章节时，自动用后勤小模型生成 150 字章节梗概；关闭则保持零费用本地梗概">
            <input type="checkbox" class="ttm-switch" id="ttm-auto-chapter-llm" ${settings.autoChapterLlm !== false ? 'checked' : ''}>
            <span>新章节封口时自动 AI 润色章节梗概</span>
          </label>
          <label class="ttm-field-inline" title="每约 100 楼空闲时在后台清理重复旧事实、标记休眠伏笔；永不物理删除，永不修改已钉住/手改条目，随时可一键撤销">
            <input type="checkbox" class="ttm-switch" id="ttm-auto-sleep-cons" ${settings.autoSleepConsolidation !== false ? 'checked' : ''}>
            <span>每 100 楼空闲自动整理重复事实与沉寂伏笔</span>
          </label>
          <label class="ttm-field-inline" title="仅当消息出现“那件事/老地方/上次”等模糊指代且本地置信偏低时，用小秘书从章节与实体白名单辅助定位（禁用主模型、硬超时 1.5s）">
            <input type="checkbox" class="ttm-switch" id="ttm-exp-query-rewrite" ${settings.experimentalQueryRewrite ? 'checked' : ''}>
            <span>实验性：暗语与模糊指代增强检索（默认关；点击上方「保存全部接口设置」生效）</span>
          </label>
        </div>

        <details class="ttm-disclosure" id="ttm-disc-emb" ${embOpen ? 'open' : ''}>
          <summary>
            <span>语义向量检索 (Embedding)</span>
            <span class="ttm-disclosure-meta">${embSummaryMeta}${excludedHidden ? ` · 隐藏跳过 ${integrity.excludedHiddenTotal} 条` : ''}</span>
          </summary>
          <div class="ttm-disclosure-body">
            <div style="margin-bottom:10px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
              <label class="ttm-field-inline">
                <input type="checkbox" class="ttm-switch" id="ttm-emb-enabled" ${emb.enabled ? 'checked' : ''}>
                <span>启用语义向量检索 ${emb.dims > 0 ? `(当前维度 ${emb.dims})` : ''}</span>
              </label>
              <button type="button" class="ttm-btn ttm-btn-sm" id="ttm-emb-test">测试并探测维度</button>
            </div>
            <div style="margin-bottom:10px;">
              <label class="ttm-field-inline" title="默认仅对 L2 纪事与事实调用向量接口，L1 原文切片走零费用本地倒排+BM25；仅当需要无共同词纯语义搜原文时再勾选">
                <input type="checkbox" class="ttm-switch" id="ttm-emb-raw-chunks" ${emb.embedRawChunks ? 'checked' : ''}>
                <span>对 L1 原文切片也生成向量（默认关，可大幅节省 Embedding 额度）</span>
              </label>
            </div>
            <div class="ttm-grid-2">
              <label class="ttm-field">
                <span>向量接口格式</span>
                <select id="ttm-emb-format">
                  <option value="openai" ${emb.format === 'openai' ? 'selected' : ''}>OpenAI 兼容</option>
                  <option value="gemini" ${emb.format === 'gemini' ? 'selected' : ''}>Google Gemini Embedding</option>
                </select>
              </label>
              <div class="ttm-field">
                <label for="ttm-emb-model">向量模型名称</label>
                <div style="display:flex;gap:6px;">
                  <input type="text" id="ttm-emb-model" style="flex:1" placeholder="如 BAAI/bge-m3" value="${esc(emb.model)}">
                  <button type="button" class="ttm-btn ttm-btn-sm" id="ttm-emb-fetch-models">拉取模型</button>
                </div>
                ${this.renderModelSelectHtml('ttm-emb-model-select', this.fetchedModels.embedding, emb.model)}
              </div>
              <label class="ttm-field">
                <span>向量 Base URL（留空复用后勤地址）</span>
                <input type="text" id="ttm-emb-url" placeholder="留空复用后勤地址" value="${esc(emb.baseUrl)}">
              </label>
              <label class="ttm-field">
                <span>向量 API Key（留空复用后勤密钥）</span>
                <input type="password" id="ttm-emb-key" placeholder="留空复用后勤密钥" value="${esc(emb.apiKey)}">
              </label>
            </div>

            ${integrity ? (() => {
              let tone = 'muted';
              let diagText = '';
              if (vecSync.running) {
                diagText = vecSync.text || '正在后台核验并同步已有索引...';
              } else if (embDraftDirty) {
                tone = 'warn';
                diagText = '向量或 L1 设置有未保存更改，请先点击「保存全部接口设置」。';
              } else if (embError) {
                tone = 'danger';
                diagText = embError;
              } else if (!savedEmb.enabled) {
                tone = 'muted';
                diagText = integrity.missingTotal > 0
                  ? `当前未开启语义向量接口；本地 BM25 与图谱索引有 ${integrity.missingTotal} 条待同步。`
                  : verified(integrity) ? '当前未开启语义向量接口；以上记录均已建立本地 BM25 与图谱关系索引（零额外 API 费用）。'
                    : '当前使用本地检索，索引尚待核验。';
              } else if (!integrity.validDims) {
                tone = 'warn';
                diagText = '已勾选启用向量检索但尚未探测维度，请先点击右上角「测试并探测维度」。';
              } else if (integrity.totalExpected === 0) {
                tone = 'muted';
                diagText = excludedHidden ? '当前没有可入索引的归档记忆。' : '当前存档尚无已归档记忆，归档对话后将自动生成向量。';
              } else if (integrity.missingTotal > 0) {
                if (integrity.vectorMissing === 0 && integrity.migratingCount > 0) {
                  tone = 'muted';
                  diagText = `检测到 ${integrity.migratingCount} 条旧版索引待本地格式迁移（复用已有向量，不重复扣费），点击「补齐缺漏」或等待同步完成。`;
                } else if (integrity.vectorMissing === 0 && !integrity.embedRawChunks) {
                  tone = 'muted';
                  diagText = `有 ${integrity.missingTotal} 条本地原文切片待建立 BM25 索引（不消耗向量额度）。`;
                } else {
                  tone = 'warn';
                  diagText = `检测到 ${integrity.vectorMissing || integrity.missingTotal} 条记录待生成向量（可能因接口限流波动或手动暂停），点击「补齐缺漏」仅增量计算漏项。`;
                }
              } else if (integrity.needsVerify) {
                tone = 'muted';
                diagText = '上次索引同步未完成核验标记，可点击「核验并同步」快速校验（复用已有向量，不重复扣费）。';
              } else if (!verified(integrity)) {
                diagText = `已有 ${integrity.totalIndexed} 条入库，索引尚待核验。`;
              } else if (excludedHidden) {
                tone = 'muted';
                diagText = `可索引记录已入库 ${integrity.totalIndexed}/${integrity.totalExpected}。`;
              } else {
                tone = 'ok';
                diagText = `索引完整无缺漏（模型 ${integrity.model || savedEmb.model || '当前模型'} · ${integrity.dim} 维 · 共 ${integrity.totalIndexed} 条已入库${integrity.embedRawChunks ? '' : '，原文切片走本地索引免扣费'}）。`;
              }

              return `
                <div class="ttm-vec-panel" id="ttm-vec-panel">
                  <div class="ttm-vec-head">
                    <span class="ttm-vec-title">存档向量索引 · 此聊天</span>
                    <span class="ttm-muted">${savedEmb.enabled && integrity.validDims ? `维度 ${integrity.dim}` : '本地检索模式'}</span>
                  </div>
                  <div class="ttm-vec-stats">
                    <span>纪事向量 <strong>${integrity.episodes.indexed} / ${integrity.episodes.expected}</strong></span>
                    <span class="ttm-vec-sep">·</span>
                    <span>关系事实 <strong>${integrity.facts.indexed} / ${integrity.facts.expected}</strong></span>
                    <span class="ttm-vec-sep">·</span>
                    <span>原文切片${integrity.embedRawChunks ? '向量' : '(本地)'} <strong>${integrity.rawChunksEnabled ? `${integrity.chunks.indexed} / ${integrity.chunks.expected}` : '已关闭'}</strong></span>
                  </div>
                  <div class="ttm-vec-status" id="ttm-vec-integrity" data-tone="${tone}">${esc(diagText)}</div>
                  ${integrity.unloadedCount > 0 ? `<div class="ttm-vec-status" data-tone="warn">另有 ${integrity.unloadedCount} 条记录的来源楼层尚未加载，请加载完整聊天后核验。</div>` : ''}
                  ${excludedHidden ? `<div class="ttm-vec-status" data-tone="warn">另有 ${integrity.excludedHiddenEpisodes} 条纪事、${integrity.excludedHiddenFacts} 条事实因来源楼层处于未接管的灰色隐藏状态而被跳过（未入索引也不会被召回）。</div>` : ''}
                  ${vecSync.running ? `
                    <div class="ttm-vec-progress" id="ttm-vec-progress">
                      <div class="ttm-vec-bar">
                        <div class="ttm-vec-bar-fill" id="ttm-vec-prog-fill" style="width:${Number.isFinite(Number(vecSync.pct)) ? Math.max(0, Math.min(100, Number(vecSync.pct))) : 0}%"></div>
                      </div>
                      <span class="ttm-vec-prog-label" id="ttm-vec-prog-text">${esc(vecSync.text || '正在同步向量...')}</span>
                    </div>
                  ` : ''}
                  <div class="ttm-vec-actions">
                    <button type="button" class="ttm-btn ${integrity.missingTotal > 0 ? 'ttm-btn-primary' : ''}" id="ttm-vec-repair" ${this.adoptionBusy || vecSync.running || embDraftDirty || (savedEmb.enabled && !integrity.validDims) ? 'disabled' : ''}>
                      ${integrity.missingTotal > 0 ? `补齐缺漏 (${integrity.missingTotal})` : '修复全文索引'}
                    </button>
                    ${integrity.adoptableFloorCount > 0 ? `<button type="button" class="ttm-btn" id="ttm-vec-adopt" ${this.adoptionBusy || vecSync.running || embDraftDirty ? 'disabled' : ''}>接管隐藏楼并补建索引 (${integrity.adoptableFloorCount})</button>` : ''}
                    <button type="button" class="ttm-btn" id="ttm-emb-rebuild" ${this.adoptionBusy || vecSync.running || embDraftDirty || (savedEmb.enabled && !integrity.validDims) ? 'disabled' : ''}>完整重建</button>
                    ${vecSync.running ? '<button type="button" class="ttm-btn ttm-btn-danger" id="ttm-vec-cancel">取消同步</button>' : ''}
                  </div>
                </div>
              `;
            })() : `
              <div style="margin-top:10px;display:flex;justify-content:flex-end;">
                <button type="button" class="ttm-btn" id="ttm-emb-rebuild" disabled>完整重建（需先打开存档）</button>
              </div>
            `}
          </div>
        </details>

        <details class="ttm-disclosure" id="ttm-disc-rerank" ${rerankOpen ? 'open' : ''}>
          <summary>
            <span>候选二次精排 (Reranker)</span>
            <span class="ttm-disclosure-meta">${rerank.enabled ? '已开启' : '未开启'}</span>
          </summary>
          <div class="ttm-disclosure-body">
            <div style="margin-bottom:10px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
              <label class="ttm-field-inline">
                <input type="checkbox" class="ttm-switch" id="ttm-rerank-enabled" ${rerank.enabled ? 'checked' : ''}>
                <span>启用 Reranker 二次精排</span>
              </label>
              <button type="button" class="ttm-btn ttm-btn-sm" id="ttm-rerank-test">测试重排连接</button>
            </div>
            <div class="ttm-grid-3">
              <label class="ttm-field">
                <span>重排 Base URL（留空复用上方地址）</span>
                <input type="text" id="ttm-rerank-url" placeholder="留空复用上方地址" value="${esc(rerank.baseUrl)}">
              </label>
              <label class="ttm-field">
                <span>重排 API Key（留空复用上方密钥）</span>
                <input type="password" id="ttm-rerank-key" placeholder="留空复用上方密钥" value="${esc(rerank.apiKey)}">
              </label>
              <div class="ttm-field">
                <label for="ttm-rerank-model">重排模型名称</label>
                <div style="display:flex;gap:6px;">
                  <input type="text" id="ttm-rerank-model" style="flex:1" placeholder="如 BAAI/bge-reranker-v2-m3" value="${esc(rerank.model)}">
                  <button type="button" class="ttm-btn ttm-btn-sm" id="ttm-rerank-fetch-models">拉取模型</button>
                </div>
                ${this.renderModelSelectHtml('ttm-rerank-model-select', this.fetchedModels.rerank, rerank.model)}
              </div>
            </div>
          </div>
        </details>
      </section>

      ${this.ctrl.ledger ? `
        <section class="ttm-section">
          <div class="ttm-section-head">
            <div>
              <h3>存档补建与备份</h3>
              <p class="ttm-section-desc" id="ttm-bf-watermark">进度：已归档 ${Math.max(0, this.ctrl.ledger.lastExtractedTurn + 1)} / ${Math.max(0, this.ctrl.getCurrentTurnIndex() + 1)} 楼 · 共 ${this.ctrl.ledger.episodes.length} 条事件</p>
            </div>
          </div>

          <div class="ttm-backup-row">
            <span class="ttm-muted">本地备份与世界书导出</span>
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" class="ttm-btn" id="ttm-export-json">导出记忆备份 JSON</button>
              <button type="button" class="ttm-btn" id="ttm-export-wi">导出为世界书 JSON</button>
              <button type="button" class="ttm-btn" id="ttm-import-json-btn">导入记忆备份 JSON</button>
              <input type="file" id="ttm-import-json-file" accept=".json,application/json" style="display:none;">
            </div>
          </div>

          <div style="display:flex;gap:16px;align-items:center;flex-wrap:wrap;padding:12px 0;">
            <label class="ttm-field-inline" style="gap:6px;">
              <span>每批扫描楼层</span>
              <input type="number" id="ttm-bf-batch" min="2" max="25" value="${esc(this.backfillState.batchSize ?? 8)}" style="width:68px;">
            </label>
            <label class="ttm-field-inline" title="无法区分旧插件隐藏与手动 /hide 的私密楼层">
              <input type="checkbox" class="ttm-switch" id="ttm-bf-include-hidden" ${this.backfillState.includeHidden ? 'checked' : ''}>
              <span>包含隐藏楼层（含手动 /hide）</span>
            </label>
          </div>

          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
            <button type="button" class="ttm-btn ttm-btn-primary" id="ttm-bf-start" ${this.backfillState.running ? 'disabled' : ''}>继续补齐旧楼层</button>
            <button type="button" class="ttm-btn" id="ttm-bf-stop" ${!this.backfillState.running ? 'disabled' : ''}>停止扫描</button>
            <button type="button" class="ttm-btn ttm-btn-danger" id="ttm-reset-ledger" ${this.backfillState.running || this.adoptionBusy ? 'disabled' : ''} style="margin-left:auto;">
              ${isResetArmed ? '再次点击确认清空全部记忆' : '清空当前存档全部记忆'}
            </button>
          </div>

          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:12px;padding-top:12px;border-top:1px solid var(--ttm-line);">
            <span class="ttm-muted">指定区间重扫：</span>
            <input type="number" id="ttm-bf-range-start" min="1" placeholder="起始楼" value="${esc(this.backfillState.rangeStart || 1)}" style="width:80px;">
            <span class="ttm-muted">–</span>
            <input type="number" id="ttm-bf-range-end" min="1" placeholder="结束楼" value="${esc(this.backfillState.rangeEnd || Math.max(1, this.ctrl.getCurrentTurnIndex() + 1))}" style="width:80px;">
            <button type="button" class="ttm-btn" id="ttm-bf-rescan-range" ${this.backfillState.running ? 'disabled' : ''}>重新提炼该区间</button>
            <button type="button" class="ttm-btn" id="ttm-bf-parallel" ${this.backfillState.running ? 'disabled' : ''} title="只补录所选区间，跳过手动隐藏楼层，不重扫主线或向量">补录区间平行记忆</button>
          </div>
          <div id="ttm-bf-progress" class="ttm-muted" style="margin-top:8px;">${esc(this.backfillState.text)}</div>
          <details class="ttm-disclosure" id="ttm-disc-parallel" ${this.openDisclosures.parallel ? 'open' : ''}>
            <summary>已记录平行视角<span class="ttm-disclosure-meta" id="ttm-par-count">${ledger.parallelRecords?.length || 0} 条</span></summary>
            <div class="ttm-disclosure-body" id="ttm-par-list" style="max-height:320px;overflow:auto;"></div>
          </details>
        </section>

        <section class="ttm-section" style="padding-top:8px;">
          <details class="ttm-disclosure" id="ttm-disc-preview" ${previewOpen ? 'open' : ''}>
            <summary>
              <span>本轮记忆注入预览</span>
              <span class="ttm-disclosure-meta">${lastPreview ? `约 ${esc(lastPreview.totalTokens ?? lastPreview.tokens)} tokens${lastPreview.stableTokens ? ` (稳定 ${esc(lastPreview.stableTokens)} + 动态 ${esc(lastPreview.tokens)})` : ''} · Depth ${esc(lastPreview.depth)}` : '点击展开试算'}</span>
            </summary>
            <div class="ttm-disclosure-body">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
                <div class="ttm-chip-list">
                  ${lastPreview ? (() => {
                    const rr = lastPreview.rerankReport;
                    const rrTag = !rr || rr.status === 'off'
                      ? '<span class="ttm-badge">Reranker 未开启 · 本地 RRF 排序</span>'
                      : rr.status === 'applied'
                        ? `<span class="ttm-tag ttm-tag-accent">Reranker 已生效 (${esc(rr.model)}) · 保留 ${esc(rr.keptEpisodes)} 事件 / ${esc(rr.keptChunks)} 切片 · 最高分 ${esc(rr.topScore)}</span>`
                        : rr.status === 'error'
                          ? `<span class="ttm-tag ttm-tag-warn">Reranker 异常已回退 RRF：${esc(rr.error)}</span>`
                          : `<span class="ttm-badge">Reranker 待命 (${esc(rr.model)})</span>`;
                    return `${rrTag}<span class="ttm-badge">召回纪事 ${(lastPreview.episodes || []).length} 条</span><span class="ttm-badge">原文切片 ${settings.enableRawChunkFallback !== false ? `${(lastPreview.rawChunks || []).length} 段` : '已关闭'}</span>`;
                  })() : '<span class="ttm-muted">尚未生成本轮注入快照</span>'}
                </div>
                <button type="button" class="ttm-btn ttm-btn-sm" id="ttm-preview-now">试算本轮召回预览</button>
              </div>
              <pre class="ttm-preview-box">${esc(
                lastPreview
                  ? [lastPreview.stableText, lastPreview.text].filter(Boolean).join('\n\n') || '（当前存档尚无已注入记忆）'
                  : '点击「试算本轮召回预览」或发送一条消息即可检视实际注入给主模型的记忆文本。',
              )}</pre>
            </div>
          </details>

          <details class="ttm-disclosure" id="ttm-disc-db" ${dbOpen ? 'open' : ''}>
            <summary>
              <span>TriviumDB 底层透视</span>
              <span class="ttm-disclosure-meta">${this.dbInspection ? `${esc(this.dbInspection.stats?.nodeCount ?? 0)} 节点 · ${esc(this.dbInspection.stats?.graph?.edgeCount ?? 0)} 连线` : '点击展开检视'}</span>
            </summary>
            <div class="ttm-disclosure-body">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px;">
                <span class="ttm-muted">${this.dbInspection ? `存储路径：${esc(this.dbInspection.physicalDirHint)}` : '直连 tt-server 本地原生图谱与向量引擎'}</span>
                <button type="button" class="ttm-btn ttm-btn-sm" id="ttm-inspect-db">刷新数据库统计</button>
              </div>
              ${this.dbInspection ? `
                <div class="ttm-chip-list" style="margin-bottom:10px;">
                  <span class="ttm-tag ttm-tag-accent">总节点 ${esc(this.dbInspection.stats?.nodeCount ?? 0)}</span>
                  <span class="ttm-tag">图谱连线 ${esc(this.dbInspection.stats?.graph?.edgeCount ?? 0)}</span>
                  <span class="ttm-badge">维度 ${esc(this.dbInspection.stats?.dim ?? 1)}</span>
                  <span class="ttm-badge">纪事 ${esc(this.dbInspection.breakdown?.episodes ?? 0)}</span>
                  <span class="ttm-badge">事实 ${esc(this.dbInspection.breakdown?.facts ?? 0)}</span>
                  <span class="ttm-badge">实体 ${esc(this.dbInspection.breakdown?.entities ?? 0)}</span>
                  <span class="ttm-badge">切片 ${esc(this.dbInspection.breakdown?.rawChunks ?? 0)}</span>
                  <span class="ttm-badge">${((Number(this.dbInspection.stats?.estimatedMemoryBytes) || 0) / 1024).toFixed(1)} KB</span>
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
                          <div style="font-size:12px;display:flex;flex-wrap:wrap;gap:6px;align-items:center;">
                            <span class="ttm-badge">#${esc(n.id)}</span>
                            <span class="ttm-tag">${esc(kind)}</span>
                            <span class="ttm-muted">${esc(n.edgeCount)} 连线</span>
                            <span>${esc(String(desc).slice(0, 140))}</span>
                          </div>
                        </div>
                      `;
                    }).join('')}
                  </div>
                ` : '<div class="ttm-empty-hint">当前数据库暂无节点，归档至少一批对话后即可在此检视。</div>'}
              ` : '<div class="ttm-empty-hint">点击「刷新数据库统计」即可检视当前存档在 TriviumDB 中的底层图节点与原文切片。</div>'}
            </div>
          </details>
        </section>
      ` : ''}
    `;

    const bindDisclosure = (selector, key) => {
      const el = container.querySelector(selector);
      el?.addEventListener?.('toggle', () => {
        this.openDisclosures[key] = Boolean(el.open);
      });
    };
    bindDisclosure('#ttm-disc-emb', 'emb');
    bindDisclosure('#ttm-disc-rerank', 'rerank');
    bindDisclosure('#ttm-disc-preview', 'preview');
    bindDisclosure('#ttm-disc-db', 'db');
    const ignoreInput = container.querySelector('#ttm-ignore-tags');
    const tagsInput = container.querySelector('#ttm-par-tags');
    const showTagWarning = () => {
      const tags = normalizeIgnoreTags(tagsInput.value);
      const active = effectiveParallelTags({ ignoreTags: ignoreInput.value, parallelMemory: { tags } });
      const missing = tags.filter(tag => !active.includes(tag));
      container.querySelector('#ttm-par-warning').textContent = missing.length ? ` ${missing.join('、')} 尚未列入忽略标签，暂不生效。` : '';
    };
    ignoreInput.addEventListener('input', showTagWarning);
    tagsInput.addEventListener('input', showTagWarning);
    showTagWarning();

    const collectDraftSettings = () => {
      const useProxy = container.querySelector('#ttm-logi-proxy').checked;
      const logiUrl = container.querySelector('#ttm-logi-url').value.trim();
      const logiKey = container.querySelector('#ttm-logi-key').value.trim();
      // Keep blank sub-API URL/key empty in stored config so inheritance stays live at runtime
      const embUrl = container.querySelector('#ttm-emb-url').value.trim();
      const embKey = container.querySelector('#ttm-emb-key').value.trim();
      const rerankUrl = container.querySelector('#ttm-rerank-url').value.trim();
      const rerankKey = container.querySelector('#ttm-rerank-key').value.trim();

      return {
        ...settings,
        enabled: container.querySelector('#ttm-global-enabled').checked,
        ignoreTags: normalizeIgnoreTags(container.querySelector('#ttm-ignore-tags').value),
        parallelMemory: {
          enabled: container.querySelector('#ttm-par-enabled').checked,
          tags: normalizeIgnoreTags(tagsInput.value),
          injectionEnabled: container.querySelector('#ttm-par-inject').checked,
          maxTokens: normalizeParallelBudget(container.querySelector('#ttm-par-budget').value),
        },
        memoryScale: container.querySelector('#ttm-memory-scale')?.value || settings.memoryScale || 'standard',
        autoChapterLlm: container.querySelector('#ttm-auto-chapter-llm')
          ? container.querySelector('#ttm-auto-chapter-llm').checked
          : settings.autoChapterLlm !== false,
        autoSleepConsolidation: container.querySelector('#ttm-auto-sleep-cons')
          ? container.querySelector('#ttm-auto-sleep-cons').checked
          : settings.autoSleepConsolidation !== false,
        experimentalQueryRewrite: container.querySelector('#ttm-exp-query-rewrite')
          ? container.querySelector('#ttm-exp-query-rewrite').checked
          : Boolean(settings.experimentalQueryRewrite),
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
          reasoningEffort: container.querySelector('#ttm-logi-reasoning').value,
          maxTokens: normalizeMaxTokens(container.querySelector('#ttm-logi-max-tokens').value),
        },
        embeddingApi: {
          ...settings.embeddingApi,
          enabled: container.querySelector('#ttm-emb-enabled').checked,
          embedRawChunks: container.querySelector('#ttm-emb-raw-chunks')
            ? container.querySelector('#ttm-emb-raw-chunks').checked
            : Boolean(settings.embeddingApi?.embedRawChunks),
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

    this.collectDraftSettings = collectDraftSettings;
    const resolveDraftRerank = (draft) => resolveEffectiveSubApi(
      draft.rerankApi,
      resolveDraftEmb(draft),
      draft.logisticsApi,
    );

    // Drafts must never mutate live generation settings before explicit Save succeeds.
    const applyDraftBackToSettingsMemory = (draft) => {
      this.settingsDraft = draft;
      container.querySelectorAll?.('[data-ttm-draft]:not([id^="ttm-bf-"])').forEach(field => field.removeAttribute('data-ttm-draft'));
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
      this.setStatus('正在拉取后勤模型列表...');
      try {
        const models = await this.ctrl.fetchModelsForDraft(draft.logisticsApi, 'chat');
        this.fetchedModels.chat = models;
        if (models[0] && !draft.logisticsApi.model) {
          draft.logisticsApi.model = models[0];
        }
        this.setStatus(`已拉取 ${models.length} 个模型，可在输入框下方下拉选择`);
        this.refreshIfOpen();
      } catch (err) {
        this.setStatus(`拉取后勤模型失败：${err.message}`);
      }
    });

    container.querySelector('#ttm-emb-fetch-models')?.addEventListener('click', async () => {
      const draft = collectDraftSettings();
      applyDraftBackToSettingsMemory(draft);
      this.openDisclosures.emb = true;
      this.setStatus('正在拉取向量 Embedding 模型列表...');
      try {
        const models = await this.ctrl.fetchModelsForDraft(resolveDraftEmb(draft), 'embedding');
        this.fetchedModels.embedding = models;
        if (models[0] && !draft.embeddingApi.model) {
          draft.embeddingApi.model = models[0];
        }
        this.setStatus(`已拉取 ${models.length} 个模型，可在下方下拉框选择`);
        this.refreshIfOpen();
      } catch (err) {
        this.setStatus(`拉取向量模型失败：${err.message}`);
      }
    });

    container.querySelector('#ttm-rerank-fetch-models')?.addEventListener('click', async () => {
      const draft = collectDraftSettings();
      applyDraftBackToSettingsMemory(draft);
      this.openDisclosures.rerank = true;
      this.setStatus('正在拉取重排 Reranker 模型列表...');
      try {
        const models = await this.ctrl.fetchModelsForDraft(resolveDraftRerank(draft), 'rerank');
        this.fetchedModels.rerank = models;
        if (models[0] && !draft.rerankApi.model) {
          draft.rerankApi.model = models[0];
        }
        this.setStatus(`已拉取 ${models.length} 个模型，可在下方下拉框选择`);
        this.refreshIfOpen();
      } catch (err) {
        this.setStatus(`拉取重排模型失败：${err.message}`);
      }
    });

    const withBusyButton = async (btn, busyLabel, fn) => {
      if (this.apiActionBusy) return;
      this.apiActionBusy = true;
      const prevText = btn?.textContent;
      if (btn) {
        btn.disabled = true;
        if (prevText && busyLabel) btn.textContent = busyLabel;
      }
      try {
        return await fn();
      } finally {
        this.apiActionBusy = false;
        if (btn) {
          btn.disabled = false;
          if (prevText && busyLabel) btn.textContent = prevText;
        }
        if (this.pendingBackgroundRefresh && !this.isUserEditingInput()) {
          this.refreshIfOpen();
        }
      }
    };

    const logiTestBtn = container.querySelector('#ttm-logi-test');
    logiTestBtn?.addEventListener('click', () => withBusyButton(logiTestBtn, '测试中...', async () => {
      const draft = collectDraftSettings();
      this.setStatus('正在测试后勤模型连接（最长等待 15 秒）...');
      try {
        const res = await this.ctrl.testLogisticsDraft(draft.logisticsApi);
        this.setStatus(`后勤模型连接成功，响应预览：${res.preview}`);
      } catch (err) {
        this.setStatus(`后勤模型连接失败：${err.message}`);
      }
    }));

    const embTestBtn = container.querySelector('#ttm-emb-test');
    embTestBtn?.addEventListener('click', () => withBusyButton(embTestBtn, '探测维度中...', async () => {
      const draft = collectDraftSettings();
      applyDraftBackToSettingsMemory(draft);
      this.openDisclosures.emb = true;
      this.setStatus('正在测试向量接口并探测维度（最长等待 15 秒）...');
      try {
        const testedEmb = resolveDraftEmb(draft);
        const res = await this.ctrl.testEmbeddingDraft(testedEmb);
        // Test button only probes dimensions and updates draft; NEVER auto-enable or trigger full-archive embedding (#18)!
        const nextEmb = { ...draft.embeddingApi, dims: res.dims };
        this.settingsDraft = { ...draft, embeddingApi: nextEmb };
        this.setStatus(nextEmb.enabled
          ? `向量接口连接成功（维度 ${res.dims}），已回填维度，请点击「保存全部接口设置」生效`
          : `向量接口连接成功（维度 ${res.dims}），已回填维度；如需启用请勾选开关并点击「保存全部接口设置」`);
        this.refreshIfOpen();
      } catch (err) {
        this.setStatus(`向量连接失败：${err.message}`);
      }
    }));

    const rerankTestBtn = container.querySelector('#ttm-rerank-test');
    rerankTestBtn?.addEventListener('click', () => withBusyButton(rerankTestBtn, '测试重排中...', async () => {
      const draft = collectDraftSettings();
      applyDraftBackToSettingsMemory(draft);
      this.openDisclosures.rerank = true;
      this.setStatus('正在测试重排 Reranker 接口（最长等待 15 秒）...');
      try {
        const testedRerank = resolveDraftRerank(draft);
        const res = await this.ctrl.testRerankDraft(testedRerank);
        this.settingsDraft = { ...draft, rerankApi: { ...draft.rerankApi } };
        this.setStatus(draft.rerankApi.enabled
          ? `重排接口连接成功（相关性得分 ${res.topScore}），请点击「保存全部接口设置」生效`
          : `重排接口连接成功（相关性得分 ${res.topScore}）；如需启用请勾选开关并点击「保存全部接口设置」`);
        this.refreshIfOpen();
      } catch (err) {
        this.setStatus(`重排连接失败：${err.message}`);
      }
    }));

    const saveApiBtn = container.querySelector('#ttm-save-api');
    saveApiBtn?.addEventListener('click', () => withBusyButton(saveApiBtn, '保存中...', async () => {
      const draft = collectDraftSettings();
      applyDraftBackToSettingsMemory(draft);
      try {
        const prevEffective = resolveEffectiveSubApi(this.ctrl.settings.embeddingApi, this.ctrl.settings.logisticsApi);
        const nextEffective = resolveDraftEmb(draft);
        const profileChanged = ['baseUrl', 'model', 'format'].some((key) => prevEffective[key] !== nextEffective[key]);
        if (draft.embeddingApi.enabled && (profileChanged || (!draft.embeddingApi.dims && this.vectorSettingsChanged(draft)))) {
          this.setStatus('正在校验向量维度...');
          const res = await this.ctrl.testEmbeddingDraft(nextEffective);
          draft.embeddingApi.dims = res.dims;
        }
        await this.ctrl.updateSettings(draft);
        this.settingsDraft = null;
        this.setStatus('接口配置已全局保存');
        this.refreshIfOpen();
      } catch (err) {
        this.setStatus(`接口配置未保存：${err.message}`);
      }
    }));

    container.querySelector('#ttm-vec-repair')?.addEventListener('click', async () => {
      if (this.adoptionBusy || !this.isCurrentChatContext(chatEpoch, ledger) || !this.checkVectorDraft()) return;
      this.openDisclosures.emb = true;
      this.setStatus('');
      try {
        const res = await this.ctrl.repairVectorIndexNow?.();
        if (!this.isCurrentChatContext(chatEpoch, ledger)) return;
        this.setStatus(verified(res)
          ? `缺漏补齐完成，当前共 ${res.totalIndexed} 条索引完整入库`
          : '索引补齐任务已结束');
      } catch (err) {
        if (!this.isCurrentChatContext(chatEpoch, ledger)) return;
        if (/已取消/.test(String(err?.message || ''))) {
          this.setStatus('已停止向量同步，已完成批次已保留，可随时点击「补齐缺漏」继续');
        } else {
          this.setStatus(`补齐缺漏失败：${err.message}`);
        }
      }
      this.refreshIfOpen();
    });

    const adoptBtn = container.querySelector('#ttm-vec-adopt');
    adoptBtn?.addEventListener('click', async () => {
      if (this.adoptionBusy || this.apiActionBusy || !this.isCurrentChatContext(chatEpoch, ledger) || !this.checkVectorDraft()) return;
      if (!window.confirm('仅给已归档纪事和现行事实来源范围内的灰楼补打托管标记，楼层保持隐藏，但其内容可被索引和召回。不重新提炼，不消耗小秘书费用；启用向量接口时，补建缺失向量可能产生费用。\n\n若这些来源中含有手动 /hide 的私密楼，请点取消。确认接管吗？')) return;
      this.setStatus('');
      const task = Symbol();
      this.adoptionTask = task;
      this.clearResetConfirm();
      const cancelGen = this.ctrl.vectorSyncCancelGen;
      this.openDisclosures.emb = true;
      try {
        this.refreshIfOpen();
        const { adoptedFloors, synced } = await this.ctrl.adoptArchivedHiddenFloorsNow();
        if (!this.isCurrentChatContext(chatEpoch, ledger)) return;
        if (this.ctrl.vectorSyncCancelGen !== cancelGen) {
          this.setStatus(`已接管 ${adoptedFloors} 个灰楼，已停止向量同步，可稍后补齐缺漏。`);
          return;
        }
        const complete = synced && verified(this.ctrl.getVectorIndexIntegrity());
        this.setStatus(adoptedFloors ? `已接管 ${adoptedFloors} 个灰楼；${complete ? '索引已同步' : '索引尚未完成核验，请检查加载状态和配置'}。` : '没有可接管的已归档来源灰楼。');
      } catch (err) {
        if (!this.isCurrentChatContext(chatEpoch, ledger)) return;
        this.setStatus(`接管隐藏楼失败：${err.message}`);
      } finally {
        if (this.adoptionTask === task) {
          this.adoptionTask = null;
          if (this.isCurrentChatContext(chatEpoch, ledger)) this.refreshIfOpen();
        }
      }
    });

    container.querySelector('#ttm-vec-cancel')?.addEventListener('click', () => {
      this.ctrl.cancelVectorSync?.();
      this.setStatus('已停止向量同步，已完成批次已保留，可随时点击「补齐缺漏」继续');
      this.refreshIfOpen();
    });

    container.querySelector('#ttm-emb-rebuild')?.addEventListener('click', async () => {
      if (this.adoptionBusy || !this.isCurrentChatContext(chatEpoch, ledger) || !this.checkVectorDraft()) return;
      this.openDisclosures.emb = true;
      this.setStatus('');
      try {
        const res = await this.ctrl.rebuildVectorIndexNow();
        if (!this.isCurrentChatContext(chatEpoch, ledger)) return;
        this.setStatus(verified(res) ? `TriviumDB 向量索引完整重建完成（共 ${res.totalIndexed} 条）` : '索引重建已结束，仍有记录待核验');
      } catch (err) {
        if (!this.isCurrentChatContext(chatEpoch, ledger)) return;
        if (/已取消/.test(String(err?.message || ''))) {
          this.setStatus('已停止向量同步，已完成批次已保留，可随时点击「补齐缺漏」继续');
        } else {
          this.setStatus(`重建索引失败：${err.message}`);
        }
      }
      this.refreshIfOpen();
    });

    container.querySelector('#ttm-export-json')?.addEventListener('click', () => {
      try {
        const data = this.ctrl.exportLedgerBackup?.();
        if (!data) return;
        triggerBlobDownload(data.filename || 'tt-memory-backup.json', data.jsonText);
        this.setStatus(`已导出记忆备份：${data.filename || 'tt-memory-backup.json'}`);
      } catch (err) {
        this.setStatus(`导出备份失败：${err.message}`);
      }
    });

    container.querySelector('#ttm-export-wi')?.addEventListener('click', () => {
      try {
        const data = this.ctrl.exportAsWorldInfo?.();
        if (!data) return;
        triggerBlobDownload(data.filename || 'tt-memory-worldinfo.json', data.jsonText);
        this.setStatus(`已导出世界书 JSON：${data.filename || 'tt-memory-worldinfo.json'}`);
      } catch (err) {
        this.setStatus(`导出世界书失败：${err.message}`);
      }
    });

    const importFileInput = container.querySelector('#ttm-import-json-file');
    container.querySelector('#ttm-import-json-btn')?.addEventListener('click', () => {
      importFileInput?.click?.();
    });
    importFileInput?.addEventListener('change', async () => {
      const file = importFileInput.files?.[0];
      if (!file) return;
      const expectedEpoch = this.ctrl.chatEpoch;
      const expectedStableId = this.ctrl.stableId;
      this.setStatus(`正在导入记忆备份 ${file.name}...`);
      try {
        const text = await file.text();
        let res;
        try {
          res = await this.ctrl.importLedgerBackup?.(text, { expectedEpoch, expectedStableId });
        } catch (firstErr) {
          if (firstErr?.code === 'CROSS_CHAT_MISMATCH' && typeof window?.confirm === 'function') {
            const ok = window.confirm(`${firstErr.message}\n\n确认覆盖当前聊天存档的记忆吗？`);
            if (!ok) {
              this.setStatus('已取消跨存档覆盖导入');
              importFileInput.value = '';
              this.refreshIfOpen();
              return;
            }
            res = await this.ctrl.importLedgerBackup?.(text, { expectedEpoch, expectedStableId, allowCrossChat: true });
          } else {
            throw firstErr;
          }
        }
        this.setStatus(res?.message || `已导入记忆备份：${file.name}`);
      } catch (err) {
        this.setStatus(`导入记忆备份失败：${err.message}`);
      }
      importFileInput.value = '';
      this.refreshIfOpen();
    });

    const ensureLogisticsReadyBeforeScan = async (draft) => {
      if (JSON.stringify(draft.ignoreTags) !== JSON.stringify(this.ctrl.settings.ignoreTags)) {
        throw new Error('忽略标签已更改，请先点击「保存全部接口设置」。');
      }
      const savedLogi = this.ctrl.settings.logisticsApi;
      const logiDirty = ['source', 'format', 'useTtProxy', 'baseUrl', 'apiKey', 'model', 'reasoningEffort', 'maxTokens']
        .some((k) => savedLogi[k] !== draft.logisticsApi[k]);
      if (logiDirty) {
        if (draft.logisticsApi.source === 'custom' && !draft.logisticsApi.model) {
          throw new Error('请先在上方填写并保存「后勤模型名称」后再启动扫描');
        }
        await this.ctrl.updateSettings({
          ...this.ctrl.settings,
          enabled: draft.enabled,
          logisticsApi: draft.logisticsApi,
        });
      } else if (savedLogi.source === 'custom' && !savedLogi.model) {
        throw new Error('请先在上方配置「后勤模型接口」并填写模型名称');
      }
    };

    const updateLiveBackfillDom = (txt) => {
      this.backfillState.text = txt;
      this.setStatus(txt);
      const progEl = this.overlay?.querySelector('#ttm-bf-progress');
      if (progEl) progEl.textContent = txt;
      const wmEl = this.overlay?.querySelector('#ttm-bf-watermark');
      if (wmEl && this.ctrl.ledger) {
        wmEl.textContent = `进度：已归档 ${Math.max(0, this.ctrl.ledger.lastExtractedTurn + 1)} / ${Math.max(0, this.ctrl.getCurrentTurnIndex() + 1)} 楼 · 共 ${this.ctrl.ledger.episodes.length} 条事件`;
      }
    };

    const startScan = async (rescan) => {
      if (!ledger || !this.isCurrentChatContext(chatEpoch, ledger) || this.backfillState.running || this.adoptionBusy) return;
      const batchSize = Math.min(25, Math.max(2, Number(container.querySelector('#ttm-bf-batch').value) || 8));
      const includeHidden = Boolean(container.querySelector('#ttm-bf-include-hidden')?.checked);
      if (includeHidden && !this.checkVectorDraft()) return;
      const draft = includeHidden ? this.settingsDraft : collectDraftSettings();
      this.settingsDraft = draft;
      const rangeStart = Number(container.querySelector('#ttm-bf-range-start').value) || 1;
      const rangeEnd = Number(container.querySelector('#ttm-bf-range-end').value) || (this.ctrl.getCurrentTurnIndex() + 1);
      let checkHidden;
      if (includeHidden) {
        const chat = this.ctrl.getChatArray();
        const max = chat.length - 1;
        const { start, end } = rescan && rangeStart >= 1 && rangeStart <= rangeEnd && rangeStart <= chat.length
          ? planRescan(ledger, Math.floor(rangeStart) - 1, Math.floor(rangeEnd) - 1, max)
          : { start: ledger.lastExtractedTurn + 1, end: max };
        const hidden = new Map();
        for (let i = start; i <= end; i++) if (isAdoptableHidden(chat[i])) hidden.set(i, chat[i].mes);
        if (hidden.size && !window.confirm(`实际扫描范围 #${start + 1}–#${end + 1}，含 ${hidden.size} 个隐藏楼层。无法区分旧插件隐藏与手动 /hide。内容将发送给后勤模型，接管后可被索引、向量化和召回。\n\n若含私密楼层，请点取消。确认继续吗？`)) return;
        checkHidden = (lo, hi) => {
          const live = this.ctrl.getChatArray();
          for (let i = lo; i <= hi; i++) {
            if (isAdoptableHidden(live[i]) && hidden.get(i) !== live[i].mes) throw new Error('隐藏楼层已变动，请重新确认扫描范围');
          }
        };
      }
      const task = { batchSize, includeHidden, rangeStart, rangeEnd, running: true,
        text: rescan ? `准备重扫 #${rangeStart}–#${rangeEnd} 楼...` : '准备开始扫描...' };
      this.backfillState = task;
      const current = () => this.backfillState === task && this.ctrl.chatEpoch === chatEpoch;
      this.render();
      try {
        await ensureLogisticsReadyBeforeScan(draft);
        if (!current()) return;
        const options = { batchSize, includeHidden, checkHidden, expectedEpoch: chatEpoch, expectedLedger: ledger,
          onProgress: text => { if (current() && task.running) updateLiveBackfillDom(text); } };
        const stats = rescan
          ? await this.ctrl.rescanTurnRange({ ...options, startFloor: rangeStart, endFloor: rangeEnd })
          : await this.ctrl.runLegacyBackfill(options);
        if (!current()) return;
        task.text = rescan ? `区间 #${rangeStart}–#${rangeEnd} 重扫完成，新增或更新 ${stats.totalEpisodes} 条纪事。`
          : `补齐完成：共处理 ${stats.totalBatches} 批（${stats.totalEligible} 层对话），新增 ${stats.totalEpisodes} 条纪事、${stats.totalFacts} 条关系或事实。`;
        if (stats.totalParallel) task.text += ` 已记录 ${stats.totalParallel} 条平行视角。`;
        else if (stats.totalParallel === 0) task.text += ' 平行视角无新增记录。';
      } catch (err) {
        if (!current()) return;
        task.text = `${rescan ? '区间重扫中止' : '扫描未完成'}：${err?.message || err}`;
      }
      task.running = false;
      this.setStatus(task.text);
      this.refreshIfOpen();
    };
    container.querySelector('#ttm-bf-start')?.addEventListener('click', () => startScan(false));
    container.querySelector('#ttm-bf-rescan-range')?.addEventListener('click', () => startScan(true));

    const disclosure = container.querySelector('#ttm-disc-parallel');
    const renderParallelList = () => {
      const rows = ledger.parallelRecords || [];
      container.querySelector('#ttm-par-count').textContent = `${rows.length} 条`;
      this.openDisclosures.parallel = disclosure.open;
      if (!disclosure.open) return;
      container.querySelector('#ttm-par-list').innerHTML = rows.map(row => `
        <div style="display:flex;gap:10px;align-items:center;padding:8px 0;border-bottom:1px solid var(--ttm-hair);">
          <div style="flex:1;min-width:0;overflow-wrap:anywhere;">
            <span class="ttm-badge">#${esc(row.startTurn + 1)}–${esc(row.endTurn + 1)}</span> ${esc(row.location || '地点未明')} · ${esc(row.summary)}
            <div class="ttm-muted">明确知情者：${esc(row.knownBy.join('、') || '未明确')}</div>
          </div>
          <button type="button" class="ttm-btn ttm-btn-sm ttm-btn-danger" data-del-par="${esc(row.id)}">删除</button>
        </div>`).join('') || '<div class="ttm-muted">暂无平行记录</div>';
    };
    if (ledger && disclosure) {
      disclosure.addEventListener('toggle', renderParallelList);
      if (disclosure.open) renderParallelList();
      disclosure.addEventListener('click', async event => {
        const button = event.target.closest('[data-del-par]');
        if (!button || !this.isCurrentChatContext(chatEpoch, ledger) || !window.confirm('删除这条平行视角记录？')) return;
        try {
          await this.ctrl.deleteParallelRecord(button.dataset.delPar);
          if (!this.isCurrentChatContext(chatEpoch, ledger)) return;
          renderParallelList();
          this.setStatus('已删除平行视角记录');
        } catch (err) {
          if (this.isCurrentChatContext(chatEpoch, ledger)) this.setStatus(`删除失败：${err.message}`);
        }
      });
    }
    const parallelButton = container.querySelector('#ttm-bf-parallel');
    parallelButton?.addEventListener('click', () => withBusyButton(parallelButton, '补录中...', async () => {
      if (!ledger || !this.isCurrentChatContext(chatEpoch, ledger) || this.backfillState.running || this.adoptionBusy) return;
      const draft = collectDraftSettings();
      if (['ignoreTags', 'parallelMemory', 'logisticsApi'].some(key => JSON.stringify(draft[key]) !== JSON.stringify(this.ctrl.settings[key]))) {
        this.setStatus('标签、平行记忆或后勤接口尚未保存，请先点击「保存全部接口设置」。');
        return;
      }
      const start = Number(container.querySelector('#ttm-bf-range-start').value);
      const end = Number(container.querySelector('#ttm-bf-range-end').value);
      const task = { ...this.backfillState, rangeStart: start, rangeEnd: end, running: true, text: '准备补录平行记忆...' };
      this.backfillState = task;
      const current = () => this.backfillState === task && this.isCurrentChatContext(chatEpoch, ledger);
      const stop = container.querySelector('#ttm-bf-stop');
      const otherActions = ['#ttm-bf-start', '#ttm-bf-rescan-range', '#ttm-reset-ledger'].map(id => container.querySelector(id));
      for (const button of otherActions) button.disabled = true;
      stop.disabled = false;
      try {
        const { recordsCount } = await this.ctrl.backfillParallelRange(start - 1, end - 1, {
          onProgress: text => { if (current()) updateLiveBackfillDom(text); },
        });
        if (!current()) return;
        disclosure.open = true;
        renderParallelList();
        task.text = `区间 #${start}–#${end} 补录完成，新增或更新 ${recordsCount} 条平行视角。`;
      } catch (err) {
        task.text = `补录未完成：${err.message}`;
      } finally {
        task.running = false;
        stop.disabled = true;
        for (const button of otherActions) button.disabled = false;
        if (current() && stop.isConnected === false) this.refreshIfOpen();
        if (current()) updateLiveBackfillDom(task.text);
      }
    }));

    container.querySelector('#ttm-reset-ledger')?.addEventListener('click', async () => {
      if (this.adoptionBusy || this.backfillState.running) return;
      const curEpoch = this.ctrl.chatEpoch;
      const curSid = this.ctrl.stableId;
      const armedForThisChat = Boolean(
        this.confirmResetTarget
        && this.confirmResetTarget.epoch === curEpoch
        && this.confirmResetTarget.stableId === curSid,
      );
      if (!armedForThisChat) {
        this.clearResetConfirm();
        this.confirmResetTarget = { epoch: curEpoch, stableId: curSid };
        this.confirmResetTimer = setTimeout(() => {
          this.clearResetConfirm();
          this.refreshIfOpen();
        }, 4500);
        this.setStatus('请在 4 秒内再次点击确认按钮，以清空当前存档的全部记忆与索引');
        this.render();
        return;
      }
      this.clearResetConfirm();
      this.setStatus('正在清空当前存档记忆并恢复隐藏楼层...');
      try {
        const res = await this.ctrl.resetCurrentChatMemory();
        this.backfillState = { ...this.backfillState, running: false, text: '记忆已清空，可随时点击「继续补齐旧楼层」从 #1 楼重新归档。' };
        if (res.indexCleared === false) {
          const detail = [
            res.failedNamespaces?.length ? `仍有 ${res.failedNamespaces.length} 个旧索引空间未清除` : '',
            res.activeDbSynced === false ? '当前检索库重建未完成' : '',
          ].filter(Boolean).join('、');
          this.setStatus(`记忆账本已清空（恢复 ${res.restoredFloors} 层自动隐藏），但部分检索节点清理失败（${detail}），请稍后重试清空或重建索引`);
        } else {
          this.setStatus(`已清空当前存档全部记忆与检索节点，并恢复了 ${res.restoredFloors} 层自动隐藏对话`);
        }
      } catch (err) {
        this.setStatus(`清空记忆失败：${err.message}`);
      }
      this.refreshIfOpen();
    });

    container.querySelector('#ttm-bf-stop')?.addEventListener('click', () => {
      this.ctrl.stopLegacyBackfill();
      this.backfillState.text = '正在停止扫描，请等待当前批次结束...';
      const stopBtn = container.querySelector('#ttm-bf-stop');
      if (stopBtn) stopBtn.disabled = true;
      const progEl = this.overlay?.querySelector('#ttm-bf-progress');
      if (progEl) progEl.textContent = this.backfillState.text;
      this.setStatus(this.backfillState.text);
    });

    container.querySelector('#ttm-preview-now')?.addEventListener('click', async () => {
      this.openDisclosures.preview = true;
      this.setStatus('正在试算当前楼层的联想召回结果...');
      try {
        await this.ctrl.previewRecallNow();
        this.setStatus('本轮召回试算完成');
      } catch (err) {
        this.setStatus(`试算失败：${err.message}`);
      }
      this.refreshIfOpen();
    });

    container.querySelector('#ttm-inspect-db')?.addEventListener('click', async () => {
      this.openDisclosures.db = true;
      const reqId = ++this.inspectReqId;
      const epoch = this.ctrl.chatEpoch;
      const sid = this.ctrl.stableId;
      this.setStatus('正在读取 TriviumDB 节点与统计信息...');
      try {
        const snap = await this.ctrl.inspectDatabaseNow(25);
        if (this.inspectReqId !== reqId || this.ctrl.chatEpoch !== epoch || this.ctrl.stableId !== sid) return;
        this.dbInspection = snap;
        this.setStatus(`已加载 TriviumDB 底层快照（共 ${snap.stats?.nodeCount ?? 0} 个节点）`);
      } catch (err) {
        if (this.inspectReqId !== reqId || this.ctrl.chatEpoch !== epoch || this.ctrl.stableId !== sid) return;
        this.setStatus(`读取数据库状态失败：${err.message}`);
      }
      this.refreshIfOpen();
    });
  }
}
