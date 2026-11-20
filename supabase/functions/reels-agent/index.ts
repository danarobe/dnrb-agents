// ═══════════════════════════════════════════════
// 릴스 대본 담당 (2026-11-20, 사용자 결정 "루틴으로 (API 0원)")
//   친구가 만든 '공감형 릴스 대본 + 추천안' 방법(상세페이지 글자·사진 + 후기 전부 → 대본 2편 + 추천안 md)을 에이전트 앱에 붙였다.
//   이 함수는 Claude를 부르지 않는다. 글은 claude.ai 클라우드 예약 루틴(구독 사용량, API 비용 0)이 쓰고, 이 함수는 재료 준비·줄 관리·저장만 한다.
//
//   화면용 (x-auth-token, 관리자 + agent_users):
//     POST ?action=request {product_no}  → reels_requests 행(queued). 같은 상품이 이미 줄에 있으면 그 행을 돌려준다.
//     GET  ?action=queue                  → 최근 30행 (줄·진행·완료·실패)
//   루틴용 (x-routine-secret):
//     POST ?action=next                   → 할 일 1개 + 재료: { job:{request_id, product_no, source}, product, page_text, images[{url,w,h,tiles[{cy,ch}]}], reviews, similar_candidates } / { none:true }
//                                           순서: 직원 부탁(queued, 오래된 것부터) → 새 신상품(NEW ARRIVALS, 등록 AUTO_DAYS일 안, 판매 중, 아직 안 다룬 것)
//     GET  ?action=tile&u=&cy=&ch=        → 상세 이미지 한 조각(jpg, 폭 900) — 루틴 환경이 쇼핑몰·이미지 서버에 못 나가도 되게 이 함수가 대신 받아 준다
//     GET  ?action=reviews&product_no=    → 비슷한 상품 후기(카페24 후기 게시판, 최근 100개)
//     POST ?action=submit {request_id, headline, summary[], episodes[{title, first_line}], markdown, review_note?} → agent_reports(agent=reels) + 알림
//     POST ?action=fail {request_id, error}
//   멈춤 정리: next가 90분 넘게 working인 행을 다시 queued로(2번 실패하면 error).
// ═══════════════════════════════════════════════
import { handleOptions, json, verifyAuthToken } from "../_shared/util.ts";
import { addDays, callFn, canUseAgents, notifyAdmins, notifyUsers, num, rest, Row, seoulToday } from "../_shared/agent.ts";
import { imageMeta, TILE_W, wsrv } from "../_shared/detailread.ts";

const AGENT = "reels";
const LABEL = "릴스 대본 담당";
const NEW_CAT = 33;            // NEW ARRIVALS (상품 전략 담당과 같음)
const AUTO_DAYS = 5;           // 등록 5일 안의 신상품만 자동으로 다룬다(처음 켤 때 밀린 신상품이 한꺼번에 몰리지 않게)
const MAX_IMAGES = 16;         // 상세 이미지 최대 장수 (마지막 장에 실측표가 있는 경우가 많아 광고 소재 담당 12장보다 넉넉히)
const TILE_H = 1500, MAX_TILES = 10;
const STUCK_MIN = 90, MAX_ATTEMPTS = 2;
const IMG_HOSTS = /^(?:[a-z0-9-]+\.)*(?:poxo\.com|cafe24img\.com|cafe24\.com|danarobe\.com)$/i;

const safeEqual = (a: string, b: string) => { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i); return d === 0; };
const nowIso = () => new Date().toISOString();
const patchReq = (id: string, body: Row) => rest(`reels_requests?id=eq.${encodeURIComponent(id)}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify(body) });
async function getRows(path: string): Promise<Row[]> { const r = await rest(path); return r.ok ? await r.json() : []; }

// 세로로 아주 긴 상세 이미지를 폭 900 · 세로 1500 조각으로 (10조각을 넘으면 조각을 키운다)
function tiles(w: number, h: number) {
  const sh = Math.round(h * TILE_W / Math.max(1, w));
  const n = Math.min(MAX_TILES, Math.max(1, Math.ceil(sh / TILE_H)));
  const step = n === MAX_TILES ? Math.ceil(sh / MAX_TILES) : TILE_H;
  return Array.from({ length: n }, (_, i) => ({ cy: i * step, ch: Math.min(step, sh - i * step) }));
}

// 상품 페이지 글자(가격·할인·옵션 색상·코디 상품·사이트 이벤트 띠) — 이미지 밖 정보는 여기서만 보인다
async function pageText(no: number): Promise<string> {
  try {
    const r = await fetch(`https://danarobe.com/product/detail.html?product_no=${no}`, { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(20000) });
    const s = await r.text();
    const t = s.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]+>/g, "\n")
      .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;/g, "'").replace(/&quot;/g, '"');
    const lines = t.split("\n").map((x) => x.trim()).filter(Boolean);
    const top = lines.slice(0, 60).filter((x) => /할인|1\+1|이벤트|쿠폰|무료배송/.test(x)).slice(0, 6);
    const a = lines.indexOf("기본 정보"), b = lines.findIndex((x, i) => i > a && /Best Reviews|상세정보/.test(x));
    const body = a >= 0 ? lines.slice(a, b > a ? b : a + 160) : lines.slice(0, 160);
    return [`[사이트 상단 띠] ${[...new Set(top)].join(" / ")}`, ...body].join("\n").slice(0, 4000);
  } catch (e) { return `(상품 페이지를 못 읽음: ${String((e as Error)?.message ?? e).slice(0, 80)})`; }
}

async function reviewsOf(no: number): Promise<Row> {
  try {
    const rv = await callFn("cafe24-analytics", { action: "reviews", product_no: String(no), limit: "100" });
    if (rv.error === "scope_missing") return { status: "scope_missing", count: 0, reviews: [] };
    return { status: num(rv.count) > 0 ? "ok" : "none", count: num(rv.count), rating_avg: rv.rating_avg ?? null, reviews: rv.reviews ?? [], note: num(rv.count) >= 100 ? "최근 100개까지만 받음" : "" };
  } catch (e) { return { status: "error", count: 0, reviews: [], error: String((e as Error)?.message ?? e).slice(0, 160) }; }
}

// 비슷한 상품 후보: 같은 하위 카테고리(NEW ARRIVALS·세일 제외)에 있는 판매 중 상품 — 루틴이 이름을 보고 3개까지 골라 후기를 받는다
async function similarCandidates(no: number): Promise<Row[]> {
  try {
    const cm = await callFn("cafe24-analytics", { action: "categorymap" });
    const cats = (cm.categories ?? {}) as Record<string, Row>, prods = (cm.products ?? {}) as Record<string, number[]>;
    const mine = (prods[String(no)] ?? []).filter((c) => c !== NEW_CAT && !/sale|세일|outlet|아울렛|best|베스트|new/i.test(String(cats[String(c)]?.name ?? "")));
    const deep = mine.filter((c) => num(cats[String(c)]?.depth) >= 2);
    const use = new Set(deep.length ? deep : mine);
    const nos = Object.entries(prods).filter(([p, cs]) => Number(p) !== no && cs.some((c) => use.has(c))).map(([p]) => Number(p)).slice(0, 120);
    if (!nos.length) return [];
    const info = await callFn("cafe24-analytics", { action: "productinfo", product_nos: nos.join(",") });
    return ((info.products ?? []) as Row[]).filter((p) => String(p.selling ?? "T") === "T" && String(p.display ?? "T") === "T")
      .map((p) => ({ product_no: num(p.product_no), name: String(p.product_name ?? ""), price: num(p.price), created_date: String(p.created_date ?? "").slice(0, 10) }))
      .sort((a, b) => b.created_date.localeCompare(a.created_date)).slice(0, 60);
  } catch { return []; }
}

// 다음 할 일: 멈춘 행 정리 → 직원 부탁 → 새 신상품(자동)
async function pickJob(): Promise<Row | null> {
  const stuck = await getRows(`reels_requests?status=eq.working&started_at=lt.${new Date(Date.now() - STUCK_MIN * 60000).toISOString()}&select=id,attempts`);
  for (const s of stuck) await patchReq(String(s.id), num(s.attempts) >= MAX_ATTEMPTS ? { status: "error", error: "루틴이 끝내지 못함(시간 초과 2번)", done_at: nowIso() } : { status: "queued" });
  const q = await getRows("reels_requests?status=eq.queued&select=*&order=created_at.asc&limit=1");
  if (q[0]) return q[0];
  // 새 신상품
  const cat = await callFn("cafe24-analytics", { action: "category_products", category_no: String(NEW_CAT) });
  const nos = ((cat.product_nos ?? []) as number[]).slice(0, 200);
  if (!nos.length) return null;
  const info = await callFn("cafe24-analytics", { action: "productinfo", product_nos: nos.join(",") });
  const since = addDays(seoulToday(), -AUTO_DAYS);
  const fresh = ((info.products ?? []) as Row[]).filter((p) => String(p.created_date ?? "").slice(0, 10) >= since && String(p.selling ?? "T") === "T" && String(p.display ?? "T") === "T" && String(p.sold_out ?? "F") !== "T");
  if (!fresh.length) return null;
  const seen = new Set((await getRows(`reels_requests?product_no=in.(${fresh.map((p) => num(p.product_no)).join(",")})&select=product_no`)).map((r) => num(r.product_no)));
  const pick = fresh.filter((p) => !seen.has(num(p.product_no))).sort((a, b) => String(a.created_date).localeCompare(String(b.created_date)))[0];
  if (!pick) return null;
  const ins = await rest("reels_requests", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ product_no: num(pick.product_no), product_name: String(pick.product_name ?? ""), source: "auto", status: "queued" }) });
  return ins.ok ? ((await ins.json())[0] ?? null) : null;
}

Deno.serve(async (req) => {
  const opt = handleOptions(req);
  if (opt) return opt;
  const url = new URL(req.url);
  const action = url.searchParams.get("action") ?? "";
  const body = req.method === "POST" ? await req.json().catch(() => ({})) as Row : {};
  try {
    // ── 화면 ──
    if (action === "request" || action === "queue") {
      const me = await verifyAuthToken(req);
      if (!(await canUseAgents(me))) return json({ error: "접근 권한이 없습니다" }, 403);
      if (action === "queue") {
        return json({ rows: await getRows("reels_requests?select=id,product_no,product_name,source,status,requested_name,report_id,error,created_at,started_at,done_at&order=created_at.desc&limit=30") });
      }
      const no = Number(body.product_no ?? url.searchParams.get("product_no"));
      if (!Number.isInteger(no) || no <= 0) return json({ error: "product_no 필요" }, 400);
      const dup = await getRows(`reels_requests?product_no=eq.${no}&status=in.(queued,working)&select=*&limit=1`);
      if (dup[0]) return json({ ok: true, row: dup[0], already: true });
      const pd = await callFn("cafe24-analytics", { action: "productinfo", product_nos: String(no) });
      const p = ((pd.products ?? []) as Row[])[0];
      if (!p) return json({ error: "상품을 찾지 못했어요" }, 400);
      const ins = await rest("reels_requests", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({ product_no: no, product_name: String(p.product_name ?? ""), source: "request", status: "queued", requested_by: me!.id, requested_name: me!.name }) });
      if (!ins.ok) return json({ error: `저장 실패 ${ins.status}` }, 500);
      return json({ ok: true, row: (await ins.json())[0] });
    }

    // ── 루틴 ──
    const secret = Deno.env.get("ROUTINE_SECRET") ?? "";
    if (!secret || !safeEqual(req.headers.get("x-routine-secret") ?? "", secret)) return json({ error: "접근 권한이 없습니다" }, 403);

    if (action === "tile") {
      const u = url.searchParams.get("u") ?? "";
      let host = ""; try { host = new URL(u).hostname; } catch { /* */ }
      if (!IMG_HOSTS.test(host)) return json({ error: "허용되지 않은 이미지 주소" }, 400);
      const cy = Math.max(0, Math.floor(num(url.searchParams.get("cy")))), ch = Math.max(1, Math.min(3000, Math.floor(num(url.searchParams.get("ch")) || TILE_H)));
      const r = await fetch(wsrv(u, `&w=${TILE_W}&cx=0&cy=${cy}&cw=${TILE_W}&ch=${ch}&output=jpg&q=75`), { signal: AbortSignal.timeout(40000) });
      if (!r.ok) return json({ error: `조각을 못 받음 ${r.status}` }, 502);
      return new Response(r.body, { headers: { "Content-Type": "image/jpeg", "Cache-Control": "no-store" } });
    }
    if (action === "reviews") {
      const no = Number(url.searchParams.get("product_no"));
      if (!no) return json({ error: "product_no 필요" }, 400);
      return json({ product_no: no, ...(await reviewsOf(no)) });
    }
    if (action === "next") {
      const job = await pickJob();
      if (!job) return json({ none: true, reason: "부탁받은 상품도, 새 신상품도 없음" });
      const id = String(job.id), no = num(job.product_no);
      await patchReq(id, { status: "working", started_at: nowIso(), attempts: num(job.attempts) + 1 });
      try {
        const [descR, infoR, page, reviews, similar] = await Promise.all([
          callFn("cafe24-analytics", { action: "productdesc", product_no: String(no) }),
          callFn("cafe24-analytics", { action: "productinfo", with_discount: "1", product_nos: String(no) }).catch(() => ({})),
          pageText(no), reviewsOf(no), similarCandidates(no),
        ]);
        const urls = ((descR.image_urls ?? []) as string[]).filter((u) => { try { return IMG_HOSTS.test(new URL(u).hostname); } catch { return false; } }).slice(0, MAX_IMAGES);
        const metas: ({ w: number; h: number } | null)[] = new Array(urls.length).fill(null);
        let k = 0;
        await Promise.all(Array.from({ length: Math.min(4, urls.length) }, async () => { while (k < urls.length) { const i = k++; metas[i] = await imageMeta(urls[i]); } }));
        const images = urls.map((u, i) => ({ image: i + 1, url: u, w: metas[i]?.w ?? 0, h: metas[i]?.h ?? 0, tiles: metas[i] ? tiles(metas[i]!.w, metas[i]!.h) : [] })).filter((im) => im.tiles.length);
        const p = (((infoR as Row).products ?? []) as Row[])[0] ?? {};
        const name = String(descR.product_name ?? job.product_name ?? "");
        if (name && name !== job.product_name) await patchReq(id, { product_name: name });
        return json({
          job: { request_id: id, product_no: no, source: job.source, requested_name: job.requested_name ?? null },
          today: seoulToday(),
          product: { product_no: no, name, price: num(descR.price), discount_price: p.discount_price ?? null, created_date: descR.created_date, sold_out: descR.sold_out, url: `https://danarobe.com/product/detail.html?product_no=${no}` },
          page_text: page,
          images, tile_total: images.reduce((t, im) => t + im.tiles.length, 0),
          reviews, similar_candidates: similar,
        });
      } catch (e) {
        await patchReq(id, { status: "queued" });
        throw e;
      }
    }
    if (action === "fail") {
      const id = String(body.request_id ?? "");
      if (!id) return json({ error: "request_id 필요" }, 400);
      const cur = (await getRows(`reels_requests?id=eq.${encodeURIComponent(id)}&select=attempts`))[0];
      const again = cur && num(cur.attempts) < MAX_ATTEMPTS;
      await patchReq(id, again ? { status: "queued", error: String(body.error ?? "").slice(0, 300) } : { status: "error", error: String(body.error ?? "실패").slice(0, 300), done_at: nowIso() });
      return json({ ok: true, requeued: !!again });
    }
    if (action === "submit") {
      const id = String(body.request_id ?? "");
      const job = (await getRows(`reels_requests?id=eq.${encodeURIComponent(id)}&select=*`))[0];
      if (!job) return json({ error: "request_id 없음(next 응답의 job.request_id)" }, 400);
      const md = String(body.markdown ?? ""), headline = String(body.headline ?? "").trim();
      const summary = (Array.isArray(body.summary) ? body.summary : []).map((s) => String(s).slice(0, 200)).slice(0, 5);
      const episodes = (Array.isArray(body.episodes) ? body.episodes : []).map((e) => ({ title: String((e as Row)?.title ?? "").slice(0, 120), first_line: String((e as Row)?.first_line ?? "").slice(0, 120) }));
      const missing: string[] = [];
      if (md.length < 1500) missing.push("markdown(문서 전체, 1500자 이상)");
      if (!/##\s*①/.test(md) || !/##\s*②/.test(md)) missing.push("markdown에 '## ①'·'## ②' 대본 두 편");
      if (!/추천안/.test(md)) missing.push("markdown에 '## 추천안'");
      if (!headline) missing.push("headline");
      if (episodes.length !== 2) missing.push("episodes 2개");
      if (missing.length) return json({ error: "빠진 것: " + missing.join(", "), missing }, 400);
      const D = seoulToday();
      const saved = await rest("agent_reports", { method: "POST", headers: { Prefer: "return=representation" }, body: JSON.stringify({
        agent: AGENT, report_date: D, trigger: "routine", status: "ok", model: String(body.model ?? "routine-claude-opus-5-5"),
        created_by: job.requested_by ?? null,
        report: { headline: headline.slice(0, 120), mood: "neutral", summary, episodes, markdown: md.slice(0, 60000), product_no: num(job.product_no), product_name: job.product_name, source: job.source, requested_name: job.requested_name ?? null, review_note: String(body.review_note ?? "").slice(0, 200) },
        data: { product_no: num(job.product_no), request_id: id, source: job.source },
      }) });
      if (!saved.ok) return json({ error: `저장 실패 ${saved.status}: ${(await saved.text()).slice(0, 160)}` }, 500);
      const row = (await saved.json())[0];
      await patchReq(id, { status: "done", report_id: row.id, done_at: nowIso(), error: null });
      const short = String(job.product_name ?? "").replace(/^\s*(\([^)]*\)|\[[^\]]*\])\s*/g, "").slice(0, 40);
      const n = await notifyAdmins(LABEL, D, `${short} — 릴스 대본 2편이 나왔어요`);
      if (job.requested_by) await notifyUsers([String(job.requested_by)], LABEL, `부탁하신 '${short}' 릴스 대본이 나왔어요`, "릴스 대본이 도착했어요", `#reports/${row.id}`).catch(() => null);
      return json({ ok: true, id: row.id, notified: n });
    }
    return json({ error: "action은 request·queue·next·tile·reviews·submit·fail 중 하나" }, 400);
  } catch (e) {
    return json({ error: String((e as Error)?.message ?? e).slice(0, 400) }, 500);
  }
});
