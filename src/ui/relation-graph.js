// Focus orbit: one edge per pair, with direction relative to the highlighted person.

import { getActiveFactsAtTurn, perspectiveLabel, resolveCanonicalName } from '../core/state.js';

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

  const activeFacts = getActiveFactsAtTurn(ledger, currentTurn);

  // Pairwise edge aggregation preserving exact directional relations (A->B and B->A)
  const pairMap = new Map();
  for (const rel of activeFacts) {
    if (!rel.isRelation || !rel.target) {
      ensureNode(rel.subject);
      continue;
    }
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

  // Sort nodes deterministically: protagonist first, then highest degree, then locale order
  const nodes = Array.from(nodeMap.values()).sort((a, b) => {
    if (a.isProtagonist !== b.isProtagonist) return a.isProtagonist ? -1 : 1;
    if (b.degree !== a.degree) return b.degree - a.degree;
    return a.id.localeCompare(b.id, 'zh-Hans-CN');
  });

  return {
    nodes,
    edges: Array.from(pairMap.values()),
  };
}

function layoutFocusOrbit(nodes, edges, focusId, width) {
  const neighborIds = new Set();
  for (const e of edges) {
    if (e.a === focusId) neighborIds.add(e.b);
    else if (e.b === focusId) neighborIds.add(e.a);
  }

  const focusNode = nodes.find((n) => n.id === focusId) || nodes[0];
  const linked = nodes.filter((n) => n.id !== focusNode.id && neighborIds.has(n.id));
  const outer = nodes.filter((n) => n.id !== focusNode.id && !neighborIds.has(n.id));

  const cx = width / 2;
  const maxRx = cx - 50;
  const innerRx = Math.min(maxRx, Math.max(132, width * 0.27));
  const innerRy = Math.min(158, innerRx);
  const innerCap = Math.floor((2 * Math.PI * innerRy) / 102);
  const linkedRing = linked.slice(0, innerCap);
  const linkedOverflow = linked.slice(innerCap);

  // Place outer + overflow nodes on a roomy outer ring; if still crowded, spill into clean lower rows
  const outerRx = maxRx;
  const outerRy = innerRy + 98;
  const outerCap = outerRx - innerRx < 96 ? 0 : Math.floor((2 * Math.PI * Math.min(outerRx, outerRy)) / 106);
  const ring2Pool = [...linkedOverflow, ...outer];
  const outerRing = ring2Pool.slice(0, outerCap);
  const overflowRows = ring2Pool.slice(outerCap);

  const usedRy = outerRing.length > 0 ? outerRy : (linkedRing.length > 0 ? innerRy : 36);
  const baseHeight = outerRing.length > 0
    ? Math.max(320, Math.min(480, Math.round(width * 0.68)))
    : (linkedRing.length > 0 ? 220 : 120);
  const orbitHeight = Math.max(baseHeight, Math.ceil(usedRy * 2 + 76));
  const cy = orbitHeight * 0.5;

  focusNode.x = cx;
  focusNode.y = cy;

  linkedRing.forEach((n, i) => {
    const theta = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(1, linkedRing.length) + (linkedRing.length === 3 ? Math.PI / 6 : 0);
    n.x = cx + innerRx * Math.cos(theta);
    n.y = Math.max(34, Math.min(orbitHeight - 34, cy + innerRy * Math.sin(theta)));
  });

  const halfStep = outerRing.length > 0 ? Math.PI / outerRing.length : 0;
  outerRing.forEach((n, i) => {
    const theta = -Math.PI / 2 + halfStep + (2 * Math.PI * i) / Math.max(1, outerRing.length);
    n.x = cx + outerRx * Math.cos(theta);
    n.y = Math.max(28, Math.min(orbitHeight - 28, cy + outerRy * Math.sin(theta)));
  });

  let totalHeight = orbitHeight;
  if (overflowRows.length > 0) {
    const cols = Math.max(2, Math.floor((width - 40) / 96));
    let bandY = orbitHeight + 24;
    for (let i = 0; i < overflowRows.length; i += cols) {
      const row = overflowRows.slice(i, i + cols);
      const step = (width - 110) / Math.max(1, row.length - 1);
      row.forEach((n, idx) => {
        n.x = row.length === 1 ? cx : Math.round(55 + idx * step);
        n.y = bandY;
      });
      bandY += 54;
    }
    totalHeight = bandY + 12;
  }

  return totalHeight;
}

export function renderRelationGraphSvg(container, { nodes, edges }, {
  selectedPersonName = '',
  selectedKey = '',
  onSelect = () => {},
  onDragStateChange = () => {},
} = {}) {
  if (container._ttmGraphResizeObserver) {
    try { container._ttmGraphResizeObserver.disconnect(); } catch { /* ignore */ }
    container._ttmGraphResizeObserver = null;
  }
  container.innerHTML = '';

  if (nodes.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'ttm-empty';
    empty.textContent = '暂无已归档人物关系（开始聊天触发记账或点右上角「编辑关系」手动添加）';
    container.appendChild(empty);
    return null;
  }

  let focusId = selectedPersonName && nodes.some((n) => n.id === selectedPersonName)
    ? selectedPersonName
    : (selectedKey.startsWith('node:') && nodes.some((n) => n.id === selectedKey.slice(5))
      ? selectedKey.slice(5)
      : nodes[0].id);

  let width = Math.max(360, Math.floor(container.clientWidth || 560));
  let height = layoutFocusOrbit(nodes, edges, focusId, width);
  let zoom = 1;
  let hoverId = '';
  const byId = new Map(nodes.map((n) => [n.id, n]));

  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  function sizeGraph() {
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    const scale = zoom * Math.min(1, (container.clientWidth || width) / width);
    svg.style.width = `${width * scale}px`;
    svg.style.height = `${height * scale}px`;
  }
  svg.setAttribute('class', 'ttm-graph-svg');
  sizeGraph();

  const edgeLayer = document.createElementNS(NS, 'g');
  const nodeLayer = document.createElementNS(NS, 'g');
  svg.append(edgeLayer, nodeLayer);

  const isCoarsePointer = Boolean(typeof window !== 'undefined' && window.matchMedia?.('(any-pointer: coarse)')?.matches);
  let activeGraphPointerId = null;
  let rafId = 0;

  // SVG text is always assigned via textContent, never parsed as markup.
  const edgeEntries = edges.map((edge) => {
    const key = `edge:${edge.key}`;
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('class', 'ttm-g-edge-group');
    g.setAttribute('data-graph-key', key);
    g.setAttribute('tabindex', '0');
    g.setAttribute('role', 'button');
    g.setAttribute('aria-label', `${edge.a} 与 ${edge.b} 的关系`);

    const line = document.createElementNS(NS, 'line');
    line.setAttribute('class', 'ttm-g-edge');

    const hitLine = document.createElementNS(NS, 'line');
    hitLine.setAttribute('class', 'ttm-g-edge-hit');
    hitLine.setAttribute('stroke-width', isCoarsePointer ? '24' : '14');

    const arrow1 = document.createElementNS(NS, 'path');
    arrow1.setAttribute('d', 'M-4,-3.1 L4.2,0 L-4,3.1 Z');
    arrow1.setAttribute('class', 'ttm-g-arrow');

    const arrow2 = document.createElementNS(NS, 'path');
    arrow2.setAttribute('d', 'M-4,-3.1 L4.2,0 L-4,3.1 Z');
    arrow2.setAttribute('class', 'ttm-g-arrow');
    arrow2.style.display = 'none';
    const label = document.createElementNS(NS, 'text');
    label.setAttribute('class', 'ttm-g-relation');
    const rel = edge.relations[0];
    const scope = rel.epistemic === 'secret' ? '秘辛' : rel.epistemic === 'belief' ? '看法' : rel.epistemic === 'rumor' ? '传闻' : '';
    const summary = String(scope || rel.trend || (['态度', '关系'].includes(rel.predicate) ? rel.object : rel.predicate) || rel.object || '关系');
    label.textContent = summary.length > 5 ? `${summary.slice(0, 4)}…` : summary;
    const title = document.createElementNS(NS, 'title');
    title.textContent = edge.relations.map(r => `${perspectiveLabel(r)}${r.subject} → ${r.target}：${r.object}`).join('\n');

    const selectEdgeTarget = () => {
      // Clicking a connected edge focuses the other person on that bond for seamless exploration
      const targetName = edge.a === focusId ? edge.b : edge.a;
      setFocusPerson(targetName, { relayout: false });
      onSelect({ type: 'node', key: `node:${targetName}`, name: targetName });
    };

    g.addEventListener('click', (ev) => {
      ev.stopPropagation();
      selectEdgeTarget();
    });
    g.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        selectEdgeTarget();
      }
    });

    g.append(title, line, hitLine, arrow1, arrow2, label);
    edgeLayer.appendChild(g);
    return { edge, g, line, hitLine, arrow1, arrow2, label };
  });

  const nodeEntries = nodes.map((node) => {
    const key = `node:${node.id}`;
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('class', 'ttm-g-node');
    g.setAttribute('data-graph-key', key);
    g.setAttribute('tabindex', '0');
    g.setAttribute('role', 'button');
    g.setAttribute('aria-pressed', 'false');
    g.setAttribute('aria-label', `人物档案：${node.label}`);

    const hit = document.createElementNS(NS, 'rect');
    const capsule = document.createElementNS(NS, 'rect');
    const label = document.createElementNS(NS, 'text');
    label.setAttribute('class', 'ttm-g-label');
    label.textContent = node.label.length > 5 ? `${node.label.slice(0, 4)}…` : node.label;
    const half = Math.max(24, label.textContent.length * 7 + 10);
    for (const rect of [hit, capsule]) {
      const h = rect === hit ? 44 : 32;
      rect.setAttribute('x', String(-half));
      rect.setAttribute('y', String(-h / 2));
      rect.setAttribute('width', String(half * 2));
      rect.setAttribute('height', String(h));
      rect.setAttribute('rx', String(h / 2));
    }
    hit.setAttribute('fill', 'transparent');
    capsule.setAttribute('class', 'ttm-g-capsule');
    g.addEventListener('pointerenter', ev => {
      if (ev.pointerType === 'touch') return;
      hoverId = node.id;
      scheduleDraw();
    });
    g.addEventListener('pointerleave', () => { hoverId = ''; scheduleDraw(); });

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
      } catch { /* ignore */ }
      onDragStateChange(false);
    };

    const activateNode = () => {
      setFocusPerson(node.id, { relayout: false });
      onSelect({ type: 'node', key, name: node.id });
    };

    let suppressNextClick = false;
    g.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (suppressNextClick) {
        suppressNextClick = false;
        return;
      }
      activateNode();
    });

    g.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        activateNode();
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
      node.x = Math.max(half, Math.min(width - half, pt.x + grabOffsetX));
      node.y = Math.max(24, Math.min(height - 24, pt.y + grabOffsetY));
      node.userDragged = true;
      scheduleDraw();
    });

    g.addEventListener('pointerup', (ev) => {
      if (activeGraphPointerId !== ev.pointerId) return;
      if (moved) suppressNextClick = true;
      endDrag(ev.pointerId);
    });
    g.addEventListener('pointercancel', (ev) => endDrag(ev.pointerId));
    g.addEventListener('lostpointercapture', (ev) => endDrag(ev.pointerId));

    g.append(hit, capsule, label);
    nodeLayer.appendChild(g);
    return { node, g, half };
  });

  function drawAll() {
    const highlight = hoverId || focusId;
    const neighborIds = new Set();
    const occupied = nodeEntries.map(({ node, half }) => ({ x: node.x, y: node.y, half, h: 18 }));
    for (const { edge, g, line, hitLine, arrow1, arrow2, label } of edgeEntries) {
      const a = byId.get(edge.a);
      const b = byId.get(edge.b);
      const isIncident = edge.a === highlight || edge.b === highlight;
      g.classList.toggle('is-dim', !isIncident);
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 2) {
        g.style.display = 'none';
        continue;
      }

      g.style.display = '';
      line.setAttribute('x1', a.x.toFixed(1));
      line.setAttribute('y1', a.y.toFixed(1));
      line.setAttribute('x2', b.x.toFixed(1));
      line.setAttribute('y2', b.y.toFixed(1));
      hitLine.setAttribute('x1', a.x.toFixed(1));
      hitLine.setAttribute('y1', a.y.toFixed(1));
      hitLine.setAttribute('x2', b.x.toFixed(1));
      hitLine.setAttribute('y2', b.y.toFixed(1));

      label.style.display = 'none';
      if (!isIncident) continue;
      const hasOut = edge.relations.some(r => r.subject === highlight);
      const hasIn = edge.relations.some(r => r.target === highlight);
      const other = edge.a === highlight ? b : a;
      neighborIds.add(other.id);
      const focus = byId.get(highlight);
      const half = label.textContent.length * 6 + 3;
      // Try either side of the midpoint; crowded edges retain their full title and dossier.
      for (const side of [1, -1]) {
        const x = (a.x + b.x) / 2 + side * dy / dist * (half + 6);
        const y = (a.y + b.y) / 2 - side * dx / dist * 17;
        if (x < half || x + half > width || y < 10 || y + 10 > height) continue;
        if (occupied.some(p => Math.abs(x - p.x) < half + p.half && Math.abs(y - p.y) < 10 + p.h)) continue;
        occupied.push({ x, y, half, h: 10 });
        label.setAttribute('x', String(x));
        label.setAttribute('y', String(y));
        label.style.display = '';
        break;
      }
      const fdx = other.x - focus.x;
      const fdy = other.y - focus.y;
      const outDeg = (Math.atan2(fdy, fdx) * 180) / Math.PI;
      const inDeg = outDeg + 180;

      const placeArrow = (el, t, deg, cls) => {
        const px = focus.x + fdx * t;
        const py = focus.y + fdy * t;
        el.style.display = '';
        el.setAttribute('class', `ttm-g-arrow ${cls}`);
        el.setAttribute('transform', `translate(${px.toFixed(1)},${py.toFixed(1)}) rotate(${deg.toFixed(1)})`);
      };

      if (hasOut && hasIn) {
        placeArrow(arrow1, 0.42, outDeg, 'out');
        placeArrow(arrow2, 0.58, inDeg, 'in');
      } else if (hasOut) {
        placeArrow(arrow1, 0.5, outDeg, 'out');
        arrow2.style.display = 'none';
      } else if (hasIn) {
        placeArrow(arrow1, 0.5, inDeg, 'in');
        arrow2.style.display = 'none';
      } else {
        arrow1.style.display = 'none';
        arrow2.style.display = 'none';
      }
    }

    for (const { node, g } of nodeEntries) {
      g.classList.toggle('is-selected', node.id === highlight);
      g.classList.toggle('is-linked', neighborIds.has(node.id));
      g.setAttribute('aria-pressed', String(node.id === focusId));
      g.setAttribute('transform', `translate(${node.x.toFixed(1)},${node.y.toFixed(1)})`);
    }
  }

  function scheduleDraw() {
    if (typeof requestAnimationFrame !== 'function') {
      drawAll();
      return;
    }
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      drawAll();
    });
  }

  function setFocusPerson(nextId, { relayout = true } = {}) {
    if (!nextId || !byId.has(nextId)) return;
    focusId = nextId;
    if (relayout) {
      nodes.forEach((n) => { n.userDragged = false; });
      height = layoutFocusOrbit(nodes, edges, focusId, width);
      sizeGraph();
    }
    drawAll();
  }

  container.appendChild(svg);
  drawAll();

  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      const nextWidth = Math.max(360, Math.floor(container.clientWidth || 0));
      if (Math.abs(nextWidth - width) < 4) { sizeGraph(); return; }
      const ratio = nextWidth / width;
      const savedDragged = new Map(
        nodes.filter((n) => n.userDragged).map((n) => [n.id, { x: n.x * ratio, y: n.y }]),
      );
      width = nextWidth;
      height = layoutFocusOrbit(nodes, edges, focusId, width);
      for (const n of nodes) {
        const pos = savedDragged.get(n.id);
        if (pos) {
          n.x = Math.max(46, Math.min(width - 46, pos.x));
          n.y = Math.max(24, Math.min(height - 24, pos.y));
        }
      }
      sizeGraph();
      scheduleDraw();
    });
    ro.observe(container);
    container._ttmGraphResizeObserver = ro;
  }

  return {
    zoom(delta) {
      const previous = zoom;
      zoom = Math.min(2.5, Math.max(0.75, zoom + delta));
      const x = (container.scrollLeft + container.clientWidth / 2) * zoom / previous;
      const y = (container.scrollTop + container.clientHeight / 2) * zoom / previous;
      sizeGraph();
      container.scrollLeft = x - container.clientWidth / 2;
      container.scrollTop = y - container.clientHeight / 2;
    },
    reset() {
      zoom = 1;
      hoverId = '';
      setFocusPerson(focusId);
      container.scrollTop = container.scrollLeft = 0;
    },
    setSelectedKey: (k) => {
      if (k && k.startsWith('node:')) setFocusPerson(k.slice(5), { relayout: false });
    },
    setFocusPerson,
    getFocusPerson: () => focusId,
  };
}
