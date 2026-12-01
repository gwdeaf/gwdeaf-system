'use strict';
process.env.ENCRYPTION_KEY = 'test-key-test-key-test-key-1234567890';
const { handle, makeContext, Host } = require('../lib/runtime');
const { MemoryDb } = require('../lib/db_memory');
let pass = 0, fail = 0;
const ok = (n, c, x) => { if (c) pass++; else { fail++; console.log('FAIL', n, JSON.stringify(x).slice(0, 500)); } };
(async () => {
  const ctx0 = makeContext(new Host()), S = ctx0.__x.SHEETS, H = ctx0.makeHash_;
  const db = new MemoryDb(S);
  await db.applyOps([{ k: 'insert', t: '회원정보', v: [
    { 아이디: 'cc', 비밀번호: H('ccpw1234'), 지회명: '춘천시지회', 담당자: 'cc', 권한: '지회', 사용여부: 'Y', 최근접속: '', 인쇄설정: '' },
    { 아이디: 'ww', 비밀번호: H('wwpw1234'), 지회명: '원주시지회', 담당자: 'ww', 권한: '지회', 사용여부: 'Y', 최근접속: '', 인쇄설정: '' }] }]);
  const call = (fn, ...a) => handle(db, { fn, args: a });
  const cc = (await call('login', 'cc', 'ccpw1234')).data, ww = (await call('login', 'ww', 'wwpw1234')).data;
  const base = { 지회명: '춘천시지회', 시작일: '2026-03-01', 종료일: '2026-06-30', 총회차: 3, 회당시간: 2, 수준: '초급', 교육구분: '내부', 주관: '지회', 수료기준: 50 };
  // 기관 항목
  let r = await call('saveStuFields', cc.token, [{ 라벨: '생년월일', 유형: '날짜', 필수: true }, { 라벨: '청각장애', 유형: '선택', 선택지: '예,아니오' }, { 라벨: '직업', 유형: '글' }]);
  ok('항목 저장', r.ok && r.data.항목.length === 3 && r.data.항목[0].유형 === '날짜', r);
  r = await call('saveStuFields', cc.token, [{ 라벨: '이름' }]); ok('기본 항목 이름 금지', !r.ok, r);
  r = await call('saveStuFields', cc.token, [{ 라벨: 'A', 유형: '선택', 선택지: '하나' }]); ok('선택지 2개 이상', !r.ok, r);
  r = await call('getStuFields', ww.token); ok('다른 지회 항목은 따로', r.ok && r.data.항목.length === 0, r);
  // 강좌 두 개 + 참여자
  const id1 = (await call('saveCourse', cc.token, Object.assign({ 강좌명: '기초반' }, base))).data.course.강좌ID;
  const id2 = (await call('saveCourse', cc.token, Object.assign({ 강좌명: '중급반', 연도: 2026, 시작일: '2026-09-01', 종료일: '2026-12-01' }, { 지회명: '춘천시지회', 총회차: 3, 회당시간: 2, 수준: '중급', 교육구분: '내부', 주관: '지회', 수료기준: 50 }))).data.course.강좌ID;
  r = await call('addParticipants', cc.token, id1, [{ 이름: '홍길동', 연락처: '010-1111-2222', 성별: '남' }, { 이름: '김연락', 연락처: '' }, { 이름: '이추가', 연락처: '01033334444', 추가정보: { 직업: '교사' } }]);
  ok('참여자 등록(추가정보 포함)', r.ok && r.data.detail.participants.length === 3, r);
  const p3 = r.data.detail.participants.find(p => p.이름 === '이추가');
  ok('추가정보 돌려줌', p3 && p3.추가정보.직업 === '교사', p3);
  ok('상세에 항목', r.data.detail.항목.length === 3, r.data.detail.항목);
  r = await call('addParticipants', cc.token, id2, [{ 이름: '홍길동', 연락처: '01011112222' }, { 이름: '김연락' }]);
  ok('다른 강좌에도 등록', r.ok, r);
  // 수강생 명단
  r = await call('getStudents', cc.token);
  ok('명단 묶음', r.ok && r.data.students.length === 3, r.data && r.data.students);
  const hong = r.data.students.find(s => s.이름 === '홍길동');
  ok('홍길동 강좌 2개', hong && hong.courses.length === 2 && hong.성별 === '남', hong);
  const kim = r.data.students.find(s => s.이름 === '김연락');
  ok('연락처 없는 사람도 묶음', kim && kim.연락처 === '' && kim.courses.length === 2, kim);
  ok('강좌 목록', r.data.courses.length === 2, r.data.courses);
  r = await call('getStudents', ww.token); ok('다른 지회 명단은 안 보임', r.ok && r.data.students.length === 0, r);
  // 수정: 필수 항목 검사
  r = await call('updateParticipant', cc.token, p3.참여자ID, { 이름: '이추가', 연락처: '01033334444', 추가정보: { 직업: '교사' } });
  ok('필수 빠지면 오류', !r.ok && /생년월일/.test(r.error || r.message || JSON.stringify(r)), r);
  r = await call('updateParticipant', cc.token, p3.참여자ID, { 이름: '이추가', 연락처: '01033334444', 추가정보: { 생년월일: '1990-01-02', 청각장애: '예', 직업: '교사' } });
  ok('추가정보 수정', r.ok && r.data.participants.find(p => p.이름 === '이추가').추가정보.청각장애 === '예', r);
  r = await call('updateParticipant', cc.token, p3.참여자ID, { 이름: '이추가', 연락처: '01033334444', 비고: '메모' });
  ok('추가정보 안 보내면 그대로', r.ok && r.data.participants.find(p => p.이름 === '이추가').추가정보.생년월일 === '1990-01-02', r);
  // 회차 날짜
  r = await call('savePlan', cc.token, id1, [{ 회차: 1, 날짜: '2026-03-03' }, { 회차: 2, 강사: '', 날짜: '2026-03-10' }]);
  ok('회차 날짜 저장', r.ok && r.data.rows[0].날짜 === '2026-03-03' && r.data.rows[1].날짜 === '2026-03-10', r);
  r = await call('savePlan', cc.token, id1, [{ 회차: 1, 날짜: '3월3일' }]); ok('날짜 형식 확인', !r.ok, r);
  r = await call('getCourseDetail', cc.token, id1); ok('상세에 회차 날짜', r.ok && r.data.planDates[2] === '2026-03-10', r.data && r.data.planDates);
  // 접수: 기관 항목이 신청서에 붙고, 승인하면 추가정보로
  r = await call('saveApplyLink', cc.token, id2, { 안내: '' }); const tok = r.data.link.token;
  r = await call('applyInfo', tok); ok('신청서에 기관 항목', r.ok && r.data.항목.추가.some(x => x.라벨 === '생년월일' && x.유형 === '날짜' && x.필수), r.data && r.data.항목);
  const oid = r.data.항목.추가.find(x => x.라벨 === '생년월일').id, sid = r.data.항목.추가.find(x => x.라벨 === '청각장애').id;
  r = await call('applySubmit', tok, { 이름: '박신청', 연락처: '010-9999-8888', 동의: true, 답변: {} }); ok('필수 항목 빠지면 접수 안 됨', !r.ok, r);
  r = await call('applySubmit', tok, { 이름: '박신청', 연락처: '010-9999-8888', 동의: true, 답변: { [oid]: '2000-05-05', [sid]: '아니오' } }); ok('접수', r.ok, r);
  const ap = (await call('getApply', cc.token, id2)).data.items.find(x => x.이름 === '박신청');
  r = await call('decideApply', cc.token, id2, [ap.접수ID], '승인'); ok('승인', r.ok, r);
  r = await call('getCourseDetail', cc.token, id2); const pk = r.data.participants.find(p => p.이름 === '박신청');
  ok('승인하면 추가정보로', pk && pk.추가정보.생년월일 === '2000-05-05' && pk.추가정보.청각장애 === '아니오', pk);
  // DB에는 암호문
  const raw = JSON.stringify(await db.loadTable('참여자명단'));
  ok('추가정보 암호화', !raw.includes('2000-05-05') && !raw.includes('교사'), raw.slice(0, 200));
  console.log(`수강생 관리 통과 ${pass} / 실패 ${fail}`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
