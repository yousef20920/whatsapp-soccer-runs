"use strict";
// NASORY app: what NasorAI does in Discord, designed for the phone. Talks to /api/app.

(() => {
  const TZ = "America/Toronto";
  const S = {
    cfg: null,
    me: null,
    home: null,
    tab: "games",
    fields: { format: "9v9", length: 60, where: "both", part: "evening", day: "", picked: false },
    fieldDays: {}, // ymd -> slots
    fieldVenues: {},
    fieldMeta: null,
    fieldsKey: "",
    fieldsLoading: false,
    fieldsError: "",
    slotsShown: [],
    login: { userId: "", name: "" },
  };
  const $ = (sel, el = document) => el.querySelector(sel);
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const buzz = (ms = 8) => navigator.vibrate?.(ms);
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;

  // ---------- API ----------

  async function call(action, { body, params } = {}) {
    let url = `/api/app?a=${encodeURIComponent(action)}`;
    if (params) url += "&" + new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== "" && v !== null));
    const res = await fetch(
      url,
      body !== undefined
        ? { method: "POST", headers: { "Content-Type": "application/json", "X-NASORY": "1" }, body: JSON.stringify(body), credentials: "same-origin" }
        : { credentials: "same-origin" },
    );
    let data = {};
    try {
      data = await res.json();
    } catch {}
    if (!res.ok || data.error) {
      const err = new Error(data.error || "Something went wrong. Please try again.");
      err.status = res.status;
      err.signIn = !!data.signIn;
      throw err;
    }
    return data;
  }
  const get = (action, params) => call(action, { params });
  const post = (action, body = {}) => call(action, { body });

  function handleError(err) {
    if (err && err.signIn) return showSignIn(err.status === 403 ? err.message : "");
    toast(err?.message || "Something went wrong.", false);
  }

  async function busy(btn, fn) {
    if (btn && btn.disabled) return;
    const html = btn ? btn.innerHTML : "";
    if (btn) {
      btn.disabled = true;
      btn.style.minWidth = btn.offsetWidth + "px";
      btn.innerHTML = '<span class="spinner"></span>';
    }
    try {
      return await fn();
    } catch (err) {
      handleError(err);
    } finally {
      if (btn && btn.isConnected) {
        btn.disabled = false;
        btn.innerHTML = html;
      }
    }
  }

  // ---------- Formatting ----------

  const money = (c) => {
    const d = c / 100;
    return Number.isInteger(d) ? `$${d}` : `$${d.toFixed(2)}`;
  };
  const exact = (c) => `$${(c / 100).toFixed(2)}`;
  const ymdOf = (date) => date.toLocaleDateString("en-CA", { timeZone: TZ });
  const todayYmd = () => ymdOf(new Date());
  const addDays = (ymd, n) => {
    const [y, m, d] = ymd.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
  };
  const ymdLabel = (ymd, opts = { weekday: "short", month: "short", day: "numeric" }) => {
    const [y, m, d] = ymd.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d, 12)).toLocaleDateString("en-US", { timeZone: "UTC", ...opts });
  };
  const dayName = (ymd) => (ymd === todayYmd() ? "Today" : ymd === addDays(todayYmd(), 1) ? "Tomorrow" : ymdLabel(ymd));
  const longDay = (ymd) => (ymd === todayYmd() ? "Today" : ymd === addDays(todayYmd(), 1) ? "Tomorrow" : ymdLabel(ymd, { weekday: "long", month: "short", day: "numeric" }));
  const timeOf = (iso) => new Date(iso).toLocaleTimeString("en-US", { timeZone: TZ, hour: "numeric", minute: "2-digit" }).replace(":00", "");
  const dayOf = (iso) => dayName(ymdOf(new Date(iso)));
  const minLabel = (m) => {
    const h = Math.floor(m / 60) % 24;
    const mm = m % 60;
    return `${h % 12 || 12}${mm ? ":" + String(mm).padStart(2, "0") : ""} ${h < 12 ? "AM" : "PM"}`;
  };
  const endOf = (iso, minutes) => new Date(new Date(iso).getTime() + minutes * 60000).toISOString();
  const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
  const ago = (iso) => {
    const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
    return min < 1 ? "just now" : min < 60 ? `${min} min ago` : `${Math.round(min / 60)} hr ago`;
  };
  function untilText(iso) {
    const m = Math.round((new Date(iso).getTime() - Date.now()) / 60000);
    if (m <= 0) return "Now";
    if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} h ${m % 60} min`;
    const d = Math.floor(h / 24);
    return `${plural(d, "day")} ${h % 24} h`;
  }
  function stamp(seconds, style) {
    const iso = new Date(seconds * 1000).toISOString();
    if (style === "R") return "in " + untilText(iso);
    if (style === "t" || style === "T") return timeOf(iso);
    return `${dayOf(iso)}, ${timeOf(iso)}`;
  }
  const stripEmoji = (s) =>
    s.replace(/(\d)️?⃣/g, "$1.").replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}]️?/gu, "").replace(/‍|️/g, "").replace(/ {2,}/g, " ").trim();

  /** NasorAI's Discord-formatted text, as clean HTML. */
  function fmt(md) {
    return String(md || "")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => {
        let small = false;
        if (line.startsWith("-# ")) {
          small = true;
          line = line.slice(3);
        }
        let h = esc(stripEmoji(line));
        h = h.replace(/&lt;t:(\d+)(?::([tTdDfFR]))?&gt;/g, (_, t, f) => stamp(Number(t), f));
        h = h.replace(/&lt;@!?(\d+)&gt;/g, (_, id) => (id === S.me?.id ? "you" : "a player"));
        h = h.replace(/&lt;#(\d+)&gt;/g, (_, id) => "#" + esc(S.cfg?.channels?.[id] ?? "discord"));
        h = h.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_, t, u) => `<a href="${u}" target="_blank" rel="noopener">${t}</a>`);
        h = h.replace(/(^|[\s:])(https?:\/\/[^\s<]+)/g, (_, pre, u) => `${pre}<a href="${u}" target="_blank" rel="noopener">${u.includes("discord.com") ? "Open in Discord" : "Open link"}</a>`);
        h = h.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
        h = h.replace(/`([^`]+)`/g, "<code>$1</code>");
        return small ? `<p class="note">${h}</p>` : `<p>${h}</p>`;
      })
      .join("");
  }
  const plain = (md) => {
    const d = document.createElement("div");
    d.innerHTML = fmt(String(md || "").split("\n")[0]);
    return d.textContent;
  };

  const COLORS = ["#ff9500", "#34c759", "#007aff", "#af52de", "#ff2d55", "#30b0c7", "#5856d6", "#ff3b30", "#a2845e", "#32ade6"];
  const colorFor = (name) => COLORS[[...String(name)].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % COLORS.length];
  const initials = (name) => {
    const words = stripEmoji(String(name)).split(/[\s._-]+/).filter(Boolean);
    return ((words[0]?.[0] ?? "?") + (words[1]?.[0] ?? "")).toUpperCase();
  };
  const avatar = (name, cls = "avatar", extra = "") =>
    `<span class="${cls}" style="background:linear-gradient(160deg, ${colorFor(name)}, ${colorFor(name + "x")});${extra}">${esc(initials(name))}</span>`;

  const ICON = {
    check: '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>',
    checkCircle: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9.5"/><path d="M7.5 12.5l3 3 6-6.5"/></svg>',
    clock: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9.5"/><path d="M12 7v5l3.5 2"/></svg>',
    x: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
    xCircle: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9.5"/><path d="M9 9l6 6M15 9l-6 6"/></svg>',
    info: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9.5"/><path d="M12 11v6M12 7.5h.01"/></svg>',
    plus: '<svg viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>',
    left: '<svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg>',
    right: '<svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7"/></svg>',
    money: '<svg viewBox="0 0 24 24"><path d="M12 3v18M16.5 7.5c-.8-1.3-2.4-2-4.5-2-2.6 0-4.3 1.3-4.3 3.2 0 4.3 9 2.3 9 6.6 0 1.9-1.9 3.2-4.7 3.2-2.3 0-4-.8-4.8-2.3"/></svg>',
    ball: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M12 7.2l3.2 2.3-1.2 3.8h-4l-1.2-3.8z"/><path d="M12 7.2V3.3M15.2 9.5l3.6-1.3M14 13.3l2.3 3.2M10 13.3l-2.3 3.2M8.8 9.5L5.2 8.2"/></svg>',
    field: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M12 5v14"/><circle cx="12" cy="12" r="2.6"/></svg>',
    edit: '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9l-4-4L4 16v4zM13.5 6.5l4 4"/></svg>',
    users: '<svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.6-3.6 3.2-5.5 6.5-5.5s5.9 1.9 6.5 5.5M16 4.8a3.5 3.5 0 010 6.4M18.5 14.8c1.7.8 2.8 2.5 3 5.2"/></svg>',
    chev: '<svg class="chev" viewBox="0 0 8 14"><path d="M1 1l6 6-6 6"/></svg>',
  };

  // ---------- Toast and alert ----------

  let toastTimer;
  function toast(text, ok = true) {
    const el = $("#toast");
    el.className = "toast glass " + (ok ? "ok" : "bad");
    el.innerHTML = (ok ? ICON.checkCircle : ICON.info) + `<span>${esc(stripEmoji(text))}</span>`;
    requestAnimationFrame(() => el.classList.add("show"));
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
  }

  let alertDone = null;
  function ask({ title, text = "", ok = "OK", cancel = "Cancel", danger = false, input = null }) {
    const wrap = $("#alertWrap");
    $("#alert").innerHTML = `<h3>${esc(title)}</h3>${text ? `<p>${text}</p>` : ""}${input ? `<input class="input" id="alertInput" maxlength="80" placeholder="${esc(input)}">` : ""}
      <div class="alert-buttons ${cancel ? "two-up" : ""}">${cancel ? `<button data-a="no">${esc(cancel)}</button>` : ""}<button data-a="yes" class="${danger ? "danger" : "primary"}">${esc(ok)}</button></div>`;
    wrap.classList.add("open");
    wrap.setAttribute("aria-hidden", "false");
    return new Promise((resolve) => {
      alertDone = (yes) => {
        wrap.classList.remove("open");
        wrap.setAttribute("aria-hidden", "true");
        alertDone = null;
        resolve(yes ? (input ? $("#alertInput").value.trim() || true : true) : false);
      };
      $("#alert").onclick = (e) => {
        const b = e.target.closest("button[data-a]");
        if (b) alertDone(b.dataset.a === "yes");
      };
    });
  }

  // ---------- Layers (detail, sheet) and the back button ----------

  const layers = [];
  function pushLayer(close) {
    layers.push(close);
    history.pushState({ layer: layers.length }, "");
    document.documentElement.style.overflow = "hidden";
  }
  /** Closes the top layer the way the back button would. */
  function back() {
    if (!layers.length) return;
    if (history.state && history.state.layer) history.back();
    else popLayer();
  }
  function popLayer() {
    const close = layers.pop();
    if (close) close();
    if (!layers.length) document.documentElement.style.overflow = "";
  }
  window.addEventListener("popstate", () => {
    if (alertDone) {
      alertDone(false);
      if (layers.length) history.pushState({ layer: layers.length }, "");
      return;
    }
    popLayer();
  });
  function closeAllLayers() {
    while (layers.length) popLayer();
  }

  let sheetOpen = false;
  let sheetName = "";
  function openSheet(html, name = "") {
    sheetName = name;
    $("#sheetBody").innerHTML = html;
    $("#sheetBody").scrollTop = 0;
    if (sheetOpen) return;
    sheetOpen = true;
    $("#sheetWrap").classList.add("open");
    $("#sheetWrap").setAttribute("aria-hidden", "false");
    pushLayer(() => {
      sheetOpen = false;
      sheetName = "";
      $("#sheetWrap").classList.remove("open");
      $("#sheetWrap").setAttribute("aria-hidden", "true");
    });
  }
  function setSheet(html, name = sheetName) {
    if (!sheetOpen) return openSheet(html, name);
    sheetName = name;
    $("#sheetBody").innerHTML = html;
  }
  const closeSheet = () => sheetOpen && back();

  (() => {
    const sheet = $("#sheet");
    const body = $("#sheetBody");
    let startY = null;
    let dy = 0;
    sheet.addEventListener("touchstart", (e) => {
      const onGrabber = !!e.target.closest(".grabber");
      if (!onGrabber && (body.scrollTop > 0 || e.target.closest("input, select, textarea, .scroller"))) return (startY = null);
      startY = e.touches[0].clientY;
      dy = 0;
    }, { passive: true });
    sheet.addEventListener("touchmove", (e) => {
      if (startY === null) return;
      dy = e.touches[0].clientY - startY;
      if (dy <= 0) return void (sheet.style.transform = "");
      sheet.classList.add("dragging");
      sheet.style.transform = `translateY(${dy}px)`;
    }, { passive: true });
    sheet.addEventListener("touchend", () => {
      if (startY === null) return;
      sheet.classList.remove("dragging");
      sheet.style.transform = "";
      if (dy > 110) closeSheet();
      startY = null;
    });
  })();

  const sheetNav = (title = "") =>
    `<div class="sheet-nav"><span></span><div class="nav-title ellipsis">${esc(title)}</div><button class="icon-btn" data-act="close-sheet" aria-label="Close">${ICON.x}</button></div>`;
  const sheetLoading = () => sheetNav() + `<div style="display:grid;place-items:center;padding:60px 0"><div class="spinner"></div></div>`;

  // ---------- Sign in ----------

  function showSignIn(message = "") {
    closeAllLayers();
    document.querySelectorAll(".detail").forEach((d) => d.remove());
    detail = null;
    $("#boot").hidden = true;
    $("#shell").hidden = true;
    $("#signin").hidden = false;
    $("#nameForm").hidden = false;
    $("#codeForm").hidden = true;
    $("#signinError").textContent = message;
  }

  async function sendCode(btn) {
    const name = $("#nameInput").value.trim();
    if (!name) return;
    $("#signinError").textContent = "";
    await busy(btn, async () => {
      try {
        const r = await post("login-start", { name });
        S.login = { userId: r.userId, name: r.name };
        $("#codeWho").textContent = r.name;
        $("#nameForm").hidden = true;
        $("#codeForm").hidden = false;
        $("#codeInput").value = "";
        setTimeout(() => $("#codeInput").focus(), 50);
      } catch (err) {
        $("#signinError").textContent = err.message;
      }
    });
  }
  $("#nameForm").addEventListener("submit", (e) => {
    e.preventDefault();
    sendCode(e.submitter || $("#nameForm button[type=submit]"));
  });
  $("#codeInput").addEventListener("input", (e) => {
    e.target.value = e.target.value.replace(/\D/g, "").slice(0, 6);
    if (e.target.value.length === 6) $("#codeForm").requestSubmit();
  });
  $("#codeForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("#signinError").textContent = "";
    await busy($("#codeForm button[type=submit]"), async () => {
      try {
        await post("login-verify", { userId: S.login.userId, code: $("#codeInput").value });
        buzz(12);
        await boot();
      } catch (err) {
        $("#signinError").textContent = err.message;
        $("#codeInput").select();
      }
    });
  });
  $("#resendBtn").addEventListener("click", async (e) => {
    $("#signinError").textContent = "";
    await busy(e.currentTarget, async () => {
      try {
        await post("login-start", { name: $("#nameInput").value.trim() });
        toast("Code sent. Check your DMs from NasorAI.");
      } catch (err) {
        $("#signinError").textContent = err.message;
      }
    });
  });
  $("#backBtn").addEventListener("click", () => showSignIn());

  // ---------- Shell ----------

  async function boot() {
    try {
      const cfg = await get("me");
      S.cfg = cfg;
      S.me = cfg.me;
      S.fields.day = cfg.firstDay;
      showShell();
    } catch (err) {
      showSignIn(err.status === 401 ? "" : err.message);
    }
  }

  function showShell() {
    $("#boot").hidden = true;
    $("#signin").hidden = true;
    $("#shell").hidden = false;
    $("#tabs [data-tab=host]").hidden = !S.me.host;
    const role = S.me.organizer ? "Organizer" : S.me.host ? "Host" : "Player";
    $("#sideMe").innerHTML = `${S.me.avatarUrl ? `<img class="side-avatar" src="${esc(S.me.avatarUrl)}" alt="">` : avatar(S.me.name, "side-avatar")}<span class="grow"><b class="ellipsis">${esc(S.me.name)}</b><small>${role}</small></span>`;
    const wanted = (location.hash || "#games").slice(1);
    go(["games", "fields", "polls", "host"].includes(wanted) ? wanted : "games", false);
    loadHome().then(handlePaymentReturn);
  }

  async function loadHome() {
    try {
      S.home = await get("home");
      if (["games", "polls", "host"].includes(S.tab)) render();
    } catch (err) {
      handleError(err);
    }
  }

  function moveLens() {
    const btn = $(`#tabs button[data-tab="${S.tab}"]`);
    if (!btn || !btn.offsetWidth) return;
    // Bottom bar on phones, sidebar on computers: the lens follows the active button either way.
    const lens = $("#lens");
    const first = !lens.style.transform; // on load, appear in place instead of sliding in
    if (first) lens.style.transition = "none";
    lens.style.width = btn.offsetWidth + "px";
    lens.style.height = btn.offsetHeight + "px";
    lens.style.transform = `translate(${btn.offsetLeft}px, ${btn.offsetTop}px)`;
    if (first) requestAnimationFrame(() => requestAnimationFrame(() => (lens.style.transition = "")));
  }
  window.addEventListener("resize", moveLens);

  function go(tab, haptic = true) {
    if (tab === "host" && !S.me.host) tab = "games";
    if (haptic && tab !== S.tab) buzz(5);
    S.tab = tab;
    history.replaceState(history.state, "", "#" + tab);
    document.querySelectorAll("#tabs button[data-tab]").forEach((b) => b.classList.toggle("active", b.dataset.tab === tab));
    requestAnimationFrame(moveLens);
    render(true);
    window.scrollTo(0, 0);
    if (tab === "fields") ensureFields();
  }

  function render(animate = false) {
    const view = $("#view");
    const y = window.scrollY;
    view.innerHTML = VIEWS[S.tab]();
    $("#barTitle").textContent = { games: "Games", fields: "Fields", polls: "Polls", host: "Host" }[S.tab];
    if (animate && !reduced) {
      view.classList.remove("enter");
      void view.offsetWidth;
      view.classList.add("enter");
    } else window.scrollTo(0, y);
    if (S.tab === "fields" && animate) placeDays();
    tick();
  }

  window.addEventListener("scroll", () => $("#bar").classList.toggle("show", window.scrollY > 64), { passive: true });

  const meButton = () =>
    `<button class="me-btn" data-act="account" aria-label="Account">${S.me.avatarUrl ? `<img src="${esc(S.me.avatarUrl)}" alt="">` : esc(initials(S.me.name))}</button>`;
  const masthead = (title, eyebrow, side = "") =>
    `<div class="masthead"><div><div class="eyebrow">${esc(eyebrow)}</div><h1>${title}</h1></div><div class="masthead-side">${side}${meButton()}</div></div>`;
  const todayEyebrow = () => new Date().toLocaleDateString("en-US", { timeZone: TZ, weekday: "long", month: "long", day: "numeric" });
  const section = (title, inner, foot = "") =>
    `<div class="section">${title ? `<div class="section-head">${esc(title)}</div>` : ""}${inner}${foot ? `<div class="section-foot">${foot}</div>` : ""}</div>`;
  const empty = (iconName, title, text, button = "") => `<div class="empty">${ICON[iconName]}<h3>${esc(title)}</h3><p>${esc(text)}</p>${button}</div>`;
  const row = ({ title, sub = "", value = "", act = "", data = "", chev = !!act, lead = "", href = "" }) => {
    const inner = `${lead}<div class="grow"><div class="title ellipsis">${title}</div>${sub ? `<div class="sub">${sub}</div>` : ""}</div>${value ? `<div class="value">${value}</div>` : ""}${chev ? ICON.chev : ""}`;
    if (href) return `<a class="row tap" href="${esc(href)}" target="_blank" rel="noopener">${inner}</a>`;
    return act ? `<button class="row tap" data-act="${act}" ${data}>${inner}</button>` : `<div class="row">${inner}</div>`;
  };
  const leadIcon = (name, color) => `<span class="lead-icon" style="background:${color}">${ICON[name]}</span>`;

  // ---------- Live timers ----------

  function tick() {
    let expired = false;
    document.querySelectorAll("[data-until]").forEach((el) => {
      const left = Math.max(0, Math.floor((new Date(el.dataset.until).getTime() - Date.now()) / 1000));
      el.textContent = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
      if (!left && !el.dataset.done) {
        el.dataset.done = "1";
        expired = true;
      }
    });
    document.querySelectorAll("[data-ring-until]").forEach((el) => {
      const total = Number(el.dataset.ringTotal);
      const left = Math.max(0, (new Date(el.dataset.ringUntil).getTime() - Date.now()) / 1000);
      el.querySelector(".fill").style.strokeDashoffset = String(2 * Math.PI * 36 * (1 - left / total));
    });
    document.querySelectorAll("[data-kickoff]").forEach((el) => (el.textContent = untilText(el.dataset.kickoff)));
    if (expired) {
      loadHome();
      if (detail) refreshDetail();
    }
  }
  setInterval(tick, 1000);

  // ---------- Games ----------

  const allGames = () => [...(S.home?.games || []), ...(S.home?.hosting || [])];
  const findGame = (id) => allGames().find((g) => g.id === id);
  const spotsLeft = (g) => g.max - g.paid - g.holding;

  /** A plain progress bar: how many of the spots are paid. */
  function meter(g, small = false) {
    const pct = Math.min(100, Math.round(((g.paid + g.holding) / g.max) * 100));
    return `<div class="meter ${small ? "small" : ""} ${spotsLeft(g) <= 0 ? "full" : ""}"><i style="width:${pct}%"></i></div>`;
  }
  const leftText = (g) => (spotsLeft(g) > 0 ? `${plural(spotsLeft(g), "spot")} left` : g.waitlist ? `Full · ${g.waitlist} waiting` : "Full");

  function myChip(g) {
    const me = g.me;
    if (me?.status === "CONFIRMED") return `<span class="chip green">${ICON.check}You're in${me.people > 1 ? ` +${me.people - 1}` : ""}</span>`;
    if (me?.status === "PENDING") return `<span class="chip orange">Pay in <span class="num" data-until="${me.holdUntil}"></span></span>`;
    if (me?.status === "WAITLIST") return `<span class="chip blue">#${me.position ?? "?"} on waitlist</span>`;
    if (g.status === "LOCKED") return `<span class="chip grey">Started</span>`;
    return "";
  }

  function nextCard(g, label) {
    const me = g.me;
    const left = spotsLeft(g);
    const isIn = me?.status === "CONFIRMED";
    let action;
    if (isIn) action = `<span class="chip green big">${ICON.check}You're in${me.people > 1 ? ` +${me.people - 1}` : ""}</span>`;
    else if (me?.status === "PENDING") action = `<button class="btn btn-primary" data-act="pay" data-id="${g.id}">Pay · <span class="num" data-until="${me.holdUntil}"></span></button>`;
    else if (me?.status === "WAITLIST") action = `<span class="chip blue big">#${me.position} on the waitlist</span>`;
    else if (g.status === "OPEN") action = `<button class="btn ${left > 0 ? "btn-primary" : "btn-tinted"}" data-act="join" data-id="${g.id}">${left > 0 ? "Join game" : "Join waitlist"}</button>`;
    else action = `<span class="chip grey big">Started</span>`;
    return `<div class="next ${isIn ? "in" : ""}" role="button" tabindex="0" data-act="game" data-id="${g.id}">
      <div class="next-label">${esc(label)}</div>
      <div class="next-when">${esc(dayOf(g.kickoff))} · ${esc(timeOf(g.kickoff))}</div>
      <div class="next-venue">${esc(g.venue)}</div>
      <div class="next-sub">${esc(g.field)} · ${g.minutes} min</div>
      ${meter(g)}
      <div class="meter-label"><span>${g.paid} of ${g.max} spots paid</span><span>${leftText(g)}</span></div>
      <div class="next-foot"><div><div class="next-price">${money(g.priceCents)}</div><div class="muted small">per player</div></div>${action}</div>
      ${isIn ? `<div class="next-note">Kickoff in <b data-kickoff="${g.kickoff}"></b></div>` : ""}
    </div>`;
  }

  function tile(g) {
    const ymd = ymdOf(new Date(g.kickoff));
    return `<button class="tile" data-act="game" data-id="${g.id}">
      <div class="cal"><span>${esc(ymdLabel(ymd, { month: "short" }).toUpperCase())}</span><b>${Number(ymd.slice(8))}</b></div>
      <div class="tile-main">
        <div class="tile-title">${esc(g.venue)}</div>
        <div class="tile-sub">${esc(ymdLabel(ymd, { weekday: "short" }))} · ${esc(timeOf(g.kickoff))} · ${esc(g.field)}</div>
        ${meter(g, true)}
        <div class="tile-left">${leftText(g)}</div>
      </div>
      <div class="tile-side"><b>${money(g.priceCents)}</b><span class="muted small">per player</span>${myChip(g)}</div>
    </button>`;
  }

  function gamesView() {
    const h = S.home;
    let html = masthead(`Games<span class="beta">BETA</span>`, todayEyebrow());
    if (!h) return html + `<div class="skeleton" style="height:300px;border-radius:26px"></div>`;
    const games = h.games.filter((g) => g.status === "OPEN" || g.me);
    const mine = games.filter((g) => g.me);
    const lead = mine[0] || games.find((g) => g.status === "OPEN");
    if (!lead) return html + gettingStarted(h);
    const restMine = mine.filter((g) => g !== lead);
    const rest = games.filter((g) => !g.me && g !== lead);
    let side = "";
    if (restMine.length) side += `<div class="list-head"><h2>Your games</h2></div><div class="tiles">${restMine.map(tile).join("")}</div>`;
    if (rest.length) side += `<div class="list-head"><h2>${mine.length ? "More games" : "Coming up"}</h2><span class="muted small">${plural(rest.length, "game")}</span></div><div class="tiles">${rest.map(tile).join("")}</div>`;
    const polls = h.polls.length
      ? `<div class="list-head"><h2>Vote for more days</h2><button class="link" data-act="tab" data-tab="polls">All polls</button></div><div class="tiles poll-list" style="gap:14px">${h.polls.slice(0, 2).map(pollCard).join("")}</div>`
      : "";
    // On computers the right column holds the other games, or the polls when this is the only game.
    const column = side || polls;
    html += `<div class="games-grid ${column ? "" : "solo"}"><div class="games-lead">${nextCard(lead, lead.me ? "Your next game" : "Next game")}</div>${column ? `<div class="games-rest">${column}</div>` : ""}</div>`;
    if (side) html += polls;
    return html + `<div class="section-foot" style="text-align:center;margin-top:24px">Leave up to ${S.cfg.leaveCutoffHours} hours before kickoff for a refund, minus a small cancellation fee.</div>`;
  }

  /** No game posted yet: explain how one gets going, and put the things players can do right here. */
  function gettingStarted(h) {
    const goal = S.cfg.pollGoal;
    const quick = (act, data, icon, color, title, sub) =>
      `<button class="quick-card" data-act="${act}" ${data}>${leadIcon(icon, color)}<span class="grow"><b>${title}</b><span class="s">${sub}</span></span>${ICON.chev}</button>`;
    let html = `<div class="welcome">
      <div class="next-label">No games posted yet</div>
      <h2>Get the next game going</h2>
      <p>Say which days you can play. When ${goal} people are in for a day, a host books a field and posts the game here.</p>
      <ol class="how">
        <li><b>Vote for a day</b><span>Tap I'm in on a poll below, or start one.</span></li>
        <li><b>A host books a field</b><span>Once ${goal} people are in for that day.</span></li>
        <li><b>Join and pay here</b><span>Grab your spot. You can pay for up to ${(S.cfg.maxParty || 4) - 1} friends too.</span></li>
      </ol>
    </div>`;
    html += `<div class="list-head"><h2>Vote for a day</h2>${h.polls.length ? `<button class="link" data-act="new-poll">New poll</button>` : ""}</div>`;
    html += h.polls.length
      ? `<div class="tiles poll-list" style="gap:14px">${h.polls.map(pollCard).join("")}</div>`
      : `<div class="card-empty">${empty("users", "No polls yet", "Pick a day you can play and see who else is in.", `<button class="btn btn-primary" data-act="new-poll">Start a poll</button>`)}</div>`;
    html += `<div class="list-head"><h2>More to do</h2></div><div class="quick">
      ${quick("tab", `data-tab="fields"`, "field", "#34c759", "See open fields", "Times and prices at Mississauga turf")}
      ${h.polls.length ? quick("new-poll", "", "users", "#007aff", "Start a poll", "Pick another day and see who's in") : ""}
      ${S.me.host ? quick("tab", `data-tab="host"`, "edit", "#ff9500", "Host a game", "Book a field, post it, get paid") : ""}
    </div>`;
    return html;
  }

  // ---------- Game detail: the card opens into the full screen ----------

  function detailBody(g, roster, after, friends = []) {
    const me = g.me;
    const mine = me?.people || 1; // spots this player holds or paid for, friends included
    const open = g.status === "OPEN" && new Date(g.kickoff).getTime() > Date.now();
    const left = spotsLeft(g);
    const ymd = ymdOf(new Date(g.kickoff));
    let action;
    if (me?.status === "CONFIRMED" || (after === "paid" && !me)) {
      action = `
        <div class="pass">
          <div class="pass-top"><span>NASORY Runs</span><span>Match ${g.id}</span></div>
          <div class="pass-main">
            <small>Kickoff</small>
            <div class="pass-time">${esc(timeOf(g.kickoff))}</div>
            <div class="pass-day">${esc(longDay(ymd))}</div>
            <div class="pass-grid">
              <div><small>Field</small><b>${esc(g.field.replace(/\s*\(.*\)$/, ""))}</b></div>
              <div><small>Length</small><b>${g.minutes} min</b></div>
              <div><small>${mine > 1 ? "Spots" : "Spot"}</small><b>${mine > 1 ? `${mine} paid` : "Paid"}</b></div>
            </div>
          </div>
          <div class="pass-tear"><i></i><i></i></div>
          <div class="pass-bottom"><div class="pass-count">Starts in<b data-kickoff="${g.kickoff}"></b></div><div style="font:700 13px var(--font);opacity:.8">${g.paid} of ${g.max} in</div></div>
        </div>
        <div class="pass-actions">
          <button class="btn btn-secondary" data-act="calendar" data-id="${g.id}">Add to Calendar</button>
          <a class="btn btn-secondary" href="https://maps.google.com/?q=${encodeURIComponent(g.address ? `${g.address}, Mississauga, ON` : g.venue)}" target="_blank" rel="noopener">Directions</a>
        </div>
        ${open && me?.status === "CONFIRMED" ? `<div style="text-align:center;margin-top:4px"><button class="link danger" data-act="leave" data-id="${g.id}">Leave game</button></div>` : ""}`;
    } else if (me?.status === "PENDING") {
      const total = (me.offered ? 30 : S.cfg.holdMinutes) * 60;
      const c = 2 * Math.PI * 36;
      action = `<div class="action-card">
        <div class="hold">
          <div class="timer" data-ring-until="${me.holdUntil}" data-ring-total="${total}"><svg viewBox="0 0 84 84"><circle class="track" cx="42" cy="42" r="36"/><circle class="fill" cx="42" cy="42" r="36" stroke-dasharray="${c}" stroke-dashoffset="0"/></svg><span data-until="${me.holdUntil}"></span></div>
          <div><h3>${me.offered ? (mine > 1 ? `${mine} spots opened up for you` : "A spot opened up for you") : mine > 1 ? `Your ${mine} spots are held` : "Your spot is held"}</h3><p>Pay before the ring runs out, or ${mine > 1 ? "they go" : "it goes"} to the next person.</p></div>
        </div>
        <div class="stack" style="margin-top:14px">
          ${me.checkoutUrl
            ? `<button class="btn btn-primary btn-block" data-act="pay" data-id="${g.id}">Pay ${money(g.priceCents * mine)}</button>`
            : `<button class="btn btn-primary btn-block" data-act="pay-test" data-id="${g.id}">Pay ${money(g.priceCents * mine)} (test)</button>`}
          <button class="link" data-act="release" data-id="${g.id}">${me.offered ? "No thanks" : mine > 1 ? "Release my spots" : "Release my spot"}</button>
        </div></div>`;
    } else if (me?.status === "WAITLIST") {
      action = `<div class="action-card" style="display:flex;gap:16px;align-items:center">
        <div class="bignum">#${me.position}</div>
        <div style="flex:1"><div style="font-weight:600">In line for ${mine > 1 ? `${mine} spots` : "a spot"}</div><div class="muted small" style="margin-top:2px">If someone leaves, NasorAI DMs you and holds the spot for you.</div>
        <button class="link" data-act="release" data-id="${g.id}" style="padding-bottom:0">Leave the waitlist</button></div></div>`;
    } else if (g.status === "CANCELLED") {
      action = `<div class="status-box grey">${ICON.xCircle}<div><div class="t">Cancelled</div><div class="s">${esc(g.cancelReason || "Everyone who paid was refunded in full.")}</div></div></div>`;
    } else if (!open) {
      action = `<div class="status-box grey">${ICON.clock}<div><div class="t">Roster closed</div><div class="s">This game has kicked off.</div></div></div>`;
    } else {
      action = `<div class="action-card">
        ${after === "cancelled" ? `<div class="status-box grey" style="margin-bottom:12px">${ICON.info}<div><div class="t">Not paid</div><div class="s">No payment was taken.</div></div></div>` : ""}
        <div style="display:flex;justify-content:space-between;align-items:flex-end;margin:2px 4px 14px">
          <div><div class="big-price" style="font-size:40px">${money(g.priceCents)}</div><div class="muted small">per player, card fee included</div></div>
          <div style="text-align:right"><div style="font:700 22px var(--rounded)">${left > 0 ? left : g.waitlist}</div><div class="muted small">${left > 0 ? (left === 1 ? "spot left" : "spots left") : "waiting"}</div></div>
        </div>
        <div class="filter-title" style="margin:0 4px 8px">People, including you</div>
        <div class="segmented" id="partyPick" style="margin-bottom:14px">${Array.from({ length: S.cfg.maxParty || 4 }, (_, i) => i + 1).map((n) => `<button class="${n === 1 ? "on" : ""}" data-act="party" data-v="${n}" data-id="${g.id}">${n === 1 ? "Just me" : n}</button>`).join("")}</div>
        <button class="btn ${left > 0 ? "btn-primary" : "btn-tinted"} btn-block" data-act="join" data-id="${g.id}" data-people="1" id="joinBtn">${left > 0 ? "Join game" : "Join the waitlist"}</button>
        <div class="muted small" style="text-align:center;margin-top:10px" id="joinNote">${joinNote(1, left)}</div>
      </div>`;
    }
    const names = roster || [];
    const people = names.length
      ? `<div class="people">${names.map((n, i) => `<div class="person-tile">${avatar(n, "avatar" + (n === S.me.name ? " me" : ""))}<div>${esc(n === S.me.name ? "You" : n)}${friends[i] > 0 ? ` <span class="muted">+${friends[i]}</span>` : ""}</div></div>`).join("")}</div>`
      : roster
        ? `<div class="group"><div class="row"><span class="muted">No one yet. Be the first.</span></div></div>`
        : `<div class="skeleton" style="height:96px;border-radius:18px"></div>`;
    return `
      ${action}
      <div class="section"><div class="facts">
        <div class="fact"><small>Day</small><b>${esc(longDay(ymd))}</b></div>
        <div class="fact"><small>Time</small><b>${esc(timeOf(g.kickoff))} – ${esc(timeOf(endOf(g.kickoff, g.minutes)))}</b></div>
        <div class="fact"><small>Field</small><b class="ellipsis">${esc(g.field)}</b></div>
        <div class="fact"><small>${g.format ? "Format" : "Length"}</small><b>${g.format ? esc(g.format) + " · " : ""}${g.minutes} min</b></div>
      </div></div>
      ${g.address ? section("", `<div class="group">${row({ title: esc(g.venue), sub: esc(g.address), href: `https://maps.google.com/?q=${encodeURIComponent(g.address)}`, lead: leadIcon("field", "#34c759") })}</div>`) : ""}
      ${section(`Who's playing · ${g.paid} of ${g.max}`, people, `Leave up to ${S.cfg.leaveCutoffHours} hours before kickoff for a refund, minus a small cancellation fee.`)}
      ${g.mine || S.me.organizer ? section("", `<div class="group">${row({ title: "Manage game", sub: "Roster, money and cancelling", act: "manage", data: `data-id="${g.id}"`, lead: leadIcon("users", "#007aff") })}</div>`) : ""}`;
  }

  /** The line under Join: what happens for this many people, given the spots left. */
  function joinNote(people, left) {
    const friends = people > 1 ? ` You pay ${money((detail?.game?.priceCents || 0) * people)} for all ${people}; your friends don't need Discord.` : "";
    if (left <= 0) return `If ${people > 1 ? "enough spots open, they're" : "a spot opens, it's"} held for you.`;
    if (people > left) return `Only ${plural(left, "spot")} left, so ${people} people join the waitlist.`;
    return `${people > 1 ? "Your spots are" : "Your spot is"} held for ${S.cfg.holdMinutes} minutes while you pay.${friends}`;
  }

  /** People picker on the Join card: 1 to 4, the player included. */
  function pickParty(el) {
    const people = Number(el.dataset.v);
    const g = detail?.game;
    if (!g) return;
    buzz(4);
    const left = spotsLeft(g);
    document.querySelectorAll("#partyPick button").forEach((b) => b.classList.toggle("on", b === el));
    const btn = $("#joinBtn");
    btn.dataset.people = String(people);
    const fits = left > 0 && people <= left;
    btn.className = `btn ${fits ? "btn-primary" : "btn-tinted"} btn-block`;
    btn.textContent = fits ? (people > 1 ? `Join with ${people} people · ${money(g.priceCents * people)}` : "Join game") : "Join the waitlist";
    $("#joinNote").textContent = joinNote(people, left);
  }

  function detailHead(g) {
    return `<div class="detail-head"><div class="eyebrow">${esc(dayOf(g.kickoff))} · ${esc(timeOf(g.kickoff))}</div><h1>${esc(g.venue)}</h1><p>${esc(g.field)} · ${g.minutes} min · ${money(g.priceCents)} per player</p></div>`;
  }

  let detail = null; // { id, el, after, game }
  function openDetail(id, fromEl = null, after = null) {
    if (detail) {
      detail.after = after;
      return refreshDetail();
    }
    const g = findGame(id);
    const el = document.createElement("div");
    el.className = "detail";
    el.innerHTML = `<div class="detail-scroll">${g ? detailHead(g) : `<div class="detail-head"></div>`}<div class="detail-body">${g ? detailBody(g, null, after) : ""}</div></div>
      <button class="icon-btn detail-close" data-act="close-layer" aria-label="Close">${ICON.x}</button>`;
    document.body.appendChild(el);
    detail = { id, el, after, game: g };
    const from = fromEl?.getBoundingClientRect();
    if (from && !reduced) {
      el.animate(
        [
          { clipPath: clipTo(el, from) },
          { clipPath: "inset(0px 0px 0px 0px round 0px)" },
        ],
        { duration: 520, easing: "cubic-bezier(0.2, 0.9, 0.25, 1)" },
      );
    } else if (!reduced) {
      el.animate([{ opacity: 0, transform: "translateY(30px)" }, { opacity: 1, transform: "none" }], { duration: 380, easing: "cubic-bezier(0.2, 0.9, 0.25, 1)" });
    }
    pushLayer(() => closeDetail());
    swipeToClose(el);
    tick();
    refreshDetail();
  }

  async function refreshDetail() {
    if (!detail) return;
    const { id } = detail;
    try {
      const { game, roster, friends } = await get("game", { id });
      if (!detail || detail.id !== id) return;
      if (game.me) detail.after = null; // the server has caught up with the payment: show what it says from now on
      const scroll = detail.el.querySelector(".detail-scroll");
      const top = scroll.scrollTop;
      detail.game = game;
      scroll.innerHTML = detailHead(game) + `<div class="detail-body">${detailBody(game, roster, detail.after, friends)}</div>`;
      scroll.scrollTop = top;
      tick();
    } catch (err) {
      back();
      handleError(err);
    }
  }

  /** A clip that shows only the card's area of the full-screen detail (which starts right of the sidebar on computers). */
  function clipTo(el, r) {
    const box = el.getBoundingClientRect();
    return `inset(${r.top - box.top}px ${box.right - r.right}px ${box.bottom - r.bottom}px ${r.left - box.left}px round 26px)`;
  }

  function closeDetail() {
    if (!detail) return;
    const { el, id } = detail;
    detail = null;
    const card = document.querySelector(`#view [data-act="game"][data-id="${id}"]`);
    const to = card?.getBoundingClientRect();
    if (reduced) return el.remove();
    const anim = to && to.bottom > 0 && to.top < innerHeight
      ? el.animate([{ clipPath: "inset(0px 0px 0px 0px round 0px)" }, { clipPath: clipTo(el, to) }], { duration: 420, easing: "cubic-bezier(0.3, 0.8, 0.3, 1)" })
      : el.animate([{ opacity: 1 }, { opacity: 0, transform: "translateY(40px)" }], { duration: 280, easing: "ease-in" });
    anim.onfinish = () => el.remove();
  }

  function swipeToClose(el) {
    const scroll = el.querySelector(".detail-scroll");
    let startY = null;
    let dy = 0;
    el.addEventListener("touchstart", (e) => {
      startY = scroll.scrollTop <= 0 ? e.touches[0].clientY : null;
      dy = 0;
    }, { passive: true });
    el.addEventListener("touchmove", (e) => {
      if (startY === null) return;
      dy = e.touches[0].clientY - startY;
      if (dy <= 0 || scroll.scrollTop > 0) return void (el.style.transform = "");
      const k = Math.min(dy, 260);
      el.style.transform = `translateY(${k * 0.35}px) scale(${1 - k / 1600})`;
      el.style.borderRadius = `${Math.min(36, k / 4)}px`;
      el.style.overflow = "hidden";
    }, { passive: true });
    el.addEventListener("touchend", () => {
      if (startY === null) return;
      const close = dy > 120;
      el.style.transition = "transform .35s cubic-bezier(.2,.9,.25,1), border-radius .35s";
      el.style.transform = "";
      el.style.borderRadius = "";
      setTimeout(() => (el.style.transition = ""), 360);
      startY = null;
      if (close) back();
    });
  }

  async function join(id, btn) {
    buzz(10);
    await busy(btn, async () => {
      const people = btn?.dataset.people ? Number(btn.dataset.people) : undefined;
      const r = await post("join", people ? { id, people } : { id });
      const me = r.game.me;
      if (me?.status === "PENDING" && me.checkoutUrl) {
        toast(me.people > 1 ? `${me.people} spots held. Opening checkout…` : "Spot held. Opening checkout…");
        location.href = me.checkoutUrl;
        return;
      }
      if (me?.status === "WAITLIST") toast(`It's full. You're #${me.position} in line.`);
      else if (me?.status === "CONFIRMED") toast("You're already in this game.");
      else if (me?.status !== "PENDING") toast(plain(r.message), false);
      await loadHome();
      if (detail) refreshDetail();
      else openDetail(id, document.querySelector(`#view [data-act="game"][data-id="${id}"]`));
    });
  }

  function addToCalendar(g) {
    const start = new Date(g.kickoff);
    const end = new Date(start.getTime() + g.minutes * 60000);
    const f = (d) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const title = `Soccer · ${g.venue}`;
    const where = g.address || g.venue;
    const details = `NASORY Runs, Match ${g.id}. ${g.field}.`;
    if (/Android/i.test(navigator.userAgent)) {
      window.open(`https://calendar.google.com/calendar/render?action=TEMPLATE&text=${encodeURIComponent(title)}&dates=${f(start)}/${f(end)}&details=${encodeURIComponent(details)}&location=${encodeURIComponent(where)}`, "_blank");
      return;
    }
    const ics = [
      "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//NASORY//Runs//EN", "BEGIN:VEVENT",
      `UID:nasory-match-${g.id}@sory-five.vercel.app`, `DTSTAMP:${f(new Date())}`, `DTSTART:${f(start)}`, `DTEND:${f(end)}`,
      `SUMMARY:${title}`, `LOCATION:${where.replace(/([,;])/g, "\\$1")}`, `DESCRIPTION:${details}`,
      "BEGIN:VALARM", "TRIGGER:-PT2H", "ACTION:DISPLAY", "DESCRIPTION:Game in 2 hours", "END:VALARM",
      "END:VEVENT", "END:VCALENDAR",
    ].join("\r\n");
    const url = URL.createObjectURL(new Blob([ics], { type: "text/calendar" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `nasory-match-${g.id}.ics`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  async function handlePaymentReturn() {
    const q = new URLSearchParams(location.search);
    const paid = q.get("paid");
    if (!paid) return;
    const id = Number(q.get("match")) || null;
    history.replaceState(null, "", location.pathname + "#" + S.tab);
    if (paid === "paid") {
      buzz([12, 60, 18]);
      toast("You're in! Payment received.");
      if (id) openDetail(id, null, "paid");
    } else if (paid === "refunded") {
      await ask({ title: "Payment refunded", text: "Your payment came in after the spot was gone, so it was refunded in full.", ok: "OK", cancel: "" });
    } else if (id) openDetail(id, null, "cancelled");
    else toast("No payment was taken.", false);
  }

  // ---------- Fields: open times as a simple list ----------

  const PARTS = { morning: [0, 12 * 60, "Morning"], afternoon: [12 * 60, 17 * 60, "Afternoon"], evening: [17 * 60, 24 * 60, "Evening"] };
  const SIZE_NAME = { quarter: "Quarter field", half: "Half field", full: "Full field" };
  const fieldsKey = () => [S.fields.format, S.fields.length, S.fields.where].join("|");
  const inPart = (slots) => (slots || []).filter((s) => s.start >= PARTS[S.fields.part][0] && s.start < PARTS[S.fields.part][1]);

  /** Loads two weeks of openings at a time, so switching days is instant. */
  async function ensureFields(day = S.fields.day) {
    const key = fieldsKey();
    if (S.fieldsKey !== key) {
      S.fieldsKey = key;
      S.fieldDays = {};
      S.fieldVenues = {};
      S.fieldsLoading = false;
    }
    if (day === S.cfg.today || S.fieldDays[day] || S.fieldsLoading) return; // the City lists nothing for today
    const to = [addDays(day, 13), S.cfg.lastDay].sort()[0];
    S.fieldsLoading = true;
    S.fieldsError = "";
    try {
      const o = await get("openings", { format: S.fields.format, length: S.fields.length, where: S.fields.where, after: "06:00", from: day, to });
      if (S.fieldsKey !== key) return;
      for (const d of o.days) S.fieldDays[d.ymd] = d.slots;
      Object.assign(S.fieldVenues, o.venues);
      S.fieldMeta = o;
      // First visit: jump to the first day with something open.
      if (!S.fields.picked && !inPart(S.fieldDays[S.fields.day]).length) {
        const firstOpen = o.days.find((d) => inPart(d.slots).length);
        if (firstOpen) S.fields.day = firstOpen.ymd;
      }
    } catch (err) {
      if (err.signIn) return handleError(err);
      S.fieldsError = err.message;
    } finally {
      if (S.fieldsKey === key) S.fieldsLoading = false;
    }
    if (S.tab === "fields" && S.fieldsKey === key) render();
  }

  function fieldsView() {
    const f = S.fields;
    const formats = [...S.cfg.formats].reverse();
    const days = [];
    for (let d = S.cfg.today || S.cfg.firstDay; d <= S.cfg.lastDay; d = addDays(d, 1)) days.push(d);
    return (
      masthead("Fields", "Book a field") +
      `<div class="filters-card">
        <div class="filter-title">Game size</div>
        <div class="scroller" role="group" aria-label="Game size">${formats.map((x) => `<button class="choice ${f.format === x ? "on" : ""}" data-act="f-format" data-v="${x}">${x}</button>`).join("")}</div>
        <div class="filter-title">Day</div>
        <div class="scroller days" role="group" aria-label="Day" id="dayStrip">
          ${days.map((d) => {
            const slots = S.fieldDays[d];
            const n = slots ? inPart(slots).length : null;
            return `<button class="day ${f.day === d ? "on" : ""}" data-act="f-day" data-v="${d}"><small>${esc(ymdLabel(d, { weekday: "short" }))}</small><b>${Number(d.slice(8))}</b><i class="${n === null ? "" : n ? "has" : "none"}"></i></button>`;
          }).join("")}
        </div>
        <div class="filter-title">Time of day</div>
        <div class="segmented">${Object.entries(PARTS).map(([k, p]) => `<button class="${f.part === k ? "on" : ""}" data-act="f-part" data-v="${k}">${p[2]}</button>`).join("")}</div>
        <div class="controls">
          <div><div class="filter-title">Length</div><div class="segmented">${[60, 90, 120].map((l) => `<button class="${f.length === l ? "on" : ""}" data-act="f-length" data-v="${l}">${l === 60 ? "1 hr" : l === 90 ? "1.5 hr" : "2 hr"}</button>`).join("")}</div></div>
          <div><div class="filter-title">Where</div><div class="segmented">${[["both", "All"], ["indoor", "Indoor"], ["outdoor", "Outdoor"]].map(([v, t]) => `<button class="${f.where === v ? "on" : ""}" data-act="f-where" data-v="${v}">${t}</button>`).join("")}</div></div>
        </div>
      </div>
      <div id="slot-area">${slotArea()}</div>`
    );
  }

  const sizeOf = (s) => (S.fieldVenues[s.venue]?.outdoor ? "Outdoor field" : SIZE_NAME[S.fieldMeta?.size] || "Field");

  function slotArea() {
    if (S.fieldsError) return empty("info", "Couldn't load fields", S.fieldsError, `<button class="btn btn-tinted" data-act="retry-fields">Try again</button>`);
    const day = S.fields.day;
    if (day === S.cfg.today) {
      S.slotsShown = [];
      return `<div class="list-head"><h2>${esc(longDay(day))}</h2></div>
        <div class="card-empty">${empty("info", "Call to book today", "The City doesn't show same-day fields online, so we can't see what's open today. Call the City to ask and book.", `<a class="btn btn-tinted" href="tel:+19056154100">Call 905-615-4100</a>`)}</div>`;
    }
    const all = S.fieldDays[day];
    if (!all) {
      return `<div class="list-head"><div class="skeleton" style="height:24px;width:45%"></div></div><div class="group">${Array.from({ length: 6 }, () => `<div class="row"><div class="skeleton" style="height:38px;width:100%"></div></div>`).join("")}</div>`;
    }
    const list = inPart(all).sort((a, b) => a.start - b.start || a.perPlayerCents - b.perPlayerCents);
    S.slotsShown = list;
    const meta = S.fieldMeta;
    let html = `<div class="list-head"><h2>${esc(longDay(day))}</h2><span class="muted small">${list.length ? plural(list.length, "open time") : ""}</span></div>`;
    if (!list.length) {
      html += `<div class="card-empty">${empty("field", "Nothing open", `No ${S.fields.format} fields free ${PARTS[S.fields.part][2].toLowerCase() === "evening" ? "that evening" : `that ${PARTS[S.fields.part][2].toLowerCase()}`}. Try another day, another time of day, or a smaller game size.`)}</div>`;
    } else {
      html += `<div class="group slots">${list.map((s, i) => `
        <button class="row tap slot" data-act="slot" data-i="${i}">
          <div class="slot-time"><b>${minLabel(s.start)}</b><span>to ${minLabel(s.end)}</span></div>
          <div class="grow"><div class="title ellipsis">${esc(s.venue)}</div><div class="sub ellipsis">${esc(sizeOf(s))} · ${esc(s.label)}</div></div>
          <div class="pp"><b>${money(s.perPlayerCents)}</b><span>per player</span></div>${ICON.chev}
        </button>`).join("")}</div>`;
      html += `<div class="section-foot">Price per player for ${meta.players} players, tax and card fee included. Checked ${ago(meta.checkedAt)}${meta.stale ? ". Some times may be out of date." : "."}</div>`;
    }
    if (S.fields.where !== "outdoor" && S.cfg.linkOnly.length) {
      html += section("Also in Milton", `<div class="group">${S.cfg.linkOnly.map((v) => row({ title: esc(v.name), sub: "Book on CatchCorner. Times aren't shown here.", href: v.url, chev: true })).join("")}</div>`);
    }
    return html;
  }

  /** Keeps the chosen day in view in the day strip. */
  function placeDays() {
    const on = $("#dayStrip .day.on");
    const strip = $("#dayStrip");
    if (on && strip) strip.scrollLeft = on.offsetLeft - strip.clientWidth / 2 + on.offsetWidth / 2;
  }

  function slotSheet(i) {
    const s = S.slotsShown?.[i];
    if (!s) return;
    const ymd = S.fields.day;
    const meta = S.fieldMeta;
    const v = S.fieldVenues[s.venue] || { links: [] };
    const host = S.me.host;
    S.slotCtx = { s, ymd, meta };
    openSheet(
      sheetNav(s.venue) +
        `<div class="sheet-hero"><div class="big-price">${money(s.perPlayerCents)}</div><p>per player, for ${meta.players} players</p></div>
        <div class="section"><div class="facts">
          <div class="fact"><small>Day</small><b>${esc(longDay(ymd))}</b></div>
          <div class="fact"><small>Time</small><b>${minLabel(s.start)} – ${minLabel(s.end)}</b></div>
          <div class="fact"><small>Field</small><b>${esc(sizeOf(s))} · ${esc(s.label)}</b></div>
          <div class="fact"><small>Size</small><b>${esc(v.size || "")}</b></div>
          <div class="fact"><small>Field cost</small><b>${exact(s.totalCents)}</b></div>
          <div class="fact"><small>Game</small><b>${esc(meta.format)}</b></div>
        </div></div>
        <div class="section stack">
          ${host
            ? `<button class="btn btn-primary btn-block" data-act="reserve">Reserve this field</button>`
            : `<button class="btn btn-tinted btn-block" data-act="poll-day" data-day="${ymd}">Start a poll for ${esc(dayName(ymd))}</button>`}
        </div>
        ${section("", `<div class="group">
          ${v.address ? row({ title: esc(s.venue), sub: esc(v.address), href: `https://maps.google.com/?q=${encodeURIComponent(v.address)}` }) : ""}
          ${v.links.map((l) => row({ title: esc(l.label), href: l.url })).join("")}
        </div>`, host ? "Reserving saves a draft game with the booking steps. Nothing is booked or paid yet." : "Only hosts and organizers reserve fields. A poll shows them who wants to play.")}`,
      "slot",
    );
  }

  // ---------- Drafts, reserve and post ----------

  function draftSheet(d) {
    const posted = d.status !== "DRAFT";
    const autofill = d.autofill
      ? `<p>On a computer with the <a href="${esc(d.bookerUrl)}" target="_blank" rel="noopener">NasorAI Booker</a> extension, open this link. It fills in the City's form. You tick the waivers, sign and pay.</p>
         <button class="btn btn-tinted btn-small" data-act="copy" data-text="${esc(d.autofill)}">Copy booking link</button>
         ${d.bookLinks.length ? `<p style="margin-top:12px">Or book by hand: ${d.bookLinks.map((l) => `<a href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)}</a>`).join(" · ")}</p>` : ""}`
      : `<p>Book and pay for the field with the venue, if you haven't yet.</p>`;
    return (
      sheetNav() +
      `<div class="sheet-hero"><span class="chip ${posted ? "green" : "orange"}">${posted ? "Posted" : "Draft · not booked yet"}</span><h2 style="margin-top:10px">${esc(d.venue)}</h2><p>${esc(longDay(ymdOf(new Date(d.kickoff))))} · ${esc(timeOf(d.kickoff))} · ${esc(d.field)}</p></div>
      <div class="section"><div class="tiles3">
        <div class="stat"><small>Players pay</small><b>${money(d.priceCents)}</b></div>
        <div class="stat"><small>Field</small><b>${money(d.fieldCostCents)}</b></div>
        <div class="stat green"><small>You earn</small><b>${money(d.hostFeeCents * d.players)}</b></div>
      </div></div>
      ${section("Per player", `<div class="group">
        ${row({ title: "Field share", value: exact(d.baseCents) })}
        ${row({ title: "Card fee", value: exact(d.stripeCents) })}
        ${row({ title: "Host fee (yours)", value: exact(d.hostFeeCents) })}
      </div>`, `"You earn" is your host fee if all ${d.players} spots are paid. Players only see the price.`)}
      ${posted ? "" : section("Next", `<div class="group steps">
        <div class="step"><div class="grow"><h4>Book the field</h4>${autofill}</div></div>
        <div class="step"><div class="grow"><h4>Post the game</h4><p>Once it's booked, post it so players can join and pay.${d.autofill ? " Anyone can still book this slot until you do." : ""}</p><button class="btn btn-primary btn-small" data-act="confirm" data-id="${d.id}">Post the game</button></div></div>
      </div>`)}
      ${d.needsPayouts ? `<div class="section"><div class="status-box blue">${ICON.money}<div style="flex:1"><div class="t">Set up payouts</div><div class="s">Players' payments go to you after kickoff.</div></div><button class="btn btn-small btn-secondary" data-act="payouts">Set up</button></div></div>` : ""}
      <div class="section" style="text-align:center"><button class="link danger" data-act="cancel-game" data-id="${d.id}">${posted ? "Cancel game" : "Delete draft"}</button></div>`
    );
  }

  async function openDraft(id) {
    openSheet(sheetLoading(), `draft:${id}`);
    try {
      const { draft } = await get("draft", { id });
      setSheet(draftSheet(draft), `draft:${id}`);
    } catch (err) {
      closeSheet();
      handleError(err);
    }
  }

  async function reserveSlot(btn) {
    const { s, ymd, meta } = S.slotCtx;
    buzz(10);
    await busy(btn, async () => {
      const { draft } = await post("reserve", { resourceIds: s.resourceIds, ymd, startMinute: s.start, lengthMinutes: meta.length, format: meta.format, players: meta.players });
      setSheet(draftSheet(draft), `draft:${draft.id}`);
      $("#sheetBody").scrollTop = 0;
      toast("Draft saved. Book it, then post it.");
      loadHome();
    });
  }

  async function confirmGame(id, btn) {
    const yes = await ask({ title: "Post this game?", text: "Only post once the field is booked. Players can join and pay right away.", ok: "Post" });
    if (!yes) return;
    await busy(btn, async () => {
      const r = await post("confirm", { id });
      toast(plain(r.message));
      closeSheet();
      await loadHome();
    });
  }

  // ---------- Manage ----------

  async function openManage(id) {
    openSheet(sheetLoading(), `manage:${id}`);
    try {
      const r = await get("roster", { id });
      const g = r.game;
      const withPlus = (p) => (p.friends > 0 ? `${p.name} +${p.friends}` : p.name);
      const person = (name, value) => `<div class="row"><div style="display:flex;align-items:center;gap:12px;min-width:0">${avatar(name)}<span class="ellipsis">${esc(name)}</span></div><div class="grow"></div><span class="value small num">${value}</span></div>`;
      const list = (title, rows, emptyText) => section(title, `<div class="group">${rows.length ? rows.join("") : `<div class="row"><span class="muted">${emptyText}</span></div>`}</div>`);
      setSheet(
        sheetNav() +
          `<div class="sheet-hero"><h2>${esc(g.venue)}</h2><p>${esc(dayOf(g.kickoff))} · ${esc(timeOf(g.kickoff))} · ${esc(g.field)}</p></div>
          <div class="section"><div class="tiles3">
            <div class="stat"><small>Paid</small><b>${g.paid}<span class="muted" style="font-size:15px">/${g.max}</span></b></div>
            <div class="stat"><small>Collected</small><b>${money(r.totals.inCents - r.totals.outCents)}</b></div>
            <div class="stat green"><small>Host fee</small><b>${money(r.totals.hostFeeTotalCents)}</b></div>
          </div>${r.payout ? `<div class="section-foot msg">${fmt(r.payout).replace(/<\/?p[^>]*>/g, "")}</div>` : ""}</div>
          ${list(`Paid (${g.paid})`, r.paid.map((p) => person(withPlus(p), exact(p.paidCents - p.refundedCents))), "No one has paid yet.")}
          ${r.holding.length ? list(`Paying now (${g.holding})`, r.holding.map((p) => person(withPlus(p), `${p.offered ? "offered" : "holding"} · until ${timeOf(p.until)}`)), "") : ""}
          ${r.waitlist.length ? list(`Waitlist (${g.waitlist})`, r.waitlist.map((p, i) => person(withPlus(p), `#${i + 1}`)), "") : ""}
          ${r.left.length ? list(`Left (${r.left.length})`, r.left.map((p) => person(p.name, `refunded ${exact(p.refundedCents)}`)), "") : ""}
          ${g.status === "OPEN" && new Date(g.kickoff).getTime() > Date.now() ? `<div class="section" style="text-align:center"><button class="link danger" data-act="cancel-game" data-id="${g.id}">Cancel game</button></div>` : ""}`,
        `manage:${id}`,
      );
    } catch (err) {
      closeSheet();
      handleError(err);
    }
  }

  async function cancelFlow(id, btn) {
    await busy(btn, async () => {
      const p = await post("cancel-preview", { id });
      const effects = [
        p.paidPlayers ? `refunds ${plural(p.paidPlayers, "paid player")} ${exact(p.refundCents)} in total (everything they paid)` : "no one has paid yet",
        p.others ? `clears ${plural(p.others, "hold or waitlist spot", "holds and waitlist spots")}` : "",
        p.posted ? "marks it cancelled in Discord and DMs every player" : "",
      ].filter(Boolean);
      const reason = await ask({
        title: p.posted ? "Cancel this game?" : "Delete this draft?",
        text: esc(`This ${effects.join(", ")}. It can't be undone.`),
        input: p.posted ? "Reason (optional)" : null,
        ok: p.posted ? "Cancel game" : "Delete",
        cancel: "Keep it",
        danger: true,
      });
      if (!reason) return;
      const r = await post("cancel", { id, reason: typeof reason === "string" ? reason : "" });
      toast(plain(r.message));
      closeAllLayers();
      document.querySelectorAll(".detail").forEach((d) => d.remove());
      detail = null;
      await loadHome();
    });
  }

  // ---------- Polls ----------

  function pollsView() {
    const h = S.home;
    const side = `<button class="icon-btn" style="background:var(--tint-soft);color:var(--green);width:38px;height:38px" data-act="new-poll" aria-label="New poll">${ICON.plus}</button>`;
    let html = masthead("Polls", "Who's in", side);
    if (!h) return html + `<div class="skeleton" style="height:220px;border-radius:26px"></div>`;
    if (!h.polls.length) return html + empty("users", "No polls right now", "Pick a day and see who wants to play.", `<button class="btn btn-primary" data-act="new-poll">Start a poll</button>`);
    return html + `<div class="tiles poll-list" style="gap:14px">${h.polls.map(pollCard).join("")}</div>` +
      `<div class="section-foot" style="text-align:center;margin-top:20px">Close the ring: once ${S.cfg.pollGoal} people are in, organizers book a field and post the game.</div>`;
  }

  function pollCard(p) {
    const goal = S.cfg.pollGoal;
    const pct = Math.min(1, p.ins / goal);
    const r = 40;
    const C = 2 * Math.PI * r;
    const ready = p.ins >= goal;
    const id = "pg" + p.id;
    const shown = p.names.slice(0, 7);
    return `<div class="poll">
      <div class="poll-top">
        <div style="min-width:0"><div class="poll-q">${esc(dayName(p.day) === "Tomorrow" ? "Tomorrow" : ymdLabel(p.day, { weekday: "long" }))}</div><div class="poll-day">${esc(ymdLabel(p.day, { month: "long", day: "numeric" }))}</div>
          <div class="poll-note">${ready ? "Ring closed. Organizers will book a field." : `${goal - p.ins} more to close the ring`}</div></div>
        <div class="ring ${ready ? "ready" : ""}"><svg viewBox="0 0 92 92"><defs><linearGradient id="${id}" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#a6ff4d"/><stop offset="1" stop-color="#00c853"/></linearGradient></defs>
          <circle class="track" cx="46" cy="46" r="${r}"/><circle class="fill" cx="46" cy="46" r="${r}" stroke="url(#${id})" stroke-dasharray="${C}" stroke-dashoffset="${C * (1 - pct)}"/></svg>
          <span>${p.ins}<small>of ${goal}</small></span></div>
      </div>
      <div class="faces">${shown.map((n) => avatar(n, "face")).join("")}${p.names.length > shown.length ? `<span class="more">+${p.names.length - shown.length}</span>` : ""}${!p.names.length ? '<span class="muted small">No one yet</span>' : ""}</div>
      <div class="vote">
        <button class="${p.mine === "IN" ? "on-in" : ""}" data-act="vote" data-id="${p.id}" data-v="IN">I'm in</button>
        <button class="${p.mine === "OUT" ? "on-out" : ""}" data-act="vote" data-id="${p.id}" data-v="OUT">Can't make it</button>
      </div>
    </div>`;
  }

  async function castVote(id, answer) {
    const p = (S.home?.polls || []).find((x) => x.id === id);
    if (!p || p.mine === answer) return;
    buzz(answer === "IN" ? 12 : 6);
    const before = { ...p, names: [...p.names] };
    if (p.mine === "IN") {
      p.ins--;
      p.names = p.names.filter((n) => n !== S.me.name);
    }
    if (p.mine === "OUT") p.outs--;
    if (answer === "IN") {
      p.ins++;
      p.names.push(S.me.name);
    } else p.outs++;
    p.mine = answer;
    render();
    try {
      Object.assign(p, (await post("poll-vote", { id, answer })).poll);
    } catch (err) {
      Object.assign(p, before);
      handleError(err);
    }
    if (S.tab === "polls" || S.tab === "games") render();
  }

  function newPollSheet(preset = "") {
    const taken = new Set((S.home?.polls || []).map((p) => p.day));
    const days = [];
    for (let d = S.cfg.firstDay; d <= S.cfg.lastDay; d = addDays(d, 1)) days.push(d);
    S.pollDay = preset && !taken.has(preset) ? preset : "";
    const html =
      sheetNav("New poll") +
      `<p class="muted" style="margin:4px 4px 16px;text-align:center">Pick a day. Once ${S.cfg.pollGoal} people are in, organizers book a field and post the game.</p>
      <div class="scroller days" id="pollDays">${days.map((d) => `<button class="day ${d === S.pollDay ? "on" : ""}" data-act="pick-poll-day" data-v="${d}" ${taken.has(d) ? "disabled" : ""}><small>${esc(ymdLabel(d, { weekday: "short" }))}</small><b>${Number(d.slice(8))}</b><i></i></button>`).join("")}</div>
      <div class="section"><button class="btn btn-primary btn-block" data-act="start-poll" ${S.pollDay ? "" : "disabled"}>${S.pollDay ? `Start poll for ${esc(dayName(S.pollDay))}` : "Pick a day"}</button></div>
      <div class="section-foot" style="text-align:center">It's posted in Discord too, and you're counted as in. Faded days already have a poll.</div>`;
    if (sheetOpen) setSheet(html, "new-poll");
    else openSheet(html, "new-poll");
    if (S.pollDay) {
      setTimeout(() => {
        const on = $(`#pollDays [data-v="${S.pollDay}"]`);
        if (on) $("#pollDays").scrollLeft = on.offsetLeft - $("#pollDays").clientWidth / 2;
      }, 60);
    }
  }

  async function startPoll(btn) {
    const day = S.pollDay;
    if (!day) return;
    await busy(btn, async () => {
      await post("poll-start", { day });
      buzz(12);
      toast(`Poll for ${dayName(day)} started.`);
      closeSheet();
      await loadHome();
      go("polls");
    });
  }

  // ---------- Host ----------

  function hostView() {
    const h = S.home;
    let html = masthead("Host", "Your games");
    if (!h) return html + `<div class="skeleton" style="height:90px;border-radius:20px"></div>`;
    const drafts = h.hosting.filter((g) => g.status === "DRAFT");
    const posted = h.hosting.filter((g) => g.status !== "DRAFT");
    const fees = posted.filter((g) => g.mine).reduce((n, g) => n + (g.hostFeeCents || 0) * g.paid, 0);
    html += `<div class="tiles3">
      <div class="stat"><small>Posted</small><b>${posted.length}</b></div>
      <div class="stat"><small>Players paid</small><b>${posted.reduce((n, g) => n + g.paid, 0)}</b></div>
      <div class="stat green"><small>Your fees</small><b>${money(fees)}</b></div>
    </div>`;
    const by = (g) => (S.me.organizer && !g.mine ? " · another host" : "");
    if (drafts.length) {
      html += section("Drafts", `<div class="group">${drafts.map((g) => row({
        title: esc(g.venue),
        sub: `${esc(dayOf(g.kickoff))} · ${esc(timeOf(g.kickoff))} · ${esc(g.field)}${by(g)}`,
        value: `<span class="chip orange">Not posted</span>`,
        act: "draft",
        data: `data-id="${g.id}"`,
      })).join("")}</div>`, "Book the field, then post it so players can join.");
    }
    if (posted.length) {
      html += section("Posted", `<div class="group">${posted.map((g) => row({
        title: esc(g.venue),
        sub: `${esc(dayOf(g.kickoff))} · ${esc(timeOf(g.kickoff))}${by(g)}${meter(g, true)}`,
        value: `<span class="num" style="font:700 17px var(--rounded);color:var(--label)">${g.paid}/${g.max}</span>`,
        act: "manage",
        data: `data-id="${g.id}"`,
      })).join("")}</div>`);
    }
    if (!drafts.length && !posted.length) {
      html += empty("field", "Nothing to host yet", "Reserve a Mississauga field, or post a game at any field you booked yourself.");
    }
    html += section("New game", `<div class="group">
      ${row({ title: "Mississauga field", sub: "Find an open field and reserve it", act: "tab", data: `data-tab="fields"`, lead: leadIcon("field", "#34c759") })}
      ${row({ title: "Any other field", sub: "One you booked yourself, like in Milton", act: "newgame", lead: leadIcon("edit", "#007aff") })}
    </div>`);
    html += section("Money", `<div class="group">${row({ title: "Payouts", sub: "Where your games' money goes", act: "payouts", lead: leadIcon("money", "#34c759") })}</div>`);
    html += section("Help", `<div class="group">${row({ title: "How hosting works", sub: "Posting games, getting paid, fees", act: "guide", lead: leadIcon("info", "#8e8e93") })}</div>`);
    return html;
  }

  async function openPayouts() {
    openSheet(sheetLoading(), "payouts");
    try {
      paintPayouts(await get("payouts"));
    } catch (err) {
      closeSheet();
      handleError(err);
    }
  }

  function paintPayouts(p) {
    let body;
    if (!p.enabled) body = `<div class="status-box grey">${ICON.info}<div><div class="t">Card payments aren't on yet</div><div class="s">There's nothing to pay out.</div></div></div>`;
    else if (p.ready) {
      body = `<div class="status-box green">${ICON.checkCircle}<div><div class="t">Payouts are on</div><div class="s">After each game you host, players' payments (minus card fees) go to your bank once the owner approves.</div></div></div>
        <div class="section"><a class="btn btn-secondary btn-block" href="${esc(p.link)}" target="_blank" rel="noopener">Open your Stripe payouts page</a></div>`;
    } else if (p.hasAccount) {
      body = `<div class="status-box orange">${ICON.clock}<div><div class="t">Finish setting up</div><div class="s">Stripe still needs a few details, like your ID and bank. About 5 minutes.</div></div></div>
        <div class="section"><a class="btn btn-primary btn-block" href="${esc(p.link)}" target="_blank" rel="noopener">Continue on Stripe</a></div>`;
    } else {
      body = `<p class="muted" style="margin:4px 4px 16px;text-align:center">Get paid for the games you host: the field cost plus your host fee, after each game. Stripe asks for your ID and bank (about 5 minutes).</p>
        <form class="form" id="payoutsForm">
          <input class="input" type="email" name="email" autocomplete="email" placeholder="Email for Stripe" required>
          <button class="btn btn-primary btn-block" type="submit">Set up payouts</button>
        </form>`;
    }
    setSheet(sheetNav("Payouts") + body + (p.test ? `<div class="section-foot">Stripe test mode: use Stripe's test details.</div>` : ""), "payouts");
    $("#payoutsForm")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const email = new FormData(e.target).get("email");
      await busy(e.target.querySelector("button"), async () => {
        const r = await post("payouts-setup", { email });
        paintPayouts(r.payouts);
        if (r.payouts.link) toast("Account created. Continue on Stripe.");
      });
    });
  }

  function guideSheet() {
    const step = (title, text) => `<div class="step"><div class="grow"><h4>${title}</h4><p>${text}</p></div></div>`;
    const line = (title, sub) => row({ title, sub });
    openSheet(
      sheetNav("How hosting works") +
        `<p class="muted" style="margin:4px 4px 16px;text-align:center">You book and pay for the field. Players pay through NasorAI. After the game, their money goes to you.</p>` +
        section("Post a game", `<div class="group steps">
          ${step("Mississauga fields", "Find an open field in Fields and tap Reserve. Book it on the City's site, then post the game.")}
          ${step("Any other field", "Booked a field yourself, like in Milton, at a school or on private turf? Book and pay for it first. Then go to Host, tap Any other field, fill it in and post it.")}
        </div>`) +
        section("Fill in every detail", `<div class="group">
          ${line("Venue and city", "The full name, like Milton Sports Dome, Milton")}
          ${line("Field", "Which one, like Field 2 or Half field A")}
          ${line("Date and kickoff", "In Eastern time")}
          ${line("Length", "How long you booked the field")}
          ${line("Players", "How many spots to sell, like 14 for 7v7")}
          ${line("Field cost", "The total you paid, tax included. This sets the player price.")}
        </div>`, "Players only see what you type, so check it before you post.") +
        section("Getting paid", `<div class="group">
          ${line("Set up payouts once", "Host, then Payouts. Stripe asks for your ID and bank. About 5 minutes.")}
          ${line("After each game", "The owner approves your payout. Each paid spot, minus the card fee, goes to your bank, usually within a few business days.")}
          ${line("Your host fee", "The player price is the field cost split across the roster, plus the card fee, rounded up to the next dollar. The round-up is yours, under $1 a player.")}
        </div>`, "Only paid spots are paid out. If you cancel a game, every player gets a full refund and nothing is paid out, so cancel your field booking too."),
      "guide",
    );
  }

  function newGameSheet() {
    openSheet(
      sheetNav("Any other field") +
        `<p class="muted" style="margin:4px 4px 16px;text-align:center">For a field you booked yourself, anywhere. Fill in every detail: players see exactly what you type. It stays a draft until you post it.</p>
        <form class="form" id="newGameForm">
          <div><div class="input-label">Venue and city</div><input class="input" name="facility" required maxlength="60" placeholder="Milton Sports Dome, Milton"></div>
          <div><div class="input-label">Field</div><input class="input" name="court" required maxlength="60" placeholder="Field 2 or Half field A"></div>
          <div class="two">
            <div><div class="input-label">Date</div><input class="input" type="date" name="date" required min="${todayYmd()}"></div>
            <div><div class="input-label">Kickoff</div><input class="input" type="time" name="time" required step="900"></div>
          </div>
          <div class="two">
            <div><div class="input-label">Field cost, with tax</div><input class="input" type="number" name="fieldCost" required min="1" step="0.01" inputmode="decimal" placeholder="$"></div>
            <div><div class="input-label">Players</div><input class="input" type="number" name="maxPlayers" required min="4" max="40" inputmode="numeric" placeholder="Like 14"></div>
          </div>
          <div class="input-label">Length you booked</div>
          <div class="segmented" id="ngLength">${[60, 90, 120].map((l) => `<button type="button" class="${l === 60 ? "on" : ""}" data-v="${l}">${l} min</button>`).join("")}</div>
          <button class="btn btn-primary btn-block" type="submit" style="margin-top:8px">Save draft</button>
        </form>`,
      "newgame",
    );
    let length = 60;
    $("#ngLength").addEventListener("click", (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      length = Number(b.dataset.v);
      $("#ngLength").querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    });
    $("#newGameForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const f = Object.fromEntries(new FormData(e.target));
      await busy(e.target.querySelector("button[type=submit]"), async () => {
        const r = await post("newgame", { ...f, duration: length });
        const id = Number((r.message.match(/Draft Match #(\d+)/) || [])[1]);
        await loadHome();
        toast("Draft saved.");
        if (id) {
          const { draft } = await get("draft", { id });
          setSheet(draftSheet(draft), `draft:${id}`);
        } else closeSheet();
      });
    });
  }

  function accountSheet() {
    const me = S.me;
    const roles = [me.organizer && "Organizer", me.host && !me.organizer && "Host", me.player && "Player"].filter(Boolean);
    openSheet(
      sheetNav() +
        `<div class="sheet-hero">
          ${me.avatarUrl ? `<img src="${esc(me.avatarUrl)}" alt="" style="width:84px;height:84px;border-radius:50%">` : avatar(me.name, "avatar", "width:84px;height:84px;font-size:30px;margin:0 auto")}
          <h2 style="margin-top:12px">${esc(me.name)}</h2>
          <p>${roles.map((r) => `<span class="chip grey" style="margin:6px 2px 0">${r}</span>`).join("")}</p>
        </div>
        ${section("", `<div class="group">${row({ title: "Open Discord", href: "https://discord.com/channels/@me", lead: leadIcon("users", "#5865f2") })}</div>`, "This is a test version of the NASORY app. Everything you do here also shows up in Discord.")}
        <div class="section"><button class="btn btn-danger btn-block" data-act="logout">Sign out</button></div>`,
      "account",
    );
  }

  async function copy(text) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const t = document.createElement("textarea");
      t.value = text;
      document.body.appendChild(t);
      t.select();
      document.execCommand("copy");
      t.remove();
    }
    toast("Link copied. Open it on your computer.");
  }

  // ---------- Events ----------

  const VIEWS = { games: gamesView, fields: fieldsView, polls: pollsView, host: hostView };
  const gameOf = (el) => (detail?.game?.id === Number(el.dataset.id) ? detail.game : findGame(Number(el.dataset.id)));

  const ACTIONS = {
    "close-sheet": () => closeSheet(),
    "close-layer": () => back(),
    tab: (el) => {
      closeAllLayers();
      document.querySelectorAll(".detail").forEach((d) => d.remove());
      detail = null;
      go(el.dataset.tab);
    },
    account: accountSheet,
    game: (el) => openDetail(Number(el.dataset.id), el),
    join: (el) => join(Number(el.dataset.id), el),
    party: (el) => pickParty(el),
    pay: (el) =>
      busy(el, async () => {
        const id = Number(el.dataset.id);
        const { game } = await get("game", { id });
        if (game.me?.checkoutUrl) location.href = game.me.checkoutUrl;
        else openDetail(id);
      }),
    "pay-test": (el) =>
      busy(el, async () => {
        const r = await post("pay", { id: Number(el.dataset.id) });
        toast(r.game.me?.status === "CONFIRMED" ? "You're in! (test payment)" : plain(r.message));
        await loadHome();
        refreshDetail();
      }),
    release: (el) =>
      busy(el, async () => {
        const r = await post("leave", { id: Number(el.dataset.id) });
        toast(plain(r.message));
        await loadHome();
        refreshDetail();
      }),
    leave: (el) =>
      busy(el, async () => {
        const id = Number(el.dataset.id);
        const r = await post("leave", { id });
        if (!r.confirm) return void toast(plain(r.message));
        const c = r.confirm;
        const spots = r.game?.me?.people || 1;
        const yes = await ask({
          title: "Leave this game?",
          text: `${spots > 1 ? `This gives up all ${spots} of your spots. ` : ""}You'll get <b>${exact(c.refundCents)}</b> back: your ${exact(c.paidCents)} minus a ${exact(c.feeCents)} cancellation fee.`,
          ok: "Leave",
          cancel: "Stay in",
          danger: true,
        });
        if (!yes) return;
        await post("leave-confirm", { id });
        if (detail) detail.after = null;
        toast(`You've left. ${exact(c.refundCents)} is on its way back.`);
        await loadHome();
        refreshDetail();
      }),
    calendar: (el) => {
      const g = gameOf(el);
      if (g) addToCalendar(g);
    },
    "f-format": (el) => setFilter("format", el.dataset.v, el),
    "f-length": (el) => setFilter("length", Number(el.dataset.v), el),
    "f-where": (el) => setFilter("where", el.dataset.v, el),
    "f-day": (el) => {
      if (S.fields.day === el.dataset.v) return;
      buzz(4);
      S.fields.day = el.dataset.v;
      S.fields.picked = true;
      document.querySelectorAll("#dayStrip .day").forEach((b) => b.classList.toggle("on", b === el));
      $("#slot-area").innerHTML = slotArea();
      ensureFields();
    },
    "retry-fields": () => {
      S.fieldsKey = "";
      S.fieldsError = "";
      render();
      ensureFields();
    },
    slot: (el) => slotSheet(Number(el.dataset.i)),
    "f-part": (el) => {
      if (S.fields.part === el.dataset.v) return;
      buzz(4);
      S.fields.part = el.dataset.v;
      S.fields.picked = true;
      render();
    },
    reserve: (el) => reserveSlot(el),
    "poll-day": (el) => newPollSheet(el.dataset.day),
    draft: (el) => openDraft(Number(el.dataset.id)),
    manage: (el) => openManage(Number(el.dataset.id)),
    confirm: (el) => confirmGame(Number(el.dataset.id), el),
    "cancel-game": (el) => cancelFlow(Number(el.dataset.id), el),
    copy: (el) => copy(el.dataset.text),
    vote: (el) => castVote(Number(el.dataset.id), el.dataset.v),
    "new-poll": () => newPollSheet(),
    "pick-poll-day": (el) => {
      S.pollDay = el.dataset.v;
      buzz(4);
      document.querySelectorAll("#pollDays .day").forEach((b) => b.classList.toggle("on", b === el));
      const btn = $("[data-act=start-poll]");
      btn.disabled = false;
      btn.textContent = `Start poll for ${dayName(el.dataset.v)}`;
    },
    "start-poll": (el) => startPoll(el),
    payouts: openPayouts,
    newgame: newGameSheet,
    guide: guideSheet,
    logout: async (el) => {
      await busy(el, () => post("logout"));
      S.home = null;
      S.fieldDays = {};
      S.fieldsKey = "";
      showSignIn();
    },
  };

  function setFilter(key, value, el) {
    if (S.fields[key] === value) return;
    buzz(4);
    S.fields[key] = value;
    el.parentElement.querySelectorAll("button").forEach((b) => b.classList.toggle("on", b === el));
    ensureFields();
    render();
  }

  document.addEventListener("click", (e) => {
    const tabBtn = e.target.closest("#tabs button[data-tab]");
    if (tabBtn) {
      if (tabBtn.dataset.tab === S.tab) window.scrollTo({ top: 0, behavior: "smooth" });
      else go(tabBtn.dataset.tab);
      return;
    }
    const el = e.target.closest("[data-act]");
    if (!el || el.disabled) return;
    const fn = ACTIONS[el.dataset.act];
    if (fn) {
      e.preventDefault();
      fn(el, e);
    }
  });
  document.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && e.target.matches(".scene[data-act]")) {
      e.preventDefault();
      e.target.click();
    }
    if (e.key === "Escape" && layers.length) back();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "visible" || $("#shell").hidden) return;
    loadHome();
    if (detail) refreshDetail();
    if (S.fieldMeta && Date.now() - new Date(S.fieldMeta.checkedAt).getTime() > 15 * 60000) {
      S.fieldsKey = "";
      if (S.tab === "fields") ensureFields();
    }
  });
  setInterval(() => {
    if (document.visibilityState === "visible" && !$("#shell").hidden && !layers.length) loadHome();
  }, 45000);

  boot();
})();
