let state = { summary: {}, endpoints: [], incidents: [] };
let currentView = "monitors";
let statusFilter = "all";
let incidentFilter = "all";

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
    renderEndpoints();
    renderIncidents();
  } catch (err) {
    console.error("Dashboard refresh failed:", err);
  }
}

function renderSummary() {
  const s = state.summary;
  document.getElementById("kpiTotal").textContent = s.total_endpoints ?? 0;
  document.getElementById("kpiHealthy").textContent = `${s.healthy_endpoints ?? 0} / ${s.total_endpoints ?? 0}`;

  const openEl = document.getElementById("kpiOpen");
  openEl.textContent = s.open_incidents ?? 0;
  openEl.className = "kpi-val " + ((s.open_incidents || 0) > 0 ? "val-danger" : "val-ok");

  document.getElementById("kpiLatency").textContent = `${s.avg_latency_ms ?? 0} ms`;

  document.getElementById("sideEpCount").textContent = s.total_endpoints ?? 0;
  const sideInc = document.getElementById("sideIncCount");
  sideInc.textContent = s.open_incidents ?? 0;
  sideInc.className = "nav-count" + ((s.open_incidents || 0) > 0 ? " alert" : "");

  document.getElementById("sideInterval").textContent = `${s.check_interval_seconds ?? 30}s`;
  document.getElementById("sideChaos").textContent = s.chaos_mode || "healthy";

  ["healthy", "502", "429", "slow"].forEach(m => {
    const card = document.getElementById(`chaos-${m}`);
    if (card) card.classList.toggle("selected", s.chaos_mode === m);
  });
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
    let statusPill = `<span class="pill pill-gray"><span class="pill-dot"></span>Pending</span>`;
    if (ep.is_healthy === true) {
      statusPill = `<span class="pill pill-green"><span class="pill-dot"></span>Healthy</span>`;
    } else if (ep.is_healthy === false) {
      statusPill = `<span class="pill pill-red"><span class="pill-dot"></span>${esc(ep.last_error || "Down")}</span>`;
    }

    let sslHtml = `<span class="svc-url">HTTP (No TLS)</span>`;
    if (ep.ssl_days_remaining !== null) {
      const cls = ep.ssl_days_remaining <= 14 ? "pill-red" : "pill-green";
      sslHtml = `<span class="pill ${cls}">${ep.ssl_days_remaining}d left</span>
                 <div class="svc-url">${esc(ep.tls_version || "")} &middot; ${esc(ep.ssl_issuer || "")}</div>`;
    }

    const latText = ep.last_latency_ms !== null ? `${ep.last_latency_ms} ms` : "-";
    const latStyle = ep.last_latency_ms > ep.latency_threshold_ms ? "color:var(--amber-ink);font-weight:600;" : "";

    return `
      <tr>
        <td>
          <div class="svc-name">${esc(ep.name)}</div>
          <div class="svc-url">${esc(ep.url)}</div>
        </td>
        <td>${statusPill}</td>
        <td class="mono-num">${ep.last_status_code ?? "-"}</td>
        <td class="mono-num" style="${latStyle}">${latText}</td>
        <td>
          <div class="uptime-wrap">
            ${buildHeartbeatStrip(ep.recent_pings)}
            <span class="uptime-meta">${ep.uptime_pct}% (${ep.total_pings} pings)</span>
          </div>
        </td>
        <td>${sslHtml}</td>
        <td><button class="btn-ghost-danger" onclick="deleteEndpoint(${ep.id})">Delete</button></td>
      </tr>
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