let state = { summary: {}, endpoints: [], incidents: [] };
let currentView = "monitors";
let statusFilter = "all";
let incidentFilter = "all";
const expandedRows = new Set();

const VIEW_META = {
  monitors: {
    title: "Monitored Services",
    sub: "Real-time HTTP telemetry, TLS certificate expiry, and automated LLM incident triage."
  },
  incidents: {
    title: "AI Incident Triage",
    sub: "Structured root-cause diagnoses, remediation steps, and reproducible curl commands."
  },
  chaos: {
    title: "Chaos Simulator",
    sub: "Inject controlled failures into the local demo microservice to verify end-to-end resilience."
  }
};

function esc(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function showToast(msg) {
  const el = document.getElementById("toastBanner");
  el.textContent = msg;
  el.style.display = "block";
}

function hideToast() {
  document.getElementById("toastBanner").style.display = "none";
}

function switchView(view) {
  currentView = view;
  ["monitors", "incidents", "chaos"].forEach(v => {
    document.getElementById(`view-${v}`).classList.toggle("active", v === view);
    document.getElementById(`nav-${v}`).classList.toggle("active", v === view);
    document.getElementById(`tab-${v}`).classList.toggle("active", v === view);
  });
  document.getElementById("pageTitle").textContent = VIEW_META[view].title;
  document.getElementById("pageSub").textContent = VIEW_META[view].sub;
}

function setFilter(f) {
  statusFilter = f;
  ["all", "healthy", "down"].forEach(k => {
    document.getElementById(`filt-${k}`).classList.toggle("active", k === f);
  });
  renderEndpoints();
}

function setIncFilter(f) {
  incidentFilter = f;
  document.getElementById("inc-filt-all").classList.toggle("active", f === "all");
  document.getElementById("inc-filt-open").classList.toggle("active", f === "OPEN");
  document.getElementById("inc-filt-resolved").classList.toggle("active", f === "RESOLVED");
  renderIncidents();
}

function toggleRow(id) {
  if (expandedRows.has(id)) expandedRows.delete(id);
  else expandedRows.add(id);
  renderEndpoints();
}

function openModal() {
  document.getElementById("addModal").classList.add("open");
  setTimeout(() => document.getElementById("epName").focus(), 40);
}

function closeModal() {
  document.getElementById("addModal").classList.remove("open");
}

function backdropClose(e) {
  if (e.target.id === "addModal") closeModal();
}

document.addEventListener("keydown", e => {
  if (e.key === "Escape") closeModal();
});

async function loadDashboard() {
  try {
    const res = await fetch("/api/dashboard");
    state = await res.json();
    renderSummary();
    renderAlertBanner();
    renderEndpoints();
    renderRecentActivity();
    renderIncidents();
  } catch (err) {
    console.error("Dashboard refresh failed:", err);
  }
}

function calcLatencyStats(pings) {
  const vals = (pings || []).map(p => Number(p.latency_ms)).filter(v => !isNaN(v));
  if (!vals.length) return { min: 0, avg: 0, p95: 0 };
  const sorted = [...vals].sort((a, b) => a - b);
  const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
  const avg = vals.reduce((a, b) => a + b, 0) / vals.length;
  return {
    min: Math.round(sorted[0]),
    avg: Math.round(avg),
    p95: Math.round(sorted[p95Idx])
  };
}

function buildSparkline(pings, threshold) {
  const vals = (pings || []).map(p => Number(p.latency_ms)).filter(v => !isNaN(v));
  if (vals.length < 2) return "";
  const w = 56, h = 18;
  const maxVal = Math.max(...vals, threshold * 0.6, 100);
  const minVal = Math.min(...vals, 0);
  const range = Math.max(maxVal - minVal, 1);

  const pts = vals.map((v, i) => {
    const x = (i / (vals.length - 1)) * w;
    const y = h - ((v - minVal) / range) * (h - 4) - 2;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");

  const latest = vals[vals.length - 1];
  const stroke = latest > threshold ? "#ef4444" : (latest > threshold * 0.5 ? "#d97706" : "#6b7280");
  return `<svg class="sparkline" viewBox="0 0 ${w} ${h}"><polyline fill="none" stroke="${stroke}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" points="${pts}" /></svg>`;
}

function buildExpandedChart(pings, threshold) {
  const vals = (pings || []).map(p => Number(p.latency_ms)).filter(v => !isNaN(v));
  if (vals.length < 2) return `<div class="lat-meta">Not enough samples yet.</div>`;

  const w = 420, h = 92;
  const maxVal = Math.max(...vals, threshold * 1.1, 100);
  const pts = vals.map((v, i) => {
    const x = (i / (vals.length - 1)) * w;
    const y = h - (v / maxVal) * (h - 10) - 5;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(" ");

  const threshY = (h - (threshold / maxVal) * (h - 10) - 5).toFixed(1);
  return `
    <svg viewBox="0 0 ${w} ${h}" style="width:100%;height:92px;display:block;">
      <line x1="0" y1="${threshY}" x2="${w}" y2="${threshY}" stroke="#ef4444" stroke-dasharray="4 4" stroke-width="1" opacity="0.6" />
      <text x="${w - 4}" y="${Math.max(10, threshY - 4)}" text-anchor="end" fill="#b91c1c" font-size="9" font-family="monospace">threshold ${threshold}ms</text>
      <polyline fill="none" stroke="#111827" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" points="${pts}" />
    </svg>
  `;
}

function renderSummary() {
  const s = state.summary;
  const total = s.total_endpoints ?? 0;
  const healthy = s.healthy_endpoints ?? 0;
  const open = s.open_incidents ?? 0;
  const avg = s.avg_latency_ms ?? 0;
  const isDegraded = open > 0 || healthy < total;

  // Sidebar & Brand dot
  document.getElementById("brandDot").classList.toggle("degraded", isDegraded);
  document.getElementById("sideEpCount").textContent = total;

  const sideInc = document.getElementById("sideIncCount");
  sideInc.textContent = open;
  sideInc.className = "nav-count" + (open > 0 ? " alert" : "");

  document.getElementById("sideInterval").textContent = `${s.check_interval_seconds ?? 30}s`;
  document.getElementById("sideChaos").textContent = s.chaos_mode || "healthy";

  // Single-Line Status Strip
  const strip = document.getElementById("statusStrip");
  strip.classList.toggle("degraded", isDegraded);
  const headline = isDegraded
    ? `${total - healthy} service${total - healthy === 1 ? "" : "s"} degraded`
    : "All systems operational";

  document.getElementById("statusStripText").innerHTML =
    `<strong>${headline}</strong> &middot; ${healthy} of ${total} healthy &middot; avg ${avg} ms &middot; ${open} open incident${open === 1 ? "" : "s"}`;

  ["healthy", "502", "429", "slow"].forEach(m => {
    const card = document.getElementById(`chaos-${m}`);
    if (card) card.classList.toggle("selected", s.chaos_mode === m);
  });
}

function renderAlertBanner() {
  const banner = document.getElementById("incidentAlertBanner");
  const openIncs = (state.incidents || []).filter(i => i.status === "OPEN");

  if (!openIncs.length) {
    banner.style.display = "none";
    return;
  }

  const top = openIncs[0];
  const extra = openIncs.length > 1 ? ` (+${openIncs.length - 1} more)` : "";
  banner.style.display = "block";
  banner.innerHTML = `
    <div class="alert-top">
      <div class="alert-title">
        <span>Active Incident: ${esc(top.endpoint_name)} &mdash; ${esc(top.error_signature)}${extra}</span>
        <span class="pill pill-red">${esc(top.severity || "P2-High")}</span>
      </div>
      <div class="alert-actions">
        <button class="btn-alert" onclick="copyCmd(this, ${JSON.stringify(top.curl_reproduce_cmd || "")})">Copy curl</button>
        <button class="btn-alert" onclick="switchView('incidents')">Inspect Full Triage &rarr;</button>
      </div>
    </div>
    <div class="alert-rca"><strong>AI Triage:</strong> ${esc(top.probable_root_cause)}</div>
  `;
}

function buildHeartbeatStrip(pings) {
  const slots = 30;
  const list = Array.isArray(pings) ? pings : [];
  const padCount = Math.max(0, slots - list.length);
  let html = '<div class="hb-strip">';
  for (let i = 0; i < padCount; i++) {
    html += '<span class="hb-bar" title="No sample yet"></span>';
  }
  for (const p of list.slice(-slots)) {
    const cls = p.is_healthy ? "ok" : "fail";
    const tip = `${p.is_healthy ? "OK" : "FAIL"} · HTTP ${p.status_code ?? "-"} · ${p.latency_ms}ms · ${p.checked_at} UTC`;
    html += `<span class="hb-bar ${cls}" title="${esc(tip)}"></span>`;
  }
  html += "</div>";
  return html;
}

function renderEndpoints() {
  const tbody = document.getElementById("endpointsBody");
  const q = (document.getElementById("searchInput").value || "").trim().toLowerCase();

  const filtered = (state.endpoints || []).filter(ep => {
    const matchesText = !q || ep.name.toLowerCase().includes(q) || ep.url.toLowerCase().includes(q);
    const matchesStatus =
      statusFilter === "all" ||
      (statusFilter === "healthy" && ep.is_healthy === true) ||
      (statusFilter === "down" && ep.is_healthy === false);
    return matchesText && matchesStatus;
  });

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="7" class="empty-state">No matching endpoints found.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered.map(ep => {
    const isExpanded = expandedRows.has(ep.id);
    const isDown = ep.is_healthy === false;
    const stats = calcLatencyStats(ep.recent_pings);

    // Status signal: clean green dot for healthy; explicit pill only for non-healthy
    let statusCell = `<span class="pill pill-gray"><span class="pill-dot"></span>Pending</span>`;
    if (ep.is_healthy === true) {
      statusCell = `<span class="status-dot-only" title="Healthy"><span class="status-dot-green"></span></span>`;
    } else if (isDown) {
      statusCell = `<span class="pill pill-red"><span class="pill-dot"></span>${esc(ep.last_error || "Down")}</span>`;
    }

    // Latency context: color cue + sparkline + p95
    const lat = ep.last_latency_ms;
    const thresh = ep.latency_threshold_ms || 1500;
    let latCls = "mono-num";
    if (lat !== null) {
      if (lat > thresh) latCls += " lat-bad";
      else if (lat > thresh * 0.5) latCls += " lat-warn";
    }
    const latText = lat !== null ? `${lat} ms` : "-";
    const spark = buildSparkline(ep.recent_pings, thresh);

    let sslHtml = `<span class="lat-meta">HTTP (No TLS)</span>`;
    if (ep.ssl_days_remaining !== null) {
      const cls = ep.ssl_days_remaining <= 14 ? "pill-red" : "pill-green";
      sslHtml = `<span class="pill ${cls}">${ep.ssl_days_remaining}d left</span>
                 <div class="lat-meta" style="margin-top:3px;">${esc(ep.tls_version || "")} &middot; ${esc(ep.ssl_issuer || "")}</div>`;
    }

    let html = `
      <tr class="ep-row ${isDown ? "row-down" : ""} ${isExpanded ? "expanded" : ""}" onclick="toggleRow(${ep.id})">
        <td>
          <div class="svc-head">
            <span class="row-chevron">&#9656;</span>
            <span class="svc-name">${esc(ep.name)}</span>
          </div>
          <div class="svc-url">${esc(ep.url)}</div>
        </td>
        <td>${statusCell}</td>
        <td class="mono-num">${ep.last_status_code ?? "-"}</td>
        <td>
          <div class="lat-cell">
            <div class="lat-top">
              <span class="${latCls}">${latText}</span>
              ${spark}
            </div>
            <span class="lat-meta">p95 ${stats.p95}ms / ${thresh}ms</span>
          </div>
        </td>
        <td>
          <div class="uptime-wrap">
            ${buildHeartbeatStrip(ep.recent_pings)}
            <span class="uptime-meta">${ep.uptime_pct}% &middot; last ${ep.total_pings} checks</span>
          </div>
        </td>
        <td>${sslHtml}</td>
        <td>
          <button class="btn-ghost-danger" onclick="event.stopPropagation(); deleteEndpoint(${ep.id})">Delete</button>
        </td>
      </tr>
    `;

    if (isExpanded) {
      const epInc = (state.incidents || []).find(i => i.endpoint_id === ep.id);
      const incSummary = epInc
        ? `<div><strong>${esc(epInc.error_signature)}</strong> (${esc(epInc.status)})</div>
           <div class="lat-meta" style="margin:4px 0 8px;">${esc(epInc.started_at)} UTC</div>
           <div style="font-size:0.81rem;color:var(--ink-secondary);margin-bottom:10px;">${esc(epInc.probable_root_cause)}</div>
           <button class="btn" style="padding:5px 10px;font-size:0.78rem;" onclick="switchView('incidents')">Open Full Triage &rarr;</button>`
        : `<div class="lat-meta">No incidents recorded for this service.</div>`;

      html += `
        <tr class="detail-row">
          <td colspan="7">
            <div class="detail-grid">
              <div class="detail-panel">
                <div class="detail-label">
                  <span>Latency Trend (Last 30 Checks)</span>
                  <span>Expected HTTP ${ep.expected_status}</span>
                </div>
                ${buildExpandedChart(ep.recent_pings, thresh)}
                <div class="detail-stats">
                  <span>min: ${stats.min}ms</span>
                  <span>avg: ${stats.avg}ms</span>
                  <span>p95: ${stats.p95}ms</span>
                  <span>last checked: ${esc(ep.last_checked_at || "-")} UTC</span>
                </div>
              </div>
              <div class="detail-panel">
                <div class="detail-label"><span>Latest Service Incident</span></div>
                ${incSummary}
              </div>
            </div>
          </td>
        </tr>
      `;
    }

    return html;
  }).join("");
}

function renderRecentActivity() {
  const box = document.getElementById("recentActivityList");
  const recent = (state.incidents || []).slice(0, 4);

  if (!recent.length) {
    box.innerHTML = `<div class="empty-state" style="padding:24px;">No recent incidents recorded. Use the Chaos Simulator tab to test live AI triage.</div>`;
    return;
  }

  box.innerHTML = recent.map(inc => {
    const isOpen = inc.status === "OPEN";
    const pill = isOpen
      ? `<span class="pill pill-red"><span class="pill-dot"></span>Open</span>`
      : `<span class="pill pill-green"><span class="pill-dot"></span>Resolved (${inc.downtime_seconds ?? 0}s)</span>`;

    return `
      <div class="activity-item">
        <div class="activity-left">
          <div class="activity-main">${esc(inc.endpoint_name)} &mdash; <span class="mono-num">${esc(inc.error_signature)}</span></div>
          <div class="activity-sub">${esc(inc.probable_root_cause)}</div>
        </div>
        <div class="activity-right">
          ${pill}
          <span>${esc(inc.started_at)} UTC</span>
        </div>
      </div>
    `;
  }).join("");
}

function renderIncidents() {
  const box = document.getElementById("incidentsContainer");
  const filtered = (state.incidents || []).filter(inc => {
    return incidentFilter === "all" || inc.status === incidentFilter;
  });

  if (!filtered.length) {
    box.innerHTML = `<div class="empty-state">No incidents match this filter. Use the Chaos Simulator tab to test live AI triage.</div>`;
    return;
  }

  box.innerHTML = filtered.map(inc => {
    const isOpen = inc.status === "OPEN";
    const sevCls = inc.severity === "P1-Critical" ? "pill-red" : (inc.severity === "P2-High" ? "pill-amber" : "pill-gray");
    const statusPill = isOpen
      ? `<span class="pill pill-red"><span class="pill-dot"></span>Open Incident</span>`
      : `<span class="pill pill-green"><span class="pill-dot"></span>Resolved (${inc.downtime_seconds ?? 0}s)</span>`;

    const stepsHtml = (inc.remediation_steps || [])
      .map(s => `<li>${esc(s)}</li>`)
      .join("");

    const conf = inc.confidence_score ? `${Math.round(inc.confidence_score * 100)}% conf` : "";

    return `
      <div class="incident-card ${isOpen ? "open" : ""}">
        <div class="inc-header">
          <div>
            <span class="inc-title">${esc(inc.endpoint_name)}</span>
            <span class="inc-code">${esc(inc.error_signature)}</span>
          </div>
          <div class="inc-pills">
            ${statusPill}
            <span class="pill ${sevCls}">${esc(inc.severity || "P2-High")}</span>
            <span class="pill pill-gray">${esc(inc.failure_layer || "Unknown")}</span>
            ${conf ? `<span class="pill pill-gray">${esc(conf)}</span>` : ""}
          </div>
        </div>
        <div class="inc-meta">
          ${esc(inc.endpoint_url)} &middot; Started: ${esc(inc.started_at)} UTC${inc.resolved_at ? ` &middot; Resolved: ${esc(inc.resolved_at)} UTC` : ""}
        </div>
        <div class="inc-box">
          <div class="inc-label">AI Root-Cause Analysis</div>
          <div>${esc(inc.probable_root_cause)}</div>
        </div>
        <div class="inc-label">Recommended Remediation Steps</div>
        <ol class="steps-ol">${stepsHtml}</ol>
        <div class="curl-bar">
          <span>${esc(inc.curl_reproduce_cmd)}</span>
          <button class="copy-btn" onclick="copyCmd(this, ${JSON.stringify(inc.curl_reproduce_cmd || "")})">Copy</button>
        </div>
      </div>
    `;
  }).join("");
}

async function setChaos(mode) {
  showToast(`Switching Chaos Simulator to '${mode}' and running live probe + AI triage...`);
  try {
    await fetch(`/chaos/mode/${mode}`, { method: "POST" });
    await fetch("/api/check-now", { method: "POST" });
    await loadDashboard();
  } finally {
    hideToast();
  }
}

async function triggerManualCheck() {
  const btn = document.getElementById("checkNowBtn");
  btn.disabled = true;
  btn.textContent = "Checking...";
  try {
    await fetch("/api/check-now", { method: "POST" });
    await loadDashboard();
  } finally {
    btn.disabled = false;
    btn.textContent = "Run Check Now";
  }
}

async function addEndpoint(event) {
  event.preventDefault();
  const btn = document.getElementById("addBtn");
  btn.disabled = true;
  btn.textContent = "Probing...";
  const payload = {
    name: document.getElementById("epName").value.trim(),
    url: document.getElementById("epUrl").value.trim(),
    expected_status: parseInt(document.getElementById("epStatus").value, 10),
    latency_threshold_ms: parseInt(document.getElementById("epLatency").value, 10),
  };
  try {
    const res = await fetch("/api/endpoints", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json();
      alert(err.detail || "Failed to add endpoint.");
    } else {
      event.target.reset();
      closeModal();
      await loadDashboard();
    }
  } finally {
    btn.disabled = false;
    btn.textContent = "Add & Probe Endpoint";
  }
}

async function deleteEndpoint(id) {
  if (!confirm("Delete this endpoint and all of its ping history?")) return;
  expandedRows.delete(id);
  await fetch(`/api/endpoints/${id}`, { method: "DELETE" });
  await loadDashboard();
}

function copyCmd(btn, text) {
  navigator.clipboard.writeText(text);
  const prev = btn.textContent;
  btn.textContent = "Copied";
  setTimeout(() => { btn.textContent = prev; }, 1400);
}

loadDashboard();
setInterval(loadDashboard, 5000);