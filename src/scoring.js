/* ============================================================================
 * scoring.js — 疑似網軍/殭屍帳號評分引擎
 * ----------------------------------------------------------------------------
 * 依你選定的規則:
 *   - 所在地「非台灣」一律加分(中國/港澳最高並強制標紅)
 *   - 移除採分級:🔴 高風險自動移除、🟡 可疑手動勾選、🟢 正常保留
 *
 * 所有權重與門檻集中在這裡,想調鬆緊只改這個檔案。
 * ==========================================================================*/

const TC_CONFIG = {
  // ---- 各指標權重(分數越高越可疑)-----------------------------------------
  weights: {
    // 1. 帳號所在地(Threads 官方「關於這個帳號」揭露)
    locationChina: 45,      // 中國:最高,並強制標紅
    locationHongKongMacau: 40,
    locationOtherForeign: 25, // 其他外國(非台灣)
    locationUndisclosed: 12,  // 未揭露所在地(無法確認為台灣)

    // 2. 粉絲數量
    followersVeryLow: 15,   // < 10
    followersLow: 8,        // < 50

    // 3. 貼文數量
    postsZero: 20,          // 0 篇
    postsVeryLow: 10,       // < 5 篇

    // 4. 註冊日期
    registeredWithin30d: 22,
    registeredWithin90d: 12,

    // 5+ 其他殭屍特徵
    followRatioExtreme: 15, // 追蹤/粉絲 > 50
    followRatioHigh: 8,     // 追蹤/粉絲 > 10
    defaultAvatar: 15,      // 預設大頭貼(沒換頭像)
    randomUsername: 15,     // 用戶名為隨機亂碼
    emptyBio: 8,            // 簡介空白
    simplifiedChinese: 15,  // 簡介/名稱含簡體字
    usernameChanged: 10,    // 曾更改用戶名(「關於這個帳號」顯示)
    verifiedBonus: -35      // 經 Meta 驗證 → 幾乎不可能是機器帳號,大幅減分
  },

  // ---- 分級門檻 -------------------------------------------------------------
  thresholds: {
    red: 60,    // >= red        → 🔴 高風險(自動移除)
    yellow: 30  // >= yellow      → 🟡 可疑(手動勾選);< yellow → 🟢 正常
  },

  // 中國/港澳所在地是否無條件強制標紅(不論總分)。
  // 關閉:所在地只是「重加分」,要配合其他指標(頭像/亂碼名/註冊日…)才會到紅。
  //   中國(45)單獨 → 🟡 可疑;中國 + 任一其他訊號 → 🔴 高風險。
  forceRedForChina: false,

  // 你的本國(視為安全,不加分)
  homeLocations: ["台灣", "臺灣", "Taiwan", "TW"]
};

// ---------------------------------------------------------------------------
// 工具:所在地正規化
// ---------------------------------------------------------------------------
const LOC = {
  china: ["中国", "中國", "China", "CN", "中华人民共和国", "中華人民共和國"],
  hkmo: ["香港", "Hong Kong", "HK", "澳门", "澳門", "Macau", "Macao", "MO"],
  taiwan: TC_CONFIG.homeLocations
};

function matchLocation(rawLocation) {
  if (!rawLocation) return "undisclosed";
  const s = String(rawLocation).trim();
  const has = (arr) => arr.some((k) => s.includes(k));
  if (has(LOC.taiwan)) return "taiwan";
  if (has(LOC.china)) return "china";
  if (has(LOC.hkmo)) return "hkmo";
  return "foreign"; // 有揭露、但非台灣/中國/港澳
}

// ---------------------------------------------------------------------------
// 工具:偵測簡體字(常見簡繁差異字集,足以做啟發式判斷)
// ---------------------------------------------------------------------------
const SIMPLIFIED_SET =
  "会话说这来对时应实现发国过们个开关门问题产权买卖办变电视线红爱东车马鸟龙" +
  "无为图书报纸机构队员风飞习惯样儿点热闹语言证据历经济汉语军队随谁复杂";

function hasSimplifiedChinese(text) {
  if (!text) return false;
  for (const ch of String(text)) {
    if (SIMPLIFIED_SET.includes(ch)) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 工具:用戶名是否像隨機亂碼
//   例:user84921356 / xkq_2847 / a8f3k9d2 / _._x8821
// ---------------------------------------------------------------------------
function looksRandomUsername(username) {
  if (!username) return false;
  const u = username.replace(/^@/, "");
  // user + 一串數字
  if (/^user\d{4,}$/i.test(u)) return true;
  // 純字母數字、含 >=4 位連續數字,且沒有可讀的字典感
  const digitRun = (u.match(/\d/g) || []).length;
  const hasLongDigits = /\d{4,}/.test(u);
  const mostlyDigits = digitRun / u.length > 0.4;
  if (hasLongDigits && mostlyDigits) return true;
  // 子音密集的亂碼(母音比例極低且夠長)
  const letters = u.replace(/[^a-z]/gi, "");
  if (letters.length >= 8) {
    const vowels = (letters.match(/[aeiou]/gi) || []).length;
    if (vowels / letters.length < 0.15) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// 主評分函式
//   profile 形狀(欄位缺失時該指標自動略過,不會誤判):
//   {
//     username, displayName, bio,
//     followerCount, followingCount, postCount,
//     location,           // 字串或 null
//     joinedDate,         // Date 或 ISO 字串或 null
//     hasDefaultAvatar,   // bool 或 undefined
//     usernameChanged     // bool 或 undefined
//   }
// ---------------------------------------------------------------------------
function scoreProfile(profile, cfg = TC_CONFIG) {
  const w = cfg.weights;
  const reasons = [];
  let score = 0;
  const add = (points, label) => {
    if (points > 0) {
      score += points;
      reasons.push({ label, points });
    }
  };

  // 1. 所在地
  //    只有「真的查過」關於這個帳號才計分;沒查過(缺 doc_id / 查詢失敗)→ 標未查詢、0 分。
  const loc = matchLocation(profile.location);
  let forceRed = false;
  if (loc === "china") {
    add(w.locationChina, "所在地:中國");
    if (cfg.forceRedForChina) forceRed = true;
  } else if (loc === "hkmo") {
    add(w.locationHongKongMacau, "所在地:港澳");
    if (cfg.forceRedForChina) forceRed = true;
  } else if (loc === "foreign") {
    add(w.locationOtherForeign, `所在地:${profile.location}(非台灣)`);
  } else if (loc === "undisclosed") {
    if (profile.aboutQueried) {
      add(w.locationUndisclosed, "所在地:未揭露");
    } else {
      reasons.push({ label: "所在地:未查詢(需先抓 doc_id)", points: 0 });
    }
  } // taiwan → 不加分

  // 2. 粉絲數量
  if (Number.isFinite(profile.followerCount)) {
    if (profile.followerCount < 10) add(w.followersVeryLow, `粉絲極少(${profile.followerCount})`);
    else if (profile.followerCount < 50) add(w.followersLow, `粉絲偏少(${profile.followerCount})`);
  }

  // 3. 貼文數量
  if (Number.isFinite(profile.postCount)) {
    if (profile.postCount === 0) add(w.postsZero, "0 篇貼文(空殼)");
    else if (profile.postCount < 5) add(w.postsVeryLow, `貼文極少(${profile.postCount})`);
  }

  // 4. 註冊日期
  const joined = toDate(profile.joinedDate);
  if (joined) {
    const days = daysSince(joined);
    if (days !== null) {
      if (days <= 30) add(w.registeredWithin30d, "近 30 天內註冊");
      else if (days <= 90) add(w.registeredWithin90d, "近 90 天內註冊");
    }
  }

  // 5. 追蹤/粉絲比例
  if (Number.isFinite(profile.followingCount) && Number.isFinite(profile.followerCount) && profile.followerCount > 0) {
    const ratio = profile.followingCount / profile.followerCount;
    if (ratio > 50) add(w.followRatioExtreme, `追蹤/粉絲比 ${ratio.toFixed(0)}x`);
    else if (ratio > 10) add(w.followRatioHigh, `追蹤/粉絲比 ${ratio.toFixed(0)}x`);
  }

  // 6. 預設大頭貼
  if (profile.hasDefaultAvatar === true) add(w.defaultAvatar, "預設大頭貼");

  // 7. 隨機用戶名
  if (looksRandomUsername(profile.username)) add(w.randomUsername, "用戶名疑似亂碼");

  // 8. 空白簡介
  if (typeof profile.bio === "string" && profile.bio.trim() === "") add(w.emptyBio, "簡介空白");

  // 9. 簡體字
  if (hasSimplifiedChinese(profile.bio) || hasSimplifiedChinese(profile.displayName)) {
    add(w.simplifiedChinese, "含簡體字");
  }

  // 10. 曾改用戶名
  if (profile.usernameChanged === true) add(w.usernameChanged, "曾更改用戶名");

  // 11. Meta 驗證 → 減分(可能把分數壓成負,下面 clamp 回 0)
  if (profile.isVerified === true) {
    score += w.verifiedBonus;
    reasons.push({ label: "已通過 Meta 驗證", points: w.verifiedBonus });
  }
  if (score < 0) score = 0;

  // ---- 分級 ----
  let level;
  if (forceRed || score >= cfg.thresholds.red) level = "red";
  else if (score >= cfg.thresholds.yellow) level = "yellow";
  else level = "green";

  return { score, level, forceRed, locationClass: loc, reasons };
}

function toDate(v) {
  if (!v) return null;
  if (v instanceof Date) return isNaN(v) ? null : v;
  const d = new Date(v);
  return isNaN(d) ? null : d;
}
function daysSince(date) {
  const now = Date.now();
  const diff = now - date.getTime();
  if (diff < 0) return null;
  return diff / (1000 * 60 * 60 * 24);
}

// 匯出到 content script 用的全域命名空間
window.TC_SCORING = {
  CONFIG: TC_CONFIG,
  scoreProfile,
  matchLocation,
  looksRandomUsername,
  hasSimplifiedChinese
};
