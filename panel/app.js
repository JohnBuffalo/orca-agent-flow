"use strict";

      const $ = (id) => document.getElementById(id);
      const state = {
        data: null,
        rootKey: null,
        activeRootKey: null,
        timer: null,
        soon: null,
        busy: false,
        lastError: "",
        resizeTimer: null,
        scopeBusy: false
      };

      function sourceShort(source) {
        switch (source) {
          case "opencode": return "OC";
          case "claude": return "CC";
          case "pi": return "Pi";
          case "kiro": return "Kiro";
          case "orchestration": return "ORC";
          default: return "";
        }
      }

      function escapeHtml(value) {
        return String(value ?? "").replace(/[&<>"']/g, (char) => {
          switch (char) {
            case "&": return "&amp;";
            case "<": return "&lt;";
            case ">": return "&gt;";
            case '"': return "&quot;";
            default: return "&#39;";
          }
        });
      }

      function formatTokens(value) {
        const n = Number(value) || 0;
        if (n >= 1000000) return `${(n / 1000000).toFixed(1)}m`;
        if (n >= 10000) return `${Math.round(n / 1000)}k`;
        if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
        return String(n);
      }

      function statusLabel(status) {
        switch (status) {
          case "working": return "执行中";
          case "waiting": return "等待";
          case "done": return "完成";
          case "failed": return "失败";
          case "interrupted": return "已中断";
          default: return "未知";
        }
      }

      function formatDuration(ms) {
        const n = Number(ms) || 0;
        if (n <= 0) return "";
        const seconds = Math.floor(n / 1000);
        if (seconds < 60) return `${seconds}s`;
        const minutes = Math.floor(seconds / 60);
        if (minutes < 60) return `${minutes}m`;
        const hours = Math.floor(minutes / 60);
        if (hours < 24) return `${hours}h`;
        return `${Math.floor(hours / 24)}d`;
      }

      function formatDurationLong(ms) {
        const n = Number(ms) || 0;
        if (n <= 0) return "";
        const seconds = Math.floor(n / 1000);
        if (seconds < 60) return `${seconds}s`;
        const minutes = Math.floor(seconds / 60);
        const rest = seconds % 60;
        if (minutes < 60) return rest ? `${minutes}m ${rest}s` : `${minutes}m`;
        const hours = Math.floor(minutes / 60);
        const mins = minutes % 60;
        if (hours < 24) return mins ? `${hours}h ${mins}m` : `${hours}h`;
        const days = Math.floor(hours / 24);
        const hrs = hours % 24;
        return hrs ? `${days}d ${hrs}h` : `${days}d`;
      }

      function statusColor(status) {
        switch (status) {
          case "working": return "#5b9dff";
          case "waiting": return "#f0b35a";
          case "done": return "#58c58a";
          case "failed": return "#ff6b78";
          case "interrupted": return "#e2915a";
          default: return "#8f95a6";
        }
      }

      function setWorkspace(text) {
        $("workspace").textContent = text || "Agent Flow";
        $("workspace").title = text || "";
      }

      function showBanner(message) {
        const banner = $("banner");
        if (!message) {
          banner.hidden = true;
          banner.textContent = "";
          return;
        }
        banner.hidden = false;
        banner.textContent = message;
      }

      function showEmpty(title, text) {
        $("graph").hidden = true;
        $("empty").hidden = false;
        $("emptyTitle").textContent = title;
        $("emptyText").textContent = text;
      }

      async function requestSnapshot(rootKey) {
        const plugin = window.orca && window.orca.plugin;
        if (!plugin || typeof plugin.request !== "function") {
          throw new Error("请在 Orca 桌面应用中打开此面板。");
        }
        const result = await plugin.request(
          "flow.snapshot",
          rootKey ? { rootKey } : {},
          { timeoutMs: 20000 }
        );
        // The frame API unwraps a worker answer, but tolerate the host-method shape too.
        if (result && typeof result === "object" && result.output && !Object.prototype.hasOwnProperty.call(result, "ok")) {
          return result.output;
        }
        return result;
      }

      async function requestSetScope(showAll) {
        const plugin = window.orca && window.orca.plugin;
        if (!plugin || typeof plugin.request !== "function") {
          throw new Error("请在 Orca 桌面应用中打开此面板。");
        }
        const result = await plugin.request(
          "flow.setShowAllAgents",
          { value: Boolean(showAll) },
          { timeoutMs: 10000 }
        );
        if (result && typeof result === "object" && result.output && !Object.prototype.hasOwnProperty.call(result, "ok")) {
          return result.output;
        }
        return result;
      }

      function renderScope(showAll, disabled) {
        const latest = $("scopeLatest");
        const all = $("scopeAll");
        $("scopeToggle").hidden = Boolean(disabled);
        latest.classList.toggle("active", !showAll);
        all.classList.toggle("active", Boolean(showAll));
        latest.setAttribute("aria-pressed", String(!showAll));
        all.setAttribute("aria-pressed", String(Boolean(showAll)));
      }

      async function setScope(showAll) {
        if (state.scopeBusy) return;
        const current = Boolean(state.data && state.data.showAllAgents);
        if (current === Boolean(showAll)) return;
        state.scopeBusy = true;
        $("scopeLatest").disabled = true;
        $("scopeAll").disabled = true;
        try {
          const result = await requestSetScope(showAll);
          if (result && result.ok === false) {
            throw new Error(result.error && result.error.message ? result.error.message : "无法保存设置。");
          }
          if (state.data) state.data.showAllAgents = Boolean(showAll);
          renderScope(Boolean(showAll));
          await refresh();
        } catch (error) {
          showBanner(error && error.message ? error.message : String(error));
        } finally {
          state.scopeBusy = false;
          $("scopeLatest").disabled = false;
          $("scopeAll").disabled = false;
        }
      }

      function schedule() {
        clearTimeout(state.timer);
        state.timer = null;
        if (document.visibilityState !== "visible") return;
        const delay = state.data && state.data.refreshMs ? state.data.refreshMs : 5000;
        state.timer = setTimeout(() => {
          state.timer = null;
          refresh();
        }, Math.max(1000, delay));
      }

      function refreshSoon() {
        if (state.soon) return;
        state.soon = setTimeout(() => {
          state.soon = null;
          refresh();
        }, 180);
      }

      async function refresh() {
        if (state.busy) return;
        state.busy = true;
        $("refresh").disabled = true;
        $("refresh").classList.add("spinning");
        try {
          const data = await requestSnapshot(state.rootKey);
          state.data = data;
          const active = data && data.activeRootKey ? data.activeRootKey : null;
          if (active && active !== state.activeRootKey) {
            // The person switched Orca tabs: follow the newly focused agent.
            state.activeRootKey = active;
            state.rootKey = active;
          } else if (!state.rootKey && data && data.selectedRootKey) {
            state.rootKey = data.selectedRootKey;
          }
          if (data && Array.isArray(data.roots)) {
            if (!data.roots.length) state.rootKey = null;
            else if (state.rootKey && !data.roots.some((root) => root.key === state.rootKey)) {
              state.rootKey = data.selectedRootKey || null;
            }
          }
          state.lastError = "";
          render();
          if (state.rootKey && data && data.selectedRootKey && state.rootKey !== data.selectedRootKey) {
            // We just followed a newly focused tab; fetch its graph now instead
            // of waiting for the next poll.
            refreshSoon();
          }
        } catch (error) {
          state.lastError = error && error.message ? error.message : String(error);
          showBanner(state.lastError);
          if (!state.data) {
            showEmpty("无法读取 Agent Flow", state.lastError);
          }
        } finally {
          state.busy = false;
          $("refresh").disabled = false;
          $("refresh").classList.remove("spinning");
          schedule();
        }
      }

      function render() {
        const data = state.data;
        if (!data) return;
        renderScope(data.showAllAgents === true, data.source === "orchestration");

        const workspace = data.workspace || {};
        const name = workspace.displayName || workspace.name || "当前 workspace";
        setWorkspace(workspace.branch ? `${name} · ${workspace.branch}` : name);

        const roots = Array.isArray(data.roots) ? data.roots : [];
        const select = $("rootSelect");
        select.hidden = roots.length <= 1;
        if (roots.length > 1) {
          const current = data.selectedRootKey || state.rootKey || "";
          select.innerHTML = roots
            .map((root) => {
              const prefix = root.sourceShort ? `[${root.sourceShort}] ` : "";
              return `<option value="${escapeHtml(root.key)}"${root.key === current ? " selected" : ""}>${escapeHtml(prefix + root.title)}</option>`;
            })
            .join("");
        }

        if (data.error) {
          showBanner(`${data.error.code}: ${data.error.message}`);
        } else if (Array.isArray(data.warnings) && data.warnings.length > 0) {
          showBanner(data.warnings.join("\n"));
        } else {
          showBanner("");
        }

        const graph = data.graph;
        const nodes = graph && Array.isArray(graph.nodes) ? graph.nodes : [];
        if (!nodes.length) {
          const where = workspace.path ? `Workspace: ${workspace.path}` : "";
          const detected = Array.isArray(data.sources) && data.sources.length
            ? "\n\n已检测: " + data.sources
                .map((source) => {
                  const hidden = source.hiddenCount ? `（已隐藏 ${source.hiddenCount}）` : "";
                  return `${source.label} ${source.rootCount}${hidden}`;
                })
                .join(" · ")
            : "";
          showEmpty(
            "没有可显示的 agent",
            `${where}${detected}\n\n请先在这个 workspace 里启动 OpenCode、Claude Code、Pi 或 Kiro 会话。`
          );
          $("stats").hidden = true;
          $("source").textContent = "OpenCode · Claude Code · Pi · Kiro · read-only";
          $("updated").textContent = "";
          return;
        }

        $("empty").hidden = true;
        $("graph").hidden = false;
        $("stats").hidden = false;

        const totals = graph.totals || {};
        $("statAgents").textContent = String(totals.agents || nodes.length);
        $("statRunning").textContent = String(totals.working || 0);
        $("statTokens").textContent = formatTokens(totals.tokens || 0);

        renderGraph(graph);
        const sourceName = data.sourceLabel || graph.sourceLabel || sourceShort(data.source) || "Agent Flow";
        const scopeLabel =
          data.showAllAgents === false && data.source !== "orchestration" ? " · 仅本轮" : "";
        $("source").textContent = `${sourceName} · ${nodes.length} agents${scopeLabel} · read-only`;
        $("updated").textContent = data.generatedAt
          ? new Date(data.generatedAt).toLocaleTimeString()
          : "";
      }

      function renderGraph(graph) {
        const host = $("graph");
        host.innerHTML = "";
        const nodes = Array.isArray(graph.nodes) ? graph.nodes : [];
        if (!nodes.length) return;

        const hostStyle = getComputedStyle(host);
        const paddingX =
          (parseFloat(hostStyle.paddingLeft) || 0) + (parseFloat(hostStyle.paddingRight) || 0);
        const viewportWidth = Math.max(280, (host.clientWidth || 0) - paddingX);
        const byId = new Map(nodes.map((node) => [node.id, node]));
        const children = new Map();
        for (const node of nodes) {
          if (!node.parentId || !byId.has(node.parentId)) continue;
          if (!children.has(node.parentId)) children.set(node.parentId, []);
          children.get(node.parentId).push(node);
        }
        for (const list of children.values()) {
          list.sort((a, b) => a.startedAt - b.startedAt || String(a.id).localeCompare(String(b.id)));
        }

        const NODE_W = 148;
        const NODE_H = 60;
        const GAP_X = 14;
        const GAP_Y = 34;
        const LAYER_GAP = NODE_H + GAP_Y;
        const positions = new Map();
        const layout = new Map();

        function measure(id, depth, seen) {
          if (layout.has(id)) return layout.get(id).width;
          const info = { depth, width: NODE_W };
          layout.set(id, info);
          if (seen.has(id)) return info.width;
          seen.add(id);
          const kids = children.get(id) || [];
          if (kids.length > 0) {
            let total = 0;
            for (const kid of kids) total += measure(kid.id, depth + 1, seen) + GAP_X;
            info.width = Math.max(NODE_W, total - GAP_X);
          }
          return info.width;
        }

        const roots = nodes.filter((node) => !node.parentId || !byId.has(node.parentId));
        const topRoots = roots.length ? roots : [nodes[0]];
        let totalWidth = 0;
        for (const root of topRoots) totalWidth += measure(root.id, 0, new Set()) + GAP_X;
        totalWidth = Math.max(NODE_W, totalWidth - GAP_X);

        const maxDepth = Math.max(0, ...[...layout.values()].map((info) => info.depth));
        const canvasWidth = Math.max(viewportWidth, totalWidth);
        const canvasHeight = (maxDepth + 1) * LAYER_GAP - GAP_Y;
        host.style.overflowX = totalWidth > viewportWidth ? "auto" : "hidden";
        let cursorX = Math.max(0, (canvasWidth - totalWidth) / 2);

        function place(id, left) {
          const info = layout.get(id);
          if (!info) return;
          positions.set(id, {
            x: left + (info.width - NODE_W) / 2,
            y: info.depth * LAYER_GAP
          });
          const kids = children.get(id) || [];
          if (kids.length === 0) return;
          const total =
            kids.reduce((sum, kid) => sum + layout.get(kid.id).width, 0) + GAP_X * (kids.length - 1);
          let childLeft = left + (info.width - total) / 2;
          for (const kid of kids) {
            place(kid.id, childLeft);
            childLeft += layout.get(kid.id).width + GAP_X;
          }
        }

        for (const root of topRoots) {
          place(root.id, cursorX);
          cursorX += layout.get(root.id).width + GAP_X;
        }

        const canvas = document.createElement("div");
        canvas.className = "graph-canvas";
        canvas.style.width = `${canvasWidth}px`;
        canvas.style.height = `${Math.max(canvasHeight, NODE_H) + 8}px`;

        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.classList.add("edges");
        svg.setAttribute("width", String(canvasWidth));
        svg.setAttribute("height", String(Math.max(canvasHeight, NODE_H) + 8));

        const defs = document.createElementNS("http://www.w3.org/2000/svg", "defs");
        for (const status of ["working", "waiting", "done", "failed", "interrupted", "unknown"]) {
          const marker = document.createElementNS("http://www.w3.org/2000/svg", "marker");
          marker.setAttribute("id", `arrow-${status}`);
          marker.setAttribute("viewBox", "0 0 8 8");
          marker.setAttribute("refX", "7");
          marker.setAttribute("refY", "4");
          marker.setAttribute("markerWidth", "7");
          marker.setAttribute("markerHeight", "7");
          marker.setAttribute("orient", "auto");
          const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
          path.setAttribute("d", "M0,0 L8,4 L0,8 z");
          path.setAttribute("fill", statusColor(status));
          marker.appendChild(path);
          defs.appendChild(marker);
        }
        svg.appendChild(defs);

        for (const edge of graph.edges || []) {
          const from = positions.get(edge.from);
          const to = positions.get(edge.to);
          if (!from || !to) continue;
          const x1 = from.x + NODE_W / 2;
          const y1 = from.y + NODE_H;
          const x2 = to.x + NODE_W / 2;
          const y2 = to.y;
          const bend = Math.max(16, (y2 - y1) * 0.55);
          const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
          path.setAttribute("d", `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`);
          path.setAttribute("class", `edge edge-${edge.state || "unknown"} edge-${edge.kind || "session"}`);
          path.setAttribute("stroke", statusColor(edge.state));
          path.setAttribute("marker-end", `url(#arrow-${edge.state || "unknown"})`);
          if (edge.kind === "dispatch") {
            const title = document.createElementNS("http://www.w3.org/2000/svg", "title");
            title.textContent = `dispatch: ${edge.taskTitle || ""}`;
            path.appendChild(title);
          }
          svg.appendChild(path);
        }
        canvas.appendChild(svg);

        for (const node of nodes) {
          const pos = positions.get(node.id);
          if (!pos) continue;
          const card = document.createElement("div");
          card.className = `card state-${node.state || "unknown"}${node.isRoot ? " root" : ""}`;
          card.style.left = `${pos.x}px`;
          card.style.top = `${pos.y}px`;
          card.style.width = `${NODE_W}px`;
          card.style.height = `${NODE_H}px`;
          const tokens = node.tokens || {};
          const tokensKnown = tokens.known !== false;
          const breakdown = tokensKnown
            ? [
                `input ${tokens.input || 0}`,
                `output ${tokens.output || 0}`,
                `reasoning ${tokens.reasoning || 0}`,
                `cache read ${tokens.cacheRead || 0}`,
                `cache write ${tokens.cacheWrite || 0}`,
                `total ${tokens.total || 0}`
              ].join(" · ")
            : "tokens unknown";
          const nodeSource = node.source || graph.source || "";
          const durationLabel = formatDuration(node.lastTurnMs);
          if (durationLabel) card.classList.add("has-time");
          const tooltip = [
            node.title,
            nodeSource ? `source: ${nodeSource}` : "",
            node.model ? `model: ${node.model}` : "",
            `status: ${node.state || "unknown"}`,
            node.taskStatus ? `task: ${node.taskStatus}` : "",
            node.lastTurnMs ? `last turn: ${formatDurationLong(node.lastTurnMs)}` : "",
            node.totalExecutionMs
              ? `total execution: ${formatDurationLong(node.totalExecutionMs)} · ${node.turnCount || 0} turns`
              : "",
            breakdown,
            node.cost ? `cost: $${Number(node.cost).toFixed(4)}` : "",
            node.credits ? `credits: ${Number(node.credits).toFixed(2)}` : ""
          ].filter(Boolean).join("\n");
          card.title = tooltip;
          card.innerHTML = `
            ${durationLabel ? `<div class="card-time">${escapeHtml(durationLabel)}</div>` : ""}
            <div class="card-title">${escapeHtml(node.title)}</div>
            <div class="card-line">
              <span class="dot"></span>
              <span class="status">${escapeHtml(statusLabel(node.state))}</span>
              <span class="agent">@${escapeHtml(node.agent || "agent")}</span>
              <span class="tokens">${tokensKnown ? formatTokens(tokens.total || 0) : "—"}</span>
            </div>
          `;
          canvas.appendChild(card);
        }

        host.appendChild(canvas);
      }

      function bind() {
        $("refresh").addEventListener("click", () => refresh());
        $("scopeLatest").addEventListener("click", () => setScope(false));
        $("scopeAll").addEventListener("click", () => setScope(true));
        $("rootSelect").addEventListener("change", (event) => {
          state.rootKey = event.target.value || null;
          refresh();
        });
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible") refreshSoon();
          else schedule();
        });
        window.addEventListener("resize", () => {
          clearTimeout(state.resizeTimer);
          state.resizeTimer = setTimeout(() => {
            if (state.data && state.data.graph && state.data.graph.nodes.length) render();
          }, 150);
        });
        try {
          if (window.orca && typeof window.orca.on === "function") {
            window.orca.on("agent.status.changed", refreshSoon);
            window.orca.on("workspace.changed", () => {
              state.rootKey = null;
              state.activeRootKey = null;
              refreshSoon();
            });
          }
        } catch {
          // The panel still polls if event subscription is unavailable.
        }
      }

      bind();
      refresh();
    