-- ============================================================
-- 106. 내 캘린더 연결 (마이페이지 → 📅 내 캘린더)
--  직원 각자 자기 구글 캘린더를 서비스 계정에 공유하고 캘린더 ID를 넣으면
--  대시보드 '내 일정'에 함께 보이고, 거기서 일정을 넣고 고칠 수 있음.
--  - 이 표는 gdrive 함수(서버)만 읽고 씀. 화면(브라우저)에서는 직접 못 봄.
--  - 다른 사람의 캘린더는 보이지 않음 (내 계정으로 연결한 것만).
--  여러 번 실행해도 안전. 기존 표·데이터는 건드리지 않음.
-- ============================================================

create table if not exists user_calendars (
  id          bigserial primary key,
  email       text not null,                 -- 연결한 직원 구글 계정 (소문자)
  calendar_id text not null,                 -- 구글 캘린더 ID (기본 캘린더는 내 구글 계정 주소)
  name        text not null default '',      -- 화면에 보일 이름
  writable    boolean not null default false, -- 서비스 계정이 '일정 변경' 권한을 받았는지
  created_at  timestamptz not null default now(),
  unique (email, calendar_id)
);
create index if not exists user_calendars_email on user_calendars (lower(email));

alter table user_calendars enable row level security;
revoke all on user_calendars from anon, authenticated;
