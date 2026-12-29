/* =============================================================
   rising-poster.js — 毎日、急上昇プレイヤーの画像を Discord に投稿する

   index.js から startRisingPoster(client) で起動します。
   毎日 23:50（日本時間）に、その日 23:45 の LP 集計の結果から
     ① スタート地点（基準日）からの伸び ランキング
     ② その日 1日の伸び ランキング
   を画像にして「連絡事項」チャンネルへ投稿します（1通ずつ・画像つき）。

   ・文面は管理コンソール →「メッセージ」の
       「急上昇（スタートからの伸び）」「急上昇（1日の伸び）」で編集できます
       （lboard_index/messages の risingTotal / risingDaily）
   ・投稿のオン/オフ・人数・「今すぐ投稿」は管理コンソール →「メッセージ」の
     「📈 急上昇の画像投稿」で（lboard_index/rising）
   ・同じ日を2回投稿しないよう、投稿した日を lboard_index/rising.lastDay に記録します

   環境変数（Railway の Variables）
     DISCORD_SCHEDULE_CHANNEL_ID  投稿先（Cloudflare の Worker と同じ「連絡事項」のID）★必須
                                  ※「今すぐ投稿」は実験チャンネル（管理画面「メッセージ」で設定）へ
     SITE_URL                     サイトのURL（例 https://xxx.github.io/chc-lboard/）。
                                  ランクの紋章を「rank/…png」のようにサイト内のパスで設定している
                                  ときに使います（無ければ Bot に同梱の紋章を使います）
     RISING_AT                    投稿する時刻（既定 23:50。23:45 の集計より後にすること）
     FIREBASE_PROJECT_ID / FIREBASE_API_KEY   VC記録と共通
   ============================================================= */
"use strict";

const path = require("path");
const fs = require("fs");

let Canvas = null;
try { Canvas = require("@napi-rs/canvas"); } catch (e) { }

const JST = 9 * 60 * 60 * 1000;
const AT = /^\d{1,2}:\d{2}$/.test(process.env.RISING_AT || "") ? process.env.RISING_AT : "23:50";
const RANK_DIR = path.join(__dirname, "rank");
const TIERS = ["IRON", "BRONZE", "SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND", "MASTER", "GRANDMASTER", "CHALLENGER"];
const DIVS = ["IV", "III", "II", "I"];
const APEX = new Set(["MASTER", "GRANDMASTER", "CHALLENGER"]);

/* ---------------- 日付 ---------------- */
const jstNow = () => new Date(Date.now() + JST);
const dayKey = ms => new Date(ms + JST).toISOString().slice(0, 10);
const shiftDay = (k, n) => new Date(Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10)) + n * 86400000).toISOString().slice(0, 10);
const md = k => Number(k.slice(5, 7)) + "/" + Number(k.slice(8, 10));
const wd = k => "日月火水木金土"[new Date(Date.UTC(+k.slice(0, 4), +k.slice(5, 7) - 1, +k.slice(8, 10))).getUTCDay()];

/* ---------------- ランク（core.js の rankOfAbs と同じ） ---------------- */
function rankOfAbs(abs) {
  abs = Math.round(abs);
  if (abs >= 2800) return { tier: "MASTER", division: "", lp: abs - 2800 };
  const ti = Math.max(0, Math.floor(abs / 400)), di = Math.floor((abs % 400) / 100);
  return { tier: TIERS[Math.min(ti, 6)], division: DIVS[di] || "IV", lp: abs % 100 };
}
const rankLabel = r => r ? (r.tier + (r.division && !APEX.has(r.tier) ? " " + r.division : "") + " " + (r.lp | 0) + "LP") : "";

/* ---------------- Firestore（REST） ---------------- */
const fsReady = () => !!(process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_API_KEY);
const fsBase = () => "https://firestore.googleapis.com/v1/projects/" + process.env.FIREBASE_PROJECT_ID + "/databases/(default)/documents";
function enc(x) {
  if (x === null || x === undefined) return { nullValue: null };
  if (typeof x === "boolean") return { booleanValue: x };
  if (typeof x === "number") return Number.isInteger(x) ? { integerValue: String(x) } : { doubleValue: x };
  if (Array.isArray(x)) return { arrayValue: { values: x.map(enc) } };
  if (typeof x === "object") { const f = {}; Object.entries(x).forEach(([k, v]) => { f[k] = enc(v); }); return { mapValue: { fields: f } }; }
  return { stringValue: String(x) };
}
function dec(v) {
  if (!v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("timestampValue" in v) return Date.parse(v.timestampValue);
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(dec);
  if ("mapValue" in v) { const o = {}; Object.entries(v.mapValue.fields || {}).forEach(([k, x]) => { o[k] = dec(x); }); return o; }
  return null;
}
async function fsGet(doc) {
  const r = await fetch(fsBase() + "/" + doc + "?key=" + process.env.FIREBASE_API_KEY);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("Firestore読み込み失敗 " + r.status);
  const j = await r.json();
  return dec({ mapValue: { fields: j.fields || {} } });
}
async function fsPatch(doc, obj) {
  const fields = {}; Object.entries(obj).forEach(([k, v]) => { fields[k] = enc(v); });
  const q = Object.keys(obj).map(p => "updateMask.fieldPaths=" + encodeURIComponent(p)).join("&");
  const r = await fetch(fsBase() + "/" + doc + "?key=" + process.env.FIREBASE_API_KEY + "&" + q, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fields })
  });
  if (!r.ok) throw new Error("Firestore書き込み失敗 " + r.status + " " + (await r.text()).slice(0, 200));
}

/* ---------------- 投稿先 ----------------
   本番：連絡事項（DISCORD_SCHEDULE_CHANNEL_ID）
   実験：管理画面「メッセージ」→「🧪 実験チャンネル」で決めたチャンネル（lboard_index/botcfg.testChannelId）
     ・「今すぐ投稿」（テスト）はいつも実験チャンネルへ
     ・「本番の自動投稿も実験チャンネルへ」（testAll）をオンにすると、毎日の自動投稿も実験チャンネルへ */
const TEST_CHANNEL_DEFAULT = "1540746100204638208";
async function channelFor(client, isTest) {
  let cfg = null;
  try { cfg = await fsGet("lboard_index/botcfg"); } catch (e) { }
  cfg = cfg || {};
  const test = /^\d{15,25}$/.test(String(cfg.testChannelId || "")) ? String(cfg.testChannelId) : TEST_CHANNEL_DEFAULT;
  // ★ 本番は「開催中の合宿の回」の通知チャンネル（メインメニューの回の設定）。空なら連絡事項
  const main = await activeChannel();
  const id = (isTest || cfg.testAll) ? test : main;
  if (!id) throw new Error("DISCORD_SCHEDULE_CHANNEL_ID が未設定です（Railway の Variables に、連絡事項チャンネルのIDを入れてください）");
  try { return await client.channels.fetch(id); }
  catch (e) { throw new Error("チャンネル " + id + " を開けませんでした（IDと、Botがそのチャンネルを見られるか確認してください）"); }
}

/* ---------------- 合宿の回（Set18／Set19）ごとの投稿先 ----------------
   ランクアップ・急上昇の通知を、回ごとに別のチャンネルへ出すための仕組み。
   設定は サイトのメインメニュー →「⚙️ 合宿の回の設定」→ 各回の「通知チャンネルID」（lboard_index/sets の channelId）
     ・空の回 → 連絡事項（DISCORD_SCHEDULE_CHANNEL_ID）。Set18 は連絡事項に固定
     ・新しい回（Set19〜）は、新しく作ったチャンネルのIDを入れる
     ・予定・スナップショット・スタンプ・卒業など「開催中の回だけ」の投稿は、開催中の回のチャンネルへ（channelFor）
     ・その回のロール（roleIds）を持っている人だけを出す（ロールが空の回は全員）
     ・同じチャンネルになる回はまとめて1回だけ投稿する
   回の設定がまだ無いときは、今までどおり 全員を連絡事項へ。 */
async function activeChannel() {
  try {
    const sd = await fsGet("lboard_index/sets");
    const sets = (sd && Array.isArray(sd.sets)) ? sd.sets : [];
    const cur = sets.find(s => s && String(s.id) === String(sd.active)) || null;
    const own = String((cur && cur.channelId) || "").trim();
    if (/^\d{15,25}$/.test(own)) return own;
  } catch (e) { }
  return process.env.DISCORD_SCHEDULE_CHANNEL_ID || "";
}
async function setGroups(lp) {
  let sd = null; try { sd = await fsGet("lboard_index/sets"); } catch (e) { }
  const main = process.env.DISCORD_SCHEDULE_CHANNEL_ID || "";
  const sets = (sd && Array.isArray(sd.sets) ? sd.sets : []).filter(s => s && s.id != null && s.enabled !== false);
  if (!sets.length) return [{ ch: main, label: "", has: () => true }];
  const by = {};
  sets.forEach(s => {
    const own = String(s.channelId || "").trim();
    const ch = /^\d{15,25}$/.test(own) ? own : main;   // 空の回（Set18 は固定で空）は連絡事項
    if (ch) (by[ch] = by[ch] || []).push(s);
  });
  const mem = (lp && lp.members) || {};
  const rolesOf = id => (((mem[id] || {}).roles) || []).map(r => String((r && r.id) || r));
  return Object.entries(by).map(([ch, ss]) => ({
    ch, label: ss.map(s => s.name || ("Set" + s.id)).join("・"),
    has: id => ss.some(s => {
      const want = (s.roleIds || []).map(String);
      if (!want.length) return true;
      return rolesOf(id).some(r => want.indexOf(r) >= 0);
    })
  }));
}
// 回ごとのチャンネルを開く。テスト（isTest）や「本番も実験チャンネルへ」のときは実験チャンネル
async function channelOf(client, chId, isTest) {
  let cfg = null;
  try { cfg = await fsGet("lboard_index/botcfg"); } catch (e) { }
  cfg = cfg || {};
  const test = /^\d{15,25}$/.test(String(cfg.testChannelId || "")) ? String(cfg.testChannelId) : TEST_CHANNEL_DEFAULT;
  const id = (isTest || cfg.testAll) ? test : chId;
  if (!id) throw new Error("DISCORD_SCHEDULE_CHANNEL_ID が未設定です（Railway の Variables に、連絡事項チャンネルのIDを入れてください）");
  try { return { ch: await client.channels.fetch(id), test: id === test && id !== chId }; }
  catch (e) { throw new Error("チャンネル " + id + " を開けませんでした（IDと、Botがそのチャンネルを見られるか確認してください）"); }
}

/* ---------------- 文面（core.js の既定と同じ） ---------------- */
const DEFAULT_MSG = {
  risingTotal: { head: "📈 **急上昇プレイヤー**　スタート（{base}）から {md} までの伸び", line: "{medal} **{name}**　**+{gain}LP**　{rankLabel}", foot: "この調子で、みんなでランクを上げていこう！" },
  risingDaily: { head: "🔥 **{md}（{wd}）の1日の伸び**", line: "{medal} **{name}**　**+{gain}LP**　{rankLabel}", foot: "" }
};
const fill = (tpl, v) => String(tpl == null ? "" : tpl).replace(/\{(\w+)\}/g, (m, k) => (v && v[k] != null) ? String(v[k]) : "");
function buildMessage(tpl, head, rows) {
  const h = fill(tpl.head, head).trim(), f = fill(tpl.foot, head).trim();
  const body = rows.map(r => fill(tpl.line, r)).join("\n");
  return ((h ? h + "\n" : "") + body + (f ? "\n\n" + f : "")).trim();
}
const MEDAL_TXT = ["🥇", "🥈", "🥉", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣", "9️⃣", "🔟"];

/* ---------------- ランキングを作る ----------------
   day … 集計した日（前日）。その日までの記録だけを使う。
   total：最新（day 以前で最後の記録）− 基準日（基準日以前で最後の記録。無ければ最初の記録）
   daily：day の記録 − その前の記録（day に記録がある人だけ） */
function ranking(lp, day, kind) {
  const base = lp.baseline || lp.collectFrom || "";
  const out = [];
  Object.entries(lp.members || {}).forEach(([id, m]) => {
    const h = (lp.hist || {})[id] || {};
    const keys = Object.keys(h).filter(k => k <= day).sort();
    if (keys.length < 2) return;
    const last = keys[keys.length - 1];
    let gain = null;
    if (kind === "total") {
      const le = base ? keys.filter(k => k <= base) : [];
      const bk = le.length ? le[le.length - 1] : keys[0];
      if (bk !== last) gain = h[last] - h[bk];
    } else if (last === day) {
      gain = h[day] - h[keys[keys.length - 2]];
    }
    if (gain == null || gain <= 0) return;
    const rank = m.tier ? { tier: m.tier, division: m.division || "", lp: m.lp | 0 } : rankOfAbs(h[last]);
    out.push({ id, name: m.name || "—", avatar: m.avatar || "", gain, rank });
  });
  out.sort((a, b) => b.gain - a.gain || a.name.localeCompare(b.name, "ja"));
  return { list: out, base };
}

/* ---------------- ダミーデータ（記録が無くても実験できるように） ----------------
   メンバー名簿（LPの名簿）にいる人をランダムに選んで、数字だけ作る。
   名簿に人がいなければ、架空の名前で埋める。 */
const DUMMY_NAMES = ["テスト太郎", "サンプル花子", "ダミー先生", "ためし次郎", "みほん三郎", "けんしょう子", "プレビュー四郎", "おためし五郎"];
const DUMMY_TIERS = ["SILVER", "GOLD", "PLATINUM", "EMERALD", "DIAMOND", "MASTER", "GRANDMASTER"];
function dummyPlayers(lp, n, seed) {
  let x = 0; for (const ch of String(seed || Date.now())) x = (x * 31 + ch.charCodeAt(0)) >>> 0;
  const R = () => ((x = (x * 1664525 + 1013904223) >>> 0) / 4294967296);
  const mem = Object.entries((lp && lp.members) || {}).filter(([, m]) => m && m.name);
  for (let i = mem.length - 1; i > 0; i--) { const j = (R() * (i + 1)) | 0; [mem[i], mem[j]] = [mem[j], mem[i]]; }
  const out = [];
  for (let i = 0; i < n; i++) {
    const [id, m] = mem[i] || ["dummy" + i, { name: DUMMY_NAMES[i % DUMMY_NAMES.length] }];
    const tier = m.tier || DUMMY_TIERS[(R() * DUMMY_TIERS.length) | 0];
    const apex = ["MASTER", "GRANDMASTER", "CHALLENGER"].indexOf(tier) >= 0;
    out.push({ id, name: m.name, avatar: m.avatar || "", tier,
      rank: { tier, division: apex ? "" : (m.division || DIVS[(R() * 4) | 0]), lp: m.tier ? (m.lp | 0) : (R() * (apex ? 400 : 100)) | 0 } });
  }
  return out;
}
const DUMMY_NOTE = "🧪 **テスト投稿（ダミーデータ）**　※本当の記録ではありません\n";

/* ---------------- 画像 ---------------- */
let fontsReady = false;
function setupFonts() {
  if (fontsReady || !Canvas) return;
  const reg = (pkg, file, alias) => {
    try { Canvas.GlobalFonts.registerFromPath(require.resolve(pkg + "/" + file), alias); } catch (e) { console.warn("[rising] フォントを読めませんでした " + file, e.message); }
  };
  reg("@expo-google-fonts/noto-sans-jp", "700Bold/NotoSansJP_700Bold.ttf", "JP");
  reg("@expo-google-fonts/noto-sans-jp", "900Black/NotoSansJP_900Black.ttf", "JPB");
  reg("@expo-google-fonts/space-grotesk", "700Bold/SpaceGrotesk_700Bold.ttf", "SG");
  fontsReady = true;
}
// 絵文字など、フォントに無い文字は描けないので外す
const clean = s => String(s || "").replace(/[\p{Extended_Pictographic}‍️⃣]/gu, "").trim() || "—";

async function loadImg(src, siteUrl) {
  if (!src) return null;
  try {
    if (/^data:image\//.test(src)) return await Canvas.loadImage(Buffer.from(src.split(",")[1], "base64"));
    let url = src;
    if (!/^https?:\/\//.test(src)) {
      // サイト内の相対パス（rank/xxx.png）：同梱の紋章 → サイトのURL の順で探す
      const local = path.join(__dirname, src.replace(/^\.?\//, ""));
      if (/^(rank|assets)\//.test(src) && fs.existsSync(local)) return await Canvas.loadImage(local);
      if (!siteUrl) return null;
      url = siteUrl.replace(/\/?$/, "/") + src.replace(/^\.?\//, "");
    }
    for (let i = 0; i < 2; i++) {            // 通信が一瞬失敗しても、もう1回だけ試す
      try {
        const r = await fetch(url, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) return null;              // 404 など（古いアイコンのURL）は次の候補へ
        return await Canvas.loadImage(Buffer.from(await r.arrayBuffer()));
      } catch (e) { if (i) return null; }
    }
    return null;
  } catch (e) { return null; }
}
/* Discord から、いまのアイコンのURLを取り直す（サーバー用アイコン → 本人のアイコン の順）。
   記録に残っているURLは、本人がアイコンを変えると読めなくなるため。 */
async function liveAvatars(client, ids) {
  const out = {};
  const guilds = [...client.guilds.cache.values()];
  for (const id of ids) {
    const uid = String(id).replace(/^u_/, "");
    if (!/^\d+$/.test(uid)) continue;
    for (const g of guilds) {
      try {
        const m = await g.members.fetch(uid);
        if (m) { out[id] = m.displayAvatarURL({ extension: "png", forceStatic: true, size: 256 }); break; }
      } catch (e) { }
    }
    if (!out[id]) {
      try { const u = await client.users.fetch(uid); out[id] = u.displayAvatarURL({ extension: "png", forceStatic: true, size: 256 }); } catch (e) { }
    }
  }
  return out;
}
async function rankImg(tier, icons, siteUrl, cache) {
  if (cache[tier] !== undefined) return cache[tier];
  const set = ((icons || {}).tiers || {})[tier] || {};
  let im = set.img ? await loadImg(set.img, siteUrl) : null;
  if (!im) {
    const f = path.join(RANK_DIR, "TFT_Regalia_" + tier.charAt(0) + tier.slice(1).toLowerCase() + ".png");
    if (fs.existsSync(f)) try { im = await Canvas.loadImage(f); } catch (e) { }
  }
  cache[tier] = im;
  return im;
}

function rr(g, x, y, w, h, r) {
  g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}
function fitText(g, t, maxW) {
  if (g.measureText(t).width <= maxW) return t;
  while (t.length > 1 && g.measureText(t + "…").width > maxW) t = t.slice(0, -1);
  return t + "…";
}
function star(g, cx, cy, r, color) {
  g.beginPath();
  for (let i = 0; i < 8; i++) {
    const a = i * Math.PI / 4 - Math.PI / 2, rad = i % 2 ? r * 0.32 : r;
    g.lineTo(cx + Math.cos(a) * rad, cy + Math.sin(a) * rad);
  }
  g.closePath(); g.fillStyle = color; g.fill();
}
function medal(g, i, cx, cy) {
  if (i >= 3) {   // 4位以下はキラキラ
    star(g, cx + 4, cy + 2, 26, "#F4C542"); star(g, cx - 16, cy - 16, 11, "#F7D774"); star(g, cx - 14, cy + 20, 8, "#F7D774");
    return;
  }
  const C = [["#F7D774", "#E0A93A", "#8A5A00"], ["#E6E9EE", "#AEB4BD", "#5B6470"], ["#E9A36B", "#B86A2E", "#6B3610"]][i];
  // リボン
  g.fillStyle = "#3C5BD6"; g.beginPath(); g.moveTo(cx - 16, cy - 40); g.lineTo(cx - 4, cy - 40); g.lineTo(cx + 4, cy - 14); g.lineTo(cx - 8, cy - 14); g.closePath(); g.fill();
  g.fillStyle = "#E14B4B"; g.beginPath(); g.moveTo(cx + 16, cy - 40); g.lineTo(cx + 4, cy - 40); g.lineTo(cx - 4, cy - 14); g.lineTo(cx + 8, cy - 14); g.closePath(); g.fill();
  const gr = g.createLinearGradient(cx - 22, cy - 22, cx + 22, cy + 22);
  gr.addColorStop(0, C[0]); gr.addColorStop(1, C[1]);
  g.beginPath(); g.arc(cx, cy + 6, 23, 0, Math.PI * 2); g.fillStyle = gr; g.fill();
  g.lineWidth = 2; g.strokeStyle = "rgba(255,255,255,.7)"; g.stroke();
  g.fillStyle = C[2]; g.font = "700 26px SG"; g.textAlign = "center"; g.textBaseline = "middle";
  g.fillText(String(i + 1), cx, cy + 7);
}
async function drawAvatar(g, url, name, cx, cy, r) {
  let im = null;
  for (const u of (Array.isArray(url) ? url : [url])) { if (u && (im = await loadImg(u))) break; }
  g.save();
  g.beginPath(); g.arc(cx, cy, r + 4, 0, Math.PI * 2); g.fillStyle = "#C9DCEB"; g.fill();
  g.beginPath(); g.arc(cx, cy, r, 0, Math.PI * 2); g.closePath(); g.clip();
  if (im) g.drawImage(im, cx - r, cy - r, r * 2, r * 2);
  else {
    const gr = g.createLinearGradient(cx - r, cy - r, cx + r, cy + r); gr.addColorStop(0, "#5AB8FF"); gr.addColorStop(1, "#3F7FF0");
    g.fillStyle = gr; g.fillRect(cx - r, cy - r, r * 2, r * 2);
    g.fillStyle = "#fff"; g.font = "900 " + Math.round(r * 0.9) + "px JPB"; g.textAlign = "center"; g.textBaseline = "middle";
    g.fillText(clean(name).slice(0, 1), cx, cy + 2);
  }
  g.restore();
}

/* 画像を作る：title / sub / list（{name, avatar, gain, rank}） */
async function renderCard({ title, sub, list, icons, siteUrl, medals }) {
  setupFonts();
  const W = 1080, PAD = 54, ROW = 160, GAP = 22, TOP = 210;
  /* ★ 横幅はいつも 1080。縦は人数に合わせてのびちぢみする（行の大きさは常に同じ） */
  const n = Math.max(1, list.length);
  const H = TOP + n * ROW + (n - 1) * GAP + PAD + 10;
  const k = 1, startY = TOP;
  const cv = Canvas.createCanvas(W, H), g = cv.getContext("2d");
  // 背景（サイトの水色）＋クリーム色のカード
  g.fillStyle = "#DCEAF6"; g.fillRect(0, 0, W, H);
  const bg = g.createLinearGradient(0, 0, W * 0.4, H);
  bg.addColorStop(0, "#FBF3E4"); bg.addColorStop(0.55, "#FFFFFF"); bg.addColorStop(1, "#FFFFFF");
  rr(g, 18, 18, W - 36, H - 36, 46); g.fillStyle = bg; g.fill();
  g.lineWidth = 4; g.strokeStyle = "#E3CF9E"; g.stroke();

  // 見出し（🎉の代わりに、紙ふぶきの飾り）
  const conf = [["#F4C542", 70, 92, 9], ["#E14B4B", 98, 70, 7], ["#3C5BD6", 112, 104, 6], ["#2FC48D", 84, 118, 6]];
  conf.forEach(([c, x, y, r]) => { g.beginPath(); g.arc(x + 14, y + 6, r, 0, Math.PI * 2); g.fillStyle = c; g.fill(); });
  star(g, 104, 92, 18, "#F4C542");
  g.fillStyle = "#1F2F45"; g.textAlign = "left"; g.textBaseline = "alphabetic";
  g.font = "900 52px JPB"; g.fillText(title, 150, 118);
  g.fillStyle = "#6F7F8F"; g.font = "700 28px JP"; g.fillText(sub, 82, 172);

  const cache = {};
  for (let i = 0; i < list.length; i++) {
    g.save();
    // 行の中身は k 倍に縮めるが、横幅はいつも画像いっぱい（w を 1/k にして、縮めたあと同じ幅になるように）
    g.translate(PAD + 20, startY + i * (ROW + GAP) * k);
    g.scale(k, k);
    const x = list[i], y = 0, cx0 = 0, w = (W - (PAD + 20) * 2) / k;
    rr(g, cx0, y, w, ROW, 40); g.fillStyle = "#FFFFFF"; g.fill();
    g.lineWidth = 3; g.strokeStyle = i < 3 ? "#E6D2A0" : "#EADFC4"; g.stroke();
    medal(g, medals === false ? 9 : i, cx0 + 82, y + ROW / 2);   // medals:false … 全員キラキラ（順位なし）
    await drawAvatar(g, [x.live, x.avatar], x.name, cx0 + 205, y + ROW / 2, 47);   // Discordの今のアイコン → 記録のアイコン
    // 名前
    const nx = cx0 + 290;
    g.textAlign = "left"; g.textBaseline = "alphabetic"; g.fillStyle = "#1F2F45";
    g.font = "900 40px JPB";
    g.fillText(fitText(g, clean(x.name), w - 290 - 260), nx, y + 70);
    // 2行目：ランク（紋章＋文字）。note があればランクの右に小さく添える
    let tx = nx;
    if (x.fromTier) {          // ランクアップ：前のティアの紋章 → 新しいティア
      const fim = await rankImg(x.fromTier, icons, siteUrl, cache);
      if (fim) { const ih = 36, iw = Math.min(ih * 1.6, fim.width * ih / fim.height); g.save(); g.globalAlpha = 0.55; g.drawImage(fim, tx, y + 92, iw, ih); g.restore(); tx += iw + 8; }
      g.fillStyle = "#E0662F"; g.font = "700 30px SG"; g.textAlign = "left"; g.fillText("→", tx, y + 121); tx += g.measureText("→").width + 10;
    }
    if (x.rank && x.rank.tier) {
      const nx = tx;
      const im = await rankImg(x.rank.tier, icons, siteUrl, cache);
      if (im) { const ih = 44, iw = Math.min(ih * 1.6, im.width * ih / im.height); g.drawImage(im, nx, y + 88, iw, ih); tx = nx + iw + 12; }
      g.fillStyle = "#7A8794"; g.font = "700 28px SG";
      g.fillText(rankLabel(x.rank), tx, y + 122);
      tx += g.measureText(rankLabel(x.rank)).width + 16;
    }
    // 右：数字（既定は「+◯LP」）
    const val = x.value || ("+" + x.gain + "LP");
    g.font = "700 50px SG"; const valW = g.measureText(val).width;
    if (x.note) { g.textAlign = "left"; g.fillStyle = "#A08A5C"; g.font = "700 24px JP"; g.fillText(fitText(g, x.note, Math.max(60, cx0 + w - 42 - valW - 24 - tx)), tx, y + 121); }
    g.textAlign = "right"; g.fillStyle = x.valueColor || "#5E9E3A"; g.font = "700 50px SG";
    g.fillText(val, cx0 + w - 42, y + ROW / 2 + 18);
    g.restore();
  }
  return cv.encode("png");
}

/* ---------------- 投稿 ---------------- */
async function postDay(client, day, opts) {
  opts = opts || {};
  if (!Canvas) throw new Error("@napi-rs/canvas が入っていません（package.json を更新して再デプロイしてください）");
  const [lp, msgs, icons, cfg] = await Promise.all([fsGet("lboard_index/lp"), fsGet("lboard_index/messages"), fsGet("lboard_index/rankicons"), fsGet("lboard_index/rising")]);
  if (!lp) throw new Error("LPの記録がありません");
  const c = Object.assign({ total: true, daily: true, top: 6 }, cfg || {});
  const top = Math.max(1, Math.min(10, c.top | 0 || 6));
  const tierEmoji = t => ((((icons || {}).tiers || {})[t] || {}).emoji || "");
  const sent = [];
  // 自動投稿のスイッチ（管理画面「メッセージ」→「🔔 自動投稿のオン・オフ」）。今すぐ投稿（force）は関係なく出す
  const ap = opts.force ? null : ((await fsGet("lboard_index/autopost")) || {});
  const apOn = k => !ap || (typeof ap[k] === "boolean" ? ap[k] : k === "daily");   // 保存が無ければ「今日の急上昇」だけ
  // ★ 合宿の回ごとに、その回の人だけのランキングを、その回のチャンネルへ（ダミーは1回だけ）
  const groups = opts.dummy ? [{ ch: process.env.DISCORD_SCHEDULE_CHANNEL_ID || "", label: "", has: () => true }] : await setGroups(lp);
  const many = groups.length > 1;
  for (const gr of groups) {
    const tag = many ? "[" + gr.label + "] " : "";
    let ch = null, isTestCh = false;
    for (const kind of ["total", "daily"]) {
      if (!c[kind]) continue;
      if (!apOn(kind)) { sent.push(tag + kind + ":自動投稿オフ"); continue; }
      const key = kind === "total" ? "risingTotal" : "risingDaily";
      const tpl = Object.assign({}, DEFAULT_MSG[key], (msgs || {})[key] || {});
      if (!opts.force && tpl.pause && day <= tpl.pause) { sent.push(tag + kind + ":一時停止中"); continue; }
      const { list, base } = opts.dummy
        ? { list: dummyPlayers(lp, top, day + kind).map((x, i) => Object.assign(x, { gain: (kind === "total" ? 220 : 110) - i * (kind === "total" ? 23 : 14) })), base: lp.baseline || lp.collectFrom || shiftDay(day, -2) }
        : (r => ({ list: r.list.filter(x => gr.has(x.id)), base: r.base }))(ranking(lp, day, kind));
      if (!list.length) { sent.push(tag + kind + ":伸びた人なし"); continue; }
      if (!ch) { const o = await channelOf(client, gr.ch, !!opts.force); ch = o.ch; isTestCh = o.test; }   // 今すぐ投稿（テスト）は実験チャンネルへ
      const L = list.slice(0, top);
      const live = await liveAvatars(client, L.map(x => x.id));
      L.forEach(x => { x.live = live[x.id] || ""; });
      const png = await renderCard({
        title: kind === "total" ? "急上昇プレイヤー" : "今日の急上昇",
        sub: kind === "total" ? "スタート（" + (base ? md(base) : "最初の記録") + "）から " + md(day) + " までの伸び" : md(day) + "（" + wd(day) + "）1日の伸び",
        list: L, icons, siteUrl: process.env.SITE_URL || ""
      });
      const head = { md: md(day), wd: wd(day), date: day, base: base ? md(base) : "", n: L.length, set: gr.label };
      const rows = L.slice(0, 3).map((x, i) => ({ medal: MEDAL_TXT[i], rank: i + 1, name: x.name, gain: x.gain,
        rankLabel: (tierEmoji(x.rank.tier) ? tierEmoji(x.rank.tier) + " " : "") + rankLabel(x.rank) }));
      // 実験チャンネルにまとめて出るときは、どの回のぶんか分かるように頭に付ける
      const where = isTestCh && many ? "🗂 **" + gr.label + "** のぶん\n" : "";
      await ch.send({ content: (opts.dummy ? DUMMY_NOTE : "") + where + buildMessage(tpl, head, rows), files: [{ attachment: png, name: "rising-" + kind + "-" + day + ".png" }] });
      sent.push(tag + kind + ":" + L.length + "人");
    }
  }
  return sent;
}

/* ---------------- プロだけ（管理者の「プロの試合を今すぐ取り込む」） ---------------- */
async function collectProsNow(only) {
  const ids = new Set();
  lobbyIds.clear();
  const pro = await collectPros(ids, only);
  lobbyIds.forEach(x => ids.add(x));
  let dictN = 0, dictErr = "";
  try { dictN = await updateDict(ids); } catch (e) { dictErr = e.message; }
  const res = "プロの今すぐ取り込み：" + pro.ok + "人・新しい試合 " + pro.added + "件" + (pro.ng ? "・失敗 " + pro.ng + "人" : "") +
    (dictN ? "・日本語名 +" + dictN : "") + (dictErr ? "・日本語名の更新に失敗（" + dictErr + "）" : "");
  console.log("[review] " + res);
  return res;
}

/* ---------------- 起動 ---------------- */
function startRisingPoster(client) {
  if (!Canvas) console.warn("[rising] @napi-rs/canvas が無いので、急上昇の画像投稿は動きません");
  let busy = false, started = false;
  const tick = async () => {
    if (busy || !started || !fsReady()) return;
    busy = true;
    try {
      const cfg = (await fsGet("lboard_index/rising")) || {};
      const now = jstNow(), hm = now.toISOString().slice(11, 16), today = now.toISOString().slice(0, 10);
      const yday = shiftDay(today, -1);
      /* 投稿する日：23:50 を過ぎたら「きょう」。0:00〜12:00 は、きのうの分を出せていなければその取りこぼし。 */
      const day = hm >= AT ? today : yday;
      // 管理画面の「今すぐ投稿」（テスト用。一時停止は無視、同じ日でも投稿する）
      if (cfg.requestAt && cfg.requestAt > (cfg.handledAt || 0)) {
        const d = /^\d{4}-\d{2}-\d{2}$/.test(cfg.requestDay || "") ? cfg.requestDay : day;
        let res, err = "";
        try { res = await postDay(client, d, { force: true, dummy: !!cfg.requestDummy }); } catch (e) { err = e.message; }
        const patch = { handledAt: Date.now(), lastResult: err ? "失敗：" + err : (cfg.requestDummy ? "ダミーで投稿（実験チャンネル） " : "今すぐ投稿（実験チャンネル） ") + d + " → " + res.join(" / ") };
        // 今すぐ投稿は実験チャンネルへ出るので、毎日の本番投稿はそのまま行う
        await fsPatch("lboard_index/rising", patch);
        console.log("[rising] 今すぐ投稿: " + (err || res.join(" / ")));
      }
      // 毎日の投稿（23:50〜翌12:00 の間に1回。その日の集計が終わっていなければ、翌 2:00 まで待つ）
      if (cfg.enabled === false || (hm < AT && hm >= "12:00") || cfg.lastDay === day) return;
      if (day === yday && cfg.lastDay && cfg.lastDay > yday) return;
      const lp = await fsGet("lboard_index/lp");
      if (lp && lp.lastCollect && lp.lastCollect < day && (day === today || hm < "02:00")) return;
      let res, err = "";
      try { res = await postDay(client, day); } catch (e) { err = e.message; }
      await fsPatch("lboard_index/rising", { lastDay: day, lastAt: Date.now(), lastResult: err ? "失敗：" + err : day + " → " + res.join(" / ") });
      console.log("[rising] " + day + " の投稿: " + (err || res.join(" / ")));
    } catch (e) { console.error("[rising]", e.message); }
    finally { busy = false; }
  };
  const onReady = () => { if (started) return; started = true; setTimeout(tick, 5000); };
  client.once("clientReady", onReady);
  client.once("ready", onReady);
  const t = setInterval(tick, 60 * 1000);
  t.unref && t.unref();
}


/* =============================================================
   TFT振り返り（review.html）の試合を、毎晩みんなのぶん取り込む

   index.js から startReviewCollector(client) で起動します（このファイルの下のほう）。
   ・一定時間ごと（既定 60分・REVIEW_EVERY_MIN で変更可）に、LPランキングの名簿（lboard_index/lp の members）で
     puuid が分かっている全員の、新しい試合を Riot から取り込みます
   ・Riot には Cloudflare の Worker（/matches・/match）を通して聞きます（APIキーは Worker にあるので Bot には不要）
   ・Riot の回数制限（2分で100回）にかからないよう、1回ごとに少し待ちます。混んでいたら待ってやり直します
   ・取り込んだあと、日本語名とアイコン（lboard_index/review_dict）に足りないものがあれば
     CommunityDragon の日本語データから足します
   ・review.html の管理者ボタン「全員ぶん今すぐ取り込む」（lboard_index/review_cfg.requestAt）でもすぐ動きます
   ・「プロの試合を今すぐ取り込む」（review_cfg.requestProAt・requestProKeys）はプロだけをすぐ取り込みます

   保存の形・集計は、サイトの core.js の ReviewCore と同じ（形を変えるときは両方そろえる）。

   環境変数（Railway の Variables・どれも任意）
     WORKER_URL    Worker のURL（既定 https://tft-riot-proxy.moto-moto-tennis.workers.dev）
     RIOT_REGION   既定 asia
     REVIEW_EVERY_MIN  何分ごとに取り込むか（既定 60。15〜720）
                   ※ 23:40〜23:59 は LP の一斉集計（Worker・23:45）と Riot APIキーを取り合うので取り込まない
     REVIEW_FIRST  はじめての人は直近何試合まで取り込むか（既定 40）
   ============================================================= */
const ReviewBot = (() => {
  const R = (function () {

  const MAX_KEEP = 400;             // 1人ぶん、いちばん新しい試合からこの数だけ残す（1ドキュメント1MBまでのため）
  const CD = "https://raw.communitydragon.org/latest/";
  const QG = { rank: "ランク", normal: "ノーマル", hyper: "ハイパーロール", du: "ダブルアップ", other: "その他" };
  const KINDS = ["comp", "aug", "trait", "unit", "item"];

  const docOf = uid => "review_" + uid;
  const sumDoc = set => "review_s" + set;

  function qg(m) {
    const q = +m.q, t = m.type || "";
    if (q === 1100) return "rank";
    if (q === 1130 || t === "turbo") return "hyper";
    if (q === 1150 || q === 1160 || t === "pairs") return "du";
    if (q === 1090) return "normal";
    return "other";
  }
  const shortVer = v => { const x = String(v || "").match(/(\d+\.\d+)/); return x ? x[1] : ""; };
  // 主特性：銀以上で発動している特性のうち、段階がいちばん高いもの
  function mainTrait(p) {
    const t = (p.tr || []).filter(t => t[2] > 0 && t[4] > 1).sort((a, b) => b[2] - a[2] || b[1] - a[1] || b[3] - a[3])[0];
    return t ? t[0] : "";
  }

  /* Riot の試合データ → 保存用の小さな形
     me  … 本人の詳しいデータ（順位・レベル・ダメージ・オーグメント・特性・盤面）
     lob … ほかの7人は名前・順位・レベル・主特性だけ（容量を抑えるため） */
  function compact(raw, puuid) {
    const info = (raw && raw.info) || {}, parts = info.participants || [];
    const mine = parts.find(p => p.puuid === puuid);
    if (!mine) return null;
    const tr = p => (p.traits || []).filter(t => t.style > 0).map(t => [t.name, t.num_units, t.style, t.tier_current, t.tier_total]);
    const name = p => p.riotIdGameName ? p.riotIdGameName + "#" + (p.riotIdTagline || "") : "プレイヤー";
    return {
      id: raw.metadata && raw.metadata.match_id,
      ts: info.game_datetime || 0, len: Math.round(info.game_length || 0),
      ver: shortVer(info.game_version), set: info.tft_set_number, q: info.queue_id != null ? info.queue_id : info.queueId, type: info.tft_game_type || "",
      me: {
        n: name(mine), pl: mine.placement, lv: mine.level, lr: mine.last_round, dmg: mine.total_damage_to_players || 0,
        gold: mine.gold_left || 0, elim: mine.players_eliminated || 0, te: Math.round(mine.time_eliminated || 0),
        aug: (mine.augments || []).filter(x => typeof x === "string"),
        tr: tr(mine),
        un: (mine.units || []).map(u => [u.character_id, u.tier || 1, u.rarity || 0, (u.itemNames || []).filter(x => typeof x === "string")])
      },
      lob: parts.filter(p => p !== mine).map(p => ({ n: name(p), pl: p.placement, lv: p.level, mt: mainTrait({ tr: tr(p) }) }))
        .sort((a, b) => a.pl - b.pl)
    };
  }

  // 保存してある JSON 文字列の試合をまとめて読む（新しい順）
  function parseMatches(mMap) {
    const out = [];
    Object.entries(mMap || {}).forEach(([id, s]) => {
      try { const m = typeof s === "string" ? JSON.parse(s) : s; if (m && m.me) { m.id = m.id || id; out.push(m); } } catch (e) { }
    });
    return out.sort((a, b) => b.ts - a.ts);
  }
  // 残す試合（新しいほうから MAX_KEEP 件）
  function keepIds(list) { return list.slice().sort((a, b) => b.ts - a.ts).slice(0, MAX_KEEP).map(m => m.id); }

  // 集計のキー（構成・オーグメント・特性・ユニット・アイテム）
  function keysOf(p, k) {
    switch (k) {
      case "comp": { const t = mainTrait(p); return t ? [t] : []; }
      case "aug": return Array.from(new Set(p.aug || []));
      case "trait": return Array.from(new Set((p.tr || []).filter(t => t[2] >= 2).map(t => t[0])));
      case "unit": return Array.from(new Set((p.un || []).map(u => u[0])));
      case "item": return Array.from(new Set((p.un || []).reduce((a, u) => a.concat(u[3] || []), [])));
    }
    return [];
  }

  /* みんなの統計用の集計（1人ぶん）
     { <セット>: { <キュー>: { n, sum, t4, w, dmg, lv, comp:{id:[回数,順位の合計,TOP4,1位]}, aug:{}, trait:{}, unit:{}, item:{} } } } */
  function aggregate(list) {
    const out = {};
    list.forEach(m => {
      if (m.set == null || !m.me) return;
      const s = String(m.set), g = qg(m), p = m.me, pl = p.pl | 0;
      const S = out[s] = out[s] || {};
      const A = S[g] = S[g] || { n: 0, sum: 0, t4: 0, w: 0, dmg: 0, lv: 0, comp: {}, aug: {}, trait: {}, unit: {}, item: {} };
      A.n++; A.sum += pl; if (pl <= 4) A.t4++; if (pl === 1) A.w++; A.dmg += p.dmg || 0; A.lv += p.lv || 0;
      KINDS.forEach(k => keysOf(p, k).forEach(key => {
        const r = A[k][key] = A[k][key] || [0, 0, 0, 0];
        r[0]++; r[1] += pl; if (pl <= 4) r[2]++; if (pl === 1) r[3]++;
      }));
    });
    return out;
  }
  // 名前とアイコンが要る id（集計のキー＋ほかの人の主特性）
  function idsOf(list) {
    const s = new Set();
    list.forEach(m => {
      const p = m.me || {};
      KINDS.forEach(k => keysOf(p, k).forEach(x => s.add(x)));
      (p.tr || []).forEach(t => s.add(t[0]));
      (m.lob || []).forEach(o => { if (o.mt) s.add(o.mt); });
    });
    return s;
  }

  /* CommunityDragon の日本語データ（ja_jp.json）から、ids の名前・アイコン・コストを取り出す
     ids を省略すると全部。アイコンは "game/" より後ろのパスだけ（容量を抑えるため） */
  /* id のゆるい形：前の「TFT19_」「Set19_」「DA_」などと、後ろの数字を取り、小文字だけにする
     例 TFT19_DA_KSante19 → ksante ／ TFT16_KSante → ksante ／ TFT_Item_InfinityEdge → infinityedge
     （試合データの id と、日本語データの id の書き方がちがうことがあるため） */
  const looseId = id => String(id || "").toLowerCase().replace(/^tft\d*_?/, "").replace(/^set\d+_?/, "")
    .replace(/^(augment|item|trait|champion)_/, "").replace(/^[a-z]{1,3}_/, "").replace(/^\d+/, "").replace(/\d+$/, "").replace(/[^a-z0-9]/g, "");
  const setNo = id => { const m = String(id || "").match(/^tft(\d+)/i) || String(id || "").match(/(\d+)$/); return m ? m[1] : ""; };
  /* base … アイコンの置き場所（省略＝latest。PBE のデータを使うときは "https://raw.communitydragon.org/pbe/"）
     戻り値 { <id>: [名前, アイコン, コスト, ゆるい一致なら 1] }
     ★ id がぴったり一致しないとき（別のセットの同じ名前のチャンピオンで代わりにしたとき）は、
        セットごとに絵がちがってバラバラになるので、アイコンは付けずに名前だけにする */
  function dictFrom(j, ids, base) {
    const all = {}, loose = {};
    const icon = p => p ? (base ? base + "game/" : "") + String(p).toLowerCase().replace(/\.(tex|dds)$/, ".png") : "";
    const put = (id, name, ic, cost) => {
      if (!id || !name) return;
      const old = all[id];
      if (old && old[1] && !ic) return;
      all[id] = [String(name), icon(ic), cost || 0];
    };
    (j.items || []).forEach(it => put(it.apiName, it.name, it.icon));
    const sets = [];
    if (j.sets) Object.values(j.sets).forEach(s => sets.push(s));
    if (Array.isArray(j.setData)) j.setData.forEach(s => sets.push(s));
    sets.forEach(s => {
      (s.champions || []).forEach(c => put(c.apiName, c.name, c.squareIcon || c.tileIcon || c.icon, c.cost));
      (s.traits || []).forEach(t => put(t.apiName, t.name, t.icon));
    });
    if (!ids) return all;
    // ゆるい形での索引（同じ名前がいくつかあるときは、アイコンがあって、セットの番号が大きいもの）
    Object.keys(all).forEach(id => {
      const k = looseId(id); if (!k) return;
      const cur = loose[k];
      if (!cur || (!all[cur][1] && all[id][1]) || (!!all[cur][1] === !!all[id][1] && (+setNo(id) || 0) > (+setNo(cur) || 0))) loose[k] = id;
    });
    const d = {};
    ids.forEach(id => {
      if (all[id]) { d[id] = all[id]; return; }
      const k = looseId(id), hit = k && loose[k];
      // ★ 別のセットのものでは代わりにしない（同じチャンピオンでもセットごとに名前や絵がちがう：ガリオ→マイティーロボ など）
      if (hit && setNo(hit) && setNo(hit) === setNo(id)) d[id] = [all[hit][0], "", all[hit][2], 1];
    });
    return d;
  }
  const iconUrl = p => p ? (/^https?:/.test(p) ? p : CD + "game/" + p) : "";


  /* ---- 構成（盤面）：8割のコマが同じなら同じ構成 ----
     review_b<セット> … みんなの盤面 { users: { <uid>: "<JSON { p: 'TFT19_', b: [[キュー, 順位, 'Jinx,Vi,…'], …] }>" } }
     review_comps    … 構成の名前（だれかが付けると全員に出る） { c: { <構成ID>: { u: [ユニットID…], n: 名前, by, byName, at } } } */
  const VER = 2;                      // 保存の形の版（上がったら、新しい試合が無くても集計を書き直す）
  const KEEP_BOARDS = 150;            // 1人・1セットあたり、新しい順にこの数だけ
  const GCODE = { rank: "r", normal: "n", hyper: "h", du: "d", other: "o" };
  const GNAME = { r: "rank", n: "normal", h: "hyper", d: "du", o: "other" };
  const boardDoc = set => "review_b" + set;
  // 盤面のユニット（同じユニットは1つ・召喚物などは除く・並べ替え済み）
  const unitSet = p => Array.from(new Set(((p && p.un) || []).map(u => u[0]).filter(id => id && !/summon|dummy|golem|spawn/i.test(id)))).sort();
  function boardsOf(list) {
    const bySet = {};
    list.forEach(m => { if (m.set != null && m.me) (bySet[m.set] = bySet[m.set] || []).push(m); });
    const out = {};
    Object.entries(bySet).forEach(([set, ms]) => {
      ms = ms.slice().sort((a, b) => b.ts - a.ts).slice(0, KEEP_BOARDS);
      const cnt = {};
      ms.forEach(m => unitSet(m.me).forEach(id => { const k = (id.match(/^TFT\d+_/) || [""])[0]; cnt[k] = (cnt[k] || 0) + 1; }));
      const p = Object.keys(cnt).sort((a, b) => cnt[b] - cnt[a])[0] || "";
      out[set] = JSON.stringify({ p, b: ms.map(m => [GCODE[qg(m)] || "o", m.me.pl | 0,
        unitSet(m.me).map(id => (p && id.indexOf(p) === 0) ? id.slice(p.length) : "~" + id).join(",")]) });
    });
    return out;
  }
  function parseBoards(str) {
    try {
      const j = typeof str === "string" ? JSON.parse(str) : str, p = j.p || "";
      return (j.b || []).map(x => ({ g: GNAME[x[0]] || "other", pl: x[1] | 0,
        u: String(x[2] || "").split(",").filter(Boolean).map(s => s[0] === "~" ? s.slice(1) : p + s).sort() }));
    } catch (e) { return []; }
  }
  const boardSim = (a, b) => { const B = new Set(b); let s = 0; a.forEach(x => { if (B.has(x)) s++; }); return s / Math.max(a.length, b.length, 1); };
  const compId = u => { let h = 0x811c9dc5; const s = u.join(","); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return "c" + h.toString(36); };
  /* 盤面をまとめる。boards = [{ u: [ユニットID…] }]、named = [{ id, u, n }]（名前のある構成が先に候補になる）
     いちばん多い盤面から順に、8割以上同じ構成があればそこへ、なければ新しい構成にする。戻り値 { comps, assign（boards と同じ順） } */
  function clusterBoards(boards, named) {
    const comps = (named || []).filter(c => c && c.n && Array.isArray(c.u) && c.u.length).map(c => ({ id: c.id, u: c.u.slice().sort(), n: c.n, named: true }));
    const key = b => b.u.join(","), freq = {};
    boards.forEach(b => { freq[key(b)] = (freq[key(b)] || 0) + 1; });
    const order = boards.map((b, i) => i).sort((i, j) => (freq[key(boards[j])] - freq[key(boards[i])]) || (boards[j].u.length - boards[i].u.length) || (key(boards[i]) < key(boards[j]) ? -1 : 1));
    const assign = new Array(boards.length).fill(null);
    order.forEach(i => {
      const u = boards[i].u;
      if (u.length < 3) return;
      let best = null, bs = 0;
      comps.forEach(c => { const s = boardSim(u, c.u); if (s > bs || (s === bs && best && c.named && !best.named)) { bs = s; best = c; } });
      if (best && bs >= 0.8) assign[i] = best;
      else { const c = { id: compId(u), u: u.slice(), n: "", named: false }; comps.push(c); assign[i] = c; }
    });
    return { comps, assign };
  }


  /* ---- プロの統計（review.html の「🏆 プロの統計」） ----
     review_pros … { list: [{ key, name, riotId, server }], st: { <key>: { at, n, puuid, rid, err, sum } } }
     プロの試合は review_<key>（key は p_…）に、メンバーと同じ形で入れる（みんなの統計には混ぜない） */
  const proKey = rid => "p_" + compId([String(rid || "").trim().toLowerCase()]).slice(1);
  // 試合ID（JP1_… KR_… NA1_… など）→ Riot の地域
  const regionOfMatch = id => {
    const p = String(id || "").split("_")[0].toUpperCase();
    if (/^(NA1|BR1|LA1|LA2)$/.test(p)) return "americas";
    if (/^(EUW1|EUN1|TR1|RU|ME1)$/.test(p)) return "europe";
    if (/^(OC1|PH2|SG2|TH2|TW2|VN2)$/.test(p)) return "sea";
    return "asia";
  };
  const PRO_SERVERS = [["jp", "日本（JP）", "asia"], ["kr", "韓国（KR）", "asia"], ["na", "北米（NA）", "americas"], ["br", "ブラジル（BR）", "americas"],
    ["lan", "ラテンアメリカ北（LAN）", "americas"], ["las", "ラテンアメリカ南（LAS）", "americas"], ["euw", "西ヨーロッパ（EUW）", "europe"],
    ["eune", "北・東ヨーロッパ（EUNE）", "europe"], ["tr", "トルコ（TR）", "europe"], ["me", "中東（ME）", "europe"],
    ["oce", "オセアニア（OCE）", "sea"], ["sea", "東南アジア（SEA）", "sea"], ["tw", "台湾（TW）", "sea"], ["vn", "ベトナム（VN）", "sea"]];
  const regionOfServer = s => (PRO_SERVERS.find(x => x[0] === s) || PRO_SERVERS[0])[2];
  // 一覧に出す成績：いちばん新しいセットのランク（ランクが無ければ全部）
  function quickSum(list) {
    const sets = Array.from(new Set(list.map(m => m.set))).filter(x => x != null).sort((a, b) => b - a);
    const st = sets[0];
    let a = list.filter(m => m.set === st);
    const r = a.filter(m => qg(m) === "rank");
    if (r.length) a = r;
    const n = a.length;
    if (!n) return null;
    const pls = a.map(m => m.me.pl | 0);
    return { set: st, q: r.length ? "rank" : "all", n, avg: pls.reduce((x, y) => x + y, 0) / n,
      t4: pls.filter(x => x <= 4).length / n, w: pls.filter(x => x === 1).length / n, last: (list[0] && list[0].ts) || 0 };
  }

  return { looseId, MAX_KEEP, CD, QG, KINDS, docOf, sumDoc, qg, mainTrait, compact, parseMatches, keepIds, keysOf, aggregate, idsOf, dictFrom, iconUrl,
    VER, boardDoc, unitSet, boardsOf, parseBoards, boardSim, compId, clusterBoards,
    proKey, regionOfMatch, PRO_SERVERS, regionOfServer, quickSum };
  })();


const WORKER = (process.env.WORKER_URL || "https://tft-riot-proxy.moto-moto-tennis.workers.dev").replace(/\/+$/, "");
const REGION = process.env.RIOT_REGION || "asia";
const EVERY_MS = Math.max(15, Math.min(720, parseInt(process.env.REVIEW_EVERY_MIN || "60", 10) || 60)) * 60 * 1000;
const FIRST = Math.max(5, Math.min(100, parseInt(process.env.REVIEW_FIRST || "40", 10) || 40));
const GAP_MS = 1300;           // Riot：2分で100回まで → 1.3秒に1回
const JST = 9 * 3600 * 1000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------------- Firestore（REST） ---------------- */
const fsReady = () => !!(process.env.FIREBASE_PROJECT_ID && process.env.FIREBASE_API_KEY);
const fsBase = () => "https://firestore.googleapis.com/v1/projects/" + process.env.FIREBASE_PROJECT_ID + "/databases/(default)/documents/lboard_index/";
function enc(x) {
  if (x === null || x === undefined) return { nullValue: null };
  if (typeof x === "boolean") return { booleanValue: x };
  if (typeof x === "number") return Number.isInteger(x) ? { integerValue: String(x) } : { doubleValue: x };
  if (Array.isArray(x)) return { arrayValue: { values: x.map(enc) } };
  if (typeof x === "object") { const f = {}; Object.entries(x).forEach(([k, v]) => { f[k] = enc(v); }); return { mapValue: { fields: f } }; }
  return { stringValue: String(x) };
}
function dec(v) {
  if (!v) return null;
  if ("stringValue" in v) return v.stringValue;
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return v.doubleValue;
  if ("booleanValue" in v) return v.booleanValue;
  if ("nullValue" in v) return null;
  if ("arrayValue" in v) return (v.arrayValue.values || []).map(dec);
  if ("mapValue" in v) { const o = {}; Object.entries(v.mapValue.fields || {}).forEach(([k, x]) => { o[k] = dec(x); }); return o; }
  return null;
}
async function fsGet(doc) {
  const r = await fetch(fsBase() + doc + "?key=" + process.env.FIREBASE_API_KEY);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error("Firestore読み込み失敗 " + r.status);
  const j = await r.json();
  return dec({ mapValue: { fields: j.fields || {} } });
}
const seg = k => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) ? k : "`" + String(k).replace(/\\/g, "\\\\").replace(/`/g, "\\`") + "`");
// pairs = [[["users","u_1"], 値], ...]  指定した場所だけ書きかえる（ほかは消さない）
async function fsSet(doc, pairs) {
  const fields = {}, mask = [];
  pairs.forEach(([segs, value]) => {
    let cur = fields;
    segs.forEach((k, i) => {
      if (i === segs.length - 1) cur[k] = enc(value);
      else { cur[k] = cur[k] || { mapValue: { fields: {} } }; cur = cur[k].mapValue.fields; }
    });
    mask.push(segs.map(seg).join("."));
  });
  const q = mask.map(p => "updateMask.fieldPaths=" + encodeURIComponent(p)).join("&");
  const r = await fetch(fsBase() + doc + "?key=" + process.env.FIREBASE_API_KEY + "&" + q, {
    method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fields })
  });
  if (!r.ok) throw new Error("Firestore書き込み失敗 " + r.status + " " + (await r.text()).slice(0, 200));
}

/* ---------------- Riot（Worker 経由） ---------------- */
let lastCall = 0;
async function api(path, params, region) {
  const u = new URL(WORKER + path);
  Object.entries(params).forEach(([k, v]) => u.searchParams.set(k, v));
  u.searchParams.set("region", region || REGION);
  for (let i = 0; ; i++) {
    const wait = lastCall + GAP_MS - Date.now();
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    const r = await fetch(u.toString());
    if (r.status === 429 && i < 6) {
      const ra = parseInt(r.headers.get("retry-after") || "0", 10);
      await sleep(Math.max(ra * 1000, Math.min(120000, 10000 * 2 ** i)));
      continue;
    }
    if (r.status >= 500 && i < 2) { await sleep(5000); continue; }
    if (!r.ok) throw new Error("API " + r.status + (r.status === 401 || r.status === 403 ? "（Riot APIキーの期限切れ？）" : ""));
    return r.json();
  }
}

/* ---------------- 1人ぶん ---------------- */
/* ロビーのほかの7人のチャンピオン・特性・アイテム・オーグメントも、日本語名とアイコンを用意しておく
   （review.html の試合の詳しい画面で、8人ぶんを Riot から読んで出すため） */
const lobbyIds = new Set();
function addLobbyIds(raw) {
  (((raw && raw.info) || {}).participants || []).forEach(p => {
    (p.augments || []).forEach(x => typeof x === "string" && lobbyIds.add(x));
    (p.traits || []).forEach(t => t.style > 0 && lobbyIds.add(t.name));
    (p.units || []).forEach(u => { lobbyIds.add(u.character_id); (u.itemNames || []).forEach(x => typeof x === "string" && lobbyIds.add(x)); });
  });
}
/* ---------------- 全試合のLP推移（lp.html のグラフ） ----------------
   lboard_index/lpgames_<seasonStart か baseline か "all"> の users.<uid> に、ランク戦を
     [[終わった時刻(秒), 順位, LP(通し値) か null], ...]（古い順）の JSON で入れる。形はサイトの core.js の loadLpGames と同じにすること
   ★ Riot の試合データにLPの増減は無いので、いちばん新しい試合にLPがまだ付いていなければ、いまのLPを聞いて付ける（実測）。
     1回の取り込みで2試合以上あったときの途中の試合は null のまま（サイト側で推定と分かるように描く） */
const LPG_KEEP = 600;
const PLATFORM = process.env.RIOT_PLATFORM || "jp1";
let lpg = { doc: "", start: 0, users: {} };
async function openLpGames(lp) {
  const day = lp.seasonStart || lp.baseline || "", doc = "lpgames_" + (day || "all");
  if (lpg.doc === doc) return;
  const cur = (await fsGet(doc)) || {};
  // シーズンは開始日の0:00から。基準日しか無いときは、その日の23:45の記録のあとから
  const start = lp.seasonStart ? Date.parse(day + "T00:00:00+09:00") : day ? Date.parse(day + "T23:45:00+09:00") : 0;
  lpg = { doc, start, users: cur.users || {} };
}
function lpAbs(e) {
  const base = { IRON: 0, BRONZE: 400, SILVER: 800, GOLD: 1200, PLATINUM: 1600, EMERALD: 2000, DIAMOND: 2400, MASTER: 2800, GRANDMASTER: 2800, CHALLENGER: 2800 }[e && e.tier];
  if (base == null) return null;
  return base + (base >= 2800 ? 0 : ({ IV: 0, III: 100, II: 200, I: 300 }[e.rank] || 0)) + (e.leaguePoints | 0);
}
async function saveLpGames(uid, m, list) {
  if (!lpg.doc) return;
  const before = lpg.users[uid] || "[]", by = {};
  JSON.parse(before).forEach(g => { by[g[0]] = g; });
  list.forEach(x => {
    const sec = Math.floor(x.ts / 1000);
    if (x.ts >= lpg.start && R.qg(x) === "rank" && x.me.pl >= 1 && x.me.pl <= 8 && !by[sec]) by[sec] = [sec, x.me.pl, null];
  });
  const rows = Object.values(by).sort((a, b) => a[0] - b[0]).slice(-LPG_KEEP), last = rows[rows.length - 1];
  if (!last) return;
  if (last[2] == null) {
    try {
      const es = await api("/rank", { puuid: m.puuid, platform: PLATFORM });
      last[2] = lpAbs(Array.isArray(es) && es.find(e => e.queueType === "RANKED_TFT"));
    } catch (e) { console.warn("[lpgames] " + uid + " のLPを読めませんでした: " + e.message); }   // 次の回にもう一度聞く
  }
  const s = JSON.stringify(rows);
  if (s === before) return;
  await fsSet(lpg.doc, [[["users", uid], s], [["at"], Date.now()]]);
  lpg.users[uid] = s;
}
/* opt.region … 試合リストを聞く地域（海外のプロ用。無ければ RIOT_REGION）
   opt.pro    … プロ：みんなの統計（集計・盤面・名簿）には入れない */
async function collectOne(uid, m, opt) {
  opt = opt || {};
  const doc = R.docOf(uid);
  const cur = await fsGet(doc);
  const list = R.parseMatches(cur && cur.m);
  const have = new Set(list.map(x => x.id));
  const lastTs = list.length ? list[0].ts : 0;
  // 前回より後の試合だけ（はじめての人は直近 FIRST 試合）
  let ids = [];
  if (lastTs) {
    const startTime = Math.floor(lastTs / 1000) - 60;
    for (let start = 0; start < 400; start += 100) {
      const got = await api("/matches", { puuid: m.puuid, count: 100, start, startTime }, opt.region);
      if (!Array.isArray(got)) break;
      ids = ids.concat(got);
      if (got.length < 100) break;
    }
  } else {
    const got = await api("/matches", { puuid: m.puuid, count: FIRST }, opt.region);
    ids = Array.isArray(got) ? got : [];
  }
  const todo = ids.filter(x => !have.has(x));
  const add = [];
  for (const id of todo) {
    try { const raw = await api("/match", { matchId: id }, R.regionOfMatch(id)); addLobbyIds(raw); const c = R.compact(raw, m.puuid); if (c && c.id) add.push(c); }
    catch (e) { console.warn("[review] " + uid + " " + id + " " + e.message); }
  }
  if (!opt.pro) {   // 失敗しても、試合の取り込みは続ける
    try { await saveLpGames(uid, m, list.concat(add)); } catch (e) { console.warn("[lpgames] " + uid + " の保存に失敗: " + e.message); }
  }
  // 新しい試合が無くても、保存の形が古ければ（盤面の集計が無いなど）書き直す
  if (!add.length && list.length && cur && cur.v === R.VER) return { added: 0, list };

  const all = list.concat(add);
  const keep = new Set(R.keepIds(all));
  const kept = all.filter(x => keep.has(x.id)).sort((a, b) => b.ts - a.ts);
  const now = Date.now();
  const base = [[["uid"], uid], [["name"], m.name || ""], [["riotId"], m.riotId || ""], [["puuid"], m.puuid], [["at"], now], [["lastTs"], kept.length ? kept[0].ts : 0], [["v"], R.VER]];
  if (kept.length < all.length || !cur) {
    const mm = {}; kept.forEach(x => { mm[x.id] = JSON.stringify(x); });
    await fsSet(doc, base.concat([[["m"], mm]]));
  } else {
    await fsSet(doc, base.concat(add.map(x => [["m", x.id], JSON.stringify(x)])));
  }
  if (opt.pro) return { added: add.length, list: kept };
  const agg = R.aggregate(kept);
  for (const set of Object.keys(agg)) await fsSet(R.sumDoc(set), [[["users", uid], JSON.stringify(agg[set])], [["at"], now]]);
  const bd = R.boardsOf(kept);
  for (const set of Object.keys(bd)) await fsSet(R.boardDoc(set), [[["users", uid], bd[set]], [["at"], now]]);
  await fsSet("review_idx", [[["users", uid], { name: m.name || "", riotId: m.riotId || "", n: kept.length, at: now, lastTs: kept.length ? kept[0].ts : 0 }], [["at"], now]]
    .concat(Object.keys(agg).map(k => [["sets", k], true])));
  return { added: add.length, list: kept };
}

/* ---------------- プロ：全試合 ---------------- */
/* プロは「全部の試合」を残す（メンバーのような 400試合の上限なし）。
   1ドキュメント1MBまでなので、半月ごとに分けて保存する：
     review_<key>            … 名前など ＋ chunks: { "2026-12a": 試合数, ... }
     review_<key>__2026-12a  … その半月の試合 { m: { <matchId>: JSON } }
   古い試合は1回に PRO_BACK 試合ずつさかのぼって取り込む（Riot の回数制限のため。1時間ごとに続きから） */
const PRO_BACK = Math.max(0, Math.min(2000, parseInt(process.env.REVIEW_PRO_BACKFILL || "200", 10) || 0));
const chunkOf = ts => { const d = new Date((ts || 0) + JST); return d.toISOString().slice(0, 7) + (d.getUTCDate() >= 16 ? "b" : "a"); };
const nearLp = () => new Date(Date.now() + JST).toISOString().slice(11, 16) >= "23:38";   // LP の一斉集計の前は止める
async function proLoad(uid) {
  const doc = R.docOf(uid), cur = await fsGet(doc);
  let list = R.parseMatches(cur && cur.m);
  const old = list.length;   // 前の形（本体の m にまとめて入っていた）
  for (const k of Object.keys((cur && cur.chunks) || {})) {
    const c = await fsGet(doc + "__" + k);
    list = list.concat(R.parseMatches(c && c.m));
  }
  const seen = new Set();
  list = list.filter(x => x && x.id && !seen.has(x.id) && seen.add(x.id)).sort((a, b) => b.ts - a.ts);
  return { cur, list, old };
}
async function collectPro(uid, m, opt) {
  const doc = R.docOf(uid), st = opt.st || {};
  const { cur, list, old } = await proLoad(uid);
  const have = new Set(list.map(x => x.id));
  // ① 前回より後の新しい試合
  let fresh = [];
  if (list.length) {
    const startTime = Math.floor(list[0].ts / 1000) - 60;
    for (let start = 0; start < 1000; start += 200) {
      const got = await api("/matches", { puuid: m.puuid, count: 200, start, startTime }, opt.region);
      if (!Array.isArray(got)) break;
      fresh = fresh.concat(got);
      if (got.length < 200) break;
    }
  }
  const todo = fresh.filter(x => !have.has(x));
  // ② まだ取っていない古い試合（さかのぼる）。back＝試合リストの何件目まで見たか（新しい試合が増えたぶん、うしろにずれる）
  let back = Math.max(0, (st.back || 0) + (list.length ? todo.length : 0) - 5), full = !!st.full;
  const backIds = [];
  if (!full && PRO_BACK > 0) {
    let start = back;
    while (backIds.length < PRO_BACK) {
      const got = await api("/matches", { puuid: m.puuid, count: 200, start }, opt.region);
      if (!Array.isArray(got)) break;
      let i = 0;
      for (; i < got.length && backIds.length < PRO_BACK; i++) if (!have.has(got[i]) && !todo.includes(got[i])) backIds.push(got[i]);
      start += i;
      if (i === got.length && got.length < 200) { full = true; break; }   // いちばん古い試合まで見た
      if (i < got.length) break;
    }
    back = start;
  }
  // ③ 試合の中身を読む（LP の一斉集計の前になったら、残りは次の回に）
  const add = [];
  let stopped = false;
  for (const id of todo.concat(backIds)) {
    if (nearLp()) { stopped = true; break; }
    try { const raw = await api("/match", { matchId: id }, R.regionOfMatch(id)); addLobbyIds(raw); const c = R.compact(raw, m.puuid); if (c && c.id) add.push(c); }
    catch (e) { console.warn("[review] " + uid + " " + id + " " + e.message); }
  }
  if (stopped) { full = false; back = st.back || 0; }   // 途中で止めたら、さかのぼりは同じところからやり直す（取れた試合は残る）
  // ④ 保存：半月ごとのドキュメントに足す
  const now = Date.now();
  const mig = old ? list.filter(x => x) : [];   // 前の形から移すぶん
  const put = add.concat(mig), by = {};
  put.forEach(x => { (by[chunkOf(x.ts)] = by[chunkOf(x.ts)] || []).push(x); });
  for (const k of Object.keys(by)) {
    for (let i = 0; i < by[k].length; i += 80)   // 1回に送る数を小さく（URL が長くなりすぎないように）
      await fsSet(doc + "__" + k, [[["uid"], uid], [["at"], now]].concat(by[k].slice(i, i + 80).map(x => [["m", x.id], JSON.stringify(x)])));
  }
  const all = list.concat(add.filter(x => !have.has(x.id))).sort((a, b) => b.ts - a.ts);
  const counts = {}; all.forEach(x => { const k = chunkOf(x.ts); counts[k] = (counts[k] || 0) + 1; });
  const base = [[["uid"], uid], [["name"], m.name || ""], [["riotId"], m.riotId || ""], [["puuid"], m.puuid], [["at"], now],
    [["lastTs"], all.length ? all[0].ts : 0], [["v"], R.VER], [["chunks"], counts]];
  if (old) base.push([["m"], {}]);   // 前の形の m は空にする（半月ごとのほうへ移した）
  if (add.length || old || !cur || cur.v !== R.VER || JSON.stringify(cur.chunks || {}) !== JSON.stringify(counts)) await fsSet(doc, base);
  return { added: add.length, list: all, back, full };
}

/* ---------------- 日本語名・アイコン ---------------- */
/* 日本語名・アイコンの元：CommunityDragon の latest（いまの本番）→ 無ければ pbe（新しいセットはこちらに先に入る）
   ・id がぴったり一致したものだけアイコンを付ける（別のセットの絵が混ざってバラバラにならないように）
   ・ぴったり一致しなかったもの（名前だけ）は、毎回もう一度探す（あとでデータが入れば、アイコン付きに直る）
   ・DICT_V が上がったら、いま入っているぶんも全部作り直す */
const DICT_V = 4;
const cdCache = {};
async function cdJson(ch) {
  const c = cdCache[ch];
  if (c && Date.now() - c.at < 12 * 3600 * 1000) return c.j;
  const r = await fetch("https://raw.communitydragon.org/" + ch + "/cdragon/tft/ja_jp.json");
  if (!r.ok) throw new Error("CommunityDragon(" + ch + ") " + r.status);
  const j = await r.json();
  cdCache[ch] = { at: Date.now(), j };
  return j;
}
/* TFT の日本語データにまだ無いチャンピオン（新しいセット）は、LoL の公式データ（Data Dragon・日本語）の
   チャンピオン名と顔アイコンを使う。どのセットでも同じ名前・同じ絵なので、バラバラにならない */
let lolCache = null;
async function lolChamps() {
  if (lolCache && Date.now() - lolCache.at < 12 * 3600 * 1000) return lolCache.map;
  const vs = await (await fetch("https://ddragon.leagueoflegends.com/api/versions.json")).json();
  const v = vs[0], base = "https://ddragon.leagueoflegends.com/cdn/" + v;
  const j = await (await fetch(base + "/data/ja_JP/champion.json")).json();
  const map = {};
  Object.values(j.data || {}).forEach(c => { map[R.looseId(c.id)] = [c.name, base + "/img/champion/" + ((c.image && c.image.full) || c.id + ".png"), 0, 2]; });
  lolCache = { at: Date.now(), map };
  return map;
}
/* ★ いちばん先に使う：Riot 公式の Data Dragon の TFT データ（日本語）。
   ID がそのまま入っている（DA_19_Ahri・DA_Ashe19 など）ので、名前・アイコン・コストがぴったり合う。
   チャンピオン・特性・アイテム・オーグメントの4つ。新しいセットも出たその日から入る */
let tftDDCache = null;
async function tftDD() {
  if (tftDDCache && Date.now() - tftDDCache.at < 6 * 3600 * 1000) return tftDDCache.map;
  const vs = await (await fetch("https://ddragon.leagueoflegends.com/api/versions.json")).json();
  const base = "https://ddragon.leagueoflegends.com/cdn/" + vs[0];
  const map = {};
  for (const f of ["tft-champion", "tft-trait", "tft-item", "tft-augments"]) {
    try {
      const r = await fetch(base + "/data/ja_JP/" + f + ".json");
      if (!r.ok) throw new Error("HTTP " + r.status);
      const j = await r.json();
      Object.entries(j.data || {}).forEach(([k, x]) => {
        if (!x || !x.name) return;
        const im = x.image || {}, file = (f === "tft-champion" && im.icon) || im.full;   // チャンピオンは正方形の顔アイコン
        const v = [String(x.name), file ? base + "/img/" + (im.group || f) + "/" + file : "", f === "tft-champion" ? (x.tier || 0) : 0];
        map[x.id || k] = v; if (k !== (x.id || k)) map[k] = v;
      });
    } catch (e) { console.warn("[review] Data Dragon " + f + " " + e.message); }
  }
  if (Object.keys(map).length) tftDDCache = { at: Date.now(), map };
  return map;
}
async function updateDict(idSet) {
  const cur = await fsGet("review_dict");
  let d = {};
  try { d = cur && cur.d ? JSON.parse(cur.d) : {}; } catch (e) { d = {}; }
  const rebuild = !cur || cur.v !== DICT_V;
  if (rebuild) { Object.keys(d).forEach(k => idSet.add(k)); d = {}; }
  const missing = new Set([...idSet].filter(id => !d[id] || d[id][3] === 1 || d[id][3] === 2));
  if (!missing.size) return 0;
  const found = {};
  try {
    const dd = await tftDD();
    missing.forEach(id => { if (dd[id]) found[id] = dd[id].slice(); });
  } catch (e) { console.warn("[review] Data Dragon(TFT) " + e.message); }
  for (const ch of ["latest", "pbe"]) {
    const need = new Set([...missing].filter(id => !found[id] || found[id][3] === 1));
    if (!need.size) break;
    let j;
    try { j = await cdJson(ch); } catch (e) { console.warn("[review] " + e.message); continue; }
    const add = R.dictFrom(j, need, ch === "latest" ? "" : "https://raw.communitydragon.org/" + ch + "/");
    Object.entries(add).forEach(([id, v]) => { if (!found[id] || (found[id][3] === 1 && v[3] !== 1)) found[id] = v; });
  }
  // まだ見つからないチャンピオン → LoL のチャンピオン名と顔アイコン
  const rest = [...missing].filter(id => !found[id] || found[id][3] === 1);
  if (rest.length) {
    try {
      const lol = await lolChamps();
      rest.forEach(id => { const v = lol[R.looseId(id)]; if (v) found[id] = v.slice(); });
    } catch (e) { console.warn("[review] Data Dragon " + e.message); }
  }
  let n = 0;
  Object.entries(found).forEach(([id, v]) => { const o = d[id]; if (!o || o[3] === 1 || o[3] === 2) { if (!o || o[3] !== v[3] || o[0] !== v[0] || o[1] !== v[1]) n++; d[id] = v; } });
  if (!n && !rebuild) return 0;
  await fsSet("review_dict", [[["d"], JSON.stringify(d)], [["at"], Date.now()], [["v"], DICT_V]]);
  return n;
}

/* ---------------- プロ ---------------- */
async function collectPros(ids, only) {
  const doc = (await fsGet("review_pros")) || {};
  const list = (Array.isArray(doc.list) ? doc.list.filter(x => x && x.key && x.riotId) : [])
    .filter(x => !only || !only.length || only.includes(x.key));   // only … この人だけ（管理者の「今すぐ取り込む」）
  const out = { ok: 0, ng: 0, added: 0 };
  for (const p of list) {
    const st = (doc.st || {})[p.key] || {};
    try {
      let puuid = st.puuid;
      if (!puuid || st.rid !== p.riotId) {   // Riot ID から puuid を調べる（Riot ID を変えたときも）
        const i = p.riotId.lastIndexOf("#");
        let a = null;
        try { a = await api("/account", { gameName: p.riotId.slice(0, i), tagLine: p.riotId.slice(i + 1) }, "asia"); }
        catch (e) { throw new Error(/404/.test(e.message) ? "Riot ID が見つかりません（名前#タグを確かめてください）" : e.message); }
        if (!a || !a.puuid) throw new Error("Riot ID が見つかりません");
        puuid = a.puuid;
      }
      // Riot ID を変えたら（別の人かも）、さかのぼりは最初から
      const st2 = st.rid === p.riotId ? st : {};
      const r = await collectPro(p.key, { name: p.name, riotId: p.riotId, puuid }, { region: R.regionOfServer(p.server), st: st2 });
      out.ok++; out.added += r.added;
      R.idsOf(r.list).forEach(x => ids.add(x));
      await fsSet("review_pros", [[["st", p.key], { at: Date.now(), n: r.list.length, puuid, rid: p.riotId, err: "", sum: R.quickSum(r.list), back: r.back, full: r.full }]]);
    } catch (e) {
      out.ng++;
      console.warn("[review] プロ " + p.riotId + " の取り込みに失敗: " + e.message);
      await fsSet("review_pros", [[["st", p.key], Object.assign({}, st, { err: String(e.message || e).slice(0, 120), errAt: Date.now() })]]).catch(() => {});
    }
  }
  return out;
}

/* ---------------- 全員ぶん ---------------- */
async function collectAll(reason) {
  const lp = (await fsGet("lp")) || {};
  try { await openLpGames(lp); } catch (e) { lpg.doc = ""; console.warn("[lpgames] 読み込みに失敗: " + e.message); }
  const members = Object.entries(lp.members || {}).filter(([, m]) => m && m.puuid);
  const ids = new Set();
  lobbyIds.clear();
  let added = 0, ok = 0, ng = 0;
  for (const [uid, m] of members) {
    try {
      const r = await collectOne(uid, m);
      added += r.added; ok++;
      R.idsOf(r.list).forEach(x => ids.add(x));
    } catch (e) { ng++; console.warn("[review] " + (m.name || uid) + " の取り込みに失敗: " + e.message); }
  }
  // プロ（管理コンソール →「TFT振り返り」→「🏆 プロのRiot ID」）
  let pro = { ok: 0, ng: 0, added: 0 };
  try { pro = await collectPros(ids); } catch (e) { console.warn("[review] プロの取り込みに失敗: " + e.message); }
  added += pro.added;
  lobbyIds.forEach(x => ids.add(x));
  let dictN = 0, dictErr = "";
  try { dictN = await updateDict(ids); } catch (e) { dictErr = e.message; }
  const res = reason + "：" + ok + "人" + (pro.ok || pro.ng ? "＋プロ" + pro.ok + "人" : "") + "・新しい試合 " + added + "件" + (ng + pro.ng ? "・失敗 " + (ng + pro.ng) + "人" : "") +
    (dictN ? "・日本語名 +" + dictN : "") + (dictErr ? "・日本語名の更新に失敗（" + dictErr + "）" : "");
  console.log("[review] " + res);
  return res;
}

/* ---------------- プロだけ（管理者の「プロの試合を今すぐ取り込む」） ---------------- */
async function collectProsNow(only) {
  const ids = new Set();
  lobbyIds.clear();
  const pro = await collectPros(ids, only);
  lobbyIds.forEach(x => ids.add(x));
  let dictN = 0, dictErr = "";
  try { dictN = await updateDict(ids); } catch (e) { dictErr = e.message; }
  const res = "プロの今すぐ取り込み：" + pro.ok + "人・新しい試合 " + pro.added + "件" + (pro.ng ? "・失敗 " + pro.ng + "人" : "") +
    (dictN ? "・日本語名 +" + dictN : "") + (dictErr ? "・日本語名の更新に失敗（" + dictErr + "）" : "");
  console.log("[review] " + res);
  return res;
}

/* ---------------- 起動 ---------------- */
function startReviewCollector(client) {
  let busy = false, started = false;
  const tick = async () => {
    if (busy || !started || !fsReady()) return;
    busy = true;
    try {
      const cfg = (await fsGet("review_cfg")) || {};
      const now = new Date(Date.now() + JST), hm = now.toISOString().slice(11, 16);
      // ★ 一定時間ごとに、全員の新しい試合だけを取り込む（1回で読むのは前回より後の試合だけなので軽い）
      //   23:40〜23:59 は LP の一斉集計（Worker・23:45）と同じ Riot APIキーを使うので、回数制限で LP の記録が抜けないよう休む
      const lpTime = hm >= "23:40";
      let reason = "";
      if (cfg.requestAt && cfg.requestAt > (cfg.handledAt || 0) && !lpTime) reason = "今すぐ取り込み";
      else if (cfg.requestProAt && cfg.requestProAt > (cfg.handledProAt || 0) && !lpTime) {
        // プロだけ（全員ぶんの取り込みにはプロも入っているので、そちらが先なら不要）
        await fsSet("review_cfg", [[["handledProAt"], Date.now()], [["running"], true]]);
        let res;
        try { res = await collectProsNow(Array.isArray(cfg.requestProKeys) ? cfg.requestProKeys : []); } catch (e) { res = "プロの取り込みに失敗：" + e.message; }
        await fsSet("review_cfg", [[["running"], false], [["lastProAt"], Date.now()], [["lastResult"], res]]);
        return;
      }
      else if (!lpTime && Date.now() - (cfg.lastAt || 0) >= EVERY_MS) reason = "定期の取り込み";
      if (!reason) return;
      await fsSet("review_cfg", [[["handledAt"], Date.now()], [["handledProAt"], Date.now()], [["running"], true]]);
      let res;
      try { res = await collectAll(reason); } catch (e) { res = "失敗：" + e.message; }
      await fsSet("review_cfg", [[["running"], false], [["lastAt"], Date.now()], [["lastResult"], res]]);
    } catch (e) { console.error("[review]", e.message); }
    finally { busy = false; }
  };
  const onReady = () => { if (started) return; started = true; setTimeout(tick, 20000); };
  client.once("clientReady", onReady);
  client.once("ready", onReady);
  const t = setInterval(tick, 60 * 1000);
  t.unref && t.unref();
}
  return { startReviewCollector, collectAll };
})();

module.exports = { startRisingPoster, postDay, startReviewCollector: ReviewBot.startReviewCollector, collectReviewAll: ReviewBot.collectAll, ranking, renderCard, _rankLabel: rankLabel,
  // スナップショットの画像投稿（snapshot-poster.js）と共通の部品
  shared: { Canvas, enc, channelFor, channelOf, setGroups, fsGet, fsReady, renderCard, liveAvatars, rankLabel, rankOfAbs, buildMessage, fill, md, wd, MEDAL_TXT,
    setupFonts, loadImg, rankImg, rr, star, clean, fitText, dummyPlayers, DUMMY_NOTE, shiftDay } };
