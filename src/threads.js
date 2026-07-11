/* ============================================================================
 * threads.js — 與 Threads 網頁互動的資料層
 * ----------------------------------------------------------------------------
 * 三件事(資料抓取全部走 MAIN world 攔截器 interceptor.js,做法參考「哩速隨」):
 *   1) streamFollowers()   — 邊捲動邊收集粉絲。清單來自攔截的粉絲 GraphQL 回應
 *                            (含 pk / full_name / 驗證),DOM 為後備來源
 *   2) enrichFollower(row) — 用 Bloks about_this_profile 端點取所在地/註冊日/曾用名/驗證
 *   3) removeFollower()    — 透過官方 UI 的「移除粉絲」按鈕移除(不打私有 API)
 *
 * ⚠️ Threads 的 DOM class 會隨版本改變;選擇器集中在 SELECTORS。
 * ==========================================================================*/

const SELECTORS = {
  // 粉絲彈窗(dialog)。Threads 的粉絲/追蹤清單是 role="dialog" 的浮層。
  dialog: 'div[role="dialog"]',
  // 彈窗內每一列粉絲。以「連到 /@username 的連結」為錨點最穩定。
  rowLink: 'a[href^="/@"]',
  // 頭像 img
  avatarImg: 'img',
};

// 這個 App ID 是 Threads 網頁版公開使用的固定值。
const IG_APP_ID = "238260118697367";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// username -> DOM 頭像網址(捲動時累積;DOM 的 img 才帶 ig_cache_key,能判匿名預設頭貼)
const avatarByUser = new Map();

// ---------------------------------------------------------------------------
// 1) 收集粉絲
//    使用者需先在 threads.com 打開自己的「粉絲」清單彈窗,再按面板的「掃描」。
// ---------------------------------------------------------------------------
// 串流式:一邊捲動一邊回呼。捲到誰就立刻交給 onFollower 分析,分析完(含使用者
// 在逐筆模式下的停頓)才繼續捲下一段。每次只捲不到一個視窗高,避免虛擬捲動漏人。
//   onFollower(row, index) — 每發現一位新粉絲呼叫一次,會 await;可在此做分析/限速/等待
//   回傳已處理的粉絲總數
async function streamFollowers({ onFollower, onProgress, shouldAbort, maxScrolls = 2000, scrollPauseMs = 550 } = {}) {
  const dialog = document.querySelector(SELECTORS.dialog);
  if (!dialog) {
    throw new Error("找不到粉絲清單彈窗。請先在 Threads 上打開你的「粉絲」清單,再按掃描。");
  }
  // 捲動間隔要給足虛擬清單載入下一頁的時間(和分析速度無關,不能太短)
  scrollPauseMs = Math.max(450, scrollPauseMs);
  let scroller = findScrollable(dialog) || dialog;
  const seen = new Set();
  const pending = [];   // 待分析佇列;每筆 {username, pk?, full_name?, is_verified?, avatarUrl?, ...}
  let processed = 0;
  let stagnantRounds = 0;

  // 主要來源:攔截器丟來的粉絲清單 GraphQL 結果(含 pk / full_name / 驗證)
  const onMsg = (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.source !== "tc-interceptor" || d.type !== "followers") return;
    for (const u of d.users || []) {
      if (!u.username || seen.has(u.username)) continue;
      seen.add(u.username);
      pending.push({
        username: u.username,
        pk: u.pk || null,
        displayName: u.full_name || "",
        isVerified: !!u.is_verified,
        avatarUrl: u.profile_pic_url || null,
        hasDefaultAvatar: isDefaultAvatar(u.profile_pic_url),
        _src: "net",
      });
    }
  };
  window.addEventListener("message", onMsg);

  // 後備來源:若某些資料已被快取、GraphQL 沒重打,從 DOM 補上(至少拿到 username)。
  const seedDom = () => {
    harvestAvatars(dialog); // 先把可見頭像收進對照表(不依賴列結構)
    for (const row of currentRows(dialog)) {
      if (seen.has(row.username)) continue;
      seen.add(row.username);
      pending.push({ ...row, pk: null, _src: "dom" });
    }
  };

  const drain = async () => {
    while (pending.length) {
      if (shouldAbort?.()) return;
      const row = pending.shift();
      processed++;
      onProgress?.({ found: seen.size, processed });
      await onFollower(row, processed); // ← 分析在這裡發生(會 await)
    }
  };

  let lastHeight = -1;
  try {
    for (let i = 0; i < maxScrolls; i++) {
      if (shouldAbort?.()) break;
      // 每輪重找捲動容器(內容變多後才會出現/變化)
      const sc = findScrollable(dialog);
      if (sc) scroller = sc;

      seedDom();
      await drain();

      const beforeTop = scroller.scrollTop;
      const beforeSeen = seen.size;
      // 只捲約 0.8 視窗高,觸發下一頁載入又不會漏人
      const step = Math.max(200, scroller.clientHeight * 0.8);
      scroller.scrollTop = Math.min(scroller.scrollHeight, beforeTop + step);
      await sleep(scrollPauseMs);

      seedDom(); // 撿捲動後新載入的
      // 只要「內容長高 / 有新粉絲 / 捲動位置有變」任一成立,就代表還沒到底
      const grew = scroller.scrollHeight > lastHeight ||
                   seen.size > beforeSeen ||
                   scroller.scrollTop !== beforeTop ||
                   pending.length > 0;
      lastHeight = scroller.scrollHeight;

      if (!grew) {
        if (++stagnantRounds >= 6) break; // 更有耐心,避免載入延遲被誤判成到底
        await sleep(500);                  // 可能還在載入下一頁,多等一下
      } else {
        stagnantRounds = 0;
      }
    }
    seedDom();
    await drain();
  } finally {
    window.removeEventListener("message", onMsg);
  }
  return processed;
}

// 相容用:先全部收集再回傳(內部就是 streamFollowers 把每位收進陣列)
async function collectFollowers({ onProgress, ...rest } = {}) {
  const all = [];
  await streamFollowers({
    ...rest,
    onProgress: (p) => onProgress?.({ phase: "collect", ...p }),
    onFollower: (row) => { all.push(row); },
  });
  return all;
}

// 解析目前畫面上已渲染的粉絲列(去重)
function currentRows(dialog) {
  const out = [];
  const seen = new Set();
  for (const a of dialog.querySelectorAll(SELECTORS.rowLink)) {
    const row = extractRow(a);
    if (!row || seen.has(row.username)) continue;
    seen.add(row.username);
    out.push(row);
  }
  return out;
}

// 從單一 <a href="/@username"> 解析出粉絲資料
function extractRow(a) {
  const href = a.getAttribute("href") || "";
  const m = href.match(/^\/@([A-Za-z0-9._]+)/);
  if (!m) return null;
  const username = m[1];
  if (username.includes("/")) return null;

  // 從用戶名連結往上找,直到某個祖先容器同時含有頭像 <img>(頭像與連結常在不同分支)
  let row = a.parentElement;
  for (let up = 0; up < 6 && row && !row.querySelector(SELECTORS.avatarImg); up++) {
    row = row.parentElement;
  }
  row = row || a;
  // 優先取 alt 對得上這位用戶的頭像,否則取列內第一張圖
  const img =
    Array.from(row.querySelectorAll(SELECTORS.avatarImg)).find((im) =>
      (im.getAttribute("alt") || "").includes(username)
    ) || row.querySelector(SELECTORS.avatarImg);
  const avatarUrl = img ? img.getAttribute("src") : null;

  const NOISE = ["追蹤", "追蹤中", "追蹤回來", "已追蹤", "Follow", "Following", "移除", "Remove", "更多", "已釘選"];
  let displayName = "";
  const txt = row.innerText || "";
  displayName = txt.split("\n").map((s) => s.trim()).filter(Boolean).find(
    (s) => s.toLowerCase() !== username.toLowerCase() && !NOISE.includes(s)
  ) || "";
  if (!displayName && img) {
    const alt = img.getAttribute("alt") || "";
    const m2 = alt.match(/^(.*?)的大頭貼照$/);
    if (m2 && m2[1] && m2[1].toLowerCase() !== username.toLowerCase()) displayName = m2[1];
  }
  return {
    username,
    displayName,
    avatarUrl,
    hasDefaultAvatar: isDefaultAvatar(avatarUrl),
  };
}

// 直接掃彈窗裡所有頭像 <img>,用 alt(「用戶名的大頭貼照」)配對用戶名 → src。
// 不依賴列的 DOM 結構,最穩;DOM 的 img 才帶 ig_cache_key(能判匿名預設頭貼)。
const ALT_SUFFIX = /^(.+?)(?:的大頭貼照|的頭像|的头像|'s profile picture|のプロフィール写真|님의 프로필 사진)$/;
function harvestAvatars(root) {
  for (const img of root.querySelectorAll("img[alt]")) {
    const m = (img.getAttribute("alt") || "").match(ALT_SUFFIX);
    if (!m) continue;
    const src = img.getAttribute("src");
    if (src) avatarByUser.set(m[1], src);
  }
}

function isDefaultAvatar(url) {
  if (!url) return false; // 不確定就「不」當作預設,避免誤判(寧可漏放,不要冤枉)
  // 明文命中(舊格式)或固定 asset id(44884218_ 是 IG 預設灰人像)
  if (/anonymous_profile|default_profile|\/44884218_/i.test(url)) return true;
  // 新格式:匿名頭像的 ig_cache_key 是 base64 的 "anonymous_profile_pic"
  if (/YW5vbnltb3VzX3Byb2ZpbGVfcGlj/.test(url)) return true;
  const m = url.match(/ig_cache_key=([^&]+)/);
  if (m) {
    try {
      const decoded = atob(decodeURIComponent(m[1]).split(".")[0]);
      if (/anonymous/i.test(decoded)) return true;
    } catch {}
  }
  return false;
}

function findScrollable(root) {
  // 選「可捲動且內容超出最多」的容器,避免選到只有一點點 overflow 的外層
  let best = null, bestDiff = 8;
  for (const el of root.querySelectorAll("*")) {
    const style = getComputedStyle(el);
    if (!/(auto|scroll)/.test(style.overflowY)) continue;
    const diff = el.scrollHeight - el.clientHeight;
    if (diff > bestDiff) { best = el; bestDiff = diff; }
  }
  return best;
}

// ---------------------------------------------------------------------------
// 2) 補齊個人檔案(他的方式)
//    (a) 解析 user_id(pk):優先用清單事件帶的 pk;否則問攔截器對照表;
//        再不行才抓 profile 頁 HTML 取得 user_id(順便撿粉絲/貼文數、簡介)
//    (b) 用 Bloks about_this_profile 端點(經攔截器)取所在地 / 註冊日 / 曾用名 / 驗證
// ---------------------------------------------------------------------------
async function enrichFollower(row, { fetchCounts = false } = {}) {
  const out = {
    username: row.username,
    displayName: row.displayName || "",
    followerCount: NaN,
    followingCount: NaN,
    postCount: NaN,
    bio: null,
    location: null,
    joinedDate: null,
    usernameChanged: undefined,
    isVerified: !!row.isVerified,
    hasDefaultAvatar: row.hasDefaultAvatar,
    userId: row.pk || null,
    aboutQueried: false,
    _errors: [],
  };

  // (a) 取 user_id
  if (!out.userId) {
    try { out.userId = await requestUserId(row.username); } catch {}
  }
  // 抓個人檔案頁:沒有 pk(必須)或使用者要看粉絲/貼文數(選擇性,較慢)時才做
  if (!out.userId || fetchCounts) {
    try {
      const res = await fetch(`https://www.threads.com/@${row.username}`, {
        credentials: "include", headers: { "X-IG-App-ID": IG_APP_ID },
      });
      const html = await res.text();
      parseProfileHtml(html, out);
    } catch (e) { out._errors.push("profile:" + e.message); }
  }

  // DOM 頭像優先(帶 ig_cache_key,判匿名預設頭貼最準)
  const domAvatar = avatarByUser.get(row.username);
  if (domAvatar != null) out.hasDefaultAvatar = isDefaultAvatar(domAvatar);

  // (b) 關於這個帳號
  if (out.userId) {
    try {
      const about = await requestAbout(out.userId);
      if (about && !about._loginRequired && !about._rateLimited && !about._error) {
        if (about.location) out.location = about.location;
        if (about.joined) out.joinedDate = parseJoined(about.joined);
        if (about.usernameChanged) out.usernameChanged = true;
        out.aboutQueried = true;
      } else if (about?._rateLimited) {
        out._errors.push("about:rate-limited");
      } else if (about?._loginRequired) {
        out._errors.push("about:login-required");
      }
    } catch (e) { out._errors.push("about:" + e.message); }
  }

  return out;
}

// 把「2024年7月」「July 2024」「2024年 7 月」等轉成 Date(取當月 1 日)
function parseJoined(str) {
  if (!str) return null;
  const s = String(str).trim();
  let m = s.match(/(\d{4})\s*年\s*(\d{1,2})\s*月/); // 2024年7月
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, 1);
  m = s.match(/(\d{4})\s*年/);
  if (m) return new Date(Number(m[1]), 0, 1);
  const d = new Date(s); // 英文月份 "July 2024" 等
  return isNaN(d) ? null : d;
}

// ---- 與 MAIN world 攔截器的訊息 round-trip --------------------------------
let _reqSeq = 0;
function _ask(type, payload, matchType) {
  return new Promise((resolve) => {
    const requestId = "tc" + (++_reqSeq);
    const timer = setTimeout(() => { window.removeEventListener("message", onMsg); resolve(null); }, 15000);
    const onMsg = (e) => {
      if (e.source !== window) return;
      const d = e.data;
      if (!d || d.source !== "tc-interceptor" || d.type !== matchType || d.requestId !== requestId) return;
      clearTimeout(timer);
      window.removeEventListener("message", onMsg);
      resolve(d);
    };
    window.addEventListener("message", onMsg);
    window.postMessage({ source: "tc", type, requestId, ...payload }, window.location.origin);
  });
}
async function requestUserId(username) {
  const r = await _ask("get-userid", { username }, "userid-response");
  return r ? r.userId : null;
}
async function requestAbout(userId) {
  const r = await _ask("get-about", { userId }, "about-response");
  return r ? r.result : null;
}
async function requestRemove(pk, template) {
  const r = await _ask("remove-follower", { pk, template }, "remove-response");
  return r ? r.result : null;
}

function parseProfileHtml(html, out) {
  // (1) 內嵌 JSON 欄位最可靠
  const fc = html.match(/"follower_count"\s*:\s*(\d+)/);
  if (fc) out.followerCount = Number(fc[1]);
  const foc = html.match(/"following_count"\s*:\s*(\d+)/);
  if (foc) out.followingCount = Number(foc[1]);
  const mc = html.match(/"media_count"\s*:\s*(\d+)/) ||
             html.match(/"text_post_app_(?:total_)?media_count"\s*:\s*(\d+)/);
  if (mc) out.postCount = Number(mc[1]);

  // (2) og:description 後備 "1,234 Followers, 5,678 Following, 90 Posts …"
  if (!Number.isFinite(out.followerCount) || !Number.isFinite(out.postCount)) {
    const og = html.match(/property="og:description"\s+content="([^"]+)"/i);
    if (og) {
      const d = og[1];
      const f = d.match(/([\d.,]+[KMB]?)\s*Followers?/i);
      const g = d.match(/([\d.,]+[KMB]?)\s*Following/i);
      const p = d.match(/([\d.,]+[KMB]?)\s*(Posts?|Threads?)/i);
      if (f && !Number.isFinite(out.followerCount)) out.followerCount = parseCount(f[1]);
      if (g && !Number.isFinite(out.followingCount)) out.followingCount = parseCount(g[1]);
      if (p && !Number.isFinite(out.postCount)) out.postCount = parseCount(p[1]);
    }
  }

  // (3) 「沒有貼文」空狀態字(多語系)→ 直接判定 0 貼文
  if (!Number.isFinite(out.postCount) &&
      /尚無任何串文|還沒有任何串文|还没有任何串文|No threads yet|スレッドがありません|스레드가 없/.test(html)) {
    out.postCount = 0;
  }

  // user id / pk
  const pk = html.match(/"user_id":"(\d+)"/) || html.match(/"pk":"(\d+)"/) || html.match(/"id":"(\d+)"/);
  if (pk) out.userId = pk[1];
  // 簡介 biography
  const bio = html.match(/"biography":"((?:[^"\\]|\\.)*)"/);
  if (bio) out.bio = decodeJsonString(bio[1]);
  // 頭像
  const pic = html.match(/"profile_pic_url(?:_hd)?":"((?:[^"\\]|\\.)*)"/);
  if (pic) {
    const url = decodeJsonString(pic[1]);
    out.hasDefaultAvatar = isDefaultAvatar(url);
  }
}

function parseCount(s) {
  if (s == null) return NaN;
  s = String(s).replace(/,/g, "").trim();
  // 中文單位:萬 = 1e4、億 = 1e8(Threads 中文介面用「2 萬」「1 億+」)
  let cnMult = 1;
  if (/萬|万/.test(s)) cnMult = 1e4;
  else if (/億|亿/.test(s)) cnMult = 1e8;
  s = s.replace(/[萬万億亿+＋\s]/g, "").toUpperCase();
  const enMult = s.endsWith("K") ? 1e3 : s.endsWith("M") ? 1e6 : s.endsWith("B") ? 1e9 : 1;
  const n = parseFloat(s);
  if (isNaN(n)) return NaN;
  return Math.round(n * cnMult * enMult);
}

function decodeJsonString(s) {
  try {
    return JSON.parse('"' + s.replace(/"/g, '\\"') + '"');
  } catch {
    return s.replace(/\\u([\dA-Fa-f]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
            .replace(/\\n/g, "\n").replace(/\\\//g, "/");
  }
}

// ---------------------------------------------------------------------------
// 3) 移除粉絲 — 透過官方 UI(在打開的粉絲彈窗中操作該列的「移除」)
//    回傳 true=已送出移除,false=找不到或未確認
// ---------------------------------------------------------------------------
const tclog = (...a) => {
  const msg = a.map((x) => (x && typeof x === "object" ? JSON.stringify(x) : String(x))).join(" ");
  try { console.log("[TC]", msg); } catch {}
  try { window.__tcOnLog && window.__tcOnLog(msg); } catch {}
};

async function removeFollower(username, { dryRun = false } = {}) {
  tclog("removeFollower 開始:", username);
  const dialog = document.querySelector(SELECTORS.dialog);
  tclog("粉絲彈窗存在?", !!dialog);
  if (!dialog) throw new Error("粉絲彈窗已關閉,無法移除。");

  // 定位該粉絲的列;若目前沒渲染,捲動整個彈窗把它找出來
  const uRe = new RegExp("^/@" + username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?:[/?]|$)", "i");
  const findLink = () => Array.from(dialog.querySelectorAll(SELECTORS.rowLink))
    .find((a) => uRe.test(a.getAttribute("href") || ""));
  let link = findLink();
  tclog("目前畫面有這一列?", !!link);
  if (!link) { link = await scrollToFindUser(dialog, findLink); tclog("捲動後找到列?", !!link); }
  if (!link) return false; // 整份捲完仍找不到(可能已不是你的粉絲)
  try { link.scrollIntoView({ block: "center" }); } catch {}
  await sleep(200);

  // 從連結往上找到「含更多(⋯)鈕」的列容器
  let row = link.parentElement;
  for (let up = 0; up < 8 && row && !moreButtonIn(row); up++) row = row.parentElement;
  const moreBtn = moreButtonIn(row || link.closest("div"));
  tclog("找到「⋯更多」鈕?", !!moreBtn, moreBtn && (moreBtn.getAttribute("aria-label") || moreBtn.tagName));
  if (!moreBtn) return false;
  if (dryRun) return true;

  // 1) 開啟該列的更多選單;若沒彈出,換目標再點一次
  realClick(moreBtn);
  await sleep(500);
  let menuItems = [...document.querySelectorAll('[role="menuitem"]')];
  tclog("點更多後 menuitem 數量:", menuItems.length, menuItems.map((m) => (m.innerText || "").trim()));
  if (!menuItems.length) {
    const alt = moreBtn.closest('[role="button"]') || moreBtn.parentElement || moreBtn.querySelector("svg") || moreBtn;
    tclog("選單沒開,改點替代目標:", alt && alt.tagName);
    realClick(alt);
    await sleep(500);
    menuItems = [...document.querySelectorAll('[role="menuitem"]')];
    tclog("重試後 menuitem 數量:", menuItems.length, menuItems.map((m) => (m.innerText || "").trim()));
  }

  // 2) 選單中的「移除粉絲」(role=menuitem)
  const item = findByText(
    [...document.querySelectorAll('[role="menu"], [role="dialog"]'), document.body],
    '[role="menuitem"], [role="button"], button, a',
    ["移除粉絲", "移除追蹤者", "Remove follower", "移除", "Remove"]
  );
  tclog("找到「移除粉絲」項?", !!item, item && (item.innerText || "").trim());
  if (!item) { document.body.click(); return false; }
  realClick(item);
  await sleep(500);

  // 3) 確認對話框的「移除」
  const confirmBtn = findByText(
    [...document.querySelectorAll('[role="dialog"]')],
    'button, [role="button"]',
    ["移除", "Remove", "確認", "Confirm"]
  );
  tclog("找到確認鈕?", !!confirmBtn, confirmBtn && (confirmBtn.innerText || "").trim());
  if (confirmBtn) { realClick(confirmBtn); await sleep(400); }
  tclog("removeFollower 完成:", username);
  return true;
}

// 在「對方個人檔案頁」移除粉絲:點頁面上的「⋯更多」→「移除粉絲」→ 確認。
// 用於背景工作分頁(不需捲動粉絲清單、不影響主分頁)。
async function removeViaProfile() {
  tclog("removeViaProfile 開始:", location.pathname);
  // 等頁面把「更多」鈕渲染出來
  let candidates = [];
  for (let i = 0; i < 40; i++) {
    candidates = profileMoreCandidates();
    if (candidates.length) break;
    await sleep(300);
  }
  tclog("找到候選「⋯」鈕數量:", candidates.length);
  if (!candidates.length) return false;

  // 逐一點候選 ⋯,直到某個選單裡有「移除粉絲」
  for (const btn of candidates) {
    realClick(btn);
    await sleep(500);
    const item = findByText(
      [...document.querySelectorAll('[role="menu"], [role="dialog"]'), document.body],
      '[role="menuitem"], [role="button"], button, a',
      ["移除粉絲", "移除追蹤者", "Remove follower"]
    );
    if (item) {
      tclog("找到「移除粉絲」,點下");
      realClick(item);
      await sleep(500);
      const confirm = findByText(
        [...document.querySelectorAll('[role="dialog"]')],
        'button, [role="button"]',
        ["移除", "Remove", "確認", "Confirm"]
      );
      if (confirm) { realClick(confirm); await sleep(500); }
      tclog("已送出移除");
      return true;
    }
    // 這個選單沒有 → 關掉再試下一個
    document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await sleep(200);
  }
  tclog("所有選單都沒有「移除粉絲」(可能對方沒追蹤你)");
  return false;
}

// 頁面上所有「⋯更多」觸發鈕(個人檔案頭部 + 貼文都可能有;個人檔案的通常在最前)
function profileMoreCandidates() {
  const set = new Set();
  document.querySelectorAll('[aria-label="更多"], [aria-label="More"]').forEach((el) => {
    set.add(el.closest('[role="button"], button') || el);
  });
  for (const svg of document.querySelectorAll("svg")) {
    const al = svg.getAttribute("aria-label");
    const title = svg.querySelector("title")?.textContent;
    if (al === "更多" || al === "More" || title === "更多" || title === "More") {
      const b = svg.closest('[role="button"], button, div');
      if (b) set.add(b);
    }
  }
  return [...set];
}

// 從頭捲動彈窗,直到目標粉絲的列被渲染出來(虛擬捲動下才點得到)
async function scrollToFindUser(dialog, findLink) {
  const scroller = findScrollable(dialog) || dialog;
  scroller.scrollTop = 0;
  await sleep(300);
  for (let i = 0; i < 150; i++) {
    const link = findLink();
    if (link) return link;
    const before = scroller.scrollTop;
    scroller.scrollTop = Math.min(scroller.scrollHeight, before + scroller.clientHeight * 0.8);
    await sleep(300);
    if (scroller.scrollTop === before) { const l = findLink(); if (l) return l; break; } // 到底
  }
  return null;
}

// 該容器內的「更多 ⋯」觸發鈕(aria-label 或 svg <title> = 更多/More)
function moreButtonIn(root) {
  if (!root) return null;
  const labelled = root.querySelector('[aria-label="更多"], [aria-label="More"], [aria-label="더 보기"], [aria-label="その他"]');
  if (labelled) return labelled.closest('[role="button"], button') || labelled;
  for (const svg of root.querySelectorAll("svg")) {
    const al = svg.getAttribute("aria-label");
    const title = svg.querySelector("title")?.textContent;
    if (al === "更多" || al === "More" || title === "更多" || title === "More") {
      return svg.closest('[role="button"], button, div');
    }
  }
  return null;
}

// 在若干範圍內,依 selector + 文字(相等或開頭)找可點元素
function findByText(roots, selector, texts) {
  for (const root of roots) {
    if (!root) continue;
    for (const el of root.querySelectorAll(selector)) {
      const t = (el.innerText || el.textContent || "").trim();
      if (texts.some((x) => t === x || t.startsWith(x))) return el;
    }
  }
  return null;
}

// 對 Meta 的 React 元件用完整事件序列點擊,比單純 .click() 可靠
function realClick(el) {
  const o = { bubbles: true, cancelable: true, view: window };
  try { el.dispatchEvent(new PointerEvent("pointerdown", o)); } catch {}
  el.dispatchEvent(new MouseEvent("mousedown", o));
  try { el.dispatchEvent(new PointerEvent("pointerup", o)); } catch {}
  el.dispatchEvent(new MouseEvent("mouseup", o));
  el.dispatchEvent(new MouseEvent("click", o));
}

window.TC_THREADS = {
  streamFollowers,
  collectFollowers,
  enrichFollower,
  requestUserId,
  requestAbout,
  requestRemove,
  removeFollower,
  removeViaProfile,
  getAvatar: (u) => avatarByUser.get(u) || null,
  // null=未知;true/false=是否預設頭貼(掃描結束校正用)
  avatarDefaultFor: (u) => { const a = avatarByUser.get(u); return a == null ? null : isDefaultAvatar(a); },
  SELECTORS,
};
