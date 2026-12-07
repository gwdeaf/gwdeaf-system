-- ============================================================
-- 105. 통역일지: 시트 입력에서 다른 통역사 이름 넣기 + 출력물 '외부' 표시 대상
--  ① interp_set_names : 방금 시트 입력으로 저장한 줄의 통역사 이름을 바꿈
--     (내가 쓴 줄만. 기록한 사람(계정)은 그대로라 내가 고치고 지울 수 있음)
--  ② interp_outside_names : 출력할 때 통역사 칸에 '외부'로 나올 이름 목록
--     - 도협회 소속이고 부서가 '수어문화원'인 직원
--     - 근태 역할이 '근로지원인'인 직원 (도협회·지회 모두)
--  여러 번 실행해도 안전. 표·데이터는 바꾸지 않음.
-- ============================================================

create or replace function interp_set_names(p_ids uuid[], p_names text[]) returns int
language plpgsql security definer set search_path = public as $$
declare m staff_access; i int; n int := 0; nm text;
begin
  m := me();
  if m.id is null then raise exception '등록되지 않았거나 사용이 중지된 계정입니다.'; end if;
  if not has_perm('interp','write') then raise exception '통역일지 입력 권한이 없습니다.'; end if;
  if p_ids is null or p_names is null then return 0; end if;
  for i in 1 .. least(coalesce(array_length(p_ids, 1), 0), coalesce(array_length(p_names, 1), 0), 500) loop
    nm := left(btrim(coalesce(p_names[i], '')), 50);
    if nm = '' then continue; end if;
    update interp_logs set interpreter_name = nm
     where id = p_ids[i] and chapter_id = m.chapter_id and interpreter_email = m.email;
    if found then n := n + 1; end if;
  end loop;
  return n;
end $$;

create or replace function interp_outside_names() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare m staff_access; hq boolean;
begin
  m := me();
  if m.id is null then return '[]'::jsonb; end if;
  select is_hq into hq from chapters where id = m.chapter_id;
  return coalesce((select jsonb_agg(distinct x.nm) from (
      select btrim(s.name) nm from staff_access s
       where s.chapter_id = m.chapter_id and coalesce(hq, false) and coalesce(s.dept, '') like '%수어문화원%' and btrim(coalesce(s.name, '')) <> ''
      union
      select btrim(_att_cell(r.data, 0)) from att_rows r
       where r.chapter_id = m.chapter_id::text and r.sheet = '직원목록' and r.row_no > 1
         and btrim(_att_cell(r.data, 6)) = '근로지원인' and btrim(_att_cell(r.data, 0)) <> ''
    ) x), '[]'::jsonb);
end $$;

revoke all on function interp_set_names(uuid[], text[]), interp_outside_names() from public, anon;
grant execute on function interp_set_names(uuid[], text[]), interp_outside_names() to authenticated;
