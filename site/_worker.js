/**
 * 다이소 아기 교구 찾기 — Cloudflare Pages advanced-mode worker (_worker.js)
 *
 * 2026-12-20: 공개 API mcp.aka.page 운영 종료(NXDOMAIN)로 끊긴 실시간 검색·매장 재고를
 * 다이소몰 공식 표면(daisomall.co.kr)으로 직접 연결한다.
 *
 *   GET /api/ping                                   상태 확인
 *   GET /api/products?q=&pageSize=                  상품 검색  (공식 SearchGoods)
 *   GET /api/inventory?productId=&keyword=&lat=&lng=  매장 검색(selStr) + 매장 픽업 재고(selStrPkupStck, Bearer)
 *   GET /api/display-location?productId=&storeCode= 매장 내 진열 위치(selIntPdStDispInfo, Bearer)
 *
 * 브라우저에서 daisomall.co.kr 의 /api/* 는 다른 Origin 을 403 으로 막으므로(직접 호출 불가),
 * 같은 도메인(pages.dev)에서 받아 서버 쪽에서 대신 호출한다.
 * 그 밖의 경로는 정적 자산(env.ASSETS)으로 넘긴다.
 */

const BUILD = '2026-12-20-daiso-stock-v2';
const DAISOMALL = 'https://www.daisomall.co.kr';
const API = {
  auth: DAISOMALL + '/api/auth/request',
  selStr: DAISOMALL + '/api/ms/msg/selStr',
  pkup: DAISOMALL + '/api/pd/pdh/selStrPkupStck',
  disp: DAISOMALL + '/api/pdo/selIntPdStDispInfo',
  search: DAISOMALL + '/ssn/search/SearchGoods',
  cdn: 'https://cdn.daisomall.co.kr',
};
const UA = 'Mozilla/5.0 (Linux; Android 14; SM-S928N) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36';
const ENC_KEY = 'PRE_AUTH_ENC_KEY';
const SEOUL = { lat: 37.5665, lng: 126.978 }; // 기본 기준점: 서울시청

function json(data, status) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

function b64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function baseHeaders(extra) {
  return Object.assign({
    'user-agent': UA,
    'accept': 'application/json, text/plain, */*',
    'accept-language': 'ko-KR,ko;q=0.9,en;q=0.8',
    'referer': DAISOMALL + '/',
  }, extra || {});
}

async function postJson(url, body, extraHeaders) {
  return fetch(url, {
    method: 'POST',
    headers: baseHeaders(Object.assign({ 'content-type': 'application/json' }, extraHeaders || {})),
    body: JSON.stringify(body),
  });
}

/**
 * 비로그인 JWT 발급 → AES-128-CBC(PKCS7) 암호화 → Bearer
 * 공식 흐름: GET /api/auth/request (본문 JWT, 헤더 x-dm-uid), 키 "PRE_AUTH_ENC_KEY",
 * AES-128-CBC(PKCS7 패딩은 Web Crypto 가 붙인다) → bearer = base64(IV) + base64(암호문)
 */
async function getAuth() {
  const r = await fetch(API.auth, { headers: baseHeaders() });
  if (!r.ok) throw new Error('auth HTTP ' + r.status);
  const jwt = (await r.text()).trim();
  const uid = r.headers.get('x-dm-uid') || '';
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(ENC_KEY), { name: 'AES-CBC' }, false, ['encrypt']);
  const ct = await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, new TextEncoder().encode(jwt));
  return { bearer: b64(iv) + b64(new Uint8Array(ct)), uid };
}

/** Bearer 가 필요한 POST — 401/403 이면 토큰을 새로 받아 한 번 더 시도 */
async function postAuth(url, body) {
  let a = await getAuth();
  let r = await postJson(url, body, { 'authorization': 'Bearer ' + a.bearer, 'x-dm-uid': a.uid });
  if (r.status === 401 || r.status === 403) {
    a = await getAuth();
    r = await postJson(url, body, { 'authorization': 'Bearer ' + a.bearer, 'x-dm-uid': a.uid });
  }
  return r;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371.0088;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/* ── 상품 검색 ── */
async function handleProducts(url) {
  const q = (url.searchParams.get('q') || '').trim();
  if (!q) return json({ success: false, error: 'query_required' }, 400);
  let n = parseInt(url.searchParams.get('pageSize') || '24', 10);
  if (!(n > 0)) n = 24;
  if (n > 30) n = 30;
  const u = new URL(API.search);
  u.searchParams.set('searchTerm', q);
  u.searchParams.set('cntPerPage', String(n));
  u.searchParams.set('pageNum', '1');
  const r = await fetch(u.toString(), { headers: baseHeaders() });
  if (!r.ok) return json({ success: false, error: 'upstream_failed', detail: 'HTTP ' + r.status }, 502);
  const j = await r.json();
  const res = (j && j.resultSet && j.resultSet.result) || [];
  let group = null;
  for (let i = 0; i < res.length; i++) {
    if (res[i] && Array.isArray(res[i].resultDocuments)) { group = res[i]; break; }
  }
  const docs = group ? group.resultDocuments : [];
  const total = group && group.totalSize != null ? Number(group.totalSize) : docs.length;
  const products = docs.map((d) => {
    let img = d.pdImgUrl ? String(d.pdImgUrl) : '';
    if (img) {
      if (/^https?:\/\//.test(img)) img = img.replace('//img.daisomall.co.kr', '//cdn.daisomall.co.kr');
      else img = API.cdn + img;
    }
    return {
      id: String(d.pdNo || ''),
      name: d.exhPdNm || d.pdNm || '',
      price: Number(d.pdPrc || 0) || 0,
      imageUrl: img,
      soldOut: d.soldOutYn === 'Y',
    };
  });
  return json({ success: true, data: { products }, meta: { total, page: 1, pageSize: n } });
}

/* ── 매장 검색 + 매장별 재고 ── */
async function selStr(keyword, pageSize) {
  const r = await postJson(API.selStr, { keyword, pageSize, currentPage: 1 });
  if (!r.ok) throw new Error('selStr HTTP ' + r.status);
  const j = await r.json();
  const data = Array.isArray(j && j.data) ? j.data : [];
  return data.filter((s) => s && s.strCd && s.strNm && s.useYn !== 'N');
}

async function handleInventory(url) {
  const pid = (url.searchParams.get('productId') || '').trim();
  const kw = (url.searchParams.get('keyword') || '').trim();
  if (!pid) return json({ success: false, error: 'productId_required' }, 400);
  if (!kw) return json({ success: false, error: 'keyword_required' }, 400);
  let ps = parseInt(url.searchParams.get('pageSize') || '20', 10);
  if (!(ps > 0)) ps = 20;
  if (ps > 30) ps = 30;
  let lat = parseFloat(url.searchParams.get('lat'));
  let lng = parseFloat(url.searchParams.get('lng'));
  if (!isFinite(lat) || !isFinite(lng)) { lat = SEOUL.lat; lng = SEOUL.lng; }

  let stores = await selStr(kw, ps);
  // '잠실역' 처럼 접미어가 붙어 0건이면 '잠실'로 한 번 더
  if (!stores.length && kw.length >= 2 && /[점역]$/.test(kw)) {
    try {
      const alt = await selStr(kw.slice(0, -1), ps);
      if (alt.length) stores = alt;
    } catch (e) { /* 첫 조회 결과(0건) 유지 */ }
  }
  if (!stores.length) {
    return json({
      success: true,
      data: {
        productId: pid, product: { id: pid, name: '', price: 0 }, onlineStock: null,
        storeInventory: { totalStores: 0, inStockCount: 0, stores: [] },
      },
      meta: { total: 0 },
    });
  }
  stores = stores.slice(0, ps);
  stores.forEach((s) => {
    const a = Number(s.strLttd), b = Number(s.strLitd);
    s._km = (a && b) ? haversineKm(lat, lng, a, b) : null;
  });
  stores.sort((x, y) => (x._km == null ? 1e9 : x._km) - (y._km == null ? 1e9 : y._km));

  const stock = {};
  try {
    const pairs = stores.map((s) => ({ pdNo: pid, strCd: String(s.strCd) }));
    const r = await postAuth(API.pkup, pairs);
    if (r.ok) {
      const j = await r.json();
      (j && j.data || []).forEach((x) => {
        stock[String(x.strCd)] = { qty: Number(x.stck || 0) || 0, sts: String(x.sleStsCd || '') };
      });
    }
  } catch (e) { /* 재고 응답이 없으면 매장 목록만 보여 준다 */ }

  const out = stores.map((s) => {
    const st = stock[String(s.strCd)] || { qty: 0, sts: '' };
    return {
      storeCode: String(s.strCd),
      storeName: s.strNm,
      address: s.strAddr || '',
      distance: s._km == null ? null : Math.round(s._km * 10) / 10,
      quantity: st.qty,
      openTime: s.opngTime || '',
      closeTime: s.clsngTime || '',
    };
  });
  const inStockCount = out.filter((x) => x.quantity > 0).length;
  return json({
    success: true,
    data: {
      productId: pid, product: { id: pid, name: '', price: 0 }, onlineStock: null,
      storeInventory: { totalStores: out.length, inStockCount, stores: out },
    },
    meta: { total: out.length },
  });
}

/* ── 매장 내 진열 위치 ── */
async function handleDisplay(url) {
  const pid = (url.searchParams.get('productId') || '').trim();
  const code = (url.searchParams.get('storeCode') || '').trim();
  if (!pid || !code) return json({ success: false, error: 'params_required' }, 400);
  let locs = [];
  try {
    const r = await postAuth(API.disp, { pdNo: pid, strCd: code });
    if (r.ok) {
      const j = await r.json();
      if (Array.isArray(j && j.data)) locs = j.data;
    }
  } catch (e) { /* 위치 정보 없음으로 처리 */ }
  return json({
    success: true,
    data: {
      productId: pid,
      storeCode: code,
      hasLocation: locs.length > 0,
      locations: locs.slice(0, 5).map((l) => ({ zoneNo: String(l.zoneNo == null ? '' : l.zoneNo), stairNo: String(l.stairNo == null ? '' : l.stairNo) })),
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      try {
        if (url.pathname === '/api/ping') return json({ ok: true, api: 'daisomall', build: BUILD });
        if (url.pathname === '/api/products') return await handleProducts(url);
        if (url.pathname === '/api/inventory') return await handleInventory(url);
        if (url.pathname === '/api/display-location') return await handleDisplay(url);
        return json({ success: false, error: 'not_found' }, 404);
      } catch (e) {
        return json({ success: false, error: 'upstream_failed', detail: String((e && e.message) || e) }, 502);
      }
    }
    return env.ASSETS.fetch(request);
  },
};
