// @ts-nocheck
// 구글 드라이브/시트 저장 서버 함수 (Supabase Edge Function 이름: gdrive)
// 필요한 비밀값(Secrets): GOOGLE_SA_KEY = 서비스 계정 JSON 파일 내용 전체, ALLOWED_EMAIL_DOMAINS = gwdeaf.or.kr
// 동작: 로그인한 사람의 '자기 지회' 공유 드라이브에만 저장합니다. (다른 지회·도협회 폴더는 접근 불가)

const SUBFOLDERS = ['출장대장', '월별근태', '연차현황', '운행일지', '교육실적', '공문 작성', '공문 대장'];
const KINDS = SUBFOLDERS.filter((k) => k !== '공문 작성');
// 업무 묶음 → 저장 종류. 묶음마다 다른 드라이브(부서·업무별)로 보낼 수 있음
const GROUPS = { '근태': ['출장대장', '월별근태', '연차현황'], '차량': ['운행일지'], '수어교육': ['교육실적'], '공문': ['공문 작성', '공문 대장'] };
const groupOf = (kind) => Object.keys(GROUPS).find((gk) => GROUPS[gk].includes(kind)) || '';
const DEPT_GROUPS = ['근태', '공문'];   // 부서별로 저장 위치를 나눌 수 있는 업무 (출장대장·연차현황·월별근태·공문)
// 저장 위치 찾기: '업무|부서' → '업무' 순서 (routes._auto 는 업무별 자동 쌓기 켬/끔)
function routeOf(d, kind, dept) {
  const g = groupOf(kind), r = (d && d.routes) || {}, dk = dept ? g + '|' + dept : '';
  const key = dk && typeof r[dk] === 'string' && r[dk] ? dk : (typeof r[g] === 'string' && r[g] ? g : '');
  return { key, id: key ? r[key] : '', byDept: key.indexOf('|') > 0 };
}
// 자동 쌓기: 업무별로 켬/끔 (예전 '자동 쌓기' 한 칸 설정이 꺼져 있으면 전부 끔)
function autoOn(d, kind) {
  if (!d) return true;
  const a = ((d.routes || {})._auto) || {}, g = groupOf(kind);
  if (Object.prototype.hasOwnProperty.call(a, g)) return a[g] !== false;
  return d.auto_append !== false;
}
// 자동 쌓기 시트 구분 이름: 부서별 저장 위치를 쓰면 '출장대장|센터'처럼 부서마다 따로
const sheetKey = (d, kind, dept) => routeOf(d, kind, dept).byDept ? kind + '|' + dept : kind;   // 시트로 저장할 수 있는 종류 ('공문 작성'은 PDF 보관용)
const DRIVE = 'https://www.googleapis.com/drive/v3';
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const CAL = 'https://www.googleapis.com/calendar/v3/calendars';

const b64u = (buf) => {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = ''; for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
};
const enc = (o) => b64u(new TextEncoder().encode(JSON.stringify(o)));

function makeHandler(deps) {
  let tokenCache = null;

  async function googleToken() {
    const now = Math.floor(Date.now() / 1000);
    if (tokenCache && tokenCache.exp - 60 > now) return tokenCache.tok;
    const sa = deps.saKey();
    if (!sa) throw new Error('NO_SA');
    const head = enc({ alg: 'RS256', typ: 'JWT' });
    const claim = enc({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/drive https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/calendar',
      aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
    const pem = String(sa.private_key).replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
    const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
    const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
    const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(head + '.' + claim));
    const r = await deps.fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + head + '.' + claim + '.' + b64u(sig) });
    const j = await r.json();
    if (!j.access_token) throw new Error('구글 인증 실패: ' + (j.error_description || j.error || ''));
    tokenCache = { tok: j.access_token, exp: now + (j.expires_in || 3600) };
    return tokenCache.tok;
  }
  async function g(url, method, body) {
    const tok = await googleToken();
    const r = await deps.fetch(url, { method: method || 'GET', headers: Object.assign({ Authorization: 'Bearer ' + tok }, body ? { 'Content-Type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined });
    const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch (e) {}
    if (!r.ok) { const e = new Error((j.error && j.error.message) || ('구글 오류 ' + r.status)); e.status = r.status; throw e; }
    return j;
  }
  const q = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

  function parseFolderId(s) {
    s = String(s || '').trim();
    let m = s.match(/folders\/([A-Za-z0-9_-]{10,})/) || s.match(/[?&]id=([A-Za-z0-9_-]{10,})/);
    if (m) return m[1];
    return /^[A-Za-z0-9_-]{10,}$/.test(s) ? s : '';
  }

  async function ensureSub(parentId, name) {
    const l = await g(DRIVE + '/files?supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id,name)&orderBy=createdTime&q=' +
      encodeURIComponent("'" + parentId + "' in parents and name='" + q(name) + "' and mimeType='application/vnd.google-apps.folder' and trashed=false"));
    if (l.files && l.files.length) return l.files[0].id;
    const c = await g(DRIVE + '/files?supportsAllDrives=true&fields=id', 'POST', { name, mimeType: 'application/vnd.google-apps.folder', parents: [parentId] });
    return c.id;
  }

  // 하위 폴더 번호 (예전에 연결한 지회는 새 폴더가 없으므로 필요할 때 만들어 둠)
  async function subOf(d, name) {
    const subs = Object.assign({}, d.subfolders || {});
    if (subs[name]) return subs[name];
    if (!subs._root) return null;
    subs[name] = await ensureSub(subs._root, name);
    await deps.saveDrive(Object.assign({}, d, { subfolders: subs }));
    return subs[name];
  }
  // 파일 올리기 (PDF 등). 같은 이름이 이미 있으면 내용을 바꿔 넣음
  async function uploadFile(parentId, name, mime, bytes) {
    const tok = await googleToken();
    const ex = await g(DRIVE + '/files?supportsAllDrives=true&includeItemsFromAllDrives=true&fields=files(id)&q=' +
      encodeURIComponent("'" + parentId + "' in parents and name='" + q(name) + "' and trashed=false"));
    const call = async (url, method, headers, body) => {
      const r = await deps.fetch(url, { method, headers: Object.assign({ Authorization: 'Bearer ' + tok }, headers), body });
      const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch (e) {}
      if (!r.ok) { const e = new Error((j.error && j.error.message) || ('구글 오류 ' + r.status)); e.status = r.status; throw e; }
      return j;
    };
    if (ex.files && ex.files.length) {
      return call('https://www.googleapis.com/upload/drive/v3/files/' + ex.files[0].id + '?uploadType=media&supportsAllDrives=true&fields=id,webViewLink', 'PATCH', { 'Content-Type': mime }, bytes);
    }
    const bd = 'gwdeaf' + Math.random().toString(36).slice(2);
    const te = new TextEncoder();
    const head = te.encode('--' + bd + '\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n' + JSON.stringify({ name, parents: [parentId] }) + '\r\n--' + bd + '\r\nContent-Type: ' + mime + '\r\n\r\n');
    const tail = te.encode('\r\n--' + bd + '--');
    const body = new Uint8Array(head.length + bytes.length + tail.length);
    body.set(head, 0); body.set(bytes, head.length); body.set(tail, head.length + bytes.length);
    return call('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,webViewLink', 'POST', { 'Content-Type': 'multipart/related; boundary=' + bd }, body);
  }

  // ---- 구글 캘린더 (지회 공용 캘린더) ----
  const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
  const addMin = (hm, n) => { const t = Math.min(23 * 60 + 59, +hm.slice(0, 2) * 60 + +hm.slice(3, 5) + n); return String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0'); };
  const addDay = (ymd, n) => { const t = Date.UTC(+ymd.slice(0, 4), +ymd.slice(5, 7) - 1, +ymd.slice(8, 10)) + n * 86400000; return new Date(t).toISOString().slice(0, 10); };
  // 같은 신청이 두 번 들어와도 일정이 중복되지 않도록, 신청 고유값에서 일정 번호를 만듦 (영소문자·숫자 규칙)
  async function eventId(key) {
    const h = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(String(key)));
    return 'g' + Array.from(new Uint8Array(h)).map((x) => x.toString(16).padStart(2, '0')).join('');
  }
  async function calOf(chapterId) {
    const d = await deps.getDrive(chapterId);
    return d && d.calendar_id ? d.calendar_id : '';
  }
  const calUrl = (cal, tail) => CAL + '/' + encodeURIComponent(cal) + (tail || '');

  function cell(v) { return v === null || v === undefined ? '' : (typeof v === 'number' || typeof v === 'boolean') ? v : String(v); }
  function grid(rows) { return (rows || []).map(r => (r || []).map(cell)); }

  // 시트 1개 문서에 여러 탭 쓰기 + 머리글 꾸미기
  async function fillSpreadsheet(id, sheets) {
    const meta = await g(SHEETS + '/' + id + '?fields=sheets(properties(sheetId,title))');
    const first = meta.sheets[0].properties.sheetId;
    const reqs = [];
    sheets.forEach((sh, i) => {
      const title = String(sh.name || ('시트' + (i + 1))).replace(/[\[\]\:\*\?\/\\]/g, ' ').slice(0, 99);
      sh._title = title;
      if (i === 0) reqs.push({ updateSheetProperties: { properties: { sheetId: first, title, gridProperties: { frozenRowCount: 1 } }, fields: 'title,gridProperties.frozenRowCount' } });
      else reqs.push({ addSheet: { properties: { title, gridProperties: { frozenRowCount: 1 } } } });
    });
    const res = await g(SHEETS + '/' + id + ':batchUpdate', 'POST', { requests: reqs });
    const ids = [first];
    (res.replies || []).forEach((rp, i) => { if (i > 0 && rp.addSheet) ids.push(rp.addSheet.properties.sheetId); });
    await g(SHEETS + '/' + id + '/values:batchUpdate', 'POST', { valueInputOption: 'RAW',
      data: sheets.map(sh => ({ range: "'" + sh._title.replace(/'/g, "''") + "'!A1", values: grid(sh.rows) })) });
    const fmt = [];
    sheets.forEach((sh, i) => {
      const sid = ids[i]; if (sid === undefined) return;
      fmt.push({ repeatCell: { range: { sheetId: sid, startRowIndex: 0, endRowIndex: 1 }, cell: { userEnteredFormat: { backgroundColor: { red: 0.86, green: 0.9, blue: 0.95 }, textFormat: { bold: true }, horizontalAlignment: 'CENTER' } }, fields: 'userEnteredFormat(backgroundColor,textFormat,horizontalAlignment)' } });
      (sh.widths || []).forEach((w, c) => fmt.push({ updateDimensionProperties: { range: { sheetId: sid, dimension: 'COLUMNS', startIndex: c, endIndex: c + 1 }, properties: { pixelSize: Math.max(40, Math.round(Number(w) * 9)) }, fields: 'pixelSize' } }));
    });
    if (fmt.length) await g(SHEETS + '/' + id + ':batchUpdate', 'POST', { requests: fmt });
  }

  async function createSpreadsheet(parent, title) {
    const f = await g(DRIVE + '/files?supportsAllDrives=true&fields=id,webViewLink', 'POST', { name: title, mimeType: 'application/vnd.google-apps.spreadsheet', parents: [parent] });
    return f;
  }

  // 로그인한 사람 확인 (구글 로그인 + 등록된 직원)
  async function who(token) {
    const u = await deps.getUser(token);
    if (!u) return null;
    return await deps.staffByEmail(u.email);
  }
  const fail = (status, msg, extra) => ({ status, body: JSON.stringify(Object.assign({ ok: false, msg }, extra || {})) });
  const done = (o) => ({ status: 200, body: JSON.stringify(Object.assign({ ok: true }, o)) });

  async function driveOf(chapterId) {
    const d = await deps.getDrive(chapterId);
    return d && (d.folder_id || (d.dests || []).length) ? d : null;
  }
  // 저장할 폴더: 그 업무에 연결한 드라이브가 있으면 거기, 없으면 기본 드라이브
  async function parentFor(d, kind, dept) {
    if (!d) return null;
    const rt = routeOf(d, kind, dept);
    let dest = rt.id ? (d.dests || []).find((x) => x.id === rt.id) : null;
    if (!dest && !(d.folder_id && d.status === 'ok')) dest = (d.dests || []).find((x) => x.status === 'ok' && x.root);   // 기본 드라이브가 없으면 처음 넣은 드라이브
    if (dest) {
      if (dest.status !== 'ok' || !dest.root) return null;
      dest.subfolders = dest.subfolders || {};
      if (!dest.subfolders[kind]) { dest.subfolders[kind] = await ensureSub(dest.root, kind); await deps.saveDrive({ chapter_id: d.chapter_id, dests: d.dests }); }
      return dest.subfolders[kind];
    }
    return d.folder_id && d.status === 'ok' ? await subOf(d, kind) : null;
  }
  const destView = (d) => ({ dests: ((d && d.dests) || []).map((x) => ({ id: x.id, name: x.name, folder_name: x.folder_name, status: x.status, status_msg: x.status_msg || '' })), routes: (d && d.routes) || {} });
  const canManage = (me, cid) => me.role === 'admin' || (me.role === 'lead' && cid === me.chapter_id);

  async function handle(req) {
    let b; try { b = JSON.parse(req.body || '{}'); } catch (e) { return fail(400, '요청을 읽을 수 없습니다.'); }
    const me = await who(req.token);
    if (!me) return fail(401, '로그인이 필요합니다.', { code: 'auth' });
    const act = b.action;
    try {
      // 연결 상태 (본인 지회 / 관리자는 전체)
      if (act === 'status') {
        const sa = !!deps.saKey();
        let list;
        if (me.role === 'admin') list = await deps.listChapters();
        else list = [{ id: me.chapter_id, name: me.chapter_name }];
        const out = [];
        for (const c of list) {
          const d = await deps.getDrive(c.id);
          const ex = await deps.listExtras(c.id), hid = await deps.listHidden(c.id);
          const extras = ex.map((x) => ({ id: x.id, name: x.name, global: !x.chapter_id, hidden: !!x.chapter_id && hid.indexOf(x.id) >= 0, can_edit: x.chapter_id ? (me.role === 'admin' || me.role === 'lead') : me.role === 'admin' }));
          const depts = deps.listDepts ? await deps.listDepts(c.id) : [];
          out.push({ extras, depts, auto: Object.fromEntries(Object.keys(GROUPS).map((gk) => [gk, autoOn(d, GROUPS[gk][0])])), id: c.id, name: c.name, auto_append: !d || d.auto_append !== false, interp_sheet_id: d ? (d.interp_sheet_id || '') : '', interp_sheet_name: d ? (d.interp_sheet_name || '') : '', calendar_id: d ? (d.calendar_id || '') : '', calendar_name: d ? (d.calendar_name || '') : '', connected: !!(d && ((d.folder_id && d.status === 'ok') || (d.dests || []).some((x) => x.status === 'ok'))), base_ok: !!(d && d.folder_id && d.status === 'ok'), ...destView(d), folder_name: d ? d.folder_name : '', status: d ? d.status : '', status_msg: d ? d.status_msg : '', subfolders: d ? Object.keys(d.subfolders || {}).filter(k => k !== '_root') : [] });
        }
        const globals = (await deps.listExtras(me.chapter_id)).filter((x) => !x.chapter_id).map((x) => ({ id: x.id, name: x.name, calendar_id: me.role === 'admin' ? x.calendar_id : '' }));
        return done({ groups: GROUPS, dept_groups: DEPT_GROUPS, globals, is_admin: me.role === 'admin', sa_ready: sa, sa_email: sa ? deps.saKey().client_email : '', can_connect: me.role === 'admin' || me.role === 'lead', mine: me.chapter_id, chapters: out });
      }
      // 지회 드라이브 연결 (도협회 관리자: 모든 지회 / 지회 담당: 자기 지회)
      if (act === 'connect') {
        if (me.role !== 'admin' && me.role !== 'lead') return fail(403, '지회 담당자 또는 관리자만 연결할 수 있습니다.');
        const cid = Number(b.chapterId || me.chapter_id);
        if (me.role !== 'admin' && cid !== me.chapter_id) return fail(403, '우리 지회만 연결할 수 있습니다.');
        if (!deps.saKey()) return fail(200, '서버에 구글 서비스 계정이 아직 등록되지 않았습니다. (설정 안내서 1단계)', { code: 'no_sa' });
        const fid = parseFolderId(b.folder);
        if (!fid) return fail(200, '주소에서 폴더 ID를 찾지 못했습니다. 드라이브 폴더를 열고 위쪽 주소창의 주소를 그대로 붙여 넣어 주세요.');
        let meta;
        try { meta = await g(DRIVE + '/files/' + fid + '?supportsAllDrives=true&fields=id,name,mimeType,driveId'); }
        catch (e) {
          const msg = e.status === 404 ? '이 폴더에 접근할 수 없습니다. 공유 드라이브 멤버에 서비스 계정(' + deps.saKey().client_email + ')을 "콘텐츠 관리자"로 추가했는지 확인하세요.' : e.message;
          await deps.saveDrive({ chapter_id: cid, folder_id: fid, folder_name: '', subfolders: {}, status: 'error', status_msg: msg, connected_by: me.email });
          return fail(200, msg);
        }
        // 이미 만든 폴더 번호는 기억해 두고 다시 쓴다 (구글 목록이 늦게 반영돼 폴더가 2개 생기는 것 방지)
        const prev = await deps.getDrive(cid);
        const subs = prev && prev.folder_id === fid ? Object.assign({}, prev.subfolders || {}) : {};
        const keep = async (st) => deps.saveDrive({ chapter_id: cid, folder_id: fid, folder_name: meta.name, subfolders: subs, status: st, status_msg: '', connected_by: me.email });
        try {
          if (!subs._root) { subs._root = await ensureSub(fid, '업무시스템'); await keep('working'); }
          for (const n of SUBFOLDERS) { if (!subs[n]) { subs[n] = await ensureSub(subs._root, n); await keep('working'); } }
        } catch (e) {
          const msg = '폴더를 만들 수 없습니다. 서비스 계정 권한이 "콘텐츠 관리자"(또는 편집자)인지 확인하세요. (' + e.message + ')';
          await deps.saveDrive({ chapter_id: cid, folder_id: fid, folder_name: meta.name, subfolders: {}, status: 'error', status_msg: msg, connected_by: me.email });
          return fail(200, msg);
        }
        await deps.saveDrive({ chapter_id: cid, folder_id: fid, folder_name: meta.name, subfolders: subs, status: 'ok', status_msg: '', connected_by: me.email, connected_at: new Date().toISOString() });
        return done({ folder_name: meta.name, subfolders: Object.keys(subs).filter(k => k !== '_root') });
      }
      // ---- 부서·업무별 드라이브: 추가 / 삭제 / 업무 연결 ----
      if (act === 'destAdd' || act === 'destDel' || act === 'destRoute' || act === 'groupAuto') {
        const cid = Number(b.chapterId || me.chapter_id);
        if (!canManage(me, cid)) return fail(403, '지회 담당자 또는 관리자만 바꿀 수 있습니다.');
        const cur = (await deps.getDrive(cid)) || { chapter_id: cid };
        const dests = (cur.dests || []).slice(), routes = Object.assign({}, cur.routes || {});
        if (act === 'destAdd') {
          if (!deps.saKey()) return fail(200, '서버에 구글 서비스 계정이 아직 등록되지 않았습니다.', { code: 'no_sa' });
          const name = String(b.name || '').trim().slice(0, 40);
          if (!name) return fail(200, '드라이브 이름을 적어 주세요. (예: 교육부)');
          if (dests.length >= 20) return fail(200, '드라이브는 20개까지 넣을 수 있습니다.');
          const fid = parseFolderId(b.folder);
          if (!fid) return fail(200, '주소에서 폴더 ID를 찾지 못했습니다. 드라이브를 열고 위쪽 주소창의 주소를 그대로 붙여 넣어 주세요.');
          if (dests.some((x) => x.folder_id === fid)) return fail(200, '이미 넣은 드라이브입니다.');
          let meta, root;
          try { meta = await g(DRIVE + '/files/' + fid + '?supportsAllDrives=true&fields=id,name'); }
          catch (e) { return fail(200, e.status === 404 ? '이 드라이브에 들어갈 수 없습니다. 드라이브 멤버에 시스템 계정(' + deps.saKey().client_email + ')을 "콘텐츠 관리자"로 추가했는지 확인하세요.' : e.message); }
          try { root = await ensureSub(fid, '업무시스템'); }
          catch (e) { return fail(200, '폴더를 만들 수 없습니다. 시스템 계정 권한이 "콘텐츠 관리자"(또는 편집자)인지 확인하세요.'); }
          dests.push({ id: 'd' + Date.now().toString(36), name, folder_id: fid, folder_name: meta.name, root, subfolders: {}, status: 'ok', status_msg: '' });
        } else if (act === 'destDel') {
          const i = dests.findIndex((x) => x.id === b.id); if (i < 0) return fail(200, '드라이브를 찾을 수 없습니다.');
          dests.splice(i, 1);
          for (const rk of Object.keys(routes)) if (rk !== '_auto' && routes[rk] === b.id) {
            const [gk, dp] = rk.split('|'); delete routes[rk];
            await deps.clearSheets(cid, (GROUPS[gk] || []).map((k) => dp ? k + '|' + dp : k));
          }
        } else if (act === 'groupAuto') {   // 업무별 자동 쌓기 켬/끔
          const gk = String(b.group || ''); if (!GROUPS[gk]) return fail(400, '업무가 올바르지 않습니다.');
          routes._auto = Object.assign({}, routes._auto || {}, { [gk]: !!b.on });
        } else {
          const gk = String(b.group || ''); if (!GROUPS[gk]) return fail(400, '업무가 올바르지 않습니다.');
          const dp = String(b.dept || '').trim().slice(0, 40);
          if (dp && DEPT_GROUPS.indexOf(gk) < 0) return fail(400, '이 업무는 부서별로 나눌 수 없습니다.');
          const rk = dp ? gk + '|' + dp : gk;
          const id = String(b.id || '');
          if (id && !dests.some((x) => x.id === id)) return fail(200, '드라이브를 찾을 수 없습니다.');
          if ((routes[rk] || '') !== id) {   // 새 드라이브에 새 시트로 쌓기 시작
            if (id) routes[rk] = id; else delete routes[rk];
            await deps.clearSheets(cid, GROUPS[gk].map((k) => dp ? k + '|' + dp : k));
          }
        }
        await deps.saveDrive({ chapter_id: cid, dests, routes });
        return done(destView({ dests, routes }));
      }
      // ---- 구글 캘린더: 지회 공용 캘린더 연결 / 일정 등록·삭제·조회 ----
      if (act === 'calConnect') {
        if (me.role !== 'admin' && me.role !== 'lead') return fail(403, '지회 담당자 또는 관리자만 연결할 수 있습니다.');
        const cid = Number(b.chapterId || me.chapter_id);
        if (me.role !== 'admin' && cid !== me.chapter_id) return fail(403, '우리 지회만 연결할 수 있습니다.');
        if (!deps.saKey()) return fail(200, '서버에 구글 서비스 계정이 아직 등록되지 않았습니다.', { code: 'no_sa' });
        const calId = String(b.calendarId || '').trim();
        if (!calId || /\s/.test(calId) || /^https?:/i.test(calId)) return fail(200, '캘린더 ID를 붙여 넣어 주세요. (구글 캘린더 → 설정 → 캘린더 통합 → 캘린더 ID)');
        let meta;
        try { meta = await g(calUrl(calId)); }
        catch (e) { return fail(200, e.status === 404 ? '이 캘린더에 접근할 수 없습니다. 캘린더 공유 설정에 서비스 계정(' + deps.saKey().client_email + ')을 "일정 변경 권한"으로 추가했는지 확인하세요.' : e.message); }
        try {   // 쓰기 권한 확인: 시험 일정을 만들었다가 바로 지움
          const t = new Date().toISOString().slice(0, 10);
          const ev = await g(calUrl(calId, '/events'), 'POST', { summary: '연결 확인 (자동 삭제)', start: { date: t }, end: { date: addDay(t, 1) } });
          await g(calUrl(calId, '/events/' + ev.id), 'DELETE');
        } catch (e) { return fail(200, '일정을 만들 수 없습니다. 서비스 계정 권한이 "일정 변경 권한"(편집)인지 확인하세요. (' + e.message + ')'); }
        const cur = (await deps.getDrive(cid)) || { chapter_id: cid };
        await deps.saveDrive(Object.assign({}, cur, { chapter_id: cid, calendar_id: calId, calendar_name: meta.summary || '' }));
        return done({ calendar_name: meta.summary || '' });
      }
      if (act === 'calDisconnect') {
        if (me.role !== 'admin' && me.role !== 'lead') return fail(403, '권한이 없습니다.');
        const cid = Number(b.chapterId || me.chapter_id);
        if (me.role !== 'admin' && cid !== me.chapter_id) return fail(403, '우리 지회만 해제할 수 있습니다.');
        const cur = await deps.getDrive(cid);
        if (cur) await deps.saveDrive(Object.assign({}, cur, { calendar_id: '', calendar_name: '' }));
        return done({});
      }
      // 보기용 캘린더 추가 (지회 담당: 우리 지회용 / 도협회 관리자: 전 지회 공용)
      if (act === 'calExtraAdd') {
        if (me.role !== 'admin' && me.role !== 'lead') return fail(403, '지회 담당자 또는 관리자만 추가할 수 있습니다.');
        if (!deps.saKey()) return fail(200, '서버에 구글 서비스 계정이 아직 등록되지 않았습니다.', { code: 'no_sa' });
        const global = b.scope === 'global';
        if (global && me.role !== 'admin') return fail(403, '전 지회 공용 캘린더는 도협회 관리자만 추가할 수 있습니다.');
        const cid = global ? null : Number(b.chapterId || me.chapter_id);
        if (!global && me.role !== 'admin' && cid !== me.chapter_id) return fail(403, '우리 지회만 추가할 수 있습니다.');
        const calId = String(b.calendarId || '').trim();
        if (!calId || /\s/.test(calId) || /^https?:/i.test(calId)) return fail(200, '캘린더 ID를 붙여 넣어 주세요. (구글 캘린더 → 설정 → 캘린더 통합 → 캘린더 ID)');
        const have = await deps.listExtras(cid || me.chapter_id);
        if (have.some((x) => x.calendar_id === calId && (x.chapter_id || null) === cid)) return fail(200, '이미 추가된 캘린더입니다.');
        let meta;
        try { meta = await g(calUrl(calId)); }
        catch (e) { return fail(200, e.status === 404 ? '이 캘린더에 접근할 수 없습니다. 캘린더 공유 설정에 서비스 계정(' + deps.saKey().client_email + ')을 "모든 일정 세부정보 보기"로 추가했는지 확인하세요.' : e.message); }
        const name = String(b.name || '').trim().slice(0, 40) || meta.summary || '캘린더';
        const row = await deps.saveExtra({ chapter_id: cid, calendar_id: calId, name, created_by: me.email });
        return done({ id: row && row.id, name });
      }
      if (act === 'calExtraDel' || act === 'calExtraShow') {
        const x = await deps.getExtra(Number(b.id));
        if (!x) return fail(200, '캘린더를 찾을 수 없습니다.');
        if (act === 'calExtraDel') {
          if (x.chapter_id ? (me.role !== 'admin' && !(me.role === 'lead' && x.chapter_id === me.chapter_id)) : me.role !== 'admin') return fail(403, '권한이 없습니다.');
          await deps.deleteExtra(x.id);
          return done({});
        }
        // 보기 켜기/끄기: 지회 단위 설정 (지회 담당 · 도협회 관리자)
        if (me.role !== 'admin' && me.role !== 'lead') return fail(403, '지회 담당자 또는 관리자만 바꿀 수 있습니다.');
        const cid = Number(b.chapterId || me.chapter_id);
        if (me.role !== 'admin' && cid !== me.chapter_id) return fail(403, '우리 지회만 바꿀 수 있습니다.');
        if (x.chapter_id && x.chapter_id !== cid) return fail(403, '다른 지회의 캘린더입니다.');
        if (!x.chapter_id && !b.show) return fail(403, '도협회가 정한 전 지회 공용 캘린더는 지회에서 끌 수 없습니다.');
        await deps.setHidden(cid, x.id, !b.show);
        return done({});
      }
      // ---- 내 캘린더 (마이페이지): 각자 서비스 계정에 공유한 구글 캘린더. 본인만 보고 씀 ----
      if (act === 'myCalList') {
        const sa = deps.saKey();
        return done({ sa_email: sa ? sa.client_email : '', list: (await deps.listMyCals(me.email)).map((x) => ({ id: x.id, name: x.name, calendar_id: x.calendar_id, writable: !!x.writable })) });
      }
      if (act === 'myCalAdd' || act === 'myCalCheck') {
        if (!deps.saKey()) return fail(200, '구글 서비스 계정이 아직 설정되지 않았습니다. 관리자에게 문의하세요.');
        const mine = await deps.listMyCals(me.email);
        let calId = String(b.calendarId || '').trim(), row = null;
        if (act === 'myCalCheck') { row = mine.find((x) => String(x.id) === String(b.id)); if (!row) return fail(200, '연결한 캘린더를 찾지 못했습니다.'); calId = row.calendar_id; }
        else {
          if (!calId || /\s/.test(calId) || /^https?:/i.test(calId)) return fail(200, '캘린더 ID를 붙여 넣어 주세요. (구글 캘린더 → 설정 → 내 캘린더 고르기 → 캘린더 통합 → 캘린더 ID)');
          if (mine.some((x) => x.calendar_id === calId)) return fail(200, '이미 연결한 캘린더입니다.');
          if (mine.length >= 30) return fail(200, '캘린더는 30개까지 연결할 수 있습니다.');
        }
        let meta;
        try { meta = await g(calUrl(calId)); }
        catch (e) { return fail(200, e.status === 404 ? '캘린더를 찾을 수 없습니다. 캘린더 공유에 서비스 계정(' + deps.saKey().client_email + ')을 추가했는지, ID가 맞는지 확인해 주세요.' : e.status === 403 ? '캘린더를 볼 권한이 없습니다. 공유 권한을 "일정 변경"으로 해 주세요.' : e.message); }
        let writable = false;   // 연결 확인: 시험 일정을 넣었다가 바로 지움
        try {
          const t = new Date(Date.now() + 9 * 3600000).toISOString().slice(0, 10);
          const ev = await g(calUrl(calId, '/events'), 'POST', { summary: '연결 확인 (자동 삭제)', start: { date: t }, end: { date: addDay(t, 1) } });
          await g(calUrl(calId, '/events/' + ev.id), 'DELETE'); writable = true;
        } catch (e) { writable = false; }
        if (act === 'myCalCheck') { await deps.updateMyCal(row.id, me.email, { writable }); return done({ writable }); }
        const name = String(b.name || '').trim().slice(0, 40) || String(meta.summary || '').slice(0, 40) || '내 캘린더';
        const nr = await deps.saveMyCal({ email: me.email, calendar_id: calId, name, writable });
        return done({ id: nr.id, name, writable });
      }
      if (act === 'myCalDel' || act === 'myCalRename') {
        const row = (await deps.listMyCals(me.email)).find((x) => String(x.id) === String(b.id));
        if (!row) return fail(200, '연결한 캘린더를 찾지 못했습니다.');
        if (act === 'myCalDel') await deps.deleteMyCal(row.id, me.email);
        else { const nm = String(b.name || '').trim().slice(0, 40); if (!nm) return fail(200, '이름을 적어 주세요.'); await deps.updateMyCal(row.id, me.email, { name: nm }); }
        return done({});
      }
      // 일정 조회: 우리 지회 캘린더 + 보기로 켜 둔 캘린더(우리 지회용 · 전 지회 공용) + 내 캘린더를 합쳐서
      if (act === 'calList') {
        if (!deps.saKey()) return fail(200, '구글 캘린더가 아직 연결되지 않았습니다.', { code: 'not_connected' });
        const from = String(b.from || ''), to = String(b.to || '');
        if (!DATE_RE.test(from) || !DATE_RE.test(to)) return fail(400, '기간을 확인해 주세요.');
        const srcs = [];
        const own = await calOf(me.chapter_id);
        if (own) srcs.push({ ci: 0, id: own, name: ((await deps.getDrive(me.chapter_id)) || {}).calendar_name || '우리 지회' });
        const hid = await deps.listHidden(me.chapter_id);   // 전 지회 공용(chapter_id 없음)은 숨김과 상관없이 늘 보임
        for (const x of await deps.listExtras(me.chapter_id)) if (!x.chapter_id || hid.indexOf(x.id) < 0) srcs.push({ ci: x.id, id: x.calendar_id, name: x.name, global: !x.chapter_id });
        for (const x of await deps.listMyCals(me.email)) srcs.push({ ci: 'u' + x.id, id: x.calendar_id, name: x.name, mine: true, w: !!x.writable });   // 내 캘린더: 본인에게만
        if (!srcs.length) return fail(200, '우리 지회 구글 캘린더가 아직 연결되지 않았습니다.', { code: 'not_connected' });
        const failed = [];
        const lists = await Promise.all(srcs.map(async (s) => {
          try {
            const l = await g(calUrl(s.id, '/events?singleEvents=true&orderBy=startTime&maxResults=250&timeMin=' + encodeURIComponent(from + 'T00:00:00+09:00') + '&timeMax=' + encodeURIComponent(to + 'T23:59:59+09:00')));
            return (l.items || []).filter((e) => e.status !== 'cancelled').map((e) => {
              const allDay = !!(e.start && e.start.date);
              const pv = (e.extendedProperties && e.extendedProperties.private) || {};
              const canEdit = s.mine ? s.w : (!s.global && pv.gw === '1' && (pv.by === me.email || me.role === 'admin' || me.role === 'lead'));   // 내 캘린더: 모든 일정 / 지회: 대시보드에서 넣은 일정만 (넣은 사람·지회 담당·관리자)
              return { id: e.id, eid: e.id, edit: canEdit, memo: canEdit ? (pv.m != null ? pv.m : (e.description || '')) : '', who: pv.who || '', ci: s.ci, cal: s.name, title: e.summary || '(제목 없음)', allDay, start: allDay ? e.start.date : (e.start && e.start.dateTime), end: allDay ? addDay(e.end.date, -1) : (e.end && e.end.dateTime), place: e.location || '', link: e.htmlLink || '' };
            });
          } catch (e) { failed.push(s.name + ' (' + (e.status === 404 ? '찾을 수 없거나 공유되지 않음' : e.status === 403 ? '일정 보기 권한 없음 — "모든 일정 세부정보 보기"로 공유 필요' : (e.status || e.message)) + ')'); return []; }
        }));
        const items = [].concat(...lists).sort((a, c) => String(a.start).localeCompare(String(c.start)));
        return done({ calendar_name: srcs.length === 1 ? srcs[0].name : srcs.length + '개 캘린더', cals: srcs.map((s) => ({ ci: s.ci, name: s.name, global: !!s.global, mine: !!s.mine, w: s.mine ? !!s.w : !s.global })), failed, items });
      }
      if (act === 'calAdd' || act === 'calDelete') {
        if (!deps.saKey()) return fail(200, '구글 캘린더가 아직 연결되지 않았습니다.', { code: 'not_connected' });
        const cal = await calOf(me.chapter_id);
        if (!cal) return fail(200, '우리 지회 구글 캘린더가 아직 연결되지 않았습니다.', { code: 'not_connected' });
        if (!b.key) return fail(400, '일정 구분값이 없습니다.');
        const id = await eventId(me.chapter_id + '|' + b.key);
        if (act === 'calDelete') {
          try { await g(calUrl(cal, '/events/' + id), 'DELETE'); }
          catch (e) { if (e.status !== 404 && e.status !== 410) throw e; }
          return done({});
        }
        const start = String(b.start || ''), end = String(b.end || b.start || '');
        if (!DATE_RE.test(start) || !DATE_RE.test(end) || end < start) return fail(200, '일정 날짜가 올바르지 않습니다.');
        const body = { summary: String(b.title || '').slice(0, 200) || '일정', description: String(b.description || '').slice(0, 1000), start: { date: start }, end: { date: addDay(end, 1) }, status: 'confirmed' };
        if (b.place) body.location = String(b.place).slice(0, 200);
        // 같은 날짜에 이미 직접 넣어 둔 같은 사람의 휴가·출장 일정이 있으면 새로 넣지 않음 (일정 두 개 방지)
        const who = String(b.title || '').match(/^\[(휴가|출장)\]\s*([^\s·]+)/);
        if (who) {
          const kw = who[1] === '휴가' ? /휴가|연차|반차|월차|병가|휴무|공가|경조|시수/ : /출장/;
          try {
            const l = await g(calUrl(cal, '/events?singleEvents=true&maxResults=100&timeMin=' + encodeURIComponent(start + 'T00:00:00+09:00') + '&timeMax=' + encodeURIComponent(end + 'T23:59:59+09:00')));
            const dup = (l.items || []).find((e) => e.status !== 'cancelled' && e.id !== id && String(e.summary || '').indexOf(who[2]) >= 0 && kw.test(String(e.summary || '')));
            if (dup) return done({ skipped: true, msg: '캘린더에 이미 같은 일정(' + String(dup.summary || '').slice(0, 40) + ')이 있어 새로 넣지 않았습니다.' });
          } catch (e) { /* 확인이 안 되면 그냥 넣음 */ }
        }
        try { await g(calUrl(cal, '/events'), 'POST', Object.assign({ id }, body)); }
        catch (e) {
          if (e.status !== 409) throw e;
          await g(calUrl(cal, '/events/' + id), 'PUT', body);   // 같은 신청의 수정 → 일정 갱신
        }
        return done({});
      }
      // ---- 대시보드 일정 넣기·고치기·지우기 (직원 모두 넣기 · 고치기는 넣은 사람·지회 담당·관리자) ----
      if (act === 'calUserSave' || act === 'calUserDelete') {
        if (!deps.saKey()) return fail(200, '구글 캘린더가 아직 연결되지 않았습니다.', { code: 'not_connected' });
        const mineCal = /^u\d+$/.test(String(b.ci || ''));
        const ci = mineCal ? 0 : Number(b.ci || 0);
        let calId = '';
        if (mineCal) { const x = (await deps.listMyCals(me.email)).find((y) => 'u' + y.id === String(b.ci)); if (x) calId = x.calendar_id; }
        else if (!ci) calId = await calOf(me.chapter_id);
        else { const x = await deps.getExtra(ci); if (x && x.chapter_id === me.chapter_id) calId = x.calendar_id; }
        if (!calId) return fail(200, '이 캘린더에는 일정을 넣을 수 없습니다. (우리 지회 캘린더·내 캘린더만 가능)');
        const eid = String(b.eid || '');
        if (eid && mineCal && act === 'calUserDelete') { try { await g(calUrl(calId, '/events/' + encodeURIComponent(eid)), 'DELETE'); } catch (e) { if (e.status === 403) return fail(200, '이 캘린더의 일정을 지울 권한이 없습니다. 공유 권한을 "일정 변경"으로 해 주세요.'); if (e.status !== 404 && e.status !== 410) throw e; } return done({}); }
        if (eid && !mineCal) {   // 고치기·지우기: 대시보드에서 넣은 일정만
          let ev;
          try { ev = await g(calUrl(calId, '/events/' + encodeURIComponent(eid))); } catch (e) { return fail(200, e.status === 404 ? '일정을 찾을 수 없습니다. (이미 지워졌을 수 있어요)' : e.message); }
          const pv = (ev.extendedProperties && ev.extendedProperties.private) || {};
          if (pv.gw !== '1') return fail(403, '구글 캘린더에서 직접 넣은 일정은 구글 캘린더에서 고쳐 주세요.');
          if (pv.by !== me.email && me.role !== 'admin' && me.role !== 'lead') return fail(403, '넣은 사람이나 지회 담당자만 고칠 수 있습니다.');
          if (act === 'calUserDelete') { try { await g(calUrl(calId, '/events/' + encodeURIComponent(eid)), 'DELETE'); } catch (e) { if (e.status !== 404 && e.status !== 410) throw e; } return done({}); }
        } else if (act === 'calUserDelete') return fail(400, '지울 일정이 없습니다.');
        const title = String(b.title || '').trim().slice(0, 200);
        const start = String(b.start || ''), end = String(b.end || b.start || '');
        if (!title) return fail(200, '일정 제목을 적어 주세요.');
        if (!DATE_RE.test(start) || !DATE_RE.test(end) || end < start) return fail(200, '날짜를 확인해 주세요. (끝나는 날이 시작일보다 빠를 수 없어요)');
        const TM = /^([01]\d|2[0-3]):[0-5]\d$/;
        const allDay = !!b.allDay || !TM.test(String(b.t1 || ''));
        let t2 = String(b.t2 || '');
        if (!allDay && !TM.test(t2)) t2 = String(b.t1);
        if (!allDay && end === start && t2 < String(b.t1)) return fail(200, '끝나는 시간이 시작 시간보다 빠릅니다.');
        const memo = String(b.memo || '').slice(0, 900);
        const who = (Array.isArray(b.who) ? b.who : String(b.who || '').split(',')).map((x) => String(x || '').trim().slice(0, 20)).filter(Boolean).filter((x, i, a) => a.indexOf(x) === i).slice(0, 30);
        const body = { summary: title, location: String(b.place || '').slice(0, 200), description: (memo + (who.length ? (memo ? '\n\n' : '') + '참여: ' + who.join(', ') : '')).slice(0, 1500),
          start: allDay ? { date: start } : { dateTime: start + 'T' + b.t1 + ':00+09:00', timeZone: 'Asia/Seoul' },
          end: allDay ? { date: addDay(end, 1) } : { dateTime: end + 'T' + (t2 === b.t1 && end === start ? addMin(t2, 60) : t2) + ':00+09:00', timeZone: 'Asia/Seoul' },
          extendedProperties: { private: { gw: '1', by: me.email, who: who.join(',').slice(0, 1000), m: memo } } };
        try {
          if (eid && mineCal) {   /* PATCH는 칸을 합치므로 종일↔시간 바꿀 때 반대쪽 값을 비움 */
            const nul = (o) => o.date ? Object.assign({ dateTime: null, timeZone: null }, o) : Object.assign({ date: null }, o);
            await g(calUrl(calId, '/events/' + encodeURIComponent(eid)), 'PATCH', Object.assign({}, body, { start: nul(body.start), end: nul(body.end) }));
          }   // 내 캘린더: 고친 칸만 바꿈 (반복·참석자 등은 그대로)
          else if (eid) {
            const cur = await g(calUrl(calId, '/events/' + encodeURIComponent(eid)));
            body.extendedProperties.private.by = ((cur.extendedProperties || {}).private || {}).by || me.email;   // 처음 넣은 사람 유지
            await g(calUrl(calId, '/events/' + encodeURIComponent(eid)), 'PUT', body);
          } else await g(calUrl(calId, '/events'), 'POST', body);
        } catch (e) {
          if (e.status === 403 || e.status === 404) return fail(200, '이 캘린더에 일정을 넣을 권한이 없습니다. 캘린더 공유에 서비스 계정(' + deps.saKey().client_email + ')을 "일정 변경" 권한으로 추가해 주세요.');
          throw e;
        }
        return done({});
      }
      // ---- 통역일지: 기존 구글 시트('통역' 탭)에 이어 쓰기 ----
      if (act === 'interpSheetConnect') {
        if (me.role !== 'admin' && me.role !== 'lead') return fail(403, '지회 담당자 또는 관리자만 연결할 수 있습니다.');
        const cid = Number(b.chapterId || me.chapter_id);
        if (me.role !== 'admin' && cid !== me.chapter_id) return fail(403, '우리 지회만 연결할 수 있습니다.');
        if (!deps.saKey()) return fail(200, '서버에 구글 서비스 계정이 아직 등록되지 않았습니다.', { code: 'no_sa' });
        const raw = String(b.sheet || '').trim();
        const m = raw.match(/spreadsheets\/d\/([A-Za-z0-9_-]{10,})/) || (/^[A-Za-z0-9_-]{20,}$/.test(raw) ? [0, raw] : null);
        if (!m) return fail(200, '구글 시트 주소를 붙여 넣어 주세요.');
        let meta;
        try { meta = await g(SHEETS + '/' + m[1] + '?fields=properties.title,sheets.properties.title'); }
        catch (e) { return fail(200, (e.status === 404 || e.status === 403) ? '이 시트에 접근할 수 없습니다. 시트 공유에 서비스 계정(' + deps.saKey().client_email + ')을 "편집자"로 추가했는지 확인하세요.' : e.message); }
        const tab = String(b.tab || '통역').trim() || '통역';
        const tabs = ((meta.sheets || []).map((x) => x.properties && x.properties.title));
        if (tabs.indexOf(tab) < 0) return fail(200, "시트에 '" + tab + "' 탭이 없습니다. (있는 탭: " + tabs.join(', ') + ')');
        let canEdit = false;   // 쓰기 권한 확인: 드라이브가 알려 주는 '편집 가능' 여부
        try { const f = await g(DRIVE + '/files/' + m[1] + '?supportsAllDrives=true&fields=capabilities(canEdit)'); canEdit = !!(f.capabilities && f.capabilities.canEdit); }
        catch (e) { return fail(200, '시트 권한을 확인하지 못했습니다. (' + e.message + ')'); }
        if (!canEdit) return fail(200, '시트를 수정할 수 없습니다. 시트 공유에서 서비스 계정(' + deps.saKey().client_email + ')을 "편집자"로 바꿔 주세요.');
        const cur = (await deps.getDrive(cid)) || { chapter_id: cid };
        await deps.saveDrive(Object.assign({}, cur, { chapter_id: cid, interp_sheet_id: m[1], interp_sheet_name: tab }));
        return done({ title: (meta.properties && meta.properties.title) || '', tab });
      }
      if (act === 'interpSheetDisconnect') {
        if (me.role !== 'admin' && me.role !== 'lead') return fail(403, '권한이 없습니다.');
        const cid = Number(b.chapterId || me.chapter_id);
        if (me.role !== 'admin' && cid !== me.chapter_id) return fail(403, '우리 지회만 해제할 수 있습니다.');
        const cur = await deps.getDrive(cid);
        if (cur) await deps.saveDrive(Object.assign({}, cur, { interp_sheet_id: '', interp_sheet_name: '' }));
        return done({});
      }
      // 시트 쓰기 오류를 알기 쉬운 말로 (보호된 칸·드롭다운 제한·탭 없음·권한)
      const sheetErr = (e, tab) => {
        const m = String((e && e.message) || ''), sa = deps.saKey() ? deps.saKey().client_email : '서비스 계정';
        if (/protected/i.test(m)) return "'" + tab + "' 탭(또는 일부 칸)에 보호가 걸려 있어 쓸 수 없습니다. 구글 시트 → 데이터 → 시트 및 범위 보호에서 보호를 풀거나, 수정 허용에 " + sa + ' 을(를) 넣어 주세요.';
        if (/validation|violat/i.test(m)) return '시트 칸에 드롭다운(데이터 확인) 제한이 있어 값이 거부되었습니다. 그 칸의 데이터 확인에서 "입력 거부"를 "경고 표시"로 바꾸거나 목록에 값을 추가해 주세요. (' + m + ')';
        if (/Unable to parse range/i.test(m)) return "시트에 '" + tab + "' 탭이 없습니다. 탭 이름을 확인해 주세요.";
        if (e && e.status === 403) return '시트를 수정할 권한이 없습니다. 시트 공유에서 ' + sa + ' 을(를) "편집자"로 해 주세요.';
        return '구글 시트에 쓰지 못했습니다: ' + m;
      };
      // 한 줄 쓰기 — 시트 줄이 모자라면(grid limits) 줄을 200개 늘린 뒤 다시 씀
      const putRow = async (sid, tab, range, vals) => {
        const url = SHEETS + '/' + sid + '/values/' + encodeURIComponent("'" + tab.replace(/'/g, "''") + "'!" + range) + '?valueInputOption=USER_ENTERED';
        try { await g(url, 'PUT', { values: [vals] }); }
        catch (e) {
          if (!/exceeds grid limits/i.test(String(e.message || ''))) throw e;
          const meta = await g(SHEETS + '/' + sid + '?fields=sheets.properties(sheetId,title)');
          const sh = (meta.sheets || []).map((x) => x.properties).filter((x) => x && x.title === tab)[0];
          if (!sh) throw e;
          await g(SHEETS + '/' + sid + ':batchUpdate', 'POST', { requests: [{ appendDimension: { sheetId: sh.sheetId, dimension: 'ROWS', length: 200 } }] });
          await g(url, 'PUT', { values: [vals] });
        }
      };
      // 저장된 통역일지 1건을 시트에 쓴다 (내용은 서버 DB에서 읽음 — 본인이 방금 저장한 건만)
      if (act === 'interpAppend') {
        const log = await deps.getInterpLog(String(b.id || ''));
        if (!log || log.chapter_id !== me.chapter_id || String(log.interpreter_email).toLowerCase() !== me.email.toLowerCase()) return fail(200, '기록을 찾을 수 없습니다.');
        if (log.sheet_status === 'ok') return done({ skipped: true });
        const d = await deps.getDrive(me.chapter_id);
        if (!d || !d.interp_sheet_id) { await deps.markInterp(log.id, 'skip'); return done({ skipped: true, code: 'not_connected' }); }
        if (!deps.saKey()) { await deps.markInterp(log.id, 'skip'); return done({ skipped: true, code: 'not_connected' }); }
        const tab = d.interp_sheet_name || '통역';
        const A = "'" + tab.replace(/'/g, "''") + "'!";
        const safe = (v) => { v = String(v == null ? '' : v); return /^[=+\-@]/.test(v) ? "'" + v : v; };
        try {
          const col = await g(SHEETS + '/' + d.interp_sheet_id + '/values/' + encodeURIComponent(A + 'F4:F'));
          const vals = col.values || [];
          let n = vals.length, i;
          for (i = 0; i < vals.length; i++) { if (!vals[i] || vals[i][0] === '' || vals[i][0] == null) { n = i; break; } }
          const row = 4 + n;
          const rowVals = [log.log_date, log.start_time, log.end_time, log.type, log.method, log.client, log.location, log.category, log.way, log.target,
            Number(log.deaf_count) || 0, Number(log.hearing_count) || 0, log.content, log.interpreter_name].map((v, k) => (k === 10 || k === 11) ? v : safe(v));
          await putRow(d.interp_sheet_id, tab, 'F' + row + ':S' + row, rowVals);
          await deps.markInterp(log.id, 'ok');
          return done({ row });
        } catch (e) {
          await deps.markInterp(log.id, 'error');
          return fail(200, sheetErr(e, tab), { code: 'sheet_error' });
        }
      }
      // 상담일지 → 통역 시트와 같은 파일의 '상담' 탭 B~N열 빈 줄에 기록
      if (act === 'counselAppend') {
        const log = await deps.getCounselLog(String(b.id || ''));
        if (!log || log.chapter_id !== me.chapter_id || String(log.counselor_email).toLowerCase() !== me.email.toLowerCase()) return fail(200, '기록을 찾을 수 없습니다.');
        if (log.sheet_status === 'ok') return done({ skipped: true });
        const d = await deps.getDrive(me.chapter_id);
        if (!d || !d.interp_sheet_id || !deps.saKey()) { await deps.markCounsel(log.id, 'skip'); return done({ skipped: true, code: 'not_connected' }); }
        const A = "'상담'!";
        const safe = (v) => { v = String(v == null ? '' : v); return /^[=+\-@]/.test(v) ? "'" + v : v; };
        try {
          const col = await g(SHEETS + '/' + d.interp_sheet_id + '/values/' + encodeURIComponent(A + 'B3:B'));
          const vals = col.values || [];
          let n = vals.length, i;
          for (i = 0; i < vals.length; i++) { if (!vals[i] || vals[i][0] === '' || vals[i][0] == null) { n = i; break; } }
          const row = 3 + n;
          const rowVals = [log.log_date, log.log_time, log.counselor_name, log.client, log.content, log.place, log.gubun, log.ctype,
            Number(log.people) || 0, log.kind, log.method, log.target, log.note].map((v, k) => k === 8 ? v : safe(v));
          await putRow(d.interp_sheet_id, '상담', 'B' + row + ':N' + row, rowVals);
          await deps.markCounsel(log.id, 'ok');
          return done({ row });
        } catch (e) {
          await deps.markCounsel(log.id, 'error');
          return fail(200, sheetErr(e, '상담'), { code: 'sheet_error' });
        }
      }
      // 자동 쌓기 켜기/끄기 (지회 담당 · 도협회 관리자)
      if (act === 'setAuto') {
        if (me.role !== 'admin' && me.role !== 'lead') return fail(403, '권한이 없습니다.');
        const cid = Number(b.chapterId || me.chapter_id);
        if (me.role !== 'admin' && cid !== me.chapter_id) return fail(403, '우리 지회만 바꿀 수 있습니다.');
        const cur = await deps.getDrive(cid);
        if (!cur) return fail(200, '먼저 드라이브를 연결해 주세요.');
        await deps.saveDrive(Object.assign({}, cur, { auto_append: !!b.on }));
        return done({ auto_append: !!b.on });
      }
      if (act === 'disconnect') {
        if (me.role !== 'admin' && me.role !== 'lead') return fail(403, '권한이 없습니다.');
        const cid = Number(b.chapterId || me.chapter_id);
        if (me.role !== 'admin' && cid !== me.chapter_id) return fail(403, '우리 지회만 해제할 수 있습니다.');
        await deps.saveDrive({ chapter_id: cid, folder_id: '', folder_name: '', subfolders: {}, status: '', status_msg: '', connected_by: me.email, connected_at: null });
        return done({});
      }
      // 아래부터는 '내 지회' 드라이브에만 저장
      // 공문 PDF를 '공문 작성/연도' 폴더에 보관
      if (act === 'savePdf') {
        if (!deps.saKey()) return fail(200, '구글 드라이브가 아직 연결되지 않았습니다. 지회 담당자에게 문의하세요.', { code: 'not_connected' });
        const d = await driveOf(me.chapter_id);
        const parent = await parentFor(d, '공문 작성', String(b.dept || ''));
        if (!parent) return fail(200, '우리 지회 구글 드라이브가 아직 연결되지 않았습니다. 지회 담당자에게 문의하세요.', { code: 'not_connected' });
        const b64 = String(b.pdf || '');
        if (!b64) return fail(200, '저장할 PDF가 없습니다.');
        if (b64.length > 14000000) return fail(200, 'PDF가 너무 큽니다. (약 10MB 이하)');
        let bytes; try { const bin = atob(b64); bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i); } catch (e) { return fail(200, 'PDF 내용을 읽을 수 없습니다.'); }
        if (bytes.length < 5 || String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) !== '%PDF') return fail(200, 'PDF 파일이 아닙니다.');
        let name = String(b.filename || '공문').replace(/\.pdf$/i, '').replace(/[\\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || '공문';
        const year = Number(b.year) || new Date().getFullYear();
        const folder = await ensureSub(parent, year + '년');
        const f = await uploadFile(folder, name + '.pdf', 'application/pdf', bytes);
        return done({ url: f.webViewLink || ('https://drive.google.com/file/d/' + f.id + '/view'), name: name + '.pdf' });
      }
      if (act === 'saveSheet' || act === 'append') {
        if (!KINDS.includes(b.kind)) return fail(400, '저장 종류가 올바르지 않습니다.');
        if (!deps.saKey()) return fail(200, '구글 드라이브가 아직 연결되지 않았습니다. 지회 담당자에게 문의하세요.', { code: 'not_connected' });
        const d = await driveOf(me.chapter_id);
        const dept = String(b.dept || '').trim();
        if (act === 'append' && !autoOn(d, b.kind)) return done({ skipped: true });   // 이 업무는 자동 쌓기를 껐음
        const parent = await parentFor(d, b.kind, dept);
        if (!parent) return fail(200, '우리 지회 구글 드라이브가 아직 연결되지 않았습니다. 지회 담당자에게 문의하세요.', { code: 'not_connected' });
        if (act === 'saveSheet') {
          const sheets = (b.sheets || []).slice(0, 20);
          if (!sheets.length || !sheets[0].rows || !sheets[0].rows.length) return fail(200, '저장할 내용이 없습니다.');
          if (sheets.reduce((n, s) => n + (s.rows || []).length, 0) > 20000) return fail(200, '한 번에 저장하기에 너무 많습니다. 기간을 줄여 주세요.');
          const f = await createSpreadsheet(parent, String(b.title || b.kind).slice(0, 120));
          await fillSpreadsheet(f.id, sheets);
          return done({ url: f.webViewLink || ('https://docs.google.com/spreadsheets/d/' + f.id) });
        }
        // 자동 쌓기: 연도별 시트 1개에 이어 붙임
        const year = Number(b.year) || new Date().getFullYear();
        const rows = grid(b.rows);
        if (!rows.length) return fail(200, '추가할 내용이 없습니다.');
        const skey = sheetKey(d, b.kind, dept);
        let row = await deps.getSheetRow(me.chapter_id, skey, year);
        let sid = row && row.sheet_id, created = false;
        if (!sid) {
          const f = await createSpreadsheet(parent, (String(b.title || (b.kind + ' ' + year)) + (skey !== b.kind ? ' (' + dept + ')' : '')).slice(0, 120));
          sid = f.id; created = true;
          await fillSpreadsheet(sid, [{ name: b.sheetName || b.kind, rows: [b.header || []], widths: b.widths || [] }]);
          await deps.saveSheetRow({ chapter_id: me.chapter_id, kind: skey, year, sheet_id: sid });
        }
        const tab = String(b.sheetName || b.kind).replace(/[\[\]\:\*\?\/\\]/g, ' ').slice(0, 99);
        await g(SHEETS + '/' + sid + "/values/" + encodeURIComponent("'" + tab.replace(/'/g, "''") + "'!A1") + ':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS', 'POST', { values: rows });
        return done({ url: 'https://docs.google.com/spreadsheets/d/' + sid, created });
      }
      return fail(400, '알 수 없는 요청입니다.');
    } catch (e) {
      if (e && e.message === 'NO_SA') return fail(200, '구글 드라이브가 아직 연결되지 않았습니다.', { code: 'not_connected' });
      return fail(200, '저장하지 못했습니다: ' + (e && e.message || e));
    }
  }
  return { handle, _parseFolderId: parseFolderId };
}

// ==== 실행부 (Supabase에서만 동작) ====
import { createClient } from 'npm:@supabase/supabase-js@2';
const __sb = createClient(Deno.env.get('SUPABASE_URL'), Deno.env.get('SUPABASE_SERVICE_ROLE_KEY'), { auth: { persistSession: false } });
const __DOM = String(Deno.env.get('ALLOWED_EMAIL_DOMAINS') || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
let __sa = null;
try { const raw = Deno.env.get('GOOGLE_SA_KEY'); if (raw) __sa = JSON.parse(raw); } catch (e) { __sa = null; }
const __h = makeHandler({
  fetch: (u, o) => fetch(u, o),
  saKey: () => __sa,
  async getUser(token) {
    if (!token) return null;
    const r = await __sb.auth.getUser(token);
    const u = r && r.data && r.data.user; if (!u) return null;
    const gi = (u.identities || []).filter(i => i.provider === 'google')[0];
    const em = gi && gi.identity_data && gi.identity_data.email;
    if (!em || gi.identity_data.email_verified === false) return null;
    const lower = String(em).toLowerCase();
    if (__DOM.length && __DOM.indexOf(lower.split('@')[1]) < 0) return null;
    return { email: lower };
  },
  async staffByEmail(email) {
    const r = await __sb.from('staff_access').select('id,email,name,chapter_id,role,active,chapters(name,is_hq)').ilike('email', email).eq('active', true).limit(1);
    const s = r.data && r.data[0]; if (!s) return null;
    let role = s.role;
    if (role === 'staff') {   // 공동 관리자(직원·권한 관리 권한)는 우리 지회 드라이브·캘린더 연결을 지회 담당자처럼 할 수 있음
      const g = await __sb.from('staff_grants').select('perm').eq('staff_id', s.id).eq('system', 'core').eq('perm', 'manage_staff').limit(1);
      if (g.data && g.data.length) role = 'lead';
    }
    return { email: s.email, name: s.name, role, chapter_id: s.chapter_id, chapter_name: s.chapters && s.chapters.name, is_hq: !!(s.chapters && s.chapters.is_hq) };
  },
  async listChapters() { const r = await __sb.from('chapters').select('id,name,is_hq').order('is_hq', { ascending: false }).order('name'); return r.data || []; },
  async getDrive(cid) { const r = await __sb.from('chapter_drive').select('*').eq('chapter_id', cid).maybeSingle(); return r.data || null; },
  async saveDrive(row) { const r = await __sb.from('chapter_drive').upsert(row); if (r.error) throw new Error(r.error.message); },
  async listExtras(cid) { const r = await __sb.from('calendar_extra').select('*').or('chapter_id.is.null,chapter_id.eq.' + Number(cid)).order('id'); return r.data || []; },
  async getExtra(id) { const r = await __sb.from('calendar_extra').select('*').eq('id', id).maybeSingle(); return r.data || null; },
  async saveExtra(row) { const r = await __sb.from('calendar_extra').insert(row).select().single(); if (r.error) throw new Error(r.error.message); return r.data; },
  async deleteExtra(id) { const r = await __sb.from('calendar_extra').delete().eq('id', id); if (r.error) throw new Error(r.error.message); },
  async listMyCals(email) { const r = await __sb.from('user_calendars').select('*').eq('email', String(email).toLowerCase()).order('id'); return r.data || []; },
  async saveMyCal(row) { const r = await __sb.from('user_calendars').insert(Object.assign({}, row, { email: String(row.email).toLowerCase() })).select().single(); if (r.error) throw new Error(r.error.message); return r.data; },
  async updateMyCal(id, email, patch) { const r = await __sb.from('user_calendars').update(patch).eq('id', id).eq('email', String(email).toLowerCase()); if (r.error) throw new Error(r.error.message); },
  async deleteMyCal(id, email) { const r = await __sb.from('user_calendars').delete().eq('id', id).eq('email', String(email).toLowerCase()); if (r.error) throw new Error(r.error.message); },
  async listHidden(cid) { const r = await __sb.from('calendar_hidden').select('extra_id').eq('chapter_id', cid); return (r.data || []).map((x) => x.extra_id); },
  async setHidden(cid, id, hidden) {
    const r = hidden ? await __sb.from('calendar_hidden').upsert({ chapter_id: cid, extra_id: id }) : await __sb.from('calendar_hidden').delete().eq('chapter_id', cid).eq('extra_id', id);
    if (r.error) throw new Error(r.error.message);
  },
  async getInterpLog(id) { if (!/^[0-9a-f-]{36}$/i.test(id)) return null; const r = await __sb.from('interp_logs').select('*').eq('id', id).maybeSingle(); return r.data || null; },
  async getCounselLog(id) { if (!/^[0-9a-f-]{36}$/i.test(id)) return null; const r = await __sb.from('counsel_logs').select('*').eq('id', id).maybeSingle(); return r.data || null; },
  async markCounsel(id, st) { await __sb.from('counsel_logs').update({ sheet_status: st }).eq('id', id); },
  async markInterp(id, st) { await __sb.from('interp_logs').update({ sheet_status: st }).eq('id', id); },
  async listDepts(cid) { const r = await __sb.from('chapter_depts').select('name,sort').eq('chapter_id', cid).order('sort').order('name'); return (r.data || []).map((x) => x.name); },
  async getSheetRow(cid, kind, year) { const r = await __sb.from('drive_sheets').select('*').eq('chapter_id', cid).eq('kind', kind).eq('year', year).maybeSingle(); return r.data || null; },
  async clearSheets(cid, kinds) { if (kinds && kinds.length) await __sb.from('drive_sheets').delete().eq('chapter_id', cid).in('kind', kinds); },
  async saveSheetRow(row) { const r = await __sb.from('drive_sheets').upsert(row); if (r.error) throw new Error(r.error.message); },
});
const __CORS = { 'Access-Control-Allow-Origin': Deno.env.get('ALLOWED_ORIGIN') || '*', 'Access-Control-Allow-Headers': 'authorization, content-type, apikey, x-client-info', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Content-Type': 'application/json; charset=utf-8' };
Deno.serve(async req => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: __CORS });
  try {
    const token = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
    const r = await __h.handle({ token, body: await req.text() });
    return new Response(r.body, { status: r.status, headers: __CORS });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, msg: '서버 오류: ' + (e && e.message || e) }), { status: 500, headers: __CORS });
  }
});
