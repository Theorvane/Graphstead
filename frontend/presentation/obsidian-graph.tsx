import React, { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Graph, NoteSummary } from "../contracts/wiki";

function Icon({ name }: { name: string }) {
  return <span aria-hidden="true" dangerouslySetInnerHTML={{ __html: window.icon(name) }} />;
}

interface SimNode {
  id: string;
  title: string;
  icon?: string;
  degree: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
}

interface SimEdge {
  source: string;
  target: string;
  kind: "wikilink" | "automatic" | "manual_related";
}

export function ObsidianGraph({
  graph,
  notes,
  activeNoteId,
  mode = "global",
  onOpenNote,
  onCloseFull,
}: {
  graph: Graph;
  notes: NoteSummary[];
  activeNoteId?: string | null;
  mode?: "global" | "local";
  onOpenNote: (id: string) => void;
  onCloseFull?: () => void;
}) {
  const { t } = useTranslation();
  const containerRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const [settingsOpen, setSettingsOpen] = useState(false);
  const [searchText, setSearchText] = useState("");
  const [showOrphans, setShowOrphans] = useState(true);
  const [showAutomatic, setShowAutomatic] = useState(true);
  const [showArrows, setShowArrows] = useState(false);
  const [localDepth, setLocalDepth] = useState<1 | 2>(1);
  const [nodeSize, setNodeSize] = useState(mode === "local" ? 5.5 : 6);
  const [linkThickness, setLinkThickness] = useState(1.2);
  const [textFade, setTextFade] = useState(0.55);
  const [centerForce, setCenterForce] = useState(0.06);
  const [repelForce, setRepelForce] = useState(180);
  const [linkDistance, setLinkDistance] = useState(mode === "local" ? 84 : 110);
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [simSeed, setSimSeed] = useState(0);

  const iconMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const n of notes) {
      if (n.icon) m.set(n.id, n.icon);
    }
    return m;
  }, [notes]);

  const filtered = useMemo(() => {
    const allNodesMap = new Map<string, { id: string; title: string }>();
    for (const n of graph.nodes) allNodesMap.set(n.id, n);
    for (const n of notes) {
      if (!allNodesMap.has(n.id)) allNodesMap.set(n.id, { id: n.id, title: n.title });
    }
    const rawEdges: SimEdge[] = graph.edges.filter(
      (e) =>
        allNodesMap.has(e.source) &&
        allNodesMap.has(e.target) &&
        (showAutomatic || e.kind !== "automatic"),
    );

    let allowedIds = new Set<string>(allNodesMap.keys());
    if (mode === "local") {
      allowedIds = new Set<string>();
      if (activeNoteId && allNodesMap.has(activeNoteId)) {
        allowedIds.add(activeNoteId);
        let frontier = new Set<string>([activeNoteId]);
        for (let step = 0; step < localDepth; step++) {
          const next = new Set<string>();
          for (const e of rawEdges) {
            if (frontier.has(e.source) && !allowedIds.has(e.target)) {
              allowedIds.add(e.target);
              next.add(e.target);
            }
            if (frontier.has(e.target) && !allowedIds.has(e.source)) {
              allowedIds.add(e.source);
              next.add(e.source);
            }
          }
          frontier = next;
        }
      }
    }

    const q = searchText.trim().toLowerCase();
    if (q) {
      allowedIds = new Set(
        [...allowedIds].filter((id) =>
          (allNodesMap.get(id)?.title || "").toLowerCase().includes(q),
        ),
      );
    }

    const edges = rawEdges.filter((e) => allowedIds.has(e.source) && allowedIds.has(e.target));
    const degree = new Map<string, number>();
    for (const e of edges) {
      degree.set(e.source, (degree.get(e.source) || 0) + 1);
      degree.set(e.target, (degree.get(e.target) || 0) + 1);
    }

    const nodeList = [...allowedIds]
      .filter(
        (id) => showOrphans || mode === "local" || (degree.get(id) || 0) > 0 || id === activeNoteId,
      )
      .map((id) => ({
        id,
        title: allNodesMap.get(id)?.title || "",
        icon: iconMap.get(id),
        degree: degree.get(id) || 0,
      }));

    const finalIds = new Set(nodeList.map((n) => n.id));
    const finalEdges = edges.filter((e) => finalIds.has(e.source) && finalIds.has(e.target));
    return { nodes: nodeList, edges: finalEdges };
  }, [
    graph,
    notes,
    activeNoteId,
    mode,
    localDepth,
    showOrphans,
    showAutomatic,
    searchText,
    iconMap,
  ]);

  const simRef = useRef<{
    nodes: SimNode[];
    edges: SimEdge[];
    panX: number;
    panY: number;
    zoom: number;
    draggingNode: SimNode | null;
    panning: boolean;
    pointerMoved: boolean;
    lastX: number;
    lastY: number;
    hoverId: string | null;
  }>({
    nodes: [],
    edges: [],
    panX: 0,
    panY: 0,
    zoom: 1,
    draggingNode: null,
    panning: false,
    pointerMoved: false,
    lastX: 0,
    lastY: 0,
    hoverId: null,
  });

  const configRef = useRef({
    activeNoteId,
    nodeSize,
    linkThickness,
    textFade,
    centerForce,
    repelForce,
    linkDistance,
    showArrows,
  });
  configRef.current = {
    activeNoteId,
    nodeSize,
    linkThickness,
    textFade,
    centerForce,
    repelForce,
    linkDistance,
    showArrows,
  };

  useEffect(() => {
    const prevById = new Map(simRef.current.nodes.map((n) => [n.id, n]));
    const count = Math.max(1, filtered.nodes.length);
    const radius = mode === "local" ? 60 : Math.min(220, 45 + count * 10);
    simRef.current.nodes = filtered.nodes.map((n, idx) => {
      const existing = simSeed === 0 ? prevById.get(n.id) : undefined;
      if (existing) {
        return { ...existing, title: n.title, icon: n.icon, degree: n.degree };
      }
      if (n.id === activeNoteId && mode === "local") {
        return { ...n, x: 0, y: 0, vx: 0, vy: 0 };
      }
      const angle = (idx / count) * Math.PI * 2 + (idx % 3) * 0.27;
      const dist = radius * (0.45 + ((idx * 37) % 100) / 160);
      return {
        ...n,
        x: Math.cos(angle) * dist,
        y: Math.sin(angle) * dist,
        vx: 0,
        vy: 0,
      };
    });
    simRef.current.edges = filtered.edges;
    if (simSeed > 0) {
      simRef.current.panX = 0;
      simRef.current.panY = 0;
      simRef.current.zoom = 1;
    }
  }, [filtered, activeNoteId, mode, simSeed]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;
    let rafId = 0;
    let width = container.clientWidth || 320;
    let height = container.clientHeight || (mode === "local" ? 230 : 520);

    const resize = () => {
      width = Math.max(180, container.clientWidth);
      height = Math.max(180, container.clientHeight);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(container);

    const nodeRadius = (n: SimNode) =>
      configRef.current.nodeSize + Math.min(6, Math.sqrt(n.degree) * 2.1);

    const toWorld = (clientX: number, clientY: number) => {
      const rect = canvas.getBoundingClientRect();
      const sx = clientX - rect.left - width / 2 - simRef.current.panX;
      const sy = clientY - rect.top - height / 2 - simRef.current.panY;
      return { x: sx / simRef.current.zoom, y: sy / simRef.current.zoom };
    };

    const hitNode = (wx: number, wy: number): SimNode | null => {
      for (let i = simRef.current.nodes.length - 1; i >= 0; i--) {
        const n = simRef.current.nodes[i];
        const r = nodeRadius(n) + 5 / simRef.current.zoom;
        const dx = wx - n.x;
        const dy = wy - n.y;
        if (dx * dx + dy * dy <= r * r) return n;
      }
      return null;
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      canvas.setPointerCapture(e.pointerId);
      const world = toWorld(e.clientX, e.clientY);
      const hit = hitNode(world.x, world.y);
      simRef.current.pointerMoved = false;
      simRef.current.lastX = e.clientX;
      simRef.current.lastY = e.clientY;
      if (hit) {
        simRef.current.draggingNode = hit;
      } else {
        simRef.current.panning = true;
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      const dx = e.clientX - simRef.current.lastX;
      const dy = e.clientY - simRef.current.lastY;
      if (Math.hypot(dx, dy) > 2) simRef.current.pointerMoved = true;
      simRef.current.lastX = e.clientX;
      simRef.current.lastY = e.clientY;

      if (simRef.current.draggingNode) {
        const world = toWorld(e.clientX, e.clientY);
        simRef.current.draggingNode.x = world.x;
        simRef.current.draggingNode.y = world.y;
        simRef.current.draggingNode.vx = 0;
        simRef.current.draggingNode.vy = 0;
        return;
      }
      if (simRef.current.panning) {
        simRef.current.panX += dx;
        simRef.current.panY += dy;
        return;
      }
      const world = toWorld(e.clientX, e.clientY);
      const hit = hitNode(world.x, world.y);
      const nextHover = hit?.id ?? null;
      if (simRef.current.hoverId !== nextHover) {
        simRef.current.hoverId = nextHover;
        setHoveredId(nextHover);
        canvas.style.cursor = nextHover ? "pointer" : "grab";
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      const dragged = simRef.current.draggingNode;
      const moved = simRef.current.pointerMoved;
      simRef.current.draggingNode = null;
      simRef.current.panning = false;
      if (dragged && !moved) {
        onOpenNote(dragged.id);
      }
      try {
        canvas.releasePointerCapture(e.pointerId);
      } catch {}
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      simRef.current.zoom = Math.max(0.28, Math.min(3.5, simRef.current.zoom * factor));
    };

    canvas.addEventListener("pointerdown", onPointerDown);
    canvas.addEventListener("pointermove", onPointerMove);
    canvas.addEventListener("pointerup", onPointerUp);
    canvas.addEventListener("pointercancel", onPointerUp);
    canvas.addEventListener("wheel", onWheel, { passive: false });

    const tick = () => {
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const {
        nodes: simNodes,
        edges: simEdges,
        panX,
        panY,
        zoom,
        draggingNode,
        hoverId,
      } = simRef.current;
      const cfg = configRef.current;
      const byId = new Map(simNodes.map((n) => [n.id, n]));

      // Force-directed physics step
      for (let i = 0; i < simNodes.length; i++) {
        const a = simNodes[i];
        // Center pull
        a.vx += -a.x * cfg.centerForce * 0.04;
        a.vy += -a.y * cfg.centerForce * 0.04;
        // Node-node repulsion
        for (let j = i + 1; j < simNodes.length; j++) {
          const b = simNodes[j];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const distSq = dx * dx + dy * dy + 16;
          const force = (cfg.repelForce * 8) / distSq;
          const dist = Math.sqrt(distSq);
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;
          a.vx -= fx;
          a.vy -= fy;
          b.vx += fx;
          b.vy += fy;
        }
      }

      // Spring attraction along edges
      for (const e of simEdges) {
        const a = byId.get(e.source);
        const b = byId.get(e.target);
        if (!a || !b) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const delta = (dist - cfg.linkDistance) * 0.018;
        const fx = (dx / dist) * delta;
        const fy = (dy / dist) * delta;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }

      for (const n of simNodes) {
        if (n === draggingNode) continue;
        n.vx *= 0.84;
        n.vy *= 0.84;
        n.x += Math.max(-18, Math.min(18, n.vx));
        n.y += Math.max(-18, Math.min(18, n.vy));
      }

      // Neighbor set for Obsidian hover spotlight
      const neighbors = new Set<string>();
      if (hoverId) {
        neighbors.add(hoverId);
        for (const e of simEdges) {
          if (e.source === hoverId) neighbors.add(e.target);
          if (e.target === hoverId) neighbors.add(e.source);
        }
      }

      const styles = getComputedStyle(document.documentElement);
      const isDark = document.documentElement.dataset.theme === "dark";
      const accent = styles.getPropertyValue("--out").trim() || "#7c6af7";
      const ink = styles.getPropertyValue("--ink").trim() || (isDark ? "#e6e6e6" : "#222222");
      const muted = styles.getPropertyValue("--ink-2").trim() || (isDark ? "#9b9a97" : "#6b6a65");
      const nodeFill = isDark ? "#76767a" : "#9b9a97";
      const edgeStroke = isDark ? "rgba(255,255,255,0.16)" : "rgba(0,0,0,0.15)";

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.translate(width / 2 + panX, height / 2 + panY);
      ctx.scale(zoom, zoom);

      // Draw edges
      for (const e of simEdges) {
        const a = byId.get(e.source);
        const b = byId.get(e.target);
        if (!a || !b) continue;
        const isHighlighted = hoverId && (e.source === hoverId || e.target === hoverId);
        const isDimmed = hoverId && !isHighlighted;
        ctx.save();
        ctx.beginPath();
        if (e.kind === "automatic") ctx.setLineDash([4 / zoom, 3 / zoom]);
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.strokeStyle = isHighlighted ? accent : edgeStroke;
        ctx.globalAlpha = isDimmed ? 0.14 : isHighlighted ? 0.95 : 0.78;
        ctx.lineWidth = (isHighlighted ? cfg.linkThickness * 1.6 : cfg.linkThickness) / zoom;
        ctx.stroke();

        if (cfg.showArrows) {
          const angle = Math.atan2(b.y - a.y, b.x - a.x);
          const rb = nodeRadius(b) + 3;
          const tx = b.x - Math.cos(angle) * rb;
          const ty = b.y - Math.sin(angle) * rb;
          const sz = 6 / zoom;
          ctx.setLineDash([]);
          ctx.beginPath();
          ctx.moveTo(tx, ty);
          ctx.lineTo(tx - sz * Math.cos(angle - 0.45), ty - sz * Math.sin(angle - 0.45));
          ctx.lineTo(tx - sz * Math.cos(angle + 0.45), ty - sz * Math.sin(angle + 0.45));
          ctx.closePath();
          ctx.fillStyle = isHighlighted ? accent : muted;
          ctx.fill();
        }
        ctx.restore();
      }

      // Draw nodes & labels
      for (const n of simNodes) {
        const r = nodeRadius(n);
        const isActive = n.id === cfg.activeNoteId;
        const isHover = n.id === hoverId;
        const isDimmed = Boolean(hoverId && !neighbors.has(n.id));

        ctx.save();
        ctx.globalAlpha = isDimmed ? 0.2 : 1;

        if (isActive || isHover) {
          ctx.beginPath();
          ctx.arc(n.x, n.y, r + 4 / zoom, 0, Math.PI * 2);
          ctx.fillStyle = accent;
          ctx.globalAlpha = isDimmed ? 0.08 : 0.22;
          ctx.fill();
          ctx.globalAlpha = isDimmed ? 0.2 : 1;
        }

        ctx.beginPath();
        ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
        ctx.fillStyle = isActive || isHover ? accent : nodeFill;
        ctx.fill();

        const showLabel = isHover || isActive || zoom >= cfg.textFade || simNodes.length <= 16;
        if (showLabel) {
          const label =
            (n.icon && !n.icon.startsWith("i:") ? n.icon.replace(/^e:/, "") + " " : "") + n.title;
          ctx.font = `${isHover || isActive ? 600 : 400} ${12 / Math.sqrt(zoom)}px system-ui, -apple-system, sans-serif`;
          ctx.textAlign = "center";
          ctx.textBaseline = "top";
          ctx.fillStyle = isHover || isActive ? ink : muted;
          ctx.fillText(label.slice(0, 32), n.x, n.y + r + 5 / zoom);
        }
        ctx.restore();
      }

      ctx.restore();
      rafId = requestAnimationFrame(tick);
    };

    rafId = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(rafId);
      ro.disconnect();
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", onPointerUp);
      canvas.removeEventListener("pointercancel", onPointerUp);
      canvas.removeEventListener("wheel", onWheel);
    };
  }, [mode, onOpenNote]);

  return (
    <div className={"obs-graph " + (mode === "local" ? "local" : "global")}>
      {mode === "global" && (
        <div className="obs-graph-header">
          <div className="obs-graph-title">
            <Icon name="links" />
            <h1>{t("graph.title")}</h1>
            <span className="nav-count">
              {t("graph.stats", { nodes: filtered.nodes.length, edges: filtered.edges.length })}
            </span>
          </div>
          <div className="obs-graph-header-actions">
            <button type="button" className="btn line" onClick={() => setSimSeed((s) => s + 1)}>
              <Icon name="redo" /> {t("graph.animate")}
            </button>
            {onCloseFull && (
              <button type="button" className="btn line" onClick={onCloseFull}>
                {t("context.backToDocument")}
              </button>
            )}
          </div>
        </div>
      )}

      <div ref={containerRef} className="obs-graph-stage">
        <canvas ref={canvasRef} aria-label={t("flow.graphAriaLabel")} />

        <div className="obs-graph-floating-tools">
          {mode === "local" && (
            <button
              type="button"
              className="btn icon obs-float-btn"
              title={t("graph.depthToggle", { depth: localDepth })}
              onClick={() => setLocalDepth((d) => (d === 1 ? 2 : 1))}
            >
              <span className="obs-depth-pill">{localDepth}</span>
            </button>
          )}
          <button
            type="button"
            className="btn icon obs-float-btn"
            title={t("graph.animate")}
            aria-label={t("graph.animate")}
            onClick={() => setSimSeed((s) => s + 1)}
          >
            <Icon name="redo" />
          </button>
          {mode === "global" && (
            <button
              type="button"
              className={"btn icon obs-float-btn" + (settingsOpen ? " active" : "")}
              title={t("graph.settingsToggle")}
              aria-label={t("graph.settingsToggle")}
              aria-expanded={settingsOpen}
              onClick={() => setSettingsOpen((prev) => !prev)}
            >
              <Icon name="gear" />
            </button>
          )}
        </div>

        {mode === "global" && settingsOpen && (
          <aside className="obs-graph-controls" aria-label={t("graph.settingsToggle")}>
            <div className="obs-ctrl-group">
              <b>{t("graph.filtersHeading")}</b>
              <input
                className="field"
                type="search"
                placeholder={t("graph.filterPlaceholder")}
                value={searchText}
                onChange={(e) => setSearchText(e.target.value)}
              />
              <label className="obs-check">
                <input
                  type="checkbox"
                  checked={showOrphans}
                  onChange={(e) => setShowOrphans(e.target.checked)}
                />
                <span>{t("graph.showOrphans")}</span>
              </label>
              <label className="obs-check">
                <input
                  type="checkbox"
                  checked={showAutomatic}
                  onChange={(e) => setShowAutomatic(e.target.checked)}
                />
                <span>{t("graph.showAutomatic")}</span>
              </label>
            </div>

            <div className="obs-ctrl-group">
              <b>{t("graph.displayHeading")}</b>
              <label className="obs-check">
                <input
                  type="checkbox"
                  checked={showArrows}
                  onChange={(e) => setShowArrows(e.target.checked)}
                />
                <span>{t("graph.showArrows")}</span>
              </label>
              <label className="obs-slider">
                <span>{t("graph.nodeSize")}</span>
                <input
                  type="range"
                  min={3}
                  max={12}
                  step={0.5}
                  value={nodeSize}
                  onChange={(e) => setNodeSize(Number(e.target.value))}
                />
              </label>
              <label className="obs-slider">
                <span>{t("graph.linkThickness")}</span>
                <input
                  type="range"
                  min={0.5}
                  max={3}
                  step={0.25}
                  value={linkThickness}
                  onChange={(e) => setLinkThickness(Number(e.target.value))}
                />
              </label>
              <label className="obs-slider">
                <span>{t("graph.textFade")}</span>
                <input
                  type="range"
                  min={0.3}
                  max={1.6}
                  step={0.1}
                  value={textFade}
                  onChange={(e) => setTextFade(Number(e.target.value))}
                />
              </label>
            </div>

            <div className="obs-ctrl-group">
              <b>{t("graph.forcesHeading")}</b>
              <label className="obs-slider">
                <span>{t("graph.centerForce")}</span>
                <input
                  type="range"
                  min={0.01}
                  max={0.25}
                  step={0.01}
                  value={centerForce}
                  onChange={(e) => setCenterForce(Number(e.target.value))}
                />
              </label>
              <label className="obs-slider">
                <span>{t("graph.repelForce")}</span>
                <input
                  type="range"
                  min={60}
                  max={420}
                  step={10}
                  value={repelForce}
                  onChange={(e) => setRepelForce(Number(e.target.value))}
                />
              </label>
              <label className="obs-slider">
                <span>{t("graph.linkDistance")}</span>
                <input
                  type="range"
                  min={50}
                  max={220}
                  step={5}
                  value={linkDistance}
                  onChange={(e) => setLinkDistance(Number(e.target.value))}
                />
              </label>
            </div>
          </aside>
        )}

        {!filtered.nodes.length && (
          <div className="obs-graph-empty">
            <p className="none">{mode === "local" ? t("flow.saveFirst") : t("graph.emptyGraph")}</p>
          </div>
        )}

        {hoveredId && (
          <div className="obs-graph-hint">
            {filtered.nodes.find((n) => n.id === hoveredId)?.title} · {t("graph.clickToOpen")}
          </div>
        )}
      </div>
    </div>
  );
}
