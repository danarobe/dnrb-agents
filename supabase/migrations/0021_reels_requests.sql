-- 릴스 대본 담당 (2026-11-20, 사용자 결정 "루틴으로 (API 0원)")
-- 상품 1개 = 1행. 직원이 앱에서 [릴스 대본 부탁]을 누르거나(source=request), 루틴이 새 신상품을 찾으면(source=auto) 생긴다.
-- 클라우드 예약 루틴(구독 사용량)이 하루 3번 reels-agent?action=next로 하나씩 가져가 대본을 쓰고 submit → agent_reports(agent=reels) 1행.
-- anon 정책 없음 → reels-agent 함수(service_role)만 읽고 쓴다.
create table if not exists reels_requests (
  id uuid primary key default gen_random_uuid(),
  product_no integer not null,
  product_name text,
  source text not null default 'request',      -- 'request'(직원 부탁) | 'auto'(새 신상품)
  status text not null default 'queued',       -- queued | working | done | error
  requested_by text,                           -- app_users.id (auto면 null)
  requested_name text,
  report_id uuid references agent_reports (id) on delete set null,
  attempts integer not null default 0,
  error text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  done_at timestamptz
);
create index if not exists reels_requests_status_idx on reels_requests (status, created_at);
create index if not exists reels_requests_product_idx on reels_requests (product_no, created_at desc);
alter table reels_requests enable row level security;
