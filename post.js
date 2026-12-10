// post.js — 月木に、venues.json の全会場へ1本ずつMEO投稿を自動投稿する（設定駆動マルチ会場）。
// 認証はGitHub Actions Secretsの環境変数:
//   GBP_CLIENT_ID / GBP_CLIENT_SECRET / GBP_REFRESH_TOKEN（全会場同一アカウントの共通トークン）
// 画像は IMAGE_BASE_URL が設定され images/<key>/<theme>/ に画像があれば付与。なければテキストのみ。
// 二重投稿防止：会場ごとに「同一JST日付の投稿が既にあればスキップ」。1会場の失敗は他会場に波及させない。
import { OAuth2Client } from 'google-auth-library';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const cfg = readJson(path.join(DIR, 'venues.json'));

const { GBP_CLIENT_ID, GBP_CLIENT_SECRET, GBP_REFRESH_TOKEN } = process.env;
if (!GBP_CLIENT_ID || !GBP_CLIENT_SECRET || !GBP_REFRESH_TOKEN) {
  console.error('❌ 認証情報(GBP_CLIENT_ID / GBP_CLIENT_SECRET / GBP_REFRESH_TOKEN)が不足しています。');
  process.exit(1);
}
const client = new OAuth2Client(GBP_CLIENT_ID, GBP_CLIENT_SECRET);
client.setCredentials({ refresh_token: GBP_REFRESH_TOKEN });

const jstDate = (ms) => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);
const todayJST = jstDate(Date.now());

function pickImageUrl(key, theme, history) {
  const base = process.env.IMAGE_BASE_URL;
  if (!base) return null;
  const dir = path.join(DIR, 'images', key, theme);
  if (!fs.existsSync(dir)) return null;
  let files = fs.readdirSync(dir).filter((f) => /\.(jpe?g|png|webp)$/i.test(f));
  // 版権期限付き画像（ファイル名に exp<YYYYMMDD>）は期限日を過ぎたら投稿に使わない。
  // 例: chapel-exp20270430-01.jpg は 2027-04-30 まで使用可、それ以降は自動的に除外。
  files = files.filter((f) => {
    const m = f.match(/exp(\d{4})(\d{2})(\d{2})/);
    return !m || todayJST <= `${m[1]}-${m[2]}-${m[3]}`;
  });
  if (!files.length) return null;
  const lastImg = history.length ? history[history.length - 1].image : null;
  const cands = files.length > 1 && lastImg ? files.filter((f) => `${theme}/${f}` !== lastImg) : files;
  const chosen = cands[Math.floor(((history.length * 2654435761) >>> 0) % cands.length)];
  return { rel: `${theme}/${chosen}`, url: `${base.replace(/\/$/, '')}/images/${key}/${theme}/${encodeURIComponent(chosen)}` };
}

async function postForVenue(v) {
  const bankPath = path.join(DIR, 'bank', `${v.key}.json`);
  const histPath = path.join(DIR, 'history', `${v.key}.json`);
  if (!fs.existsSync(bankPath)) { console.warn(`[${v.key}] bankが無いためスキップ`); return; }
  const bank = readJson(bankPath);
  const history = fs.existsSync(histPath) ? readJson(histPath) : [];

  // 二重投稿防止：前回投稿から48時間以内ならスキップ。
  // 「同一JST日」だけで見ていると、GitHubのスケジュール遅延で実行がJSTの日付をまたいだ場合（例：月曜深夜→火曜0時台）に
  // 別の日と判定されて余分に投稿される。月→木は72時間、木→月は96時間空くので、48時間なら正規の投稿は止めない。
  const lastAt = history.reduce((m, h) => Math.max(m, new Date(h.postedAt).getTime() || 0), 0);
  const hoursSince = lastAt ? (Date.now() - lastAt) / 3600000 : Infinity;
  if (hoursSince < 48) {
    console.log(`[${v.key}] 前回投稿から${hoursSince.toFixed(1)}時間 → スキップ（48時間ガード）`);
    return;
  }

  const used = new Set(history.map((h) => h.id));
  // scheduled(YYYY-MM-DD)付きの投稿は「その日以降で最も古い未投稿」を優先し、それが無ければ通常の先頭未使用へ。
  // 未来日のscheduled投稿は飛ばす（例: 9/29のフォト特典告知を9/15に出さない）。
  const dated = bank.filter((p) => p.scheduled && !used.has(p.id) && p.scheduled <= todayJST).sort((a, b) => a.scheduled.localeCompare(b.scheduled));
  let pick = dated[0] || bank.find((p) => !used.has(p.id) && !p.scheduled);
  let recycled = false;
  if (!pick && bank.some((p) => p.scheduled && !used.has(p.id))) {
    // 未投稿の予定投稿が残っているが、まだ公開日前 → 今日は投稿しない（バンク再利用もしない）
    console.log(`[${v.key}] 予定日前の投稿のみ残っているため本日はスキップ`);
    return;
  }
  if (!pick) {
    recycled = true;
    const last = {};
    for (const h of history) last[h.id] = h.postedAt;
    pick = [...bank].sort((a, b) => (last[a.id] || '').localeCompare(last[b.id] || ''))[0];
    console.warn(`[${v.key}] ⚠️ バンクを使い切り。最古ネタを再利用。補充推奨。`);
  }

  const img = pickImageUrl(v.key, pick.theme, history);
  const summary = `${pick.title}\n\n${pick.body}`.slice(0, 1490);
  // CTAは type と同名のキーがあればそれ、無ければ fair→fair / それ以外→top（既存会場の挙動を維持）
  const ctaUrl = v.cta[pick.type] || (pick.type === 'fair' ? v.cta.fair : v.cta.top);
  const post = {
    languageCode: cfg.languageCode || 'ja',
    summary,
    topicType: 'STANDARD',
    callToAction: { actionType: 'LEARN_MORE', url: ctaUrl },
  };
  if (img) post.media = [{ mediaFormat: 'PHOTO', sourceUrl: img.url }];

  if (process.env.DRY_RUN) {
    console.log(`[${v.key}] 🧪DRY_RUN 選択 [${pick.id}] type=${pick.type} theme=${pick.theme} CTA=${ctaUrl} 画像=${img ? img.rel : 'なし'}`);
    console.log(`    ${pick.title}`);
    return;
  }
  const url = `https://mybusiness.googleapis.com/v4/${v.locationParent}/localPosts`;
  // GBP APIは稀に一時エラー(429/5xx)を返すのでリトライ（指数バックオフ）
  let text, lastErr;
  for (let attempt = 1; attempt <= 4; attempt++) {
    const { token } = await client.getAccessToken();
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(post),
    });
    text = await res.text();
    if (res.ok) { lastErr = null; break; }
    lastErr = `${res.status} ${text.slice(0, 200)}`;
    const transient = res.status === 429 || res.status >= 500;
    if (!transient || attempt === 4) throw new Error(lastErr);
    const waitMs = 3000 * attempt;
    console.warn(`[${v.key}] 一時エラー(${res.status}) ${attempt}回目 → ${waitMs}ms後リトライ`);
    await new Promise((r) => setTimeout(r, waitMs));
  }

  history.push({ id: pick.id, postedAt: new Date().toISOString(), theme: pick.theme, type: pick.type, image: img ? img.rel : null, recycled });
  fs.writeFileSync(histPath, JSON.stringify(history, null, 2) + '\n');
  const remaining = bank.length - new Set(history.map((h) => h.id)).size;
  console.log(`[${v.key}] ✅ 投稿成功 [${pick.id}] 画像=${img ? img.rel : 'なし'} 残=${remaining}/${bank.length}`);
}

// 契約終了日(until, JST)を過ぎた会場は自動で停止する。until の無い会場は影響を受けない。
const expired = (v) => v.until && todayJST > v.until;
cfg.venues.filter((v) => v.enabled !== false && expired(v))
  .forEach((v) => console.log(`[${v.key}] 契約終了(${v.until})のため投稿を停止しています`));
const active = cfg.venues.filter((v) => v.enabled !== false && !expired(v));
console.log(`稼働会場: ${active.map((v) => v.key).join(', ') || '(なし)'}`);
let ok = 0, fail = 0;
for (const v of active) {
  try {
    await postForVenue(v);
    ok++;
  } catch (e) {
    fail++;
    console.error(`[${v.key}] ❌ 失敗: ${e.message}`);
  }
}
console.log(`\n=== 完了: 成功${ok} / 失敗${fail}（稼働会場${active.length}/${cfg.venues.length}）===`);
if (fail > 0) process.exit(1);
