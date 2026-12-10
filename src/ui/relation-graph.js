// Ultra-minimalist Obsidian Orbital Dot Graph for TT-Memory ("岁时记").
// Focuses calmly on the selected character + direct connections (sky-blue dots, whisper-thin lines,
// two-color directional midpoint arrows, zero text clutter on edges), with unconnected characters
// arranged cleanly on a quiet outer ring.

import { getActiveFactsAtTurn, resolveCanonicalName } from '../core/state.js';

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

  // Pairwise edge aggregation preserving exact directional relations (A->B and B->A)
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

/**
 * Lays out nodes calmly around the focused character:
 * - Focused node sits slightly left of center `(0.46w, 0.5h)` so right-side labels breathe
 * - Directly connected neighbors sit on an inner ring (`min(w, h) * 0.25`)
 * - Unconnected characters float quietly on a spacious outer ring (`min(w, h) * 0.43`)
 * Grows SVG height smoothly if outer ring is crowded so labels never overlap.
 */
function layoutFocusOrbit(nodes, edges, focusId, width) {
  const neighborIds = new Set();
  for (const e of edges) {
    if (e.a === focusId) neighborIds.add(e.b);
    else if (e.b === focusId) neighborIds.add(e.a);
  }

  const focusNode = nodes.find((n) => n.id === focusId) || nodes[0];
  const linked = nodes.filter((n) => n.id !== focusNode.id && neighborIds.has(n.id));
  const outer = nodes.filter((n) => n.id !== focusNode.id && !neighborIds.has(n.id));

  const cx = width * 0.48;
  const maxRx = Math.max(84, width * 0.42 - 40);
  const innerRx = Math.min(maxRx * 0.62, Math.max(66, width * 0.22));
  const innerRy = Math.max(70, Math.min(115, innerRx));
  const innerCap = Math.max(4, Math.floor((2 * Math.PI * Math.min(innerRx, innerRy)) / 54));
  const linkedRing = linked.slice(0, innerCap);
  const linkedOverflow = linked.slice(innerCap);

  // Place outer + overflow nodes on a roomy outer ring; if still crowded, spill into clean lower rows
  const outerRx = Math.min(maxRx, Math.max(innerRx + 58, width * 0.38));
  const outerRy = Math.max(innerRy + 62, outerRx * 0.92);
  const outerCap = Math.max(6, Math.floor((2 * Math.PI * Math.min(outerRx, outerRy)) / 62));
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
    n.x = Math.max(48, Math.min(width - 74, cx + innerRx * Math.cos(theta)));
    n.y = Math.max(34, Math.min(orbitHeight - 34, cy + innerRy * Math.sin(theta)));
  });

  const halfStep = outerRing.length > 0 ? Math.PI / outerRing.length : 0;
  outerRing.forEach((n, i) => {
    const theta = -Math.PI / 2 + halfStep + (2 * Math.PI * i) / Math.max(1, outerRing.length);
    n.x = Math.max(54, Math.min(width - 74, cx + outerRx * Math.cos(theta)));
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
        n.x = row.length === 1 ? cx : Math.round(42 + idx * step);
        n.y = bandY;
      });
      bandY += 54;
    }
    totalHeight = bandY + 12;
  }

  return { height: totalHeight, focusNode, neighborIds };
}

export function renderRelationGraphSvg(container, ledger, {
  protagonistName = '',
  currentTurn = Infinity,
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
  const { nodes, edges } = buildGraphData(ledger, protagonistName, currentTurn);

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

  let width = Math.max(280, Math.floor(container.clientWidth || 560));
  let layout = layoutFocusOrbit(nodes, edges, focusId, width);
  let height = layout.height;
  const byId = new Map(nodes.map((n) => [n.id, n]));

  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
  svg.setAttribute('class', 'ttm-graph-svg');
  svg.style.height = `${height}px`;

  const edgeLayer = document.createElementNS(NS, 'g');
  const nodeLayer = document.createElementNS(NS, 'g');
  svg.append(edgeLayer, nodeLayer);

  const isCoarsePointer = Boolean(typeof window !== 'undefined' && window.matchMedia?.('(any-pointer: coarse)')?.matches);
  let activeGraphPointerId = null;
  let rafId = 0;

  // Build edges (whisper-thin straight lines + tiny midpoint directional arrows, zero text clutter)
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

    g.append(line, hitLine, arrow1, arrow2);
    edgeLayer.appendChild(g);
    return { edge, key, g, line, hitLine, arrow1, arrow2 };
  });

  // Build clean matte dots + side labels (matching reference screenshot)
  const nodeEntries = nodes.map((node) => {
    const key = `node:${node.id}`;
    const g = document.createElementNS(NS, 'g');
    g.setAttribute('class', 'ttm-g-node');
    g.setAttribute('data-graph-key', key);
    g.setAttribute('tabindex', '0');
    g.setAttribute('role', 'button');
    g.setAttribute('aria-pressed', 'false');
    g.setAttribute('aria-label', `人物档案：${node.label}`);

    const hit = document.createElementNS(NS, 'circle');
    hit.setAttribute('r', isCoarsePointer ? '22' : '18');
    hit.setAttribute('fill', 'transparent');

    const halo = document.createElementNS(NS, 'circle');
    halo.setAttribute('class', 'halo');
    halo.setAttribute('r', '16');
    halo.style.display = 'none';

    const dot = document.createElementNS(NS, 'circle');
    dot.setAttribute('class', 'dot');
    dot.setAttribute('r', '10');

    const label = document.createElementNS(NS, 'text');
    label.setAttribute('class', 'ttm-g-label');
    label.textContent = node.label.length > 8 ? `${node.label.slice(0, 8)}…` : node.label;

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
      node.x = Math.max(24, Math.min(width - 24, pt.x + grabOffsetX));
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

    g.append(hit, halo, dot, label);
    nodeLayer.appendChild(g);
    return { node, key, g, halo, dot, label };
  });

  function drawAll() {
    const neighborIds = new Set();
    for (const { edge } of edgeEntries) {
      if (edge.a === focusId) neighborIds.add(edge.b);
      else if (edge.b === focusId) neighborIds.add(edge.a);
    }

    // Update edges: show ONLY incident edges prominently with directional arrows (hide unrelated web clutter like reference screenshot!)
    for (const entry of edgeEntries) {
      const { edge, g, line, hitLine, arrow1, arrow2 } = entry;
      const a = byId.get(edge.a);
      const b = byId.get(edge.b);
      const isIncident = edge.a === focusId || edge.b === focusId;

      if (!a || !b || !isIncident) {
        g.style.display = 'none';
        continue;
      }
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

      const hasOut = edge.relations.some((r) => r.subject === focusId);
      const hasIn = edge.relations.some((r) => r.target === focusId);
      const other = edge.a === focusId ? b : a;
      const focus = byId.get(focusId);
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

    // Update nodes: selected = r12 + soft halo, connected = r11 sky-blue, outer = r10 matte gray
    for (const { node, g, halo, dot, label } of nodeEntries) {
      const isSelected = node.id === focusId;
      const isLinked = !isSelected && neighborIds.has(node.id);
      const r = isSelected ? 12 : (isLinked ? 11 : 10);

      g.classList.toggle('is-selected', isSelected);
      g.classList.toggle('is-linked', isLinked);
      g.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      g.setAttribute('transform', `translate(${node.x.toFixed(1)},${node.y.toFixed(1)})`);

      dot.setAttribute('r', String(r));
      halo.style.display = isSelected ? '' : 'none';
      halo.setAttribute('r', String(r + 4));

      // Measure label width to flip left before clipping or causing horizontal scroll on narrow screens
      const lw = typeof label.getComputedTextLength === 'function'
        ? (label.getComputedTextLength() || label.textContent.length * 12)
        : label.textContent.length * 12;
      const flipLeft = (node.x + r + 8 + lw > width - 6) && (node.x - r - 8 >= Math.min(lw, 48));
      label.setAttribute('x', String(flipLeft ? -(r + 8) : (r + 8)));
      label.setAttribute('y', '0');
      label.setAttribute('text-anchor', flipLeft ? 'end' : 'start');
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
      layout = layoutFocusOrbit(nodes, edges, focusId, width);
      height = layout.height;
      svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
      svg.style.height = `${height}px`;
    }
    drawAll();
  }

  container.appendChild(svg);
  drawAll();

  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(() => {
      const nextWidth = Math.max(280, Math.floor(container.clientWidth || 0));
      if (!nextWidth || Math.abs(nextWidth - width) < 4) return;
      const ratio = nextWidth / width;
      const savedDragged = new Map(
        nodes.filter((n) => n.userDragged).map((n) => [n.id, { x: n.x * ratio, y: n.y }]),
      );
      width = nextWidth;
      layout = layoutFocusOrbit(nodes, edges, focusId, width);
      height = layout.height;
      for (const n of nodes) {
        const pos = savedDragged.get(n.id);
        if (pos) {
          n.x = Math.max(24, Math.min(width - 24, pos.x));
          n.y = Math.max(24, Math.min(height - 24, pos.y));
        }
      }
      svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
      svg.style.height = `${height}px`;
      scheduleDraw();
    });
    ro.observe(container);
    container._ttmGraphResizeObserver = ro;
  }

  return {
    setSelectedKey: (k) => {
      if (k && k.startsWith('node:')) setFocusPerson(k.slice(5), { relayout: false });
    },
    setFocusPerson,
    getFocusPerson: () => focusId,
  };
}
