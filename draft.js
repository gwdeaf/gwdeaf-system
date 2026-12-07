/* =========================================================
   작성 중 임시 보관 (모든 화면 공통)
   - 글을 쓰는 칸(입력칸·글상자)에 입력하면 이 기기(브라우저)에 자동으로 임시 보관합니다.
   - 같은 입력 화면을 다시 열면 위쪽에 "작성하다 만 내용이 있어요 [불러오기] [버리기]"가 나옵니다.
   - 저장·신청·기안 같은 단추를 누른 뒤 입력 화면이 닫히거나 비워지면 임시 보관을 지웁니다.
   - 서버로는 아무것도 보내지 않습니다. 14일이 지난 임시 내용은 자동으로 지웁니다.
   - 이 기능을 빼고 싶은 칸·영역에는 data-nodraft 를 붙이세요.
   ========================================================= */
(function () {
  'use strict';
  if (window.__gwDraft) return; window.__gwDraft = true;
  var LS = window.localStorage, PFX = 'gwDraft:', DAYS = 14, MAXN = 60;
  var SKIP_RE = /검색|찾기|search|filter|필터|비밀번호|password/i;
  var SAVE_RE = /저장|제출|신청|등록|기안|보고|보내기|발송|올리기|완료|접수|작성/;
  var NOT_SAVE_RE = /임시|취소|닫기|삭제|미리|불러오기|버리기|지우기|인쇄|열기/;
  var TEXT_TYPES = { text: 1, number: 1, date: 1, time: 1, 'datetime-local': 1, month: 1, tel: 1, email: 1, url: 1 };

  function who() {
    try {
      for (var i = 0; i < LS.length; i++) {
        var k = LS.key(i);
        if (/^sb-.*-auth-token$/.test(k)) { var j = JSON.parse(LS.getItem(k) || '{}'); var u = j.user || (j.currentSession && j.currentSession.user); if (u && u.email) return String(u.email).toLowerCase(); }
      }
    } catch (e) {}
    return '';
  }
  var ME = who();

  function tracked(el) {
    if (!el || !el.tagName) return false;
    var tag = el.tagName;
    if (tag === 'TEXTAREA') {} else if (tag === 'INPUT') { if (!TEXT_TYPES[(el.type || 'text').toLowerCase()]) return false; } else if (tag === 'SELECT') {} else return false;
    if (!(el.id || el.name)) return false;
    if (el.disabled || el.readOnly) return false;
    if (el.closest('[data-nodraft],#login,.login')) return false;
    var hint = [el.id, el.name, el.placeholder, el.getAttribute('aria-label'), el.className].join(' ');
    if (SKIP_RE.test(hint) || el.type === 'search') return false;
    return true;
  }
  function fid(el) { return el.id ? '#' + el.id : '@' + el.name; }
  function fieldsIn(box) { return Array.prototype.filter.call(box.querySelectorAll('input,textarea,select'), tracked); }
  function writable(list) { return list.filter(function (f) { return f.tagName !== 'SELECT'; }); }
  // 입력 칸이 들어 있는 '입력 화면' 상자: 글 칸이 2개 이상(또는 글상자 1개) 들어 있는 가장 가까운 상자
  function boxOf(el) {
    var b = el.parentElement;
    while (b && b !== document.body) {
      if (b.matches('form,dialog,.modal,[role=dialog],.panel,.card,section,main,.overlay')) {
        var w = writable(fieldsIn(b));
        if (w.length >= 2 || (w.length === 1 && w[0].tagName === 'TEXTAREA')) return b;
      }
      b = b.parentElement;
    }
    var all = writable(fieldsIn(document.body));
    return (all.length >= 2) ? document.body : null;
  }
  function sigOf(box) { return fieldsIn(box).map(fid).sort().join(','); }
  function keyOf(box) { return PFX + location.pathname + '|' + ME + '|' + sigOf(box); }
  function val(f) { return f.value == null ? '' : String(f.value); }

  var INIT = new WeakMap();
  function noteInit(f) { if (!INIT.has(f)) INIT.set(f, val(f)); }
  document.addEventListener('focusin', function (e) { if (tracked(e.target)) noteInit(e.target); }, true);

  function read(k) { try { return JSON.parse(LS.getItem(k) || 'null'); } catch (e) { return null; } }
  function drop(k) { try { LS.removeItem(k); } catch (e) {} }
  function prune() {
    try {
      var list = [], now = Date.now();
      for (var i = 0; i < LS.length; i++) { var k = LS.key(i); if (k && k.indexOf(PFX) === 0) { var d = read(k); if (!d || now - (d.t || 0) > DAYS * 864e5) list.push([k, 0]); else list.push([k, d.t]); } }
      list.filter(function (x) { return !x[1]; }).forEach(function (x) { drop(x[0]); });
      var live = list.filter(function (x) { return x[1]; }).sort(function (a, b) { return b[1] - a[1]; });
      live.slice(MAXN).forEach(function (x) { drop(x[0]); });
    } catch (e) {}
  }

  var timers = new Map();
  function saveBox(box) {
    var fs = fieldsIn(box), v = {}, any = false, changed = false;
    fs.forEach(function (f) { var x = val(f); v[fid(f)] = x; if (f.tagName !== 'SELECT' && x.trim()) any = true; if (INIT.has(f) && INIT.get(f) !== x) changed = true; });
    var k = keyOf(box);
    if (!any) { drop(k); return; }
    if (!changed) return;   // 불러온 그대로(고친 것 없음)면 보관하지 않음 — 예: 기존 기록 수정 화면을 열기만 한 경우
    var h = box.querySelector('h1,h2,h3,.ctitle,legend,.title');
    try { var s = JSON.stringify({ t: Date.now(), v: v, ttl: h ? String(h.textContent || '').trim().slice(0, 40) : '' }); if (s.length < 300000) LS.setItem(k, s); } catch (e) {}
  }
  document.addEventListener('input', function (e) {
    var f = e.target; if (!e.isTrusted || !tracked(f) || f.tagName === 'SELECT') return;
    noteInit(f);
    var box = boxOf(f); if (!box) return;
    clearTimeout(timers.get(box)); timers.set(box, setTimeout(function () { saveBox(box); }, 600));
  }, true);
  document.addEventListener('change', function (e) {
    var f = e.target; if (!e.isTrusted || !tracked(f)) return;
    var box = boxOf(f); if (!box) return;
    if (read(keyOf(box)) || f.tagName !== 'SELECT') { clearTimeout(timers.get(box)); timers.set(box, setTimeout(function () { saveBox(box); }, 600)); }
  }, true);

  // 저장·신청 단추를 누른 뒤: 입력 화면이 사라지거나 비워지면 임시 보관 지움 (실패해서 그대로면 남겨 둠)
  document.addEventListener('click', function (e) {
    var b = e.target.closest && e.target.closest('button,[type=submit],a.btn,.btn');
    if (!b || !e.isTrusted) return;
    var label = String(b.textContent || b.value || '').trim();
    if (!SAVE_RE.test(label) || NOT_SAVE_RE.test(label)) return;
    var f = fieldsIn(b.closest('form,dialog,.modal,[role=dialog],.panel,.card,section,main') || document.body).filter(function (x) { return x.tagName !== 'SELECT'; })[0];
    if (!f) return;
    var box = boxOf(f); if (!box) return;
    var k = keyOf(box), before = fieldsIn(box).map(val).join('\u0001');
    var check = function () {
      if (!read(k)) return true;
      if (!document.contains(box) || box.offsetParent === null && box !== document.body) { drop(k); return true; }
      var fs = fieldsIn(box);
      if (sigOf(box) !== k.split('|').slice(2).join('|')) { drop(k); return true; }
      var now = fs.map(val).join('\u0001');
      if (!writable(fs).some(function (x) { return val(x).trim(); }) || now !== before) { drop(k); return true; }
      return false;
    };
    setTimeout(function () { if (!check()) setTimeout(check, 6000); }, 2500);
  }, true);

  // 같은 입력 화면이 다시 열리면 안내 띠 표시
  var SHOWN = new WeakSet();
  function fmt(t) { var d = new Date(t); return (d.getMonth() + 1) + '/' + d.getDate() + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); }
  function offer(box, k, d) {
    if (SHOWN.has(box)) return; SHOWN.add(box);
    var bar = document.createElement('div');
    bar.setAttribute('data-nodraft', '');
    bar.className = 'gw-draft-bar';
    bar.style.cssText = 'display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin:0 0 10px;padding:8px 12px;border-radius:10px;background:#fff8e1;border:1px solid #f2d27a;color:#6b4e00;font-size:13px;font-weight:600;line-height:1.4';
    bar.innerHTML = '<span style="flex:1;min-width:160px">📝 작성하다 만 내용이 있어요 <span style="font-weight:400;color:#8a6d1f">(' + fmt(d.t) + ' 임시 보관)</span></span>'
      + '<button type="button" data-gw="load" style="border:0;border-radius:8px;padding:5px 12px;background:#2f5bd6;color:#fff;font-weight:700;cursor:pointer">불러오기</button>'
      + '<button type="button" data-gw="drop" style="border:1px solid #e5c76b;border-radius:8px;padding:5px 12px;background:#fff;color:#6b4e00;font-weight:700;cursor:pointer">버리기</button>';
    bar.addEventListener('click', function (e) {
      var a = e.target.getAttribute && e.target.getAttribute('data-gw'); if (!a) return;
      e.preventDefault(); e.stopPropagation();
      if (a === 'load') {
        var dd = read(k) || d;
        fieldsIn(box).forEach(function (f) {
          var x = dd.v[fid(f)]; if (x == null || val(f) === x) return;
          f.value = x; INIT.set(f, '');
          f.dispatchEvent(new Event('input', { bubbles: true })); f.dispatchEvent(new Event('change', { bubbles: true }));
        });
      } else drop(k);
      bar.remove();
    });
    if (box === document.body) { var m = document.querySelector('main:not(.hide)') || document.body; m.insertBefore(bar, m.firstChild); }
    else box.insertBefore(bar, box.firstChild);
  }
  function scan() {
    var seen = new Set();
    Array.prototype.forEach.call(document.querySelectorAll('textarea,input,select'), function (f) {
      if (!tracked(f) || f.tagName === 'SELECT') return;
      noteInit(f);
      var box = boxOf(f); if (!box || seen.has(box) || SHOWN.has(box)) return; seen.add(box);
      if (box !== document.body && box.offsetParent === null) return;
      var k = keyOf(box), d = read(k); if (!d || !d.v) return;
      var fs = fieldsIn(box), differs = false, untouched = true;
      fs.forEach(function (x) { var s = d.v[fid(x)]; if (s != null && s !== val(x) && (x.tagName !== 'SELECT')) differs = true; if (INIT.has(x) && INIT.get(x) !== val(x)) untouched = false; });
      var blank = fs.every(function (x) { return x.tagName === 'SELECT' || /date|time|month/.test(x.type || '') || !val(x).trim(); });   // 새로 쓰는 빈 화면에서만 (기존 기록을 연 수정 화면에는 띄우지 않음)
      if (differs && untouched && blank) offer(box, k, d);
    });
  }
  var st = null;
  function soon() { clearTimeout(st); st = setTimeout(scan, 450); }
  function start() {
    prune(); scan();
    try { new MutationObserver(soon).observe(document.body, { childList: true, subtree: true }); } catch (e) {}
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
