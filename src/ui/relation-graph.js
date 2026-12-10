// Apple-HIG inspired zero-dependency SVG relationship graph.
// Deterministic concentric orbit layout, curved quadratic edges, collision-free pill labels,
// hover/focus/selection emphasis, in-place selection updates, and smooth touch/pointer dragging.

import { getActiveFactsAtTurn, resolveCanonicalName } from '../core/state.js';

const TREND_COLORS = {
  生死相托: '#e5bd82',
  亲密: '#eb9b90',
  信赖: '#9bc7ff',
  缓和: '#8fd1b5',
  陌生: '#8d96a5',
  戒备: '#d9b166',
  敌视: '#f39893',
  破裂: '#b87676',
};

function colorForTrend(trend) {
  return TREND_COLORS[trend] || '#7c8594';
}

function stableHashSign(str) {
  let h = 2166136261;
  const s = String(str ?? '');
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h & 1) === 0 ? 1 : -1;
}

function estimateTextWidth(text, fontSize = 10.5) {
  let w = 0;
  for (const ch of String(text ?? '')) {
    w += ch.charCodeAt(0) > 255 ? fontSize : fontSize * 0.6;
  }
  return w;
}

function rectsOverlap(a, b, pad = 3) {
  return !(
    a.x + a.w + pad <= b.x
    || b.x + b.w + pad <= a.x
    || a.y + a.h + pad <= b.y
    || b.y + b.h + pad <= a.y
  );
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

  // Pairwise edge aggregation so A->B and B->A render cleanly on one curve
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

/**
 * Computes clean deterministic concentric orbit positions centered on the protagonist
 * (or highest-degree character), overflowing into calm lower bands on narrow/dense graphs
 * instead of tangling nodes or shrinking text to illegibility.
 */
function layoutOrbitNodes(nodes, width) {
  const minHeight = 310;
  const cx = width / 2;
  const maxRx = Math.max(64, cx - 48);

  const sorted = [...nodes].sort((a, b) => {
    if (a.isProtagonist !== b.isProtagonist) return a.isProtagonist ? -1 : 1;
    if (b.degree !== a.degree) return b.degree - a.degree;
    return a.id.localeCompare(b.id, 'zh-Hans-CN');
  });

  const centerNode = sorted[0];
  const rest = sorted.slice(1);

  if (rest.length === 0) {
    centerNode.x = cx;
    centerNode.y = minHeight / 2;
    return minHeight;
  }

  // First determine rings that fit comfortably without crowding
  const rings = [];
  let cursor = 0;
  let rx = Math.min(maxRx, 132);
  let ry = 88;
  let maxRy = 0;

  while (cursor < rest.length) {
    const remaining = rest.length - cursor;
    const minRadius = Math.min(rx, ry);
    let capacity = 1;
    for (let k = 2; k <= remaining; k++) {
      if (2 * minRadius * Math.sin(Math.PI / k) >= 84) {
        capacity = k;
      } else {
        break;
      }
    }
    const slice = rest.slice(cursor, cursor + capacity);
    rings.push({ nodes: slice, rx, ry });
    maxRy = ry;
    cursor += slice.length;

    // Once horizontal radius is capped, place any remaining overflow in clean bands below
    if (rx >= maxRx && cursor < rest.length) break;
    rx = Math.min(maxRx, rx + 100);
    ry += 96;
  }

  const cy = Math.max(minHeight / 2, maxRy + 52);
  centerNode.x = cx;
  centerNode.y = cy;

  for (const ring of rings) {
    const k = ring.nodes.length;
    for (let i = 0; i < k; i++) {
      const theta = -Math.PI / 2 + (2 * Math.PI * i) / k;
      ring.nodes[i].x = Math.max(46, Math.min(width - 46, cx + ring.rx * Math.cos(theta)));
      ring.nodes[i].y = cy + ring.ry * Math.sin(theta);
    }
  }

  let bottomY = cy + maxRy + 52;
  if (cursor < rest.length) {
    const overflow = rest.slice(cursor);
    const cols = Math.max(2, Math.floor((width - 48) / 96));
    let bandY = bottomY + 18;
    for (let i = 0; i < overflow.length; i += cols) {
      const row = overflow.slice(i, i + cols);
      const step = (width - 96) / Math.max(1, row.length - 1);
      row.forEach((n, idx) => {
        n.x = row.length === 1 ? cx : Math.round(48 + idx * step);
        n.y = bandY;
      });
      bandY += 86;
    }
    bottomY = bandY - 34;
  }

  return Math.max(minHeight, Math.ceil(bottomY));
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
    empty.textContent = '暂无已归档人物关系（开始聊天触发记账或展开下方补充事实后自动生成）';
    container.appendChild(empty);
    return null;
  }

  let width = Math.max(260, Math.floor(container.clientWidth || 640));
  let height = layoutOrbitNodes(nodes, width);
  const byId = new Map(nodes.map((n) => [n.id, n]));

  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('class', 'ttm-graph-svg');
  svg.style.height = `${height}px`;

  // Shared Apple frosted node gradient (single <defs>, zero per-node blur filters)
  const defs = document.createElementNS(NS, 'defs');
  const gradId = `ttm-node-grad-${Math.random().toString(36).slice(2, 8)}`;
  const grad = document.createElementNS(NS, 'linearGradient');
  grad.setAttribute('id', gradId);
  grad.setAttribute('x1', '0%');
  grad.setAttribute('y1', '0%');
  grad.setAttribute('x2', '0%');
  grad.setAttribute('y2', '100%');
  const s1 = document.createElementNS(NS, 'stop');
  s1.setAttribute('offset', '0%');
  s1.setAttribute('stop-color', '#414b59');
  const s2 = document.createElementNS(NS, 'stop');
  s2.setAttribute('offset', '100%');
  s2.setAttribute('stop-color', '#252c36');
  grad.append(s1, s2);
  defs.appendChild(grad);
  svg.appendChild(defs);

  const edgeLayer = document.createElementNS(NS, 'g');
  const nodeLayer = document.createElementNS(NS, 'g');
  const pillLayer = document.createElementNS(NS, 'g');
  svg.append(edgeLayer, nodeLayer, pillLayer);

  const isCoarsePointer = Boolean(typeof window !== 'undefined' && window.matchMedia?.('(any-pointer: coarse)')?.matches);
  const isFineHover = Boolean(typeof window !== 'undefined' && window.matchMedia?.('(hover: hover) and (pointer: fine)')?.matches);

  let currentSelectedKey = selectedKey || '';
  let focusedKey = '';
  let hoveredKey = '';
  let activeGraphPointerId = null;
  let layoutRaf = 0;

  const edgeEntries = edges
    .map((edge) => {
      const primary = edge.relations[edge.relations.length - 1];
      const stroke = colorForTrend(primary?.trend);
      const key = `edge:${edge.key}`;
      const summaryText = primary?.trend
        ? primary.trend
        : String(primary?.object || primary?.predicate || '').slice(0, 6);

      const g = document.createElementNS(NS, 'g');
      g.setAttribute('class', 'ttm-graph-edge');
      g.setAttribute('data-graph-key', key);
      g.setAttribute('tabindex', '0');
      g.setAttribute('role', 'button');
      g.setAttribute('aria-pressed', 'false');
      g.setAttribute('aria-label', `${edge.a} 与 ${edge.b} 的关系${summaryText ? `：${summaryText}` : ''}`);

      const path = document.createElementNS(NS, 'path');
      path.setAttribute('fill', 'none');
      path.setAttribute('stroke', stroke);
      path.setAttribute('stroke-linecap', 'round');

      const hitPath = document.createElementNS(NS, 'path');
      hitPath.setAttribute('fill', 'none');
      hitPath.setAttribute('stroke', 'transparent');
      hitPath.setAttribute('stroke-width', isCoarsePointer ? '24' : '14');
      hitPath.setAttribute('pointer-events', 'stroke');

      // Pill badge rendered in top pillLayer so labels never clip under edges
      const pillGroup = document.createElementNS(NS, 'g');
      pillGroup.setAttribute('class', 'ttm-graph-pill');
      pillGroup.style.pointerEvents = 'none';
      const pillRect = document.createElementNS(NS, 'rect');
      pillRect.setAttribute('rx', '9');
      pillRect.setAttribute('ry', '9');
      pillRect.setAttribute('height', '18');
      pillRect.setAttribute('class', 'ttm-graph-pill-bg');
      const pillText = document.createElementNS(NS, 'text');
      pillText.setAttribute('class', 'ttm-graph-pill-text');
      pillText.setAttribute('text-anchor', 'middle');
      pillText.setAttribute('dominant-baseline', 'central');
      pillText.setAttribute('fill', stroke);
      pillText.textContent = summaryText;
      pillGroup.append(pillRect, pillText);
      pillLayer.appendChild(pillGroup);

      const selectEdge = () => {
        setSelectedKey(key);
        onSelect({ type: 'edge', key, a: edge.a, b: edge.b, relations: edge.relations });
      };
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
      g.addEventListener('focus', () => { focusedKey = key; applyEmphasis(); });
      g.addEventListener('blur', () => { if (focusedKey === key) { focusedKey = ''; applyEmphasis(); } });
      if (isFineHover) {
        g.addEventListener('pointerenter', () => { hoveredKey = key; applyEmphasis(); });
        g.addEventListener('pointerleave', () => { if (hoveredKey === key) { hoveredKey = ''; applyEmphasis(); } });
      }

      g.append(path, hitPath);
      edgeLayer.appendChild(g);
      return {
        edge,
        key,
        stroke,
        summaryText,
        sign: stableHashSign(edge.key),
        g,
        path,
        hitPath,
        pillGroup,
        pillRect,
        pillText,
        curve: null,
      };
    })
    .sort((a, b) => a.key.localeCompare(b.key));

  const nodeEntries = nodes.map((node) => {
    const key = `node:${node.id}`;
    const r = node.isProtagonist ? 21 : (node.isPresent ? 18 : 15);
    node.r = r;

    const g = document.createElementNS(NS, 'g');
    g.setAttribute('class', 'ttm-graph-node');
    g.setAttribute('data-graph-key', key);
    g.setAttribute('tabindex', '0');
    g.setAttribute('role', 'button');
    g.setAttribute('aria-pressed', 'false');
    g.setAttribute('aria-label', `人物档案：${node.label}${node.isProtagonist ? '（主角）' : ''}${node.isPresent ? '（在场）' : ''}`);

    const hitCircle = document.createElementNS(NS, 'circle');
    hitCircle.setAttribute('r', String(Math.max(22, r + 4)));
    hitCircle.setAttribute('fill', 'transparent');

    const halo = document.createElementNS(NS, 'circle');
    halo.setAttribute('r', String(r + 5));
    halo.setAttribute('fill', 'none');
    halo.setAttribute('stroke', '#9bc7ff');
    halo.setAttribute('stroke-opacity', '0.42');
    halo.setAttribute('stroke-width', '2.5');
    halo.style.display = 'none';

    const circle = document.createElementNS(NS, 'circle');
    circle.setAttribute('r', String(r));
    circle.setAttribute('fill', `url(#${gradId})`);
    circle.setAttribute('stroke', node.isPresent ? '#8fd1b5' : 'rgba(255,255,255,0.2)');
    circle.setAttribute('stroke-width', node.isPresent || node.isProtagonist ? '1.5' : '1');

    // Subtle Apple top specular highlight
    const spec = document.createElementNS(NS, 'path');
    const sr = r - 2;
    spec.setAttribute('d', `M ${(-sr * 0.65).toFixed(1)} ${(-sr * 0.55).toFixed(1)} A ${sr} ${sr} 0 0 1 ${(sr * 0.65).toFixed(1)} ${(-sr * 0.55).toFixed(1)}`);
    spec.setAttribute('fill', 'none');
    spec.setAttribute('stroke', 'rgba(255,255,255,0.24)');
    spec.setAttribute('stroke-width', '1');
    spec.setAttribute('stroke-linecap', 'round');

    const badge = document.createElementNS(NS, 'text');
    badge.setAttribute('class', 'ttm-graph-node-inner');
    badge.setAttribute('text-anchor', 'middle');
    badge.setAttribute('dominant-baseline', 'central');
    badge.textContent = node.label.slice(0, 2);

    const text = document.createElementNS(NS, 'text');
    text.setAttribute('class', 'ttm-graph-node-label');
    text.setAttribute('text-anchor', 'middle');
    text.setAttribute('dy', String(r + 15));
    text.textContent = node.label.length > 7 ? `${node.label.slice(0, 7)}…` : node.label;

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

    const selectNode = () => {
      setSelectedKey(key);
      onSelect({ type: 'node', key, name: node.id });
    };

    g.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        selectNode();
      }
    });
    g.addEventListener('focus', () => { focusedKey = key; applyEmphasis(); });
    g.addEventListener('blur', () => { if (focusedKey === key) { focusedKey = ''; applyEmphasis(); } });
    if (isFineHover) {
      g.addEventListener('pointerenter', () => { hoveredKey = key; applyEmphasis(); });
      g.addEventListener('pointerleave', () => { if (hoveredKey === key) { hoveredKey = ''; applyEmphasis(); } });
    }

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
      node.userDragged = true;
      schedulePositionUpdate();
    });
    g.addEventListener('pointerup', (ev) => {
      if (activeGraphPointerId !== ev.pointerId) return;
      const wasClick = !moved;
      if (wasClick) selectNode();
      endDrag(ev.pointerId);
    });
    g.addEventListener('pointercancel', (ev) => endDrag(ev.pointerId));
    g.addEventListener('lostpointercapture', (ev) => endDrag(ev.pointerId));

    g.append(hitCircle, halo, circle, spec, badge, text);
    nodeLayer.appendChild(g);
    return { node, key, g, halo, circle };
  });

  function applyEmphasis() {
    const activeKey = focusedKey || hoveredKey || currentSelectedKey;
    const isNodeFocus = activeKey.startsWith('node:');
    const focusNodeId = isNodeFocus ? activeKey.slice(5) : '';

    for (const entry of nodeEntries) {
      const isSelected = currentSelectedKey === entry.key;
      entry.g.classList.toggle('is-selected', isSelected);
      entry.g.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      entry.halo.style.display = isSelected ? '' : 'none';
      entry.circle.setAttribute(
        'stroke',
        isSelected ? '#9bc7ff' : (entry.node.isPresent ? '#8fd1b5' : 'rgba(255,255,255,0.2)'),
      );
      entry.circle.setAttribute('stroke-width', isSelected ? '2' : (entry.node.isPresent || entry.node.isProtagonist ? '1.5' : '1'));
    }

    for (const entry of edgeEntries) {
      const isSelected = currentSelectedKey === entry.key;
      entry.g.classList.toggle('is-selected', isSelected);
      entry.g.setAttribute('aria-pressed', isSelected ? 'true' : 'false');

      let emphasized = false;
      if (!activeKey) {
        entry.path.setAttribute('stroke-width', '1.4');
        entry.path.setAttribute('stroke-opacity', '0.46');
        entry.pillGroup.setAttribute('opacity', '0.92');
      } else {
        emphasized = activeKey === entry.key
          || (isNodeFocus && (entry.edge.a === focusNodeId || entry.edge.b === focusNodeId));
        entry.path.setAttribute('stroke-width', emphasized ? (isSelected ? '2.5' : '2') : '1.2');
        entry.path.setAttribute('stroke-opacity', emphasized ? '0.95' : '0.16');
        entry.pillGroup.setAttribute('opacity', emphasized ? '1' : '0.16');
      }
    }
  }

  function placePillsCollisionFree() {
    const reserved = [];
    for (const { node } of nodeEntries) {
      const r = node.r || 18;
      reserved.push({ x: node.x - r - 2, y: node.y - r - 2, w: (r + 2) * 2, h: (r + 2) * 2 });
      reserved.push({ x: node.x - 40, y: node.y + r + 3, w: 80, h: 18 });
    }

    // Prioritize selected edge pill first, then stable edge order
    const ordered = [...edgeEntries].sort((a, b) => {
      const as = a.key === currentSelectedKey ? 0 : 1;
      const bs = b.key === currentSelectedKey ? 0 : 1;
      return as !== bs ? as - bs : a.key.localeCompare(b.key);
    });

    const tCandidates = [0.5, 0.35, 0.65, 0.22, 0.78];
    const normalOffsets = [13, -13];

    for (const entry of ordered) {
      if (!entry.summaryText || !entry.curve) {
        entry.pillGroup.style.display = 'none';
        continue;
      }
      const { ax, ay, cx: qx, cy: qy, bx, by } = entry.curve;
      const measuredW = typeof entry.pillText.getComputedTextLength === 'function'
        ? (entry.pillText.getComputedTextLength() || estimateTextWidth(entry.summaryText))
        : estimateTextWidth(entry.summaryText);
      const pw = Math.ceil(measuredW + 12);
      const ph = 18;
      let placed = null;

      outer:
      for (const t of tCandidates) {
        const mt = 1 - t;
        const px = mt * mt * ax + 2 * mt * t * qx + t * t * bx;
        const py = mt * mt * ay + 2 * mt * t * qy + t * t * by;
        const tx = 2 * mt * (qx - ax) + 2 * t * (bx - qx);
        const ty = 2 * mt * (qy - ay) + 2 * t * (by - qy);
        const tLen = Math.hypot(tx, ty) || 1;
        const nx = -ty / tLen;
        const ny = tx / tLen;

        for (const off of normalOffsets) {
          const candX = px + nx * off - pw / 2;
          const candY = py + ny * off - ph / 2;
          if (candX < 6 || candY < 6 || candX + pw > width - 6 || candY + ph > height - 6) continue;
          const rect = { x: candX, y: candY, w: pw, h: ph };
          if (!reserved.some((box) => rectsOverlap(rect, box, 3))) {
            placed = rect;
            break outer;
          }
        }
      }

      if (!placed) {
        entry.pillGroup.style.display = 'none';
      } else {
        reserved.push(placed);
        entry.pillGroup.style.display = '';
        entry.pillRect.setAttribute('x', String(placed.x.toFixed(1)));
        entry.pillRect.setAttribute('y', String(placed.y.toFixed(1)));
        entry.pillRect.setAttribute('width', String(placed.w));
        entry.pillText.setAttribute('x', String((placed.x + placed.w / 2).toFixed(1)));
        entry.pillText.setAttribute('y', String((placed.y + placed.h / 2).toFixed(1)));
      }
    }
  }

  function updatePositions() {
    for (const entry of edgeEntries) {
      const a = byId.get(entry.edge.a);
      const b = byId.get(entry.edge.b);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d = Math.hypot(dx, dy);
      if (d < 1) {
        entry.curve = null;
        entry.path.setAttribute('d', '');
        entry.hitPath.setAttribute('d', '');
        continue;
      }
      const nx = -dy / d;
      const ny = dx / d;
      const bow = entry.sign * Math.min(24, 0.12 * d);
      const qx = (a.x + b.x) / 2 + bow * nx;
      const qy = (a.y + b.y) / 2 + bow * ny;
      const pathD = `M ${a.x.toFixed(1)} ${a.y.toFixed(1)} Q ${qx.toFixed(1)} ${qy.toFixed(1)} ${b.x.toFixed(1)} ${b.y.toFixed(1)}`;
      entry.curve = { ax: a.x, ay: a.y, cx: qx, cy: qy, bx: b.x, by: b.y };
      entry.path.setAttribute('d', pathD);
      entry.hitPath.setAttribute('d', pathD);
    }
    for (const { node, g } of nodeEntries) {
      g.setAttribute('transform', `translate(${node.x.toFixed(1)},${node.y.toFixed(1)})`);
    }
    placePillsCollisionFree();
  }

  function schedulePositionUpdate() {
    if (typeof requestAnimationFrame !== 'function') {
      updatePositions();
      return;
    }
    if (layoutRaf) return;
    layoutRaf = requestAnimationFrame(() => {
      layoutRaf = 0;
      updatePositions();
    });
  }

  function setSelectedKey(nextKey) {
    currentSelectedKey = nextKey || '';
    applyEmphasis();
    placePillsCollisionFree();
  }

  container.appendChild(svg);
  updatePositions();
  applyEmphasis();

  // Adapt graph smoothly across phone rotation, iPad split-view, and desktop resize
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      const nextWidth = Math.max(260, Math.floor(container.clientWidth || 0));
      if (!nextWidth || Math.abs(nextWidth - width) < 4) return;
      const ratio = nextWidth / width;
      const savedDragged = new Map(
        nodes.filter((n) => n.userDragged).map((n) => [n.id, { x: n.x * ratio, y: n.y }]),
      );
      width = nextWidth;
      height = layoutOrbitNodes(nodes, width);
      for (const n of nodes) {
        const pos = savedDragged.get(n.id);
        if (pos) {
          n.x = Math.max(36, Math.min(width - 36, pos.x));
          n.y = Math.max(28, Math.min(height - 34, pos.y));
        }
      }
      svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
      svg.style.height = `${height}px`;
      schedulePositionUpdate();
    });
    ro.observe(container);
    container._ttmGraphResizeObserver = ro;
  }

  return { setSelectedKey };
}
