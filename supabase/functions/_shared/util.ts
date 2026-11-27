import "./sbkey.ts";   // 서비스 키 자동 전환(2026-11-07) — 맨 앞에 둘 것
// 공용 유틸 — Edge Functions 전용

export const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-auth-token",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

// ── 대시보드 사용자 인증 토큰 (HMAC-SHA256 서명, AUTH_SECRET 필요) ──
export interface AuthUser { id: string; name: string; role: string; exp: number; iat?: number; gen?: number }

// 로그인 세대 번호 (2026-11-27 — 워크스페이스 _shared/util.ts와 같은 규칙, 그쪽 복사).
//   토큰의 gen이 app_users.session_gen과 같아야 유효. 비밀번호를 바꾸면 워크스페이스 auth 함수가 번호를 1 올려
//   그 전에 발급된 토큰이 모두 무효가 된다. 번호가 없는 옛 토큰은 0으로 본다(비밀번호를 안 바꾼 계정에서는 계속 유효).
export function authGenOk(tokenGen: unknown, rowGen: unknown): boolean {
  const t = typeof tokenGen === "number" && Number.isInteger(tokenGen) ? tokenGen : 0;
  const r = Number(rowGen ?? 0);
  return t === (Number.isInteger(r) ? r : 0);
}

// 로그인 유지 최대 3일 (2026-09-28 사용자 요청, 옛 7일). 발급 시각(iat)부터 3일이 지나면 만료.
// iat가 없는 옛 토큰은 7일짜리였으므로 exp-7일을 발급 시각으로 보고 같은 3일 한도를 적용한다 → 이미 로그인된 기기도 3일로 줄어듦.
export const AUTH_MAX_AGE = 3 * 24 * 3600 * 1000;
const LEGACY_TTL = 7 * 24 * 3600 * 1000;
export function authEffectiveExp(u: { exp: number; iat?: number }): number {
  const iat = typeof u.iat === "number" ? u.iat : u.exp - LEGACY_TTL;
  return Math.min(u.exp, iat + AUTH_MAX_AGE);
}

async function hmacB64(data: string): Promise<string> {
  const secret = Deno.env.get("AUTH_SECRET") ?? "";
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(data));
  return btoa(String.fromCharCode(...new Uint8Array(sig)));
}

export async function signAuthToken(user: AuthUser): Promise<string> {
  const payload = btoa(unescape(encodeURIComponent(JSON.stringify(user))));
  return `${payload}.${await hmacB64(payload)}`;
}

export async function verifyAuthTokenString(token: string): Promise<AuthUser | null> {
  const dot = token.lastIndexOf(".");
  if (dot < 1) return null;
  const payload = token.slice(0, dot), sig = token.slice(dot + 1);
  if (await hmacB64(payload) !== sig) return null;
  try {
    const u = JSON.parse(decodeURIComponent(escape(atob(payload)))) as AuthUser;
    if (!u.exp) return null;
    u.exp = authEffectiveExp(u);
    if (u.exp < Date.now()) return null;
    return u;
  } catch { return null; }
}

// 서명·만료 검증 후 DB에서 계정 존재를 재확인 — 삭제된 계정의 토큰은 즉시 무효,
// 역할은 토큰이 아닌 DB의 현재 값을 사용 (권한 변경 즉시 반영)
export async function verifyAuthToken(req: Request): Promise<AuthUser | null> {
  const token = req.headers.get("x-auth-token") ?? "";
  const u = token ? await verifyAuthTokenString(token) : null;
  if (!u) return null;
  const res = await rest(`app_users?id=eq.${encodeURIComponent(u.id)}&select=id,name,role,login_blocked,session_gen`);
  if (!res.ok) return null;
  const row = (await res.json())[0];
  if (!row) return null;
  // 퇴사 처리한 직원(근무 관리에서 비활성 — app_users.login_blocked, DB 트리거가 맞춰 둠)은 계정이 남아 있어도 로그인 무효 (2026-10-11 사용자 요청).
  // 관리자 계정은 잠그지 않는다. 이미 발급된 토큰도 여기서 바로 막힌다.
  if (row.login_blocked === true && String(row.role) !== 'admin') return null;
  // 비밀번호를 바꾸기 전에 발급된 토큰은 무효 (2026-11-27 — authGenOk)
  if (!authGenOk(u.gen, row.session_gen)) return null;
  // 마케터(marketer)는 권한상 MD(staff)와 동일, 물류팀(logistics)은 CS와 동일 — 표시용 역할만 다름
  // (2026-08-24 마케터, 2026-08-27 물류팀 — 둘 다 사용자 결정).
  // 여기서 정규화하면 모든 함수의 권한 검사가 자동으로 같아진다. ⚠ util 수정 = 전 함수 재배포(wm-kiosk 제외)!
  const raw = String(row.role);
  const role = raw === 'marketer' ? 'staff' : raw === 'logistics' ? 'cs' : raw;
  return { ...u, name: String(row.name), role };
}

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

export function handleOptions(req: Request): Response | null {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS_HEADERS });
  return null;
}

// ── Supabase PostgREST 접근 (service_role — api_tokens 테이블용) ──
const SB_URL = Deno.env.get("SUPABASE_URL")!;
const SB_KEY = (Deno.env.get("SB_SERVICE_KEY") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY"))!;

async function rest(path: string, init: RequestInit = {}): Promise<Response> {
  return await fetch(`${SB_URL}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: SB_KEY,
      Authorization: `Bearer ${SB_KEY}`,
      "Content-Type": "application/json",
      ...(init.headers ?? {}),
    },
  });
}

// ── 조회 결과 캐시 (api_cache 테이블) ──
// 무거운 카페24 주문 스캔(수십 초)을 같은 조건으로 다시 돌리지 않기 위한 것.
// 키에는 호출자가 역할까지 넣어야 한다 — 역할별로 응답이 다른 액션(performance)이 있음.
export async function cacheGet(key: string, ttlMs: number): Promise<unknown | null> {
  try {
    const res = await rest(`api_cache?cache_key=eq.${encodeURIComponent(key)}&select=payload,created_at`);
    if (!res.ok) return null;
    const row = (await res.json())[0];
    if (!row) return null;
    if (Date.now() - new Date(row.created_at).getTime() > ttlMs) return null;
    return row.payload;
  } catch { return null; }
}

export async function cacheSet(key: string, payload: unknown): Promise<void> {
  try {
    await rest(`api_cache?on_conflict=cache_key`, {
      method: "POST",
      headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
      body: JSON.stringify({ cache_key: key, payload, created_at: new Date().toISOString() }),
    });
    // 오래된 항목 정리 (실패해도 무해)
    await rest(`api_cache?created_at=lt.${encodeURIComponent(new Date(Date.now() - 3600_000).toISOString())}`, {
      method: "DELETE", headers: { Prefer: "return=minimal" },
    });
  } catch { /* 캐시는 실패해도 기능에 영향 없음 */ }
}

export interface TokenRow {
  provider: string;
  access_token: string | null;
  refresh_token: string | null;
  expires_at: string | null;
  refresh_expires_at: string | null;
}

export async function getToken(provider: string): Promise<TokenRow | null> {
  const res = await rest(`api_tokens?provider=eq.${provider}&select=*`);
  if (!res.ok) throw new Error(`token read failed: ${res.status}`);
  const rows = await res.json();
  return rows[0] ?? null;
}

export async function saveToken(row: TokenRow): Promise<void> {
  const res = await rest(`api_tokens?on_conflict=provider`, {
    method: "POST",
    headers: { Prefer: "resolution=merge-duplicates" },
    body: JSON.stringify({ ...row, updated_at: new Date().toISOString() }),
  });
  if (!res.ok) throw new Error(`token save failed: ${res.status} ${await res.text()}`);
}
