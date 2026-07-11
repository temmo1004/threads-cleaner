/* ============================================================================
 * interceptor.js — 跑在頁面 MAIN world
 * ----------------------------------------------------------------------------
 * 技術參考自已上架擴充功能「哩速隨 你是誰」的 injected.js,重點:
 *   1) 擷取 session token(fb_dtsg / lsd / jazoest / __user …)
 *   2) 建 username → user_id(pk)對照表:攔 bulk-route-definitions、粉絲清單
 *      GraphQL、以及掃頁面內嵌 JSON
 *   3) 用 Bloks async action 端點查「關於這個帳號」→ 所在地 / 註冊日 / 曾用名
 *      (穩定的 appid 字串,而非會過期的 GraphQL doc_id)
 *
 * 與隔離世界的 content script 以 window.postMessage 溝通(requestId 配對)。
 * ==========================================================================*/

(function () {
  if (window.__TC_INTERCEPTOR__) return;
  window.__TC_INTERCEPTOR__ = true;

  const origFetch = window.fetch;

  // Bloks「關於這個帳號」端點的固定 appid 與 __bkv(bloks bundle 版本雜湊)。
  // ⚠️ __bkv 偶爾會隨 Threads 改版更新;失效時從 Network 分頁的
  //    about_this_profile_async_action 請求複製新的 __bkv。
  const ABOUT_APPID = "com.bloks.www.text_post_app.about_this_profile_async_action";
  const ABOUT_BKV = "22713cafbb647b89c4e9c1acdea97d89c8c2046e2f4b18729760e9b1ae0724f7";

  let tokens = null;                     // session tokens
  const userIdMap = new Map();           // username -> pk
  window.__tcUserIdMap = userIdMap;

  const post = (msg) => window.postMessage({ source: "tc-interceptor", ...msg }, window.location.origin);
  const getCookie = (name) => {
    const m = document.cookie.match(new RegExp("(?:^|; )" + name + "=([^;]*)"));
    return m ? decodeURIComponent(m[1]) : null;
  };

  // ---- session token --------------------------------------------------------
  function isLoggedIn() {
    return !!(tokens && tokens.fb_dtsg && tokens.__user && tokens.__user !== "0");
  }

  function mergeTokensFromBody(x) {
    if (!x || !x.fb_dtsg) return;
    const user = x.__user && x.__user !== "0" ? x.__user : (tokens?.__user || "0");
    tokens = {
      fb_dtsg: x.fb_dtsg, lsd: x.lsd, jazoest: x.jazoest, __user: user,
      __a: x.__a, __hs: x.__hs, __dyn: x.__dyn, __csr: x.__csr,
      __comet_req: x.__comet_req, __ccg: x.__ccg, __rev: x.__rev,
      __s: x.__s, __hsi: x.__hsi, __spin_r: x.__spin_r, __spin_b: x.__spin_b,
      __spin_t: x.__spin_t, dpr: x.dpr, __d: x.__d,
    };
    post({ type: "login", isLoggedIn: isLoggedIn() });
  }

  function scanTokensFromPage() {
    const pats = {
      fb_dtsg: [/"fb_dtsg"\s*:\s*"([^"]+)"/, /name="fb_dtsg"\s+value="([^"]+)"/, /\["DTSGInitData",\[\],\{"token":"([^"]+)"/],
      lsd: [/"lsd"\s*:\s*"([^"]+)"/, /name="lsd"\s+value="([^"]+)"/, /"LSD"[^}]*"token"\s*:\s*"([^"]+)"/],
      jazoest: [/"jazoest"\s*:\s*"?(\d+)"?/, /name="jazoest"\s+value="(\d+)"/],
      __user: [/"USER_ID"\s*:\s*"(\d{5,})"/, /"__user"\s*:\s*"?(\d{5,})"?/, /"viewerID"\s*:\s*"(\d{5,})"/, /"actorID"\s*:\s*"(\d{5,})"/],
      __rev: [/"__spin_r"\s*:\s*(\d+)/, /"client_revision"\s*:\s*(\d+)/, /"__rev"\s*:\s*"?(\d+)"?/],
      __hs: [/"haste_session"\s*:\s*"([^"]+)"/, /"__hs"\s*:\s*"([^"]+)"/],
      __hsi: [/"hsi"\s*:\s*"([^"]+)"/],
      __dyn: [/"__dyn"\s*:\s*"([^"]+)"/],
      __csr: [/"__csr"\s*:\s*"([^"]*)"/],
      __spin_r: [/"__spin_r"\s*:\s*(\d+)/], __spin_b: [/"__spin_b"\s*:\s*"([^"]+)"/], __spin_t: [/"__spin_t"\s*:\s*(\d+)/],
    };
    const found = {};
    document.querySelectorAll('input[name="fb_dtsg"], input[name="lsd"], input[name="jazoest"]').forEach((n) => {
      const k = n.getAttribute("name"), v = n.getAttribute("value");
      if (v && !found[k]) found[k] = v;
    });
    document.querySelectorAll("script:not([src])").forEach((n) => {
      const txt = n.textContent || "";
      for (const [k, arr] of Object.entries(pats)) {
        if (found[k]) continue;
        for (const re of arr) { const m = txt.match(re); if (m) { found[k] = m[1]; break; } }
      }
    });
    if (found.fb_dtsg) {
      tokens = {
        ...(tokens || {}),
        fb_dtsg: found.fb_dtsg, lsd: found.lsd || tokens?.lsd || "",
        jazoest: found.jazoest || tokens?.jazoest || "", __user: found.__user || tokens?.__user || "0",
        __a: tokens?.__a || "1", __comet_req: tokens?.__comet_req || "29", __d: tokens?.__d || "www",
        __rev: found.__rev || tokens?.__rev || "", __hs: found.__hs || tokens?.__hs || "",
        __hsi: found.__hsi || tokens?.__hsi || "", __dyn: found.__dyn || tokens?.__dyn || "",
        __csr: found.__csr || tokens?.__csr || "", dpr: tokens?.dpr || "2",
        __spin_r: found.__spin_r || tokens?.__spin_r || "", __spin_b: found.__spin_b || tokens?.__spin_b || "trunk",
        __spin_t: found.__spin_t || tokens?.__spin_t || "",
      };
    }
    post({ type: "login", isLoggedIn: isLoggedIn() });
  }

  // ---- username -> pk 對照 --------------------------------------------------
  function addUser(username, pk) {
    if (!username || !pk || userIdMap.has(username)) return;
    userIdMap.set(username, String(pk));
    post({ type: "userid", username, userId: String(pk) });
  }
  function walkForUsers(obj) {
    if (!obj || typeof obj !== "object") return;
    if (obj.username && (obj.pk || obj.id)) {
      const u = String(obj.username), pk = String(obj.pk || obj.id);
      if (/^[\w.]+$/.test(u) && /^\d+$/.test(pk)) addUser(u, pk);
    }
    for (const k of Object.keys(obj)) {
      const v = obj[k];
      if (Array.isArray(v)) v.forEach(walkForUsers);
      else if (v && typeof v === "object") walkForUsers(v);
    }
  }
  function scanUsersFromPage() {
    document.querySelectorAll('script[type="application/json"], script:not([src])').forEach((n) => {
      const txt = n.textContent || "";
      if (!txt.includes('"pk"') && !txt.includes('"username"')) return;
      try { walkForUsers(JSON.parse(txt)); }
      catch {
        const pks = [...txt.matchAll(/"pk"\s*:\s*"(\d+)"/g)];
        const uns = [...txt.matchAll(/"username"\s*:\s*"([\w.]+)"/g)];
        for (const p of pks) for (const u of uns) if (Math.abs(u.index - p.index) < 400) { addUser(u[1], p[1]); break; }
      }
    });
  }

  // ---- 查「關於這個帳號」----------------------------------------------------
  async function fetchAbout(userId) {
    if (!isLoggedIn()) return { _loginRequired: true };
    const url = `/async/wbloks/fetch/?appid=${ABOUT_APPID}&type=app&__bkv=${ABOUT_BKV}`;
    const b = new URLSearchParams();
    const T = tokens;
    b.append("__user", "0");
    b.append("__a", T.__a || "1");
    b.append("__req", "tc_" + Math.random().toString(36).slice(2, 8));
    b.append("__hs", T.__hs || ""); b.append("dpr", T.dpr || "2"); b.append("__ccg", T.__ccg || "UNKNOWN");
    b.append("__rev", T.__rev || ""); b.append("__s", T.__s || ""); b.append("__hsi", T.__hsi || "");
    b.append("__dyn", T.__dyn || ""); b.append("__csr", T.__csr || ""); b.append("__comet_req", T.__comet_req || "29");
    b.append("fb_dtsg", T.fb_dtsg || ""); b.append("jazoest", T.jazoest || ""); b.append("lsd", T.lsd || "");
    b.append("__spin_r", T.__spin_r || ""); b.append("__spin_b", T.__spin_b || "trunk"); b.append("__spin_t", T.__spin_t || "");
    b.append("params", JSON.stringify({
      atpTriggerSessionID: (crypto.randomUUID?.() || String(Math.random())),
      referer_type: "TextPostAppProfileOverflow",
      target_user_id: String(userId),
    }));
    b.append("__d", T.__d || "www");

    const res = await origFetch(url, {
      method: "POST",
      credentials: "include",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        "X-FB-Friendly-Name": "BarcelonaProfileAboutThisProfileAsyncActionQuery",
      },
      body: b,
    });
    if (res.status === 429) { post({ type: "ratelimited" }); return { _rateLimited: true }; }
    const text = await res.text();
    return parseAbout(text) || {};
  }

  // ---- Bloks 回應解析:粗體=標籤、正常=值,配對後比對多語系標籤 ----------
  function walkBloks(node, acc) {
    if (!node || typeof node !== "object") return acc;
    if (acc._pairs === undefined) { acc._pairs = []; acc._label = null; }
    const t = node["bk.components.Text"];
    if (t) {
      let text = t.text;
      const style = t.text_style;
      if (!text && typeof t.on_bind === "string") {
        const m = t.on_bind.match(/"([^"]*)"\s*,\s*"([^"]+)"/);
        if (m) {
          const dec = (s) => s.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
          text = dec(m[1]) || dec(m[2]);
        }
      }
      if (style === "semibold" && text) acc._label = text;
      else if (style === "normal" && text && acc._label) { acc._pairs.push({ label: acc._label, value: text }); acc._label = null; }
    }
    const img = node["bk.components.Image"];
    if (img && img.url && String(img.url).includes("cdninstagram.com")) acc.profileImage = img.url;
    for (const k of Object.keys(node)) {
      const v = node[k];
      if (Array.isArray(v)) v.forEach((x) => walkBloks(x, acc));
      else if (v && typeof v === "object") walkBloks(v, acc);
    }
    return acc;
  }

  const L_JOINED = ["Joined", "已加入", "参加日", "參加日", "가입일", "가입 날짜"];
  const L_LOCATION = ["Based in", "所在地點", "所在地", "위치", "거주지"];
  const L_NAME = ["Name", "名稱", "名前", "이름"];
  const L_FORMER = ["Former usernames", "Previous usernames", "先前的用戶名稱", "先前的使用者名稱", "先前的用户名称", "以前のユーザーネーム", "이전 사용자 이름"];

  function parseAbout(raw) {
    try {
      let t = raw;
      if (t.startsWith("for (;;);")) t = t.slice(9);
      const json = JSON.parse(t);
      const s = walkBloks(json, {});
      const pairs = s._pairs || [];
      const usable = pairs.filter((p) => !L_NAME.includes(p.label) && !L_FORMER.includes(p.label));
      const out = {};
      const joined = usable.find((p) => L_JOINED.includes(p.label));
      if (joined) out.joined = joined.value.split(/\s*[·•]\s*/)[0].trim();
      const loc = usable.find((p) => L_LOCATION.includes(p.label));
      if (loc) out.location = loc.value;
      // 沒對到標籤時的保守後備:第一個當註冊日、第二個當所在地(和參考實作一致)
      if (!joined && usable[0]) out.joined = usable[0].value.split(/\s*[·•]\s*/)[0].trim();
      if (!loc && usable[1] && !L_JOINED.includes(usable[1].label)) out.location = usable[1].value;
      if (pairs.find((p) => L_FORMER.includes(p.label))) out.usernameChanged = true;
      return out;
    } catch (e) {
      return null;
    }
  }

  // ---- 攔截 fetch:抓 token、建 userId 表 -----------------------------------
  window.fetch = async function (...args) {
    const url = args[0]?.url || args[0];
    const init = args[1] || {};
    let friendly = null;
    if (init.headers) {
      const h = init.headers instanceof Headers ? init.headers : new Headers(init.headers || {});
      friendly = h.get("x-fb-friendly-name");
    }
    if (init.body) {
      try {
        const bodyStr = bodyToString(init.body);
        if (bodyStr && !bodyStr.startsWith("{")) {
          mergeTokensFromBody(Object.fromEntries(new URLSearchParams(bodyStr).entries()));
          // 攔下真正的「移除粉絲」請求,存範本供日後靜默重放
          if (typeof url === "string" && /remove.?follower/i.test((friendly || "") + " " + url + " " + bodyStr)) {
            post({ type: "remove-template", template: { url: String(url), friendly: friendly || "", body: bodyStr } });
          }
        }
      } catch {}
    }
    const res = await origFetch.apply(this, args);
    if (typeof url === "string" && /graphql|bulk-route-definitions|\/api\//i.test(url)) {
      try {
        let txt = await res.clone().text();
        if (txt.startsWith("for (;;);")) txt = txt.slice(9);
        if (txt.startsWith("{") || txt.startsWith("[")) {
          const data = JSON.parse(txt);
          // bulk-route-definitions → username -> user_id
          if (url.includes("bulk-route-definitions") && data.payload?.payloads) {
            for (const [rawKey, val] of Object.entries(data.payload.payloads)) {
              let key = rawKey; try { key = JSON.parse(`"${rawKey}"`); } catch {}
              const m = key.match(/^\/@([\w.]+)/);
              const pk = val.result?.exports?.rootView?.props?.user_id || val.result?.exports?.hostableView?.props?.user_id;
              if (m && pk) addUser(m[1], String(pk));
            }
          }
          // 粉絲/追蹤清單 GraphQL → 直接拿 {pk, username, full_name}
          if (url.includes("graphql") && /Friendships(Dialog|Followers|Following)/i.test(friendly || "")) {
            const u = data.data?.xdt_text_app_user || data.data?.user || {};
            const edges = (u.follower_users?.edges) || (u.following_users?.edges) ||
                          (u.followers?.edges) || (u.following?.edges) || [];
            const users = edges.map((e) => e.node).filter((n) => n && n.username).map((n) => ({
              pk: String(n.pk || n.id || ""),
              username: n.username,
              full_name: n.full_name || "",
              is_verified: !!n.is_verified,
              profile_pic_url: n.profile_pic_url || null,
            }));
            users.forEach((n) => n.pk && addUser(n.username, n.pk));
            if (users.length) post({ type: "followers", users });
          }
          // 任何回應都掃一遍 pk/username
          walkForUsers(data);
        }
      } catch {}
    }
    return res;
  };

  // 遞迴把物件裡的 *user*id / target 欄位換成新的 pk
  function replaceUserId(obj, pk) {
    if (Array.isArray(obj)) return obj.map((v) => replaceUserId(v, pk));
    if (obj && typeof obj === "object") {
      const out = {};
      for (const k of Object.keys(obj)) {
        out[k] = /user_?id|target|^id$/i.test(k) && (typeof obj[k] === "string" || typeof obj[k] === "number")
          ? String(pk) : replaceUserId(obj[k], pk);
      }
      return out;
    }
    return obj;
  }

  // ---- 直接移除粉絲(靜默,無分頁)-----------------------------------------
  //   有範本 → 重放真正的請求(最可靠);否則試 Instagram REST 端點。
  async function removeFollowerApi(pk, template) {
    if (!isLoggedIn()) return { ok: false, error: "login-required" };
    try {
      if (template && template.body) {
        const p = new URLSearchParams(template.body);
        try {
          const vars = JSON.parse(p.get("variables") || "{}");
          p.set("variables", JSON.stringify(replaceUserId(vars, pk)));
        } catch {}
        if (tokens.fb_dtsg) p.set("fb_dtsg", tokens.fb_dtsg);
        if (tokens.jazoest) p.set("jazoest", tokens.jazoest);
        if (tokens.lsd) p.set("lsd", tokens.lsd);
        const res = await origFetch(template.url, {
          method: "POST", credentials: "include",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "X-FB-Friendly-Name": template.friendly || "",
            "X-IG-App-ID": IG_APP_ID,
            "X-FB-LSD": tokens.lsd || "",
          },
          body: p,
        });
        if (res.status === 429) post({ type: "ratelimited" });
        const text = await res.text();
        let j = {}; try { j = JSON.parse(text.replace(/^for \(;;\);/, "")); } catch {}
        const ok = res.ok && !j.errors && (j.data != null || j.status === "ok");
        return { ok, status: res.status, via: "template", body: text.slice(0, 160) };
      }
      // 後備:Instagram REST 端點
      const res = await origFetch(`/api/v1/friendships/remove_follower/${pk}/`, {
        method: "POST", credentials: "include",
        headers: {
          "X-IG-App-ID": IG_APP_ID, "X-CSRFToken": getCookie("csrftoken") || "",
          "X-FB-LSD": tokens.lsd || "", "X-Requested-With": "XMLHttpRequest",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ fb_dtsg: tokens.fb_dtsg || "" }),
      });
      if (res.status === 429) post({ type: "ratelimited" });
      const text = await res.text();
      let j = {}; try { j = JSON.parse(text.replace(/^for \(;;\);/, "")); } catch {}
      const ok = res.ok && (j.status === "ok" || !!j.friendship_status);
      return { ok, status: res.status, via: "rest", body: text.slice(0, 160) };
    } catch (e) {
      return { ok: false, error: String(e.message) };
    }
  }

  // ---- 與 content script 的訊息 API ----------------------------------------
  window.addEventListener("message", async (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.source !== "tc") return;
    if (d.type === "get-userid") {
      post({ type: "userid-response", requestId: d.requestId, userId: userIdMap.get(d.username) || null });
    } else if (d.type === "get-about") {
      let result = null;
      try { result = await fetchAbout(d.userId); } catch (err) { result = { _error: String(err.message) }; }
      post({ type: "about-response", requestId: d.requestId, result });
    } else if (d.type === "remove-follower") {
      let result = null;
      try { result = await removeFollowerApi(d.pk, d.template); } catch (err) { result = { ok: false, error: String(err.message) }; }
      post({ type: "remove-response", requestId: d.requestId, result });
    } else if (d.type === "rescan") {
      scanTokensFromPage(); scanUsersFromPage();
    }
  });

  // 供除錯
  window.__tcGetTokens = () => tokens;
  window.__tcIsLoggedIn = isLoggedIn;

  // 啟動掃描
  const boot = () => { scanTokensFromPage(); scanUsersFromPage(); };
  if (document.readyState === "complete") setTimeout(boot, 800);
  else window.addEventListener("load", () => setTimeout(boot, 800));
})();
