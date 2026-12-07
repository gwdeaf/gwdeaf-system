'use strict';
// 명함 공유 API
//  · GET  /api/card?token=…   공유 페이지(/c/토큰)가 부름. 로그인 없이 열림 → 서버에서 service role 로 읽음
//      끈 링크·기간 지난 링크·사용 중지된 직원의 링크는 404
//      사진·로고는 열 때마다 새로 만든 서명 URL(10분) 로 줌
//  · POST /api/card  (로그인 필요: Authorization: Bearer <로그인 토큰>)
//      { action: 'link' }        내 공유 링크 (켜진 것이 있으면 그대로, 없으면 새로 만듦)
//      { action: 'new' }         기존 링크를 모두 끄고 새 링크 만들기
//      { action: 'list' }        내 링크 목록
//      { action: 'revoke', token } / { action: 'revoke_all' }   공유 중지
//  환경변수: SUPABASE_URL, SUPABASE_SERVICE_KEY, ALLOWED_EMAIL_DOMAINS  (키 값은 코드에 넣지 않음)
const crypto = require('crypto');

const BASE = () => String(process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const KEY = () => process.env.SUPABASE_SERVICE_KEY || '';
const DOMAINS = () => String(process.env.ALLOWED_EMAIL_DOMAINS || 'gwdeaf.or.kr').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const TOKEN_RE = /^[a-f0-9]{32}$/;
const BUCKET = 'card-assets';

function sh(extra) { return Object.assign({ apikey: KEY(), Authorization: 'Bearer ' + KEY() }, extra || {}); }
async function sbFetch(path, opt) {
  const r = await fetch(BASE() + path, opt);
  const t = await r.text();
  let j = null; try { j = t ? JSON.parse(t) : null; } catch (e) { j = t; }
  if (!r.ok) { const e = new Error((j && (j.message || j.error)) || ('요청 실패 (' + r.status + ')')); e.status = r.status; throw e; }
  return j;
}
const rest = (path, opt) => sbFetch('/rest/v1' + path, Object.assign({ headers: sh({ 'Content-Type': 'application/json' }) }, opt || {}));

async function signed(path) {
  if (!path || !/^[0-9a-f-]{36}\/[A-Za-z0-9._-]{1,60}$/.test(path)) return '';
  try {
    const j = await sbFetch('/storage/v1/object/sign/' + BUCKET + '/' + path.split('/').map(encodeURIComponent).join('/'),
      { method: 'POST', headers: sh({ 'Content-Type': 'application/json' }), body: JSON.stringify({ expiresIn: 600 }) });
    const u = j && (j.signedURL || j.signedUrl);
    return u ? BASE() + '/storage/v1' + u : '';
  } catch (e) { return ''; }
}

// 공유 페이지가 읽는 명함 정보 (#v1.<base64url JSON>) — 명함 앱과 같은 형식
function fragmentOf(c) {
  const f = [c.name || '', c.phone || '', c.title || '', c.company || '', c.email || '', c.org_en || '', c.template || 'blue', c.department || '',
             c.office_phone || '', c.fax || '', c.address || ''];   // 9~11번째: 사무실 전화 · 팩스 · 주소 (107 SQL)
  const b = Buffer.from(JSON.stringify(f), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return '#v1.' + b;
}

async function viewCard(token) {
  const card = await rest('/rpc/card_share_lookup', { method: 'POST', body: JSON.stringify({ p_token: token }) });
  if (!card || typeof card !== 'object') return null;
  const [photo, logo, logo2] = await Promise.all([signed(card.photo_path), signed(card.logo_path), signed(card.logo2_path)]);
  return { fragment: fragmentOf(card), photo, logo, logo2 };
}

// 로그인한 직원 확인 (구글 계정 · 허용 도메인 · 사용 중인 직원)
async function whoAmI(req) {
  const h = String(req.headers.authorization || '');
  const jwt = h.startsWith('Bearer ') ? h.slice(7) : '';
  const fail = (m, s) => { const e = new Error(m); e.status = s || 401; return e; };
  if (!jwt) throw fail('로그인이 필요합니다.');
  const r = await fetch(BASE() + '/auth/v1/user', { headers: { apikey: KEY(), Authorization: 'Bearer ' + jwt } });
  if (!r.ok) throw fail('로그인이 만료되었습니다. 홈에서 다시 로그인해 주세요.');
  const u = await r.json();
  const email = String(u.email || '').toLowerCase();
  if (!u.id || !email) throw fail('로그인 정보를 확인할 수 없습니다.');
  const dom = DOMAINS();
  if (dom.length && dom.indexOf(email.split('@')[1]) < 0) throw fail('허용되지 않은 이메일 도메인입니다.', 403);
  const rows = await rest('/staff_access?select=id&active=eq.true&email=ilike.' + encodeURIComponent(email) + '&limit=1');
  if (!rows || !rows.length) throw fail('등록되지 않았거나 사용이 중지된 계정입니다.', 403);
  return { id: u.id, email };
}

function originOf(req) {
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return 'https://' + host;
}
const activeQ = uid => '/card_shares?user_id=eq.' + uid + '&revoked_at=is.null&or=(expires_at.is.null,expires_at.gt.' + encodeURIComponent(new Date().toISOString()) + ')';

async function makeLink(uid) {
  const has = await rest('/business_cards?select=user_id&user_id=eq.' + uid + '&limit=1');
  if (!has || !has.length) { const e = new Error('먼저 내 명함을 저장해 주세요.'); e.status = 400; throw e; }
  const token = crypto.randomBytes(16).toString('hex');
  await rest('/card_shares', { method: 'POST', headers: sh({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }), body: JSON.stringify({ token, user_id: uid }) });
  return token;
}
const revokeAll = uid => rest(activeQ(uid), { method: 'PATCH', headers: sh({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }), body: JSON.stringify({ revoked_at: new Date().toISOString() }) });

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex');
  if (!BASE() || !KEY()) { res.status(500).json({ error: '서버 설정이 필요합니다.' }); return; }
  try {
    if (req.method === 'GET') {
      const token = String((req.query || {}).token || '');
      if (!TOKEN_RE.test(token)) { res.status(404).json({ error: 'not found' }); return; }
      const v = await viewCard(token);
      if (!v) { res.status(404).json({ error: 'not found' }); return; }
      res.status(200).json(v); return;
    }
    if (req.method !== 'POST') { res.status(405).json({ error: 'method' }); return; }
    const me = await whoAmI(req);
    let b = req.body; if (typeof b === 'string') { try { b = JSON.parse(b); } catch (e) { b = {}; } } b = b || {};
    const origin = originOf(req);
    const out = t => origin + '/c/' + t;
    if (b.action === 'link') {
      const cur = await rest(activeQ(me.id) + '&select=token&order=created_at.desc&limit=1');
      const token = cur && cur.length ? cur[0].token : await makeLink(me.id);
      res.status(200).json({ url: out(token) }); return;
    }
    if (b.action === 'new') {
      await revokeAll(me.id);
      res.status(200).json({ url: out(await makeLink(me.id)) }); return;
    }
    if (b.action === 'list') {
      const rows = await rest('/card_shares?user_id=eq.' + me.id + '&select=token,created_at,expires_at,revoked_at&order=created_at.desc&limit=20');
      res.status(200).json({ links: (rows || []).map(r => ({ url: out(r.token), token: r.token, created_at: r.created_at, expires_at: r.expires_at, revoked_at: r.revoked_at })) }); return;
    }
    if (b.action === 'revoke') {
      const t = String(b.token || '');
      if (!TOKEN_RE.test(t)) { res.status(400).json({ error: '링크를 확인해 주세요.' }); return; }
      await rest('/card_shares?token=eq.' + t + '&user_id=eq.' + me.id + '&revoked_at=is.null', { method: 'PATCH', headers: sh({ 'Content-Type': 'application/json', Prefer: 'return=minimal' }), body: JSON.stringify({ revoked_at: new Date().toISOString() }) });
      res.status(200).json({ ok: true }); return;
    }
    if (b.action === 'revoke_all') { await revokeAll(me.id); res.status(200).json({ ok: true }); return; }
    res.status(400).json({ error: '알 수 없는 요청입니다.' });
  } catch (e) {
    res.status(e.status && e.status < 500 ? e.status : 500).json({ error: e.status && e.status < 500 ? e.message : '처리하지 못했습니다. 잠시 후 다시 시도해 주세요.' });
  }
};
module.exports._t = { fragmentOf, TOKEN_RE };
