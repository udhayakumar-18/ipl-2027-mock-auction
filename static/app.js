const state = {
  ws: null,
  clientId: null,
  roomCode: null,
  serverState: null,
  allPlayers: [],
  soundOn: true,
  draftMarqueeIds: new Set(),
};

const COUNTRY_FLAGS = {
  "India": "🇮🇳",
  "Australia": "🇦🇺",
  "England": "🏴󠁧󠁢󠁥󠁮󠁧󠁿",
  "New Zealand": "🇳🇿",
  "South Africa": "🇿🇦",
  "Sri Lanka": "🇱🇰",
  "West Indies": "🏝️",
  "Afghanistan": "🇦🇫",
  "Zimbabwe": "🇿🇼",
  "USA": "🇺🇸",
};

const ROLE_ICONS = {
  "BATTER": "🏏",
  "BOWLER": "⚾",
  "ALL-ROUNDER": "⚡",
  "WICKETKEEPER": "🧤",
};

function formatLakh(lakh) {
  if (lakh === null || lakh === undefined) return "₹0L";
  if (lakh >= 100) {
    const cr = lakh / 100;
    return `₹${Number.isInteger(cr) ? cr : cr.toFixed(2)} Cr`;
  }
  return `₹${lakh} L`;
}

function showToast(msg) {
  const wrap = document.getElementById("toast-container");
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => el.remove(), 3200);
}

// Web Audio SFX
let audioCtx = null;
function playTone(freq, dur = 0.1, type = "sine", vol = 0.08) {
  if (!state.soundOn) return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const osc = audioCtx.createOscillator();
    const gain = audioCtx.createGain();
    osc.type = type;
    osc.frequency.value = freq;
    gain.gain.setValueAtTime(vol, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + dur);
    osc.connect(gain);
    gain.connect(audioCtx.destination);
    osc.start();
    osc.stop(audioCtx.currentTime + dur);
  } catch {}
}

// Global tactile click feedback on every button
document.addEventListener("click", (e) => {
  const btn = e.target.closest("button");
  if (!btn || btn.disabled) return;
  btn.classList.remove("btn-clicked");
  void btn.offsetWidth;
  btn.classList.add("btn-clicked");
  setTimeout(() => btn.classList.remove("btn-clicked"), 240);
  if (btn.id !== "btn-place-bid") {
    playTone(460, 0.035, "sine", 0.025);
  }
});

// Player photo cache + Wikipedia portrait lookup with clean fallback
const photoCache = new Map();
let activePhotoPlayerId = null;

async function loadPlayerPhoto(player) {
  const imgEl = document.getElementById("p-photo");
  const fbEl = document.getElementById("p-avatar-fallback");
  if (!imgEl || !fbEl) return;

  activePhotoPlayerId = player.id;
  const initials = player.name
    .split(" ")
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join("");
  fbEl.innerHTML = `<span>${initials}</span><small>${ROLE_ICONS[player.specialism] || "🏏"}</small>`;
  imgEl.classList.add("hidden");
  fbEl.classList.remove("hidden");

  if (photoCache.has(player.id)) {
    const cached = photoCache.get(player.id);
    if (cached) {
      imgEl.src = cached;
      imgEl.classList.remove("hidden");
      fbEl.classList.add("hidden");
    }
    return;
  }

  const slug = encodeURIComponent(player.name.replace(/\s+/g, "_"));
  const candidates = [
    `https://en.wikipedia.org/api/rest_v1/page/summary/${slug}`,
    `https://en.wikipedia.org/api/rest_v1/page/summary/${slug}_(cricketer)`,
  ];

  let foundUrl = null;
  for (const url of candidates) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const data = await res.json();
      if (data.type !== "disambiguation" && data.thumbnail?.source) {
        const desc = `${data.description || ""} ${data.extract || ""}`.toLowerCase();
        if (desc.includes("cricket") || desc.includes("ipl") || desc.includes("bowler") || desc.includes("batsman") || desc.includes("batter")) {
          foundUrl = data.thumbnail.source;
          break;
        }
      }
    } catch {}
  }

  photoCache.set(player.id, foundUrl);
  if (foundUrl && activePhotoPlayerId === player.id) {
    imgEl.src = foundUrl;
    imgEl.onload = () => {
      if (activePhotoPlayerId === player.id) {
        imgEl.classList.remove("hidden");
        fbEl.classList.add("hidden");
      }
    };
  }
}

function switchView(name) {
  document.querySelectorAll(".view").forEach((v) => v.classList.remove("active"));
  document.getElementById(`view-${name}`).classList.add("active");
}

function sendWS(payload) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    state.ws.send(JSON.stringify(payload));
  }
}

function connectWS(onOpenCallback) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) {
    onOpenCallback();
    return;
  }
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${proto}//${location.host}/ws`);
  state.ws = ws;

  ws.onopen = () => onOpenCallback();
  ws.onmessage = (ev) => {
    const data = JSON.parse(ev.data);
    handleServerMessage(data);
  };
  ws.onclose = () => {
    showToast("Disconnected from server.");
  };
}

function handleServerMessage(data) {
  if (data.type === "error") {
    showToast(data.message);
    return;
  }
  if (data.type === "joined") {
    state.clientId = data.clientId;
    state.roomCode = data.roomCode;
    return;
  }
  if (data.type === "tick") {
    if (state.serverState) {
      state.serverState.auction.timeLeft = data.timeLeft;
      renderTimer();
      if (data.timeLeft <= 3 && data.timeLeft > 0) playTone(520, 0.07, "triangle", 0.05);
    }
    return;
  }
  if (data.type === "chat") {
    if (state.serverState) {
      state.serverState.chat.push(data.entry);
      renderChat();
    }
    return;
  }
  if (data.type === "state") {
    const prevBid = state.serverState?.auction?.currentBidLakh;
    const prevBidder = state.serverState?.auction?.highestBidder;
    const prevPhase = state.serverState?.phase;
    state.serverState = data;

    if (data.phase === "lobby") {
      switchView("lobby");
      renderLobby();
    } else {
      switchView("auction");
      renderArena();
      if (data.auction.highestBidder && (data.auction.currentBidLakh !== prevBid || data.auction.highestBidder !== prevBidder)) {
        playTone(680, 0.12, "sine", 0.08);
      }
      if (data.phase === "result_pause" && prevPhase !== "result_pause") {
        playTone(data.auction.lastResult?.status === "SOLD" ? 880 : 240, 0.25, "triangle", 0.1);
      }
    }
  }
}

function isHost() {
  return state.serverState && state.serverState.room.hostId === state.clientId;
}

function myClient() {
  if (!state.serverState) return null;
  return state.serverState.clients.find((c) => c.id === state.clientId) || null;
}

// LANDING
async function loadPublicRooms() {
  const res = await fetch("/api/rooms");
  const rooms = await res.json();
  const list = document.getElementById("public-rooms-list");
  if (!rooms.length) {
    list.innerHTML = `<div class="empty-state">No public rooms active right now. Create one!</div>`;
    return;
  }
  list.innerHTML = rooms
    .map(
      (r) => `
      <div class="room-item">
        <div>
          <div class="room-item-title">${escapeHtml(r.name)} <span class="gold-text">[${r.code}]</span></div>
          <div class="room-item-meta">${r.phase.toUpperCase()} • ${r.playersConnected} connected • ${r.auctionMode === "marquee_first" ? "Marquee First" : "Official Sets"}</div>
        </div>
        <button class="btn btn-gold btn-sm" onclick="quickJoin('${r.code}')">Join</button>
      </div>`
    )
    .join("");
}

window.quickJoin = function (code) {
  const name = document.getElementById("join-name").value.trim() || document.getElementById("create-name").value.trim() || "Manager";
  connectWS(() => sendWS({ action: "join_room", roomCode: code, playerName: name }));
};

function escapeHtml(str) {
  return String(str || "").replace(/[&<>"']/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[m]));
}

// LOBBY RENDER
function renderLobby() {
  const s = state.serverState;
  const host = isHost();
  document.getElementById("lobby-room-name").textContent = s.room.name;
  document.getElementById("lobby-room-code").textContent = s.room.code;

  document.querySelectorAll(".host-only").forEach((el) => el.classList.toggle("hidden", !host));
  document.querySelectorAll(".host-control").forEach((el) => (el.disabled = !host));

  document.getElementById("lobby-mode").value = s.room.settings.auctionMode;
  document.getElementById("lobby-timer").value = String(s.room.settings.bidTimer);
  document.getElementById("lobby-ai").checked = s.room.settings.aiEnabled;
  document.getElementById("lobby-marquee-count").textContent = `${s.room.marqueeIds.length} players`;

  const me = myClient();
  const grid = document.getElementById("lobby-teams-grid");
  grid.innerHTML = Object.values(s.teams)
    .map((t) => {
      const isMine = me && me.teamCode === t.code;
      const isTaken = t.ownerId && t.ownerId !== state.clientId;
      const ownerLabel = t.ownerName ? `👤 ${escapeHtml(t.ownerName)}` : s.room.settings.aiEnabled ? "🤖 AI" : "Open";
      return `
      <div class="team-pick-card ${isMine ? "mine" : ""} ${isTaken ? "taken" : ""}" onclick="pickTeam('${t.code}')">
        <div class="team-pick-head">
          <span class="team-chip" style="background:${t.color};color:${t.textColor}">${t.code}</span>
          <span class="team-owner-tag">${ownerLabel}</span>
        </div>
        <div class="team-pick-name">${t.name}</div>
        <div class="team-pick-stats">
          <span>Purse: <strong class="gold-text">${formatLakh(t.purseLakh)}</strong></span>
          <span>Slots: <strong>${t.openSlots}</strong> (OS: ${t.openOverseas})</span>
        </div>
      </div>`;
    })
    .join("");

  renderChat();
}

window.pickTeam = function (code) {
  sendWS({ action: "select_team", teamCode: code });
};

// ARENA RENDER
function renderArena() {
  const s = state.serverState;
  const host = isHost();
  document.querySelectorAll(".host-only").forEach((el) => el.classList.toggle("hidden", !host));

  document.getElementById("auc-room-name").textContent = s.room.name;
  document.getElementById("auc-room-code").textContent = s.room.code;
  document.getElementById("auc-lot-progress").textContent = `${Math.max(0, s.auction.queueIndex + 1)} / ${s.auction.queueTotal}`;
  document.getElementById("auc-sold-count").textContent = s.auction.soldCount;
  document.getElementById("auc-unsold-count").textContent = s.auction.unsoldCount;

  const pauseBtn = document.getElementById("btn-pause");
  if (pauseBtn) pauseBtn.textContent = s.phase === "paused" ? "Resume" : "Pause";

  const accBtn = document.getElementById("btn-accelerated");
  if (accBtn) {
    const reqN = s.auction.requestedCount || 0;
    accBtn.textContent = reqN > 0 ? `Accelerated (${reqN} Req)` : `Accelerated (${s.auction.unsoldCount})`;
  }
  const reqBtn = document.getElementById("btn-open-request");
  if (reqBtn) {
    const pendN = s.auction.pendingCount || 0;
    const accN = s.auction.requestedCount || 0;
    reqBtn.textContent = pendN > 0 ? `Request Players (${pendN} Pending)` : `Request Players (${accN} Approved)`;
  }
  const accFinishBtn = document.getElementById("btn-acc-from-finish");
  if (accFinishBtn) {
    const reqN = s.auction.requestedCount || 0;
    accFinishBtn.textContent = reqN > 0 ? `Run Requested (${reqN})` : `Run Accelerated Round (${s.auction.unsoldCount} Unsold)`;
  }
  if (!document.getElementById("modal-request").classList.contains("hidden")) {
    renderRequestModal();
  }

  const isFinished = s.phase === "finished";
  document.getElementById("player-stage").classList.toggle("hidden", isFinished);
  document.getElementById("finished-stage").classList.toggle("hidden", !isFinished);
  if (pauseBtn) pauseBtn.classList.toggle("hidden", isFinished || !host);
  const skipBtn = document.getElementById("btn-skip");
  if (skipBtn) skipBtn.classList.toggle("hidden", isFinished || !host);
  const endBtn = document.getElementById("btn-end-auction");
  if (endBtn) endBtn.textContent = isFinished ? "Back to Lobby" : "End";
  if (isFinished) {
    document.getElementById("topbar-live-bid").classList.add("hidden");
  }

  if (!isFinished && s.auction.currentPlayer) {
    const p = s.auction.currentPlayer;
    const tb = document.getElementById("topbar-live-bid");
    tb.classList.remove("hidden");
    document.getElementById("tb-player").textContent = p.name;
    const hbCode = s.auction.highestBidder ? ` (${s.auction.highestBidder})` : "";
    document.getElementById("tb-bid").textContent = `${formatLakh(s.auction.currentBidLakh)}${hbCode}`;
    document.getElementById("tb-timer").textContent = `${s.auction.timeLeft}s`;

    document.getElementById("p-set-badge").textContent = p.displaySet || p.setCode;
    document.getElementById("p-status-badge").textContent = p.status;
    document.getElementById("p-marquee-badge").classList.toggle("hidden", !p.isMarquee);
    if (activePhotoPlayerId !== p.id) {
      loadPlayerPhoto(p);
    }
    const flag = COUNTRY_FLAGS[p.country] || "🌍";
    document.getElementById("p-country").textContent = `${flag} ${p.country}${p.state ? " • " + p.state : ""}`;
    document.getElementById("p-name").textContent = p.name;
    document.getElementById("p-role-line").textContent = `${p.specialism} • ${p.battingHand}${p.bowlingStyle ? " • " + p.bowlingStyle : ""} • Age ${p.age}`;

    document.getElementById("st-test").textContent = p.caps.test;
    document.getElementById("st-odi").textContent = p.caps.odi;
    document.getElementById("st-t20").textContent = p.caps.t20;
    document.getElementById("st-ipl").textContent = p.caps.ipl;
    document.getElementById("st-2026").textContent = p.caps.ipl2026Team || "—";

    document.getElementById("p-base-price").textContent = formatLakh(p.basePriceLakh);
    document.getElementById("p-current-bid").textContent = formatLakh(s.auction.currentBidLakh);

    const hb = document.getElementById("p-highest-bidder");
    if (s.auction.highestBidder) {
      const t = s.teams[s.auction.highestBidder];
      hb.className = "bidder-pill";
      hb.style.background = t.color;
      hb.style.color = t.textColor;
      hb.textContent = `${t.code} (${t.ownerName || "AI"})`;
    } else {
      hb.className = "bidder-pill empty";
      hb.style = "";
      hb.textContent = "No Bids Yet";
    }

    const me = myClient();
    const bidBtn = document.getElementById("btn-place-bid");
    const bidLabel = document.getElementById("btn-bid-label");
    const myStatus = document.getElementById("my-team-status");
    const nextBid = s.auction.nextBidLakh;

    bidLabel.textContent = `BID ${formatLakh(nextBid)}`;
    if (!me || !me.teamCode) {
      bidBtn.disabled = true;
      myStatus.textContent = "Spectator mode — watching live auction";
    } else {
      const myTeam = s.teams[me.teamCode];
      const alreadyLeading = s.auction.highestBidder === me.teamCode;
      bidBtn.disabled = s.phase !== "bidding" || alreadyLeading;
      myStatus.textContent = alreadyLeading
        ? `You (${myTeam.code}) hold the highest bid!`
        : `${myTeam.code} Purse: ${formatLakh(myTeam.purseLakh)} • Open Slots: ${myTeam.openSlots} (OS: ${myTeam.openOverseas})`;
    }

    // Result overlay
    const overlay = document.getElementById("result-overlay");
    if (s.phase === "result_pause" && s.auction.lastResult) {
      const r = s.auction.lastResult;
      const stamp = document.getElementById("result-stamp");
      stamp.textContent = r.status;
      stamp.className = `result-stamp ${r.status === "SOLD" ? "sold" : "unsold"}`;
      document.getElementById("result-detail").textContent =
        r.status === "SOLD" ? `${r.playerName} → ${r.teamCode} for ${formatLakh(r.priceLakh)}` : `${r.playerName} goes UNSOLD`;
      overlay.classList.remove("hidden");
    } else {
      overlay.classList.add("hidden");
    }

    renderTimer();
  }

  // Recent Sales Ticker
  const ticker = document.getElementById("sales-ticker");
  const soldList = s.auction.soldPlayers || [];
  if (soldList.length) {
    ticker.classList.remove("hidden");
    document.getElementById("sales-ticker-track").innerHTML = soldList
      .slice(-8)
      .reverse()
      .map((sp) => `<span class="ticker-item">🔥 <strong>${escapeHtml(sp.name)}</strong> → <strong>${sp.teamCode}</strong> (<span class="gold-text">${formatLakh(sp.priceLakh)}</span>)</span>`)
      .join("");
  } else {
    ticker.classList.add("hidden");
  }

  // Upcoming
  document.getElementById("upcoming-list").innerHTML = (s.auction.upcoming || [])
    .map(
      (u) => `
      <div class="upcoming-item">
        <span>${u.isMarquee ? "★ " : ""}${escapeHtml(u.name)} <small class="muted">(${u.displaySet})</small></span>
        <strong class="gold-text">${formatLakh(u.basePriceLakh)}</strong>
      </div>`
    )
    .join("") || `<div class="muted">End of queue</div>`;

  // Bid Log
  const logEl = document.getElementById("bid-log-list");
  logEl.innerHTML = (s.bidLog || [])
    .slice()
    .reverse()
    .map((b) => `<div class="bid-log-item ${b.type}">${escapeHtml(b.text)}</div>`)
    .join("");

  // Teams list
  document.getElementById("arena-teams-list").innerHTML = Object.values(s.teams)
    .map((t) => {
      const leading = s.auction.highestBidder === t.code;
      return `
      <div class="arena-team-row ${leading ? "leading" : ""}" onclick="openSquadModal('${t.code}')">
        <div class="arena-team-left">
          <span class="mini-badge" style="background:${t.color};color:${t.textColor}">${t.code}</span>
          <div>
            <div style="font-weight:600">${t.ownerName ? escapeHtml(t.ownerName) : "🤖 AI"}</div>
            <div class="arena-team-slots">Squad ${t.totalSquad}/25 • OS ${t.overseasCount}/8</div>
          </div>
        </div>
        <div class="arena-team-right">
          <div class="arena-team-purse">${formatLakh(t.purseLakh)}</div>
          <div class="arena-team-slots">+${t.bought.length} bought</div>
        </div>
      </div>`;
    })
    .join("");

  renderChat();
}

function renderTimer() {
  const s = state.serverState;
  if (!s) return;
  const maxT = s.room.settings.bidTimer || 12;
  const left = s.auction.timeLeft || 0;
  document.getElementById("timer-text").textContent = left;
  const tbTimer = document.getElementById("tb-timer");
  if (tbTimer) tbTimer.textContent = `${left}s`;
  const arc = document.getElementById("timer-arc");
  const circumference = 176;
  const offset = circumference * (1 - Math.min(1, left / maxT));
  arc.style.strokeDashoffset = offset;
  arc.classList.toggle("urgent", left <= 3);

  const goingEl = document.getElementById("going-badge");
  if (goingEl) {
    if (s.phase === "bidding" && s.auction.highestBidder && left <= 3 && left > 0) {
      goingEl.classList.remove("hidden");
      goingEl.textContent = left === 3 ? "GOING ONCE!" : left === 2 ? "GOING TWICE!" : "FINAL CALL!";
    } else {
      goingEl.classList.add("hidden");
    }
  }
}

function renderChat() {
  const s = state.serverState;
  if (!s) return;
  const html = (s.chat || [])
    .map((m) => {
      if (m.system) return `<div class="chat-msg system">⚡ ${escapeHtml(m.text)}</div>`;
      const tag = m.teamCode ? `[${m.teamCode}] ` : "";
      return `<div class="chat-msg"><strong>${tag}${escapeHtml(m.sender)}:</strong> ${escapeHtml(m.text)}</div>`;
    })
    .join("");
  ["lobby-chat-messages", "auc-chat-messages"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      el.innerHTML = html;
      el.scrollTop = el.scrollHeight;
    }
  });
}

// MODALS
async function ensurePlayersLoaded() {
  if (!state.allPlayers.length) {
    const res = await fetch("/api/players");
    state.allPlayers = await res.json();
  }
}

async function openPoolModal() {
  await ensurePlayersLoaded();
  document.getElementById("modal-pool").classList.remove("hidden");
  renderPoolTable();
}

function renderPoolTable() {
  const q = document.getElementById("pool-search").value.trim().toLowerCase();
  const role = document.getElementById("pool-role").value;
  const status = document.getElementById("pool-status").value;
  const filtered = state.allPlayers.filter((p) => {
    if (role && p.specialism !== role) return false;
    if (status && p.status !== status) return false;
    if (q) {
      const hay = `${p.name} ${p.country} ${p.setCode} ${p.caps.ipl2026Team}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const rows = filtered
    .map(
      (p) => `
      <tr>
        <td>${p.id}</td>
        <td><strong>${p.setCode}</strong></td>
        <td>${p.isMarquee ? "★ " : ""}${escapeHtml(p.name)}</td>
        <td>${COUNTRY_FLAGS[p.country] || ""} ${p.country}</td>
        <td>${p.specialism}</td>
        <td>${p.status}</td>
        <td>${p.caps.ipl2026Team || "—"}</td>
        <td><strong class="gold-text">${formatLakh(p.basePriceLakh)}</strong></td>
      </tr>`
    )
    .join("");

  document.getElementById("pool-table-wrap").innerHTML = `
    <table class="pool-table">
      <thead><tr><th>#</th><th>Set</th><th>Player</th><th>Country</th><th>Role</th><th>Status</th><th>2026</th><th>Base</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

async function openMarqueeModal() {
  await ensurePlayersLoaded();
  state.draftMarqueeIds = new Set(state.serverState?.room?.marqueeIds || []);
  document.getElementById("modal-marquee").classList.remove("hidden");
  renderMarqueeTable();
}

function renderMarqueeTable() {
  const q = document.getElementById("marquee-search").value.trim().toLowerCase();
  const list = state.allPlayers.filter((p) => !q || `${p.name} ${p.country} ${p.setCode}`.toLowerCase().includes(q));
  const rows = list
    .map(
      (p) => `
      <tr>
        <td><input type="checkbox" ${state.draftMarqueeIds.has(p.id) ? "checked" : ""} onchange="toggleMarqueeId(${p.id}, this.checked)" style="width:auto"/></td>
        <td><strong>${p.setCode}</strong></td>
        <td>${escapeHtml(p.name)}</td>
        <td>${p.country}</td>
        <td>${p.specialism}</td>
        <td>${formatLakh(p.basePriceLakh)}</td>
      </tr>`
    )
    .join("");
  document.getElementById("marquee-list-wrap").innerHTML = `
    <table class="pool-table">
      <thead><tr><th>MQ1</th><th>Set</th><th>Player</th><th>Country</th><th>Role</th><th>Base</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

window.toggleMarqueeId = function (id, checked) {
  if (checked) state.draftMarqueeIds.add(id);
  else state.draftMarqueeIds.delete(id);
};

window.openSquadModal = function (code, tab = "bought") {
  const t = state.serverState?.teams?.[code];
  if (!t) return;
  document.getElementById("squad-modal-title").textContent = `${t.name} (${t.code})`;
  const boughtRows = t.bought.length
    ? t.bought
        .map(
          (p) => `
          <tr>
            <td>${escapeHtml(p.name)} ${p.isOverseas ? '<span class="pill" style="font-size:0.68rem">OS</span>' : ""}</td>
            <td>${p.specialism}</td>
            <td>${p.country}</td>
            <td><strong class="gold-text">${formatLakh(p.priceLakh)}</strong></td>
          </tr>`
        )
        .join("")
    : `<tr><td colspan="4" class="muted">No players bought yet in 2027 auction.</td></tr>`;

  const retained = t.retainedPlayers || [];
  const roleCounts = { BATTER: 0, "ALL-ROUNDER": 0, WICKETKEEPER: 0, BOWLER: 0 };
  retained.forEach((p) => { if (roleCounts[p.role] !== undefined) roleCounts[p.role]++; });
  t.bought.forEach((p) => { if (roleCounts[p.specialism] !== undefined) roleCounts[p.specialism]++; });

  const retainedRows = retained.length
    ? retained
        .map(
          (p, idx) => `
          <tr>
            <td>${idx + 1}</td>
            <td>${escapeHtml(p.name)} ${p.overseas ? '<span class="pill" style="font-size:0.68rem">OS</span>' : ""}</td>
            <td>${p.role}</td>
            <td>${p.overseas ? "Overseas" : "India"}</td>
          </tr>`
        )
        .join("")
    : `<tr><td colspan="4" class="muted">No retained players data.</td></tr>`;

  document.getElementById("squad-modal-body").innerHTML = `
    <div style="display:flex;gap:16px;flex-wrap:wrap;margin-bottom:10px;font-size:0.86rem">
      <span>Purse Left: <strong class="gold-text">${formatLakh(t.purseLakh)}</strong></span>
      <span>Total Squad: <strong>${t.totalSquad}/25</strong> (${t.retainedCount} retained)</span>
      <span>Overseas: <strong>${t.overseasCount}/8</strong></span>
    </div>
    <div class="role-balance-bar">
      <span class="role-chip">🏏 Batters: <strong>${roleCounts.BATTER}</strong></span>
      <span class="role-chip">⚡ All-Rounders: <strong>${roleCounts["ALL-ROUNDER"]}</strong></span>
      <span class="role-chip">🧤 Keepers: <strong>${roleCounts.WICKETKEEPER}</strong></span>
      <span class="role-chip">⚾ Bowlers: <strong>${roleCounts.BOWLER}</strong></span>
    </div>
    <div style="display:flex;gap:8px;margin-bottom:10px">
      <button class="btn btn-sm ${tab === "bought" ? "btn-gold" : "btn-ghost"}" onclick="openSquadModal('${code}', 'bought')">2027 Auction Buys (${t.bought.length})</button>
      <button class="btn btn-sm ${tab === "retained" ? "btn-gold" : "btn-ghost"}" onclick="openSquadModal('${code}', 'retained')">Retained List (${retained.length})</button>
    </div>
    <div class="pool-table-wrap" style="max-height:360px">
      ${
        tab === "bought"
          ? `<table class="pool-table"><thead><tr><th>Player Bought</th><th>Role</th><th>Country</th><th>Price</th></tr></thead><tbody>${boughtRows}</tbody></table>`
          : `<table class="pool-table"><thead><tr><th>#</th><th>Retained Player</th><th>Role</th><th>Origin</th></tr></thead><tbody>${retainedRows}</tbody></table>`
      }
    </div>`;
  document.getElementById("modal-squad").classList.remove("hidden");
};

// EVENT LISTENERS
document.getElementById("btn-create-room").addEventListener("click", () => {
  const playerName = document.getElementById("create-name").value.trim() || "Host";
  const roomName = document.getElementById("create-room-name").value.trim() || `${playerName}'s IPL 2027 Room`;
  const auctionMode = document.getElementById("create-mode").value;
  const bidTimer = parseInt(document.getElementById("create-timer").value, 10);
  const isPublic = document.getElementById("create-public").checked;
  const aiEnabled = document.getElementById("create-ai").checked;
  connectWS(() => sendWS({ action: "create_room", playerName, roomName, auctionMode, bidTimer, isPublic, aiEnabled }));
});

document.getElementById("btn-join-room").addEventListener("click", () => {
  const playerName = document.getElementById("join-name").value.trim() || "Manager";
  const roomCode = document.getElementById("join-code").value.trim().toUpperCase();
  if (!roomCode) return showToast("Enter a room code");
  connectWS(() => sendWS({ action: "join_room", roomCode, playerName }));
});

document.getElementById("btn-refresh-rooms").addEventListener("click", loadPublicRooms);
document.getElementById("btn-copy-code").addEventListener("click", () => {
  const inviteUrl = `${location.origin}/?room=${state.roomCode || ""}`;
  navigator.clipboard?.writeText(inviteUrl);
  showToast(`Copied invite link for room ${state.roomCode}!`);
});

document.getElementById("btn-spectate").addEventListener("click", () => sendWS({ action: "select_team", teamCode: "SPECTATOR" }));
document.getElementById("btn-start-auction").addEventListener("click", () => sendWS({ action: "start_auction" }));
document.getElementById("btn-place-bid").addEventListener("click", () => sendWS({ action: "bid" }));
document.getElementById("btn-pause").addEventListener("click", () => sendWS({ action: "toggle_pause" }));
document.getElementById("btn-skip").addEventListener("click", () => sendWS({ action: "skip_player" }));
document.getElementById("btn-accelerated").addEventListener("click", () => sendWS({ action: "accelerated_round" }));
document.getElementById("btn-acc-from-finish").addEventListener("click", () => sendWS({ action: "accelerated_round" }));
document.getElementById("btn-end-auction").addEventListener("click", () => sendWS({ action: "end_auction" }));
document.getElementById("btn-reset-lobby").addEventListener("click", () => sendWS({ action: "reset_lobby" }));

document.getElementById("btn-sound-toggle").addEventListener("click", (e) => {
  state.soundOn = !state.soundOn;
  e.target.textContent = state.soundOn ? "🔊 Sound On" : "🔇 Muted";
});

["lobby-mode", "lobby-timer", "lobby-ai"].forEach((id) => {
  document.getElementById(id).addEventListener("change", () => {
    sendWS({
      action: "update_settings",
      auctionMode: document.getElementById("lobby-mode").value,
      bidTimer: parseInt(document.getElementById("lobby-timer").value, 10),
      aiEnabled: document.getElementById("lobby-ai").checked,
    });
  });
});

document.getElementById("lobby-chat-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const inp = document.getElementById("lobby-chat-input");
  if (inp.value.trim()) {
    sendWS({ action: "chat", text: inp.value.trim() });
    inp.value = "";
  }
});

document.getElementById("auc-chat-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const inp = document.getElementById("auc-chat-input");
  if (inp.value.trim()) {
    sendWS({ action: "chat", text: inp.value.trim() });
    inp.value = "";
  }
});

document.getElementById("btn-my-team").addEventListener("click", () => {
  const me = myClient();
  if (!me || !me.teamCode) return showToast("You are in Spectator mode (no team selected).");
  openSquadModal(me.teamCode);
});

document.getElementById("btn-all-teams").addEventListener("click", () => {
  const s = state.serverState;
  if (!s) return;
  const me = myClient();
  document.getElementById("all-teams-grid").innerHTML = Object.values(s.teams)
    .map((t) => {
      const isMine = me && me.teamCode === t.code;
      const playersHtml = t.bought.length
        ? t.bought
            .map(
              (p) =>
                `<div class="all-team-player-row"><span>${escapeHtml(p.name)} (${p.specialism.slice(0, 3)})</span><strong class="gold-text">${formatLakh(p.priceLakh)}</strong></div>`
            )
            .join("")
        : `<div class="muted">No 2027 buys yet</div>`;
      return `
      <div class="all-team-card ${isMine ? "mine" : ""}">
        <div class="all-team-head">
          <span class="team-chip" style="background:${t.color};color:${t.textColor}">${t.code} ${isMine ? "(YOU)" : ""}</span>
          <strong class="gold-text">${formatLakh(t.purseLakh)}</strong>
        </div>
        <div class="muted" style="font-size:0.75rem">${t.ownerName ? escapeHtml(t.ownerName) : "🤖 AI"} • Squad ${t.totalSquad}/25 • OS ${t.overseasCount}/8</div>
        <div class="all-team-players">${playersHtml}</div>
      </div>`;
    })
    .join("");
  document.getElementById("modal-all-teams").classList.remove("hidden");
});

async function openRequestModal() {
  await ensurePlayersLoaded();
  document.getElementById("modal-request").classList.remove("hidden");
  renderRequestModal();
}

function renderRequestModal() {
  const s = state.serverState;
  if (!s) return;
  const host = isHost();
  const pendingList = s.auction.pendingRequests || [];
  const acceptedList = s.auction.acceptedRequests || [];
  const pendingById = new Map(pendingList.map((r) => [r.playerId, r.requestedBy]));
  const acceptedIds = new Set(acceptedList.map((r) => r.playerId));

  const chipsEl = document.getElementById("requested-chips-wrap");
  const pendingHtml = pendingList.length
    ? `<div style="width:100%;margin-bottom:6px"><strong style="font-size:0.82rem;color:#fbbf24">Pending Host Approval (${pendingList.length}):</strong></div>` +
      pendingList
        .map(
          (r) => `
          <div style="display:flex;align-items:center;gap:6px;background:rgba(245,158,11,0.12);border:1px solid rgba(245,158,11,0.35);padding:5px 10px;border-radius:8px;font-size:0.8rem">
            <span>${escapeHtml(r.name)} (${r.setCode}) • <small class="muted">${r.requestedBy.join(", ")}</small></span>
            ${host ? `<button class="btn btn-gold btn-sm" style="padding:2px 8px;font-size:0.74rem" onclick="acceptRequest(${r.playerId})">Accept</button><button class="btn btn-danger btn-sm" style="padding:2px 8px;font-size:0.74rem" onclick="rejectRequest(${r.playerId})">✕</button>` : `<small class="muted">(Pending)</small>`}
          </div>`
        )
        .join("")
    : "";

  const acceptedHtml = acceptedList.length
    ? `<div style="width:100%;margin:6px 0 4px"><strong style="font-size:0.82rem;color:#34d399">✓ Host Accepted for Accelerated (${acceptedList.length}):</strong></div>` +
      acceptedList
        .map(
          (r) =>
            `<span class="pill" style="background:rgba(16,185,129,0.18);color:#6ee7b7;border:1px solid rgba(16,185,129,0.4)">✓ ${escapeHtml(r.name)} (${r.requestedBy.join(", ")})</span>`
        )
        .join("")
    : "";

  chipsEl.innerHTML = pendingHtml + acceptedHtml || `<span class="muted">No requests yet. Search below and click + Request.</span>`;

  const runReqBtn = document.getElementById("btn-run-requested");
  if (runReqBtn) runReqBtn.textContent = `Start Accelerated (${acceptedList.length} Approved)`;
  const runUnsoldBtn = document.getElementById("btn-run-unsold");
  if (runUnsoldBtn) runUnsoldBtn.textContent = `Start All Unsold (${s.auction.unsoldCount})`;

  const soldIds = new Set();
  Object.values(s.teams).forEach((t) => t.bought.forEach((b) => soldIds.add(b.playerId)));

  const q = document.getElementById("request-search").value.trim().toLowerCase();
  const me = myClient();
  const myTag = me ? me.teamCode || me.name : "";

  const available = state.allPlayers.filter((p) => {
    if (soldIds.has(p.id)) return false;
    if (!q) return true;
    return `${p.name} ${p.country} ${p.setCode} ${p.specialism}`.toLowerCase().includes(q);
  });

  const rows = available
    .slice(0, 100)
    .map((p) => {
      const reqBy = pendingById.get(p.id) || [];
      const isAccepted = acceptedIds.has(p.id);
      const iRequested = myTag && reqBy.includes(myTag);
      let actionHtml = `<button class="btn btn-sm ${iRequested ? "btn-gold" : "btn-ghost"}" onclick="toggleRequestPlayer(${p.id})">${iRequested ? "Pending (Cancel)" : "+ Request"}</button>`;
      if (isAccepted) {
        actionHtml = `<span class="pill" style="background:rgba(16,185,129,0.2);color:#6ee7b7">✓ Accepted</span>`;
      }
      return `
      <tr>
        <td><strong>${p.setCode}</strong></td>
        <td>${p.isMarquee ? "★ " : ""}${escapeHtml(p.name)}</td>
        <td>${p.specialism}</td>
        <td>${formatLakh(p.basePriceLakh)}</td>
        <td>${reqBy.length ? reqBy.join(", ") : isAccepted ? "Approved" : "—"}</td>
        <td>${actionHtml}</td>
      </tr>`;
    })
    .join("");

  document.getElementById("request-table-wrap").innerHTML = `
    <table class="pool-table">
      <thead><tr><th>Set</th><th>Player</th><th>Role</th><th>Base</th><th>Requested By</th><th>Status / Action</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>`;
}

window.toggleRequestPlayer = function (pid) {
  sendWS({ action: "request_player", playerId: pid });
};
window.acceptRequest = function (pid) {
  sendWS({ action: "accept_request", playerId: pid });
};
window.rejectRequest = function (pid) {
  sendWS({ action: "reject_request", playerId: pid });
};

document.getElementById("btn-open-request").addEventListener("click", openRequestModal);
document.getElementById("btn-open-request-finish").addEventListener("click", openRequestModal);
document.getElementById("request-search").addEventListener("input", renderRequestModal);
document.getElementById("btn-run-requested").addEventListener("click", () => {
  sendWS({ action: "accelerated_round", mode: "requested" });
  document.getElementById("modal-request").classList.add("hidden");
});
document.getElementById("btn-run-unsold").addEventListener("click", () => {
  sendWS({ action: "accelerated_round", mode: "unsold" });
  document.getElementById("modal-request").classList.add("hidden");
});

document.getElementById("btn-open-pool").addEventListener("click", openPoolModal);
document.getElementById("btn-open-pool-lobby").addEventListener("click", openPoolModal);
document.getElementById("pool-search").addEventListener("input", renderPoolTable);
document.getElementById("pool-role").addEventListener("change", renderPoolTable);
document.getElementById("pool-status").addEventListener("change", renderPoolTable);

document.getElementById("btn-edit-marquee").addEventListener("click", openMarqueeModal);
document.getElementById("marquee-search").addEventListener("input", renderMarqueeTable);
document.getElementById("btn-save-marquee").addEventListener("click", () => {
  sendWS({ action: "update_settings", marqueeIds: Array.from(state.draftMarqueeIds) });
  document.getElementById("modal-marquee").classList.add("hidden");
  showToast("Updated Marquee List (MQ1)!");
});

document.querySelectorAll(".btn-close").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.getElementById(btn.dataset.close).classList.add("hidden");
  });
});

document.getElementById("btn-export-results").addEventListener("click", () => {
  if (!state.serverState) return;
  const blob = new Blob([JSON.stringify(state.serverState.teams, null, 2)], { type: "application/json" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `ipl-2027-auction-${state.roomCode}.json`;
  a.click();
});

// Keyboard shortcut: Spacebar or B to bid
document.addEventListener("keydown", (e) => {
  if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
  if ((e.code === "Space" || e.key === "b" || e.key === "B") && state.serverState?.phase === "bidding") {
    e.preventDefault();
    const btn = document.getElementById("btn-place-bid");
    if (!btn.disabled) sendWS({ action: "bid" });
  }
});

const urlRoom = new URLSearchParams(location.search).get("room");
if (urlRoom) {
  document.getElementById("join-code").value = urlRoom.toUpperCase();
}

loadPublicRooms();
