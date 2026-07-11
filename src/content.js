/* ============================================================================
 * content.js — 面板 UI 與流程總控
 * ----------------------------------------------------------------------------
 * - 邊捲邊分析;全部模式用並發池加速,逐筆模式維持一筆一停
 * - 快取每位粉絲的「關於」結果(chrome.storage),重掃/重開不用重跑
 * - 把評分徽章 + 移除鈕直接注入 Threads 每一列粉絲(隨虛擬捲動自動補回)
 * ==========================================================================*/

(function () {
  if (window.__TC_LOADED__) return;
  window.__TC_LOADED__ = true;

  const { scoreProfile } = window.TC_SCORING;
  const T = window.TC_THREADS;

  // 保存「移除粉絲」請求範本(工作分頁移除時攔到 → 之後主分頁可靜默重放)。
  // 這個監聽在兩種模式都要跑,所以放在最前面。
  window.addEventListener("message", (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (d && d.source === "tc-interceptor" && d.type === "remove-template" && d.template) {
      try { chrome.storage?.local?.set({ tc_remove_tmpl: d.template }); } catch {}
    }
  });

  // 背景工作分頁模式:網址帶 #tc-remove → 在對方檔案頁執行移除、回報、不建面板
  if (location.hash.indexOf("tc-remove") !== -1) {
    (async () => {
      const m = location.pathname.match(/^\/@([\w.]+)/);
      const username = m ? m[1] : "";
      let ok = false, err = "";
      try { ok = await T.removeViaProfile(); } catch (e) { err = String(e.message); }
      try { chrome.storage?.local?.set({ ["tc_rm_" + username]: { ok, err, ts: Date.now() } }); } catch {}
    })();
    return; // 不建面板
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // 速度預設:並發數 / 每次查詢後延遲 / 捲動間隔。極速 = 開到滿,靠 429 退讓保護。
  const SPEEDS = {
    safe:  { conc: 3,  enrichMs: 400, scrollPauseMs: 350, label: "安全" },
    fast:  { conc: 8,  enrichMs: 80,  scrollPauseMs: 220, label: "快" },
    turbo: { conc: 16, enrichMs: 0,   scrollPauseMs: 150, label: "極速" },
  };
  let SPEED = SPEEDS.turbo;          // 預設極速
  const REMOVE_MS = 2500;            // 移除間隔(移除較敏感,固定保守)

  // 429 退讓:被限流時全體暫停到這個時間點,之後恢復全速
  let throttleUntil = 0;
  const waitIfThrottled = async () => {
    const d = throttleUntil - Date.now();
    if (d > 0) await sleep(d);
  };

  const CACHE_KEY = "tc_cache";      // username -> 關於資料 + ts
  const RESULTS_KEY = "tc_results";  // 上次掃描結果(重開即顯示)
  const CACHE_TTL = 7 * 24 * 60 * 60 * 1000; // 7 天

  let state = { scored: [], processed: 0, running: false, aborted: false };
  let cache = {};
  const byUser = new Map(); // username -> { profile, verdict }

  // ---- UI ------------------------------------------------------------------
  const panel = document.createElement("div");
  panel.id = "tc-panel";
  panel.innerHTML = `
    <div id="tc-head">
      <span>🧹 粉絲清理器</span>
      <button id="tc-min" title="收合">—</button>
    </div>
    <div id="tc-body">
      <div class="tc-note">先在 Threads 打開你自己的「粉絲」清單彈窗,再按掃描。</div>
      <div class="tc-config">
        <div id="tc-ready" class="tc-docid-status">狀態:<b>等待登入資訊…</b> 開著 Threads 幾秒即可自動就緒</div>
      </div>
      <div class="tc-mode">
        <label><input type="checkbox" id="tc-stepmode" /> 逐筆模式</label>
        <span class="tc-spacer"></span>
        速度
        <select id="tc-speed">
          <option value="safe">安全</option>
          <option value="fast">快</option>
          <option value="turbo" selected>極速</option>
        </select>
      </div>
      <label class="tc-mode"><input type="checkbox" id="tc-fetchcounts" /> 抓粉絲/貼文數(較慢,可判「無貼文」)</label>
      <div class="tc-actions">
        <button id="tc-scan" class="tc-primary">① 掃描並評分</button>
        <button id="tc-resume" disabled>▷ 繼續</button>
        <button id="tc-next" disabled>▶ 下一筆</button>
        <button id="tc-stop" disabled>停止</button>
      </div>
      <div id="tc-progress"></div>
      <div id="tc-summary"></div>
      <div id="tc-filters">
        <button class="tc-chip tc-chip-on" data-f="all">全部 <b>0</b></button>
        <button class="tc-chip" data-f="red">🔴 <b>0</b></button>
        <button class="tc-chip" data-f="yellow">🟡 <b>0</b></button>
        <button class="tc-chip" data-f="foreign">🌏非台灣 <b>0</b></button>
        <button class="tc-chip" data-f="cn">🇨🇳中港澳 <b>0</b></button>
        <button class="tc-chip" data-f="noavatar">🖼無頭貼 <b>0</b></button>
        <button class="tc-chip" data-f="noposts">📝無貼文 <b>0</b></button>
      </div>
      <div id="tc-list"></div>
      <div class="tc-actions">
        <button id="tc-auto" class="tc-danger" disabled>② 自動移除 🔴 高風險</button>
        <button id="tc-batch" class="tc-warn" disabled>③ 移除已勾選 🟡</button>
      </div>
      <div class="tc-actions">
        <button id="tc-csv" disabled>⬇ 匯出 CSV</button>
      </div>
      <div class="tc-note tc-dim">徽章與移除鈕也會直接顯示在每列粉絲上。誤標就取消勾選。</div>
    </div>`;
  document.documentElement.appendChild(panel);

  const $ = (id) => panel.querySelector(id);
  $("#tc-min").onclick = () => panel.classList.toggle("tc-collapsed");
  const setProgress = (msg) => ($("#tc-progress").textContent = msg);

  // ---- 就緒狀態 -------------------------------------------------------------
  function setReady(s) {
    const el = $("#tc-ready");
    if (s === "ready") {
      el.innerHTML = `狀態:<b>已就緒 ✅</b> 可以掃描,所在地判定已啟用`;
      el.classList.add("tc-ok"); el.classList.remove("tc-warn-text");
    } else if (s === "ratelimited") {
      el.innerHTML = `狀態:<b>被 Threads 限流 ⚠️</b> 已自動放慢,建議暫停幾分鐘`;
      el.classList.remove("tc-ok"); el.classList.add("tc-warn-text");
    } else {
      el.innerHTML = `狀態:<b>未偵測到登入</b> — 確認已登入 Threads,開著幾秒`;
      el.classList.remove("tc-ok");
    }
  }
  window.addEventListener("message", (ev) => {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || d.source !== "tc-interceptor") return;
    if (d.type === "login") setReady(d.isLoggedIn ? "ready" : "out");
    else if (d.type === "ratelimited") {
      throttleUntil = Date.now() + 15000; // 全體暫停 15 秒再全速
      setReady("ratelimited");
    }
  });
  window.postMessage({ source: "tc", type: "rescan" }, window.location.origin);

  $("#tc-speed").onchange = (e) => { SPEED = SPEEDS[e.target.value] || SPEEDS.turbo; };

  // ---- 快取 / 上次結果:啟動時載入 -----------------------------------------
  if (chrome?.storage?.local) {
    chrome.storage.local.get([CACHE_KEY, RESULTS_KEY], (r) => {
      cache = (r && r[CACHE_KEY]) || {};
      const prev = r && r[RESULTS_KEY];
      if (prev && Array.isArray(prev.scored) && prev.scored.length) restorePrevious(prev.scored);
    });
  }
  let saveTimer = null;
  function scheduleSaveCache() {
    if (!chrome?.storage?.local) return;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => chrome.storage.local.set({ [CACHE_KEY]: cache }), 800);
  }
  let resultsSaveTimer = null;
  function saveResultsDebounced() {
    clearTimeout(resultsSaveTimer);
    resultsSaveTimer = setTimeout(saveResults, 1000);
  }
  function saveResults() {
    if (!chrome?.storage?.local) return;
    const scored = state.scored.map(({ profile, verdict }) => ({
      profile: {
        username: profile.username, displayName: profile.displayName || "",
        location: profile.location || null,
        joinedDate: profile.joinedDate instanceof Date ? profile.joinedDate.toISOString() : (profile.joinedDate || null),
        followerCount: profile.followerCount, postCount: profile.postCount,
        aboutQueried: !!profile.aboutQueried, isVerified: !!profile.isVerified,
        hasDefaultAvatar: profile.hasDefaultAvatar === true,
      },
      verdict: { level: verdict.level, score: verdict.score, reasons: verdict.reasons, locationClass: verdict.locationClass },
    }));
    chrome.storage.local.set({ [RESULTS_KEY]: { ts: Date.now(), scored } });
  }
  function restorePrevious(scored) {
    state.scored = scored.slice();
    for (const s of scored) {
      byUser.set(s.profile.username, s);
      renderRow(s.profile, s.verdict, null);
    }
    updateSummary();
    refreshRemoveButtons();
    setProgress(`已載入上次結果(${scored.length} 位)。開著粉絲清單即可看到標記,或重新掃描更新。`);
    startAnnotator();
  }

  function getCached(username) {
    const c = cache[username];
    if (!c || !c.ts || Date.now() - c.ts > CACHE_TTL) return null;
    return c;
  }
  function putCache(username, enriched) {
    cache[username] = {
      location: enriched.location || null,
      joinedDate: enriched.joinedDate instanceof Date ? enriched.joinedDate.toISOString() : (enriched.joinedDate || null),
      isVerified: !!enriched.isVerified,
      usernameChanged: enriched.usernameChanged,
      aboutQueried: !!enriched.aboutQueried,
      userId: enriched.userId || null,
      followerCount: enriched.followerCount, postCount: enriched.postCount,
      bio: enriched.bio || null, hasDefaultAvatar: enriched.hasDefaultAvatar,
      ts: Date.now(),
    };
    scheduleSaveCache();
  }

  // ---- 逐筆閘門 -------------------------------------------------------------
  let resolveNext = null;
  const waitForNext = () => new Promise((res) => { resolveNext = res; });
  const releaseNext = () => { if (resolveNext) { const r = resolveNext; resolveNext = null; r(); } };

  // ---- 掃描 ----------------------------------------------------------------
  $("#tc-scan").onclick = () => startScan({ resume: false });
  $("#tc-resume").onclick = () => startScan({ resume: true });

  async function startScan({ resume }) {
    if (state.running) return;
    if (resume) {
      // 保留既有結果,只補還沒分析過的
      state.running = true; state.aborted = false;
    } else {
      state = { scored: [], processed: 0, running: true, aborted: false };
      byUser.clear();
      $("#tc-list").innerHTML = ""; $("#tc-summary").innerHTML = "";
      clearAnnotations();
    }
    resolveNext = null;
    $("#tc-scan").disabled = true; $("#tc-resume").disabled = true;
    $("#tc-stop").disabled = false; $("#tc-next").disabled = true;
    startAnnotator();

    const stepMode = $("#tc-stepmode").checked;
    setProgress(stepMode ? "逐筆模式:分析一位、停一位…"
      : (resume ? "繼續掃描(略過已分析)…" : "邊捲邊分析(並發加速)…"));

    try {
      if (stepMode) await runStep();
      else await runConcurrent();
      reconcileAvatars(); // 用捲動時收集到的 DOM 頭像做最終校正
      setProgress(state.aborted ? `已停止(已分析 ${state.scored.length} 位,可按「▷ 繼續」)。` : `完成 ✅(共 ${state.scored.length} 位)`);
    } catch (e) {
      setProgress("錯誤:" + e.message);
    } finally {
      finishRun();
      saveResults();
    }
  }

  // 全部模式:收集(快速捲動)與分析(並發池)分離,全速衝、被 429 才退讓
  async function runConcurrent() {
    const queue = [];
    let collecting = true;
    const collectP = T.streamFollowers({
      shouldAbort: () => state.aborted,
      scrollPauseMs: SPEED.scrollPauseMs,
      onFollower: async (row) => { queue.push(row); },
    }).then(() => { collecting = false; }).catch((e) => { collecting = false; throw e; });

    let idx = 0;
    const worker = async () => {
      while (!state.aborted) {
        if (!queue.length) { if (!collecting) return; await sleep(60); continue; }
        await waitIfThrottled();           // 被限流時暫停,否則立即通過
        const row = queue.shift();
        if (!row) continue;
        const i = ++idx;
        await analyzeRow(row, i);
        state.processed = i;
        const throttled = throttleUntil > Date.now();
        setProgress(`已分析 ${i} 位…(待處理 ${queue.length}${throttled ? "、限流暫停中" : ""})`);
        if (SPEED.enrichMs) await sleep(SPEED.enrichMs);
      }
    };
    const workers = Array.from({ length: SPEED.conc }, worker);
    await Promise.all([collectP, ...workers]);
  }

  // 逐筆模式:維持一筆一停
  async function runStep() {
    await T.streamFollowers({
      shouldAbort: () => state.aborted,
      onFollower: async (row, index) => {
        if (state.aborted) return;
        state.processed = index;
        const verdict = await analyzeRow(row, index);
        const L = { red: "🔴 高風險", yellow: "🟡 可疑", green: "🟢 正常" }[verdict.level];
        setProgress(`第 ${index} 位 @${row.username} → ${L}(分${verdict.score})。按「▶ 下一筆」繼續。`);
        $("#tc-next").disabled = false;
        await waitForNext();
        $("#tc-next").disabled = true;
      },
    });
  }

  // 分析一位(已分析過就略過 → 支援「繼續」;快取優先)
  async function analyzeRow(row, index) {
    if (byUser.has(row.username)) { annotateVisibleRows(); return byUser.get(row.username).verdict; }
    let profile = { ...row };
    try {
      const wantCounts = $("#tc-fetchcounts").checked;
      let enriched = getCached(row.username);
      // 想看貼文/粉絲數,但快取裡沒有 → 視為未命中,重新抓
      if (enriched && wantCounts && !Number.isFinite(enriched.postCount)) enriched = null;
      if (!enriched) { enriched = await T.enrichFollower(row, { fetchCounts: wantCounts }); putCache(row.username, enriched); }
      profile = { ...row, ...enriched };
      if (profile.hasDefaultAvatar === undefined) profile.hasDefaultAvatar = row.hasDefaultAvatar;
    } catch (e) {
      profile._errors = [String(e.message)];
    }
    const verdict = scoreProfile(profile);
    state.scored.push({ profile, verdict });
    byUser.set(profile.username, { profile, verdict });
    renderRow(profile, verdict, state.scored.length);
    annotateVisibleRows();
    updateSummary();
    saveResultsDebounced(); // 即時存檔,中途離開也保留進度
    return verdict;
  }

  // 掃描結束後,用捲動時累積的 DOM 頭像(帶 ig_cache_key)重判「無頭貼」並重評分
  function reconcileAvatars() {
    let changed = 0;
    for (const entry of state.scored) {
      const isDef = T.avatarDefaultFor(entry.profile.username);
      if (isDef == null || entry.profile.hasDefaultAvatar === isDef) continue;
      entry.profile.hasDefaultAvatar = isDef;
      entry.verdict = scoreProfile(entry.profile);
      byUser.set(entry.profile.username, entry);
      changed++;
    }
    if (changed) {
      rerenderAll();
      clearAnnotations();
      annotateVisibleRows();
      saveResults();
    }
  }
  function rerenderAll() {
    $("#tc-list").innerHTML = "";
    state.scored.forEach((s, i) => renderRow(s.profile, s.verdict, i + 1));
    updateSummary();
    refreshRemoveButtons();
  }

  $("#tc-next").onclick = () => releaseNext();
  $("#tc-stop").onclick = () => { state.aborted = true; releaseNext(); };

  function finishRun() {
    state.running = false; resolveNext = null;
    $("#tc-scan").disabled = false; $("#tc-stop").disabled = true; $("#tc-next").disabled = true;
    refreshRemoveButtons();
  }
  function refreshRemoveButtons() {
    $("#tc-auto").disabled = !state.scored.some((s) => s.verdict.level === "red");
    $("#tc-batch").disabled = !state.scored.some((s) => s.verdict.level === "yellow");
    $("#tc-csv").disabled = state.scored.length === 0;
    $("#tc-resume").disabled = state.running || state.scored.length === 0;
  }

  // ---- 匯出 CSV ------------------------------------------------------------
  $("#tc-csv").onclick = () => exportCsv();
  function exportCsv() {
    if (!state.scored.length) return;
    const LV = { red: "高風險", yellow: "可疑", green: "正常" };
    const headers = ["序號", "用戶名", "顯示名稱", "分級", "分數", "所在地", "註冊日", "粉絲數", "貼文數", "已驗證", "已移除", "評分原因"];
    const cell = (v) => {
      let s = v == null ? "" : String(v);
      if (/[",\n]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
      return s;
    };
    const removedSet = new Set(
      [...$("#tc-list").querySelectorAll(".tc-row.tc-removed")].map((el) => el.dataset.username)
    );
    const lines = [headers.join(",")];
    state.scored.forEach((s, i) => {
      const p = s.profile, v = s.verdict;
      const joined = p.joinedDate ? new Date(p.joinedDate) : null;
      const joinedStr = joined && !isNaN(joined) ? `${joined.getFullYear()}-${joined.getMonth() + 1}` : "";
      const loc = p.location || (p.aboutQueried ? "未揭露" : "未查詢");
      lines.push([
        i + 1, "@" + p.username, p.displayName || "", LV[v.level], v.score, loc, joinedStr,
        Number.isFinite(p.followerCount) ? p.followerCount : "",
        Number.isFinite(p.postCount) ? p.postCount : "",
        p.isVerified ? "是" : "", removedSet.has(p.username) ? "是" : "",
        v.reasons.map((r) => r.label).join("・"),
      ].map(cell).join(","));
    });
    const blob = new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const now = new Date();
    const stamp = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}-${String(now.getHours()).padStart(2, "0")}${String(now.getMinutes()).padStart(2, "0")}`;
    const a = document.createElement("a");
    a.href = url;
    a.download = `threads-followers-${stamp}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    setProgress(`已匯出 CSV(${state.scored.length} 位)`);
  }

  // ---- 面板列渲染 -----------------------------------------------------------
  const LEVEL = {
    red:    { emoji: "🔴", cls: "tc-red" },
    yellow: { emoji: "🟡", cls: "tc-yellow" },
    green:  { emoji: "🟢", cls: "tc-green" },
  };
  const fmt = (n) => (Number.isFinite(n) ? (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + "K" : String(n)) : "");

  function renderRow(profile, verdict, index) {
    const L = LEVEL[verdict.level];
    const el = document.createElement("div");
    el.className = `tc-row ${L.cls}`;
    el.dataset.username = profile.username;
    el.dataset.level = verdict.level;
    const checkbox = verdict.level === "yellow"
      ? `<input type="checkbox" class="tc-pick" checked />` : `<span class="tc-nopick"></span>`;
    const reasons = verdict.reasons.map((r) => r.label).join("・") || "—";
    const locText = profile.location ? `📍${profile.location}` : (profile.aboutQueried ? "📍未揭露" : "📍未查詢");
    const stats = [
      Number.isFinite(profile.followerCount) ? `粉${fmt(profile.followerCount)}` : null,
      Number.isFinite(profile.postCount) ? `文${fmt(profile.postCount)}` : null,
      locText,
    ].filter(Boolean).join(" ");
    const num = index != null ? `<span class="tc-num">${index}</span>` : "";
    el.innerHTML = `
      ${checkbox}${num}
      <span class="tc-badge">${L.emoji}${verdict.score}</span>
      <div class="tc-info">
        <a href="/@${profile.username}" target="_blank" class="tc-user">@${profile.username}</a>
        <div class="tc-meta">${stats}</div>
        <div class="tc-reasons">${reasons}</div>
      </div>
      <button class="tc-remove-one" title="立即移除這位">✕</button>`;
    el.querySelector(".tc-remove-one").onclick = () => removeOne(profile.username, el);
    // 分類標籤(供篩選)
    const lc = verdict.locationClass;
    if (lc === "foreign" || lc === "china" || lc === "hkmo") el.classList.add("tc-t-foreign");
    if (lc === "china" || lc === "hkmo") el.classList.add("tc-t-cn");
    if (profile.hasDefaultAvatar === true) el.classList.add("tc-t-noavatar");
    if (profile.postCount === 0) el.classList.add("tc-t-noposts");
    $("#tc-list").appendChild(el);
    applyFilterToRow(el);
  }

  function updateSummary() {
    const c = { red: 0, yellow: 0, green: 0, foreign: 0, cn: 0, noavatar: 0, noposts: 0 };
    for (const { profile, verdict } of state.scored) {
      c[verdict.level]++;
      const lc = verdict.locationClass;
      if (lc === "foreign" || lc === "china" || lc === "hkmo") c.foreign++;
      if (lc === "china" || lc === "hkmo") c.cn++;
      if (profile.hasDefaultAvatar === true) c.noavatar++;
      if (profile.postCount === 0) c.noposts++;
    }
    $("#tc-summary").innerHTML = `🔴 <b>${c.red}</b>　🟡 <b>${c.yellow}</b>　🟢 <b>${c.green}</b>`;
    const set = (f, n) => { const b = panel.querySelector(`#tc-filters .tc-chip[data-f="${f}"] b`); if (b) b.textContent = n; };
    set("all", state.scored.length); set("red", c.red); set("yellow", c.yellow);
    set("foreign", c.foreign); set("cn", c.cn); set("noavatar", c.noavatar); set("noposts", c.noposts);
  }

  // ---- 篩選 ----------------------------------------------------------------
  let activeFilter = "all";
  function rowMatches(el, f) {
    if (f === "all") return true;
    if (f === "red" || f === "yellow" || f === "green") return el.dataset.level === f;
    return el.classList.contains("tc-t-" + f);
  }
  function applyFilterToRow(el) { el.style.display = rowMatches(el, activeFilter) ? "" : "none"; }
  function applyFilter(f) {
    activeFilter = f;
    panel.querySelectorAll("#tc-filters .tc-chip").forEach((c) => c.classList.toggle("tc-chip-on", c.dataset.f === f));
    for (const el of $("#tc-list").children) applyFilterToRow(el);
  }
  panel.querySelector("#tc-filters").addEventListener("click", (e) => {
    const b = e.target.closest(".tc-chip");
    if (b) applyFilter(b.dataset.f);
  });

  // ---- 把徽章 + 移除鈕注入每列粉絲(隨虛擬捲動自動補回)--------------------
  let annotatorTimer = null;
  function startAnnotator() {
    if (annotatorTimer) return;
    annotatorTimer = setInterval(() => { if (byUser.size) annotateVisibleRows(); }, 700);
  }
  function clearAnnotations() {
    document.querySelectorAll(".tc-inline").forEach((n) => n.remove());
  }
  function rowContainerOf(a) {
    let row = a.parentElement;
    for (let up = 0; up < 6 && row && !row.querySelector("img"); up++) row = row.parentElement;
    return row || a.parentElement;
  }
  function annotateVisibleRows() {
    const dialog = document.querySelector(T.SELECTORS.dialog);
    if (!dialog) return;
    for (const a of dialog.querySelectorAll('a[href^="/@"]')) {
      const m = (a.getAttribute("href") || "").match(/^\/@([\w.]+)/);
      if (!m) continue;
      const entry = byUser.get(m[1]);
      if (!entry) continue;
      const row = rowContainerOf(a);
      if (!row || row.querySelector(":scope > .tc-inline") || row.dataset.tcDone === m[1]) continue;
      injectInline(row, m[1], entry.verdict);
    }
  }
  function injectInline(row, username, verdict) {
    const L = LEVEL[verdict.level];
    const box = document.createElement("span");
    box.className = `tc-inline tc-inline-${verdict.level}`;
    box.dataset.username = username;
    const reasons = verdict.reasons.map((r) => r.label).join("・");
    box.innerHTML =
      `<span class="tc-inline-badge" title="${reasons}">${L.emoji}${verdict.score}</span>` +
      `<button class="tc-inline-x" title="移除粉絲">✕</button>`;
    box.querySelector(".tc-inline-x").addEventListener("click", (e) => {
      e.preventDefault(); e.stopPropagation();
      inlineRemove(username, box);
    });
    try { getComputedStyle(row).display.includes("flex") || (row.style.display = "flex"); } catch {}
    row.appendChild(box);
    row.dataset.tcDone = username;
  }
  async function inlineRemove(username, box) {
    const x = box.querySelector(".tc-inline-x");
    x.textContent = "…";
    let ok = false;
    try { ok = await ensureVisibleAndRemove(username); } catch {}
    box.classList.toggle("tc-inline-done", ok);
    box.classList.toggle("tc-inline-fail", !ok);
    x.textContent = ok ? "✓" : "!";
    const prow = $("#tc-list").querySelector(`.tc-row[data-username="${cssEsc(username)}"]`);
    if (prow) markRemoved(prow, ok);
  }
  const cssEsc = (s) => (window.CSS && CSS.escape ? CSS.escape(s) : s.replace(/["\\]/g, "\\$&"));

  // ---- 移除 ----------------------------------------------------------------
  async function removeOne(username, el) {
    setProgress(`移除 @${username} 中…(開分頁到對方檔案)`);
    try {
      const ok = await ensureVisibleAndRemove(username);
      markRemoved(el, ok);
      setProgress(ok ? `已移除 @${username} ✅` : `@${username} 未移除(對方可能沒追蹤你,或頁面載入超時)`);
    } catch (e) {
      setProgress("移除失敗:" + e.message);
    } finally {
      closeWorker();
    }
  }
  // 用背景工作分頁到對方個人檔案頁移除(重複使用同一分頁,批次不會被彈窗攔截)
  let workerTab = null;
  function openWorker() {
    if (!workerTab || workerTab.closed) workerTab = window.open("about:blank", "tcRemoveWorker");
    return workerTab;
  }
  function waitStorage(key, timeout) {
    return new Promise((resolve) => {
      if (!chrome?.storage?.local) { resolve(null); return; }
      chrome.storage.local.remove(key);
      const t = setTimeout(() => { try { chrome.storage.onChanged.removeListener(h); } catch {} resolve(null); }, timeout);
      const h = (changes, area) => {
        if (area === "local" && changes[key] && changes[key].newValue) {
          clearTimeout(t); chrome.storage.onChanged.removeListener(h); resolve(changes[key].newValue);
        }
      };
      chrome.storage.onChanged.addListener(h);
    });
  }
  const loadTemplate = () => new Promise((res) => {
    try { chrome.storage.local.get("tc_remove_tmpl", (r) => res((r && r.tc_remove_tmpl) || null)); }
    catch { res(null); }
  });
  async function ensureVisibleAndRemove(username) {
    // 1) 先試直接 API(靜默,無分頁);有攔到的請求範本時最可靠
    let pk = byUser.get(username)?.profile?.userId || null;
    if (!pk) { try { pk = await T.requestUserId(username); } catch {} }
    if (pk) {
      try {
        const tmpl = await loadTemplate();
        const r = await T.requestRemove(pk, tmpl);
        if (r && r.ok) return true;
      } catch {}
    }
    // 2) 後備:開背景工作分頁到對方檔案頁移除(順手攔下真正的移除請求,供之後靜默重放)
    const w = openWorker();
    if (!w) { setProgress("新分頁被瀏覽器擋下,請允許此站的彈出視窗後再試。"); return false; }
    const key = "tc_rm_" + username;
    const done = waitStorage(key, 25000);
    try { w.location.href = "https://www.threads.com/@" + username + "#tc-remove"; }
    catch { setProgress("無法開啟工作分頁。"); return false; }
    const r = await done;
    return !!(r && r.ok);
  }
  function closeWorker() { try { if (workerTab && !workerTab.closed) workerTab.close(); } catch {} workerTab = null; }
  function markRemoved(el, ok) {
    el.classList.toggle("tc-removed", ok);
    el.classList.toggle("tc-failed", !ok);
    const btn = el.querySelector(".tc-remove-one");
    if (btn) btn.textContent = ok ? "✓" : "!";
  }

  $("#tc-auto").onclick = async () => {
    const reds = [...$("#tc-list").querySelectorAll('.tc-row[data-level="red"]:not(.tc-removed)')];
    if (!reds.length) return;
    if (!confirm(`即將自動移除 ${reds.length} 位 🔴 高風險粉絲(限速執行)。確定?`)) return;
    await removeSequential(reds);
  };
  $("#tc-batch").onclick = async () => {
    const picks = [...$("#tc-list").querySelectorAll('.tc-row[data-level="yellow"]')]
      .filter((el) => el.querySelector(".tc-pick")?.checked && !el.classList.contains("tc-removed"));
    if (!picks.length) return;
    if (!confirm(`即將移除 ${picks.length} 位已勾選的 🟡 可疑粉絲。確定?`)) return;
    await removeSequential(picks);
  };
  async function removeSequential(els) {
    state.aborted = false;
    $("#tc-stop").disabled = false;
    let done = 0;
    for (const el of els) {
      if (state.aborted) break;
      const username = el.dataset.username;
      setProgress(`移除中 ${++done}/${els.length}:@${username}`);
      try { markRemoved(el, await ensureVisibleAndRemove(username)); } catch { markRemoved(el, false); }
      await sleep(REMOVE_MS);
    }
    closeWorker();
    $("#tc-stop").disabled = true;
    setProgress(state.aborted ? "已停止移除。" : `移除完成 ✅(共處理 ${done} 位)`);
  }
})();
