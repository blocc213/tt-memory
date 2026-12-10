// Lightweight zero-dependency SVG force-directed character relationship graph.
// Supports node drag, click-to-inspect person or relationship edge, and trend color coding.

import { getActiveFactsAtTurn, resolveCanonicalName } from '../core/state.js';

const TREND_COLORS = {
  生死相托: '#e3b77a',
  亲密: '#d99a8f',
  信赖: '#8fb3d9',
  缓和: '#9cc4b2',
  陌生: '#7d838f',
  戒备: '#c9a25c',
  敌视: '#c97a6d',
  破裂: '#8a5a5a',
};

function colorForTrend(trend) {
  return TREND_COLORS[trend] || '#68707d';
}

export function buildGraphData(ledger, protagonistName = '', currentTurn = Infinity) {
  const nodeMap = new Map();
  const presentSet = new Set(
    (ledger.scene?.presentRoster || []).map((p) => resolveCanonicalName(ledger.aliases, p?.name)).filter(Boolean),
  );
  const protag = resolveCanonicalName(ledger.aliases, protagonistName);

  const ensureNode = (rawName) => {
    const name = resolveCanonicalName(ledger.aliases, rawName);
    if (!name) return null;
    if (!nodeMap.has(name)) {
      nodeMap.set(name, {
        id: name,
        label: name,
        isProtagonist: Boolean(protag && name === protag),
        isPresent: presentSet.has(name),
        degree: 0,
      });
    }
    return nodeMap.get(name);
  };

  for (const name of Object.keys(ledger.dossiers || {})) ensureNode(name);
  for (const p of ledger.scene?.presentRoster || []) ensureNode(p?.name);

  const activeRelations = getActiveFactsAtTurn(ledger, currentTurn)
    .filter((f) => f.isRelation && f.subject && f.target);

  // Pairwise edge aggregation so A->B and B->A render cleanly
  const pairMap = new Map();
  for (const rel of activeRelations) {
    const srcNode = ensureNode(rel.subject);
    const dstNode = ensureNode(rel.target);
    if (!srcNode || !dstNode || srcNode.id === dstNode.id) continue;

    srcNode.degree++;
    dstNode.degree++;

    const pairKey = JSON.stringify([srcNode.id, dstNode.id].sort());
    if (!pairMap.has(pairKey)) {
      pairMap.set(pairKey, {
        key: pairKey,
        a: srcNode.id,
        b: dstNode.id,
        relations: [],
      });
    }
    pairMap.get(pairKey).relations.push({
      ...rel,
      subject: srcNode.id,
      target: dstNode.id,
    });
  }

  return {
    nodes: Array.from(nodeMap.values()),
    edges: Array.from(pairMap.values()),
  };
}

export function renderRelationGraphSvg(container, ledger, {
  protagonistName = '',
  currentTurn = Infinity,
  selectedKey = '',
  onSelect = () => {},
  onDragStateChange = () => {},
} = {}) {
  if (container._ttmGraphResizeObserver) {
    try { container._ttmGraphResizeObserver.disconnect(); } catch { /* ignore */ }
    container._ttmGraphResizeObserver = null;
  }
  container.innerHTML = '';
  const { nodes, edges } = buildGraphData(ledger, protagonistName, currentTurn);

  if (nodes.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'ttm-empty-hint';
    empty.textContent = '暂无已归档人物关系（开始聊天触发记账或手动添加人物事实后自动生成关系网）';
    container.appendChild(empty);
    return;
  }

  let width = Math.max(240, Math.floor(container.clientWidth || 640));
  const height = 310;
  const cx = width / 2;
  const cy = height / 2;

  // Deterministic circular seed + 80 iterations of spring-repulsion relaxation
  nodes.forEach((n, idx) => {
    if (n.isProtagonist) {
      n.x = cx;
      n.y = cy;
    } else {
      const angle = (2 * Math.PI * idx) / Math.max(1, nodes.length);
      const radius = Math.min(width, height) * 0.34;
      n.x = cx + radius * Math.cos(angle);
      n.y = cy + radius * Math.sin(angle);
    }
    n.vx = 0;
    n.vy = 0;
  });

  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (let step = 0; step < 85; step++) {
    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const a = nodes[i];
        const b = nodes[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        const distSq = Math.max(120, dx * dx + dy * dy);
        const dist = Math.sqrt(distSq);
        const force = 5200 / distSq;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        a.vx -= fx;
        a.vy -= fy;
        b.vx += fx;
        b.vy += fy;
      }
    }
    for (const edge of edges) {
      const a = byId.get(edge.a);
      const b = byId.get(edge.b);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
      const targetLen = 145;
      const k = (dist - targetLen) * 0.045;
      const fx = (dx / dist) * k;
      const fy = (dy / dist) * k;
      a.vx += fx;
      a.vy += fy;
      b.vx -= fx;
      b.vy -= fy;
    }
    for (const n of nodes) {
      n.vx += (cx - n.x) * 0.012;
      n.vy += (cy - n.y) * 0.015;
      n.x = Math.max(54, Math.min(width - 54, n.x + n.vx * 0.35));
      n.y = Math.max(38, Math.min(height - 38, n.y + n.vy * 0.35));
      n.vx *= 0.55;
      n.vy *= 0.55;
    }
  }

  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('class', 'ttm-graph-svg');

  const edgeLayer = document.createElementNS(NS, 'g');
  const nodeLayer = document.createElementNS(NS, 'g');
  svg.append(edgeLayer, nodeLayer);

  const isCoarsePointer = Boolean(typeof window !== 'undefined' && window.matchMedia?.('(any-pointer: coarse)')?.matches);
  let activeGraphPointerId = null;
  const edgeEls = edges.map((edge) => {
    const primary = edge.relations[edge.relations.length - 1];
    const stroke = colorForTrend(primary?.trend);
    const isSelected = selectedKey === `edge:${edge.key}`;

    const g = document.createElementNS(NS, 'g');
    g.setAttribute('class', `ttm-graph-edge${isSelected ? ' is-selected' : ''}`);
    g.setAttribute('data-graph-key', `edge:${edge.key}`);
    g.setAttribute('tabindex', '0');
    g.setAttribute('role', 'button');
    g.setAttribute('aria-label', `${edge.a} 与 ${edge.b} 的关系演变`);

    const line = document.createElementNS(NS, 'line');
    line.setAttribute('stroke', stroke);
    line.setAttribute('stroke-width', isSelected ? '2.4' : '1.35');
    line.setAttribute('stroke-opacity', isSelected ? '0.98' : '0.68');

    const hitLine = document.createElementNS(NS, 'line');
    hitLine.setAttribute('stroke', 'transparent');
    hitLine.setAttribute('stroke-width', isCoarsePointer ? '24' : '14');

    const label = document.createElementNS(NS, 'text');
    label.setAttribute('class', 'ttm-graph-edge-label');
    label.setAttribute('text-anchor', 'middle');
    const summaryText = primary?.trend
      ? primary.trend
      : String(primary?.object || primary?.predicate || '').slice(0, 8);
    label.textContent = summaryText;

    const selectEdge = () => onSelect({ type: 'edge', key: `edge:${edge.key}`, a: edge.a, b: edge.b, relations: edge.relations });
    g.addEventListener('click', (ev) => {
      ev.stopPropagation();
      selectEdge();
    });
    g.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        selectEdge();
      }
    });

    g.append(line, hitLine, label);
    edgeLayer.appendChild(g);
    return { edge, line, hitLine, label };
  });

  const nodeEls = nodes.map((node) => {
    const isSelected = selectedKey === `node:${node.id}`;
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('class', `ttm-graph-node${isSelected ? ' is-selected' : ''}`);
    g.setAttribute('data-graph-key', `node:${node.id}`);
    g.setAttribute('tabindex', '0');
    g.setAttribute('role', 'button');
    g.setAttribute('aria-label', `人物档案：${node.label}`);

    const r = node.isProtagonist ? 21 : (node.isPresent ? 18 : 15);
    if (isSelected) {
      const halo = document.createElementNS(NS, 'circle');
      halo.setAttribute('r', String(r + 5));
      halo.setAttribute('fill', 'none');
      halo.setAttribute('stroke', '#8fb3d9');
      halo.setAttribute('stroke-opacity', '0.35');
      halo.setAttribute('stroke-width', '4');
      g.appendChild(halo);
    }

    const circle = document.createElementNS(NS, 'circle');
    circle.setAttribute('r', String(r));
    circle.setAttribute(
      'fill',
      node.isProtagonist ? '#26313f' : (node.isPresent ? '#212927' : '#1e2026'),
    );
    circle.setAttribute(
      'stroke',
      isSelected ? '#8fb3d9' : (node.isProtagonist ? '#8fb3d9' : (node.isPresent ? '#9cc4b2' : '#434854')),
    );
    circle.setAttribute('stroke-width', isSelected ? '1.8' : (node.isProtagonist ? '1.5' : '1.2'));

    const text = document.createElementNS(NS, 'text');
    text.setAttribute('class', 'ttm-graph-node-label');
    text.setAttribute('text-anchor', 'middle');
    text.setAttribute('dy', String(r + 14));
    text.textContent = node.label.length > 8 ? `${node.label.slice(0, 8)}…` : node.label;

    const badge = document.createElementNS(NS, 'text');
    badge.setAttribute('class', 'ttm-graph-node-inner');
    badge.setAttribute('text-anchor', 'middle');
    badge.setAttribute('dy', '4');
    badge.textContent = node.label.slice(0, 2);

    // Pointer drag + click distinction using SVG coordinate transform (single active pointer per graph)
    let downClientX = 0;
    let downClientY = 0;
    let grabOffsetX = 0;
    let grabOffsetY = 0;
    let moved = false;

    const toSvgPoint = (clientX, clientY) => {
      const ctm = typeof svg.getScreenCTM === 'function' ? svg.getScreenCTM() : null;
      if (ctm && typeof ctm.inverse === 'function') {
        const inv = ctm.inverse();
        return {
          x: inv.a * clientX + inv.c * clientY + inv.e,
          y: inv.b * clientX + inv.d * clientY + inv.f,
        };
      }
      const rect = svg.getBoundingClientRect();
      return {
        x: ((clientX - rect.left) * width) / Math.max(1, rect.width),
        y: ((clientY - rect.top) * height) / Math.max(1, rect.height),
      };
    };

    const endDrag = (pointerId) => {
      if (activeGraphPointerId !== pointerId) return;
      activeGraphPointerId = null;
      try {
        if (g.hasPointerCapture?.(pointerId)) g.releasePointerCapture(pointerId);
      } catch {
        // Ignore already-released capture
      }
      onDragStateChange(false);
    };

    const selectNode = () => onSelect({ type: 'node', key: `node:${node.id}`, name: node.id });
    g.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        selectNode();
      }
    });

    g.addEventListener('pointerdown', (ev) => {
      if (activeGraphPointerId !== null) return;
      if (ev.pointerType === 'mouse' && ev.button !== 0) return;
      activeGraphPointerId = ev.pointerId;
      downClientX = ev.clientX;
      downClientY = ev.clientY;
      moved = false;
      const pt = toSvgPoint(ev.clientX, ev.clientY);
      grabOffsetX = node.x - pt.x;
      grabOffsetY = node.y - pt.y;
      onDragStateChange(true);
      try { g.setPointerCapture?.(ev.pointerId); } catch { /* ignore */ }
    });
    g.addEventListener('pointermove', (ev) => {
      if (activeGraphPointerId !== ev.pointerId) return;
      if (!moved) {
        if (Math.hypot(ev.clientX - downClientX, ev.clientY - downClientY) <= 5) return;
        moved = true;
      }
      const pt = toSvgPoint(ev.clientX, ev.clientY);
      node.x = Math.max(36, Math.min(width - 36, pt.x + grabOffsetX));
      node.y = Math.max(28, Math.min(height - 34, pt.y + grabOffsetY));
      updatePositions();
    });
    g.addEventListener('pointerup', (ev) => {
      if (activeGraphPointerId !== ev.pointerId) return;
      const wasClick = !moved;
      if (wasClick) {
        selectNode();
      }
      endDrag(ev.pointerId);
    });
    g.addEventListener('pointercancel', (ev) => endDrag(ev.pointerId));
    g.addEventListener('lostpointercapture', (ev) => endDrag(ev.pointerId));

    g.append(circle, badge, text);
    nodeLayer.appendChild(g);
    return { node, g };
  });

  function updatePositions() {
    for (const { edge, line, hitLine, label } of edgeEls) {
      const a = byId.get(edge.a);
      const b = byId.get(edge.b);
      if (!a || !b) continue;
      for (const l of [line, hitLine]) {
        l.setAttribute('x1', String(a.x));
        l.setAttribute('y1', String(a.y));
        l.setAttribute('x2', String(b.x));
        l.setAttribute('y2', String(b.y));
      }
      label.setAttribute('x', String((a.x + b.x) / 2));
      label.setAttribute('y', String((a.y + b.y) / 2 - 6));
    }
    for (const { node, g } of nodeEls) {
      g.setAttribute('transform', `translate(${node.x},${node.y})`);
    }
  }

  updatePositions();
  container.appendChild(svg);

  // Adapt graph viewBox & node x-positions smoothly across phone rotation, iPad split-view, and desktop resize
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      const nextWidth = Math.max(240, Math.floor(container.clientWidth || 0));
      if (!nextWidth || Math.abs(nextWidth - width) < 4) return;
      const ratio = nextWidth / width;
      width = nextWidth;
      svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
      for (const n of nodes) {
        n.x = Math.max(36, Math.min(width - 36, n.x * ratio));
      }
      updatePositions();
    });
    ro.observe(container);
    container._ttmGraphResizeObserver = ro;
  }
}
