/**
 * 관계 도감 (webweb) — 채팅 기록으로 본 페르소나 ↔ 캐릭터 관계.
 *
 * 데이터: 동봉 서버 플러그인(선택). 없으면 local-scan.js 가 SillyTavern 기본 API로 브라우저에서 집계한다.
 *   GET /api/plugins/webweb/pairs → 채팅 파일 단위 레코드 {char, file, persona, msgs, first, last}
 *   GET /api/plugins/webweb/pair?char=&persona= → 관계 카드(첫 대사·제일 긴 채팅)
 *   char = chats 폴더명(= 캐릭터 아바타에서 .png 뺀 것), persona = 페르소나 아바타 파일명.
 * 화면(요술봉 메뉴 → 팝업), 탭 4개:
 *   관계       — 한 명을 가운데 두고 상대를 채팅 수 순으로. 줄을 누르면 관계 카드가 펼쳐진다.
 *   명예의 전당 — 바람둥이 / 인기인 / 최장수 커플 / 원나잇 / 잠수 탄 연인
 *   연대기     — 달마다 이달의 짝(그달에 시작한 채팅 수 1위). 기간 필터 무시.
 *   거미줄     — 채팅 수 상위 40쌍을 SVG 힘 배치로.
 * 다른 확장과 독립적으로 동작한다(데이터·버튼 연동 없음).
 */

import { getRequestHeaders, saveSettingsDebounced, characters, this_chid, getThumbnailUrl } from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { power_user } from '../../../power-user.js';
import { user_avatar } from '../../../personas.js';
import { callGenericPopup, POPUP_TYPE } from '../../../popup.js';
import { scanLocal, cardLocal } from './local-scan.js';

const MODULE = 'webweb';
const LOG = '[webweb]';
const API = '/api/plugins/webweb';
const WAND_CONTAINER_ID = 'webweb_wand_container';
const DAY = 86400000;
const GHOST_DAYS = 60;      // 잠수 판정
const GHOST_MIN_CHATS = 10;
const WEB_PAIRS = 40;

const defaults = { showDeleted: false, view: 'atlas', tab: 'persona', range: 'all', webPairs: 40 };
const VIEWS = [['atlas', '관계'], ['awards', '명예의 전당'], ['chronicle', '연대기'], ['web', '거미줄']];

function settings() {
    if (!extension_settings[MODULE] || typeof extension_settings[MODULE] !== 'object') extension_settings[MODULE] = {};
    const s = extension_settings[MODULE];
    for (const [k, v] of Object.entries(defaults)) if (s[k] === undefined) s[k] = v;
    if (!VIEWS.some(([v]) => v === s.view)) s.view = 'atlas';
    return s;
}

const esc = (t) => String(t ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pad = (n) => String(n).padStart(2, '0');
const fmtDate = (ms) => { if (!ms) return ''; const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const fmtMonth = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`; };
const days = (a, b) => Math.max(0, Math.round((b - a) / DAY));
// HTML 속성에 들어가므로 제어문자 구분자 금지(NUL은 HTML 파서가 U+FFFD로 바꿔 키가 안 맞는다)
const pairKey = (char, persona) => JSON.stringify([char, persona]);
const splitKey = (k) => JSON.parse(k);

/** 화면 상태(팝업 하나 동안 유지) */
const state = { mode: null, rows: null, center: { persona: null, char: null }, openCard: null, cards: new Map(), $root: null };

/**
 * 데이터 경로: 서버 플러그인이 있으면 그걸 쓰고(빠름), 없으면(404) 브라우저에서 직접 집계한다(local-scan.js).
 * 한 번 404를 보면 이 세션 동안은 바로 브라우저 경로로 간다.
 */
// ── 읽는 중 화면(진행률 막대) ──
const LOAD_LINES = [
    '누가 누구랑 제일 많이 놀았는지 세는 중…',
    '새벽 두 시의 대화를 뒤적이는 중…',
    '첫 만남의 첫 대사를 찾는 중…',
    '브랜치로 갈라진 평행세계를 정리하는 중…',
    '오래 연락 없던 사이를 확인하는 중…',
    '관계도에 실을 하나씩 잇는 중…',
];
const load = { el: null, timer: null, line: 0, phase: '', done: 0, total: 0, t0: 0, readT0: 0 };

/** 읽는 중 화면을 $parent 맨 앞에 붙인다. local=true면 첫 실행 안내를 같이 보여 준다. */
function showLoader($parent) {
    hideLoader();
    const el = document.createElement('div');
    el.className = 'webweb-load';
    el.innerHTML = `
        <div class="webweb-load-ttl">채팅 기록을 읽는 중이에요</div>
        <div class="webweb-load-track ind"><div class="webweb-load-fill"></div></div>
        <div class="webweb-load-row"><span class="webweb-load-step">준비 중…</span><span class="webweb-load-eta"></span></div>
        <div class="webweb-load-line"></div>
        <div class="webweb-load-note"></div>`;
    $parent.prepend(el);
    Object.assign(load, { el, line: Math.floor(Math.random() * LOAD_LINES.length), phase: '', done: 0, total: 0, t0: Date.now(), readT0: 0 });
    const tick = () => {
        if (!load.el) return;
        const $l = load.el.querySelector('.webweb-load-line');
        $l.classList.remove('in'); void $l.offsetWidth;
        $l.textContent = LOAD_LINES[load.line++ % LOAD_LINES.length];
        $l.classList.add('in');
    };
    tick();
    load.timer = setInterval(tick, 2800);
}
function hideLoader() {
    clearInterval(load.timer);
    load.timer = null;
    load.el?.remove();
    load.el = null;
}
/** scanLocal 진행 알림. 전체 막대 = 캐릭터 확인 10% + 채팅 읽기 90%. */
function progress(phase, done, total) {
    const el = load.el;
    if (!el) return;
    if (phase === 'read' && load.phase !== 'read') load.readT0 = Date.now();
    Object.assign(load, { phase, done, total });
    const track = el.querySelector('.webweb-load-track');
    const fill = el.querySelector('.webweb-load-fill');
    const step = el.querySelector('.webweb-load-step');
    const eta = el.querySelector('.webweb-load-eta');
    const note = el.querySelector('.webweb-load-note');
    let pct;
    if (phase === 'list') {
        pct = total ? (done / total) * 10 : 10;
        step.textContent = `캐릭터 확인 중 · ${done} / ${total}`;
        eta.textContent = '';
    } else {
        pct = total ? 10 + (done / total) * 90 : 100;
        step.textContent = total ? `채팅 읽는 중 · ${done} / ${total}` : '바뀐 채팅이 없어요 · 정리 중…';
        const spent = Date.now() - load.readT0;
        if (total && done >= 3 && done < total && spent > 1500) {
            const left = Math.ceil((spent / done) * (total - done) / 1000);
            eta.textContent = left >= 60 ? `약 ${Math.ceil(left / 60)}분 남음` : `약 ${left}초 남음`;
        } else eta.textContent = '';
        if (total > 30) note.textContent = '처음 한 번만 오래 걸려요. 다음부터는 바뀐 채팅만 읽어요.';
    }
    track.classList.remove('ind');
    fill.style.width = `${Math.max(2, Math.min(100, pct)).toFixed(1)}%`;
}

async function fetchRows(refresh = false) {
    if (state.mode !== 'local') {
        // 시간대는 브라우저 기준(서버가 클라우드 UTC여도 새벽·하루 경계가 맞게)
        const q = new URLSearchParams({ tz: String(new Date().getTimezoneOffset()) });
        if (refresh) q.set('refresh', '1');
        try {
            const res = await fetch(`${API}/pairs?${q}`, { headers: getRequestHeaders() });
            if (!res.ok) throw new Error(`plugin HTTP ${res.status}`);
            const j = await res.json();                   // 프록시가 HTML(200)을 돌려주면 여기서 실패
            if (!Array.isArray(j?.rows)) throw new Error('plugin: bad response');
            state.mode = 'plugin';
            console.debug(LOG, `plugin scan ${j.ms}ms, files ${j.files}, reread ${j.read}, rows ${j.rows.length}`);
            return j.rows;
        } catch (e) {
            // 플러그인이 없거나(404) 고장 나거나 프록시가 가로채면 → 이번 세션은 브라우저에서 직접 계산
            console.info(LOG, '서버 플러그인 없이 브라우저에서 계산해요:', e?.message || e);
            state.mode = 'local';
            if (load.el) load.el.querySelector('.webweb-load-track')?.classList.add('ind');
        }
    }
    const j = await scanLocal({ characters, headers: getRequestHeaders(), refresh, onProgress: progress });
    console.debug(LOG, `local scan ${j.ms}ms, files ${j.files}, reread ${j.read}, failed ${j.failed}, rows ${j.rows.length}`);
    if (j.failed) toastr.warning(`채팅 ${j.failed}개를 읽지 못해서 이번엔 빠졌어요. 다음에 열 때 다시 읽어요.`, '관계 도감');
    return j.rows;
}
async function fetchCard(char, persona) {
    const k = pairKey(char, persona);
    if (state.cards.has(k)) return state.cards.get(k);
    let j;
    if (state.mode === 'local') {
        j = await cardLocal(char, persona, getRequestHeaders());
    } else {
        const res = await fetch(`${API}/pair?char=${encodeURIComponent(char)}&persona=${encodeURIComponent(persona)}`, { headers: getRequestHeaders() });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        j = await res.json();
    }
    state.cards.set(k, j);
    return j;
}

// ── 이름·사진 ──
function personaInfo(file) {
    const name = power_user?.personas?.[file];
    if (name !== undefined) return { name, img: getThumbnailUrl('persona', file), deleted: false };
    return { name: '지워진 페르소나', sub: file, img: '', deleted: true };
}
let cmapCache = null;
function charInfo(folder) {
    if (!cmapCache) {
        cmapCache = new Map();
        for (const c of characters || []) if (c?.avatar) cmapCache.set(String(c.avatar).replace(/\.png$/i, ''), c);
    }
    const c = cmapCache.get(folder);
    if (c) return { name: c.name, img: getThumbnailUrl('avatar', c.avatar), deleted: false };
    return { name: folder, img: '', deleted: false, missing: true };
}
const face = (i, cls = '') => i.img ? `<img class="${cls}" src="${esc(i.img)}" loading="lazy" alt="">` : `<div class="webweb-ph ${cls}"><i class="fa-solid fa-user"></i></div>`;

// ── 집계 ──
function filtered({ ignoreRange = false } = {}) {
    const s = settings();
    let rows = state.rows || [];
    if (s.range !== 'all' && !ignoreRange) {
        const cut = Date.now() - Number(s.range) * DAY;
        rows = rows.filter(r => r.last >= cut);
    }
    if (!s.showDeleted) rows = rows.filter(r => !personaInfo(r.persona).deleted);
    return rows;
}
/** key 방향으로 묶어서 [{id, chats, msgs, first, last}] (채팅 수 → 메시지 수 순) */
/**
 * 레코드 묶음 누적. chats = 원본 채팅만(브랜치는 branches 로 따로).
 * msgs/night/nsfw 는 서버가 브랜치 복사분을 이미 뺀 값이라 그냥 더하면 중복 없는 합계다.
 */
function acc(g, r) {
    if (r.branch) g.branches += 1; else g.chats += 1;
    g.msgs += r.msgs; g.night += r.night || 0; g.nsfw += r.nsfw || 0;
    if (r.last > g.last) g.last = r.last;
    if ((r.first || r.last) < g.first) g.first = r.first || r.last;
    g.rows.push(r);
    return g;
}
const blank = (extra) => ({ chats: 0, branches: 0, msgs: 0, night: 0, nsfw: 0, first: Infinity, last: 0, rows: [], ...extra });
const byChats = (a, b) => b.chats - a.chats || b.branches - a.branches || b.msgs - a.msgs;
function groupBy(rows, key) {
    const m = new Map();
    for (const r of rows) {
        const id = r[key];
        m.set(id, acc(m.get(id) || blank({ id }), r));
    }
    return [...m.values()].sort(byChats);
}
/** (char, persona) 짝 단위 */
function pairs(rows) {
    const m = new Map();
    for (const r of rows) {
        const k = pairKey(r.char, r.persona);
        m.set(k, acc(m.get(k) || blank({ char: r.char, persona: r.persona }), r));
    }
    return [...m.values()];
}

// ── 공통 틀 ──
function render() {
    const $root = state.$root;
    if (!$root) return;
    const s = settings();
    const deletedCount = new Set((state.rows || []).map(r => r.persona).filter(p => personaInfo(p).deleted)).size;
    const showRange = s.view !== 'chronicle';
    const body = { atlas: renderAtlas, awards: renderAwards, chronicle: renderChronicle, web: renderWeb }[s.view]();
    $root.html(`
        <div class="webweb-top">
            <div><div class="webweb-ttl">관계 도감</div><div class="webweb-sub">채팅 기록으로 본 페르소나와 캐릭터</div></div>
            <div class="webweb-views">${VIEWS.map(([v, l]) => `<span class="webweb-view ${s.view === v ? 'on' : ''}" data-view="${v}">${l}</span>`).join('')}</div>
        </div>
        <div class="webweb-bar">
            ${showRange ? ['all', '30', '90'].map(r => `<span class="webweb-chip ${s.range === r ? 'on' : ''}" data-range="${r}">${r === 'all' ? '전체' : `최근 ${r}일`}</span>`).join('') : '<span class="webweb-note">연대기는 전체 기간으로 보여드려요</span>'}
            <label class="webweb-tog"><input type="checkbox" class="webweb-showdel" ${s.showDeleted ? 'checked' : ''}> 지워진 페르소나 보기 (${deletedCount})</label>
            <span class="webweb-refresh fa-solid fa-rotate" title="채팅 기록 다시 읽기"></span>
        </div>
        ${body}`);
    if (s.view === 'web') layoutWeb($root);
    if (s.view === 'atlas' && state.openCard) loadCard($root, state.openCard);
}

// ── 1. 관계 ──
function renderAtlas() {
    const s = settings();
    const isP = s.tab === 'persona';
    const rows = filtered();
    const info = (id) => isP ? personaInfo(id) : charInfo(id);
    const otherInfo = (id) => isP ? charInfo(id) : personaInfo(id);

    // 가운데 후보는 기간과 무관 — 기간을 좁혀도 고른 사람이 바뀌지 않게(빈 안내를 띄움)
    const inRange = new Map(groupBy(rows, isP ? 'persona' : 'char').map(g => [g.id, g.chats]));
    const centers = groupBy(filtered({ ignoreRange: true }), isP ? 'persona' : 'char')
        .sort((a, b) => (inRange.get(b.id) || 0) - (inRange.get(a.id) || 0) || b.chats - a.chats);

    let center = state.center[s.tab];
    if (!centers.some(c => c.id === center)) {
        const cur = isP ? user_avatar : (this_chid !== undefined && characters[this_chid] ? String(characters[this_chid].avatar).replace(/\.png$/i, '') : null);
        center = centers.some(c => c.id === cur) ? cur : centers[0]?.id ?? null;
        state.center[s.tab] = center;
    }
    const options = centers.map(c => {
        const i = info(c.id);
        return `<option value="${esc(c.id)}" ${c.id === center ? 'selected' : ''}>${esc(i.deleted ? `${i.name} (${i.sub})` : i.name)} · ${inRange.get(c.id) || 0}</option>`;
    }).join('');

    const head = `
        <div class="webweb-bar">
            <span class="webweb-tab ${isP ? 'on' : ''}" data-tab="persona">페르소나로 보기</span>
            <span class="webweb-tab ${isP ? '' : 'on'}" data-tab="char">캐릭터로 보기</span>
            <select class="webweb-pick text_pole">${options}</select>
        </div>`;
    if (!center) return head + '<div class="webweb-empty">이 조건에 맞는 채팅 기록이 없어요.</div>';

    const ci = info(center);
    const list = groupBy(rows.filter(r => r[isP ? 'persona' : 'char'] === center), isP ? 'char' : 'persona');
    const total = list.reduce((a, g) => a + g.chats, 0);
    const totalBr = list.reduce((a, g) => a + g.branches, 0);
    const max = Math.max(1, ...list.map(g => g.chats));
    return head + `
        <div class="webweb-hero ${ci.deleted ? 'webweb-del' : ''}">${face(ci)}
            <div><div class="webweb-hn">${esc(ci.name)}</div>
            ${ci.sub ? `<div class="webweb-hsub">${esc(ci.sub)}</div>` : ''}
            <div class="webweb-hs">${isP ? '같이 논 캐릭터' : '이 캐릭터와 쓴 페르소나'} ${list.length}명 · 채팅 ${total}개${totalBr ? ` · 브랜치 ${totalBr}개` : ''}</div></div>
        </div>
        ${list.length ? '' : '<div class="webweb-empty">이 기간에는 같이 논 기록이 없어요.</div>'}
        <div class="webweb-head"><span></span><span>${isP ? '캐릭터' : '페르소나'}</span><span></span><span class="r">채팅 · 메시지</span><span class="r">마지막</span></div>
        <div class="webweb-list">
        ${list.map(g => {
            const i = otherInfo(g.id);
            const char = isP ? g.id : center, persona = isP ? center : g.id;
            const k = pairKey(char, persona);
            return `<div class="webweb-row ${i.deleted || i.missing ? 'webweb-del' : ''} ${state.openCard === k ? 'open' : ''}" data-id="${esc(g.id)}" data-char="${esc(char)}" data-persona="${esc(persona)}" title="${esc(i.sub || i.name)}">
                ${face(i)}<div class="webweb-nm">${esc(i.name)}${g.branches ? ` <span class="webweb-br" title="브랜치 ${g.branches}개"><i class="fa-solid fa-code-branch"></i>${g.branches}</span>` : ''}</div>
                <div class="webweb-tr"><div class="webweb-fl" style="width:${Math.max(3, g.chats / max * 100)}%"></div></div>
                <div class="webweb-n">${g.chats}개 <span class="webweb-dim">· ${g.msgs.toLocaleString()}</span></div>
                <div class="webweb-dt">${fmtDate(g.last)}</div></div>
                ${state.openCard === k ? `<div class="webweb-card" data-key="${esc(k)}"><div class="webweb-empty">관계 카드를 불러오는 중이에요…</div></div>` : ''}`;
        }).join('')}
        </div>`;
}

async function loadCard($root, k) {
    const [char, persona] = splitKey(k);
    const $card = $root.find('.webweb-card').filter((_, el) => el.dataset.key === k);
    if (!$card.length) return;
    try {
        const d = await fetchCard(char, persona);
        if (state.openCard !== k) return;
        const ci = charInfo(char), pi = personaInfo(persona);
        if (!d.chats) { $card.html('<div class="webweb-empty">기록을 찾지 못했어요.</div>'); return; }
        const s = settings();
        const otherIsChar = s.tab === 'persona';
        const lg = d.longest || {};
        $card.html(`
            <div class="webweb-card-stats">
                <div><b>${fmtDate(d.first)}</b><span>첫 만남</span></div>
                <div><b>${fmtDate(d.last)}</b><span>마지막</span></div>
                <div><b>${days(d.first, d.last).toLocaleString()}일</b><span>함께한 기간</span></div>
                <div><b>${d.chats}개</b><span>채팅</span></div>
                <div><b>${d.branches ?? 0}개</b><span>브랜치</span></div>
                <div><b>${d.msgs.toLocaleString()}개</b><span>내 메시지</span></div>
            </div>
            <div class="webweb-card-title">첫 대사</div>
            ${d.charLine ? `<div class="webweb-quote">${face(ci, 'sm')}<div><b>${esc(d.charName || ci.name)}</b><p>${esc(d.charLine)}</p></div></div>` : ''}
            ${d.userLine ? `<div class="webweb-quote me">${face(pi, 'sm')}<div><b>${esc(pi.name)}</b><p>${esc(d.userLine)}</p></div></div>` : ''}
            <div class="webweb-card-title">제일 길었던 채팅</div>
            <div class="webweb-long">${esc(String(lg.file || '').replace(/\.jsonl$/, ''))} · 내 메시지 ${lg.msgs ?? 0}개 · ${fmtDate(lg.first)}${lg.last && fmtDate(lg.last) !== fmtDate(lg.first) ? ` ~ ${fmtDate(lg.last)}` : ''}</div>
            <div class="webweb-card-actions"><span class="menu_button webweb-goto" data-tab="${otherIsChar ? 'char' : 'persona'}" data-id="${esc(otherIsChar ? char : persona)}">${esc((otherIsChar ? ci : pi).name)} 중심으로 보기</span></div>`);
    } catch (e) {
        console.error(LOG, e);
        $card.html(`<div class="webweb-empty">관계 카드를 불러오지 못했어요: ${esc(e.message)}</div>`);
    }
}

// ── 2. 명예의 전당 ──
const NSFW_DENSITY_MIN = 200;   // 19금 농도: 메시지 이 수 이상인 짝만
const REUNION_MIN_DAYS = 30;
function renderAwards() {
    const rows = filtered();
    if (!rows.length) return '<div class="webweb-empty">이 조건에 맞는 채팅 기록이 없어요.</div>';
    const P = pairs(rows);
    const now = Date.now();
    const medal = ['🥇', '🥈', '🥉'];
    const top3 = (arr, score, min = 1) => arr.map(x => [x, score(x)]).filter(([, v]) => v >= min).sort((a, b) => b[1] - a[1]).slice(0, 3);

    // 페르소나·캐릭터 단위
    const byP = groupBy(rows, 'persona'), byC = groupBy(rows, 'char');
    const distinct = (g, key) => new Set(g.rows.map(r => r[key])).size;
    const flirt = top3(byP, g => distinct(g, 'char'));
    const popular = top3(byC, g => distinct(g, 'persona'));
    // 양다리왕: 하루에 만난 캐릭터 수 최대(동점이면 그런 날 수)
    const twoTimer = byP.map(g => {
        const day = new Map();
        for (const r of g.rows) for (const d of Object.keys(r.days || {})) { if (!day.has(d)) day.set(d, new Set()); day.get(d).add(r.char); }
        let max = 0, maxDay = '', multi = 0;
        for (const [d, set] of day) { if (set.size > max || (set.size === max && d > maxDay)) { max = set.size; maxDay = d; } if (set.size >= 2) multi += 1; }
        return { g, max, maxDay, multi };
    }).filter(x => x.max >= 2).sort((a, b) => b.max - a.max || b.multi - a.multi).slice(0, 3);
    // 삼각관계: 한 캐릭터를 채팅 10개 이상 만난 페르소나가 둘 이상
    const triangles = byC.map(g => {
        const rivals = groupBy(g.rows, 'persona').filter(x => x.chats >= GHOST_MIN_CHATS);
        return { g, rivals, sum: rivals.reduce((a, x) => a + x.chats, 0) };
    }).filter(x => x.rivals.length >= 2).sort((a, b) => b.sum - a.sum).slice(0, 3);

    // 짝 단위
    const nsfw = top3(P, p => p.nsfw);
    const density = top3(P.filter(p => p.msgs >= NSFW_DENSITY_MIN), p => Math.round(p.nsfw / p.msgs * 100));
    const night = top3(P, p => p.night);
    const branches = top3(P, p => p.branches);
    const longest = top3(P.filter(p => p.chats > 1), p => days(p.first, p.last));
    const ghosts = top3(P.filter(p => p.chats >= GHOST_MIN_CHATS && now - p.last > GHOST_DAYS * DAY), p => p.chats);
    const firstWeek = top3(P, p => p.rows.filter(r => !r.branch && r.first - p.first < 7 * DAY).length, 2);
    const reunion = P.map(p => {
        const rs = [...p.rows].sort((a, b) => a.first - b.first);
        let best = 0, from = 0, to = 0, lastEnd = rs[0]?.last || 0;
        for (let i = 1; i < rs.length; i++) {
            const gap = rs[i].first - lastEnd;
            if (gap > best) { best = gap; from = lastEnd; to = rs[i].first; }
            lastEnd = Math.max(lastEnd, rs[i].last);
        }
        return { p, gap: days(0, best), from, to };
    }).filter(x => x.gap >= REUNION_MIN_DAYS).sort((a, b) => b.gap - a.gap).slice(0, 3);
    const marathon = [...rows].sort((a, b) => b.len - a.len).slice(0, 3);
    const rampage = P.map(p => {
        const day = {};
        for (const r of p.rows) for (const [d, n] of Object.entries(r.days || {})) day[d] = (day[d] || 0) + n;
        const [d, n] = Object.entries(day).sort((a, b) => b[1] - a[1])[0] || ['', 0];
        return { p, d, n };
    }).filter(x => x.n > 0).sort((a, b) => b.n - a.n).slice(0, 3);
    const oneshots = P.filter(p => p.chats === 1 && !p.branches);
    const recentOne = [...oneshots].sort((a, b) => b.last - a.last).slice(0, 3);

    // 그리기
    const one = (kind, id, i, val, sub = '') => {
        const inf = kind === 'persona' ? personaInfo(id) : charInfo(id);
        return `<div class="webweb-award-item" data-goto-tab="${kind}" data-goto-id="${esc(id)}">${medal[i] || ''}${face(inf, 'sm')}<span class="nm">${esc(inf.name)}${sub ? `<span class="webweb-dim">${sub}</span>` : ''}</span><span class="val">${val}</span></div>`;
    };
    const duo = (char, persona, i, val, sub = '') => {
        const pi = personaInfo(persona), ci = charInfo(char);
        return `<div class="webweb-award-item" data-goto-tab="persona" data-goto-id="${esc(persona)}" data-card="${esc(pairKey(char, persona))}">${medal[i] || ''}<span class="duo">${face(pi, 'sm')}${face(ci, 'sm')}</span><span class="nm">${esc(pi.name)} × ${esc(ci.name)}${sub ? `<span class="webweb-dim">${sub}</span>` : ''}</span><span class="val">${val}</span></div>`;
    };
    const box = (cls, icon, title, desc, items) => `<div class="webweb-award ${cls}"><div class="webweb-award-h"><span class="ic">${icon}</span><div><b>${title}</b><span class="webweb-dim">${desc}</span></div></div>${items.join('') || '<div class="webweb-award-none">해당하는 짝이 없어요</div>'}</div>`;
    const n = (v) => Number(v).toLocaleString();

    return `<div class="webweb-awards">
        ${box('hot', '🔞', '19금 지수', '야한 단어가 제일 많이 나온 짝 · 단어 세기라 엉성해요', nsfw.map(([p, v], i) => duo(p.char, p.persona, i, `${n(v)}회`)))}
        ${box('hot', '🌶️', '19금 농도', `내 메시지 100개당 야한 단어(캐릭터 대사 포함) · 내 메시지 ${NSFW_DENSITY_MIN}개 이상인 짝`, density.map(([p, v], i) => duo(p.char, p.persona, i, `${v}`)))}
        ${box('hot', '🌙', '밤의 제왕', '새벽 2~6시에 보낸 메시지가 제일 많은 짝', night.map(([p, v], i) => duo(p.char, p.persona, i, `${n(v)}개`)))}
        ${box('hot', '🔺', '삼각관계', `한 캐릭터를 두고 채팅 ${GHOST_MIN_CHATS}개 넘게 만난 페르소나가 여럿`, triangles.map((t, i) => one('char', t.g.id, i, `${t.rivals.length}파전`, t.rivals.slice(0, 4).map(x => `${esc(personaInfo(x.id).name)} ${x.chats}`).join(' · '))))}
        ${box('hot', '🐍', '양다리왕', '하루에 제일 많은 캐릭터를 만난 페르소나', twoTimer.map((x, i) => one('persona', x.g.id, i, `하루 ${x.max}명`, `${x.maxDay} · 그런 날 ${x.multi}번`)))}
        ${box('', '💋', '바람둥이', '캐릭터를 제일 많이 만난 페르소나', flirt.map(([g, v], i) => one('persona', g.id, i, `${v}명`)))}
        ${box('', '🌟', '인기인', '페르소나를 제일 많이 맞은 캐릭터', popular.map(([g, v], i) => one('char', g.id, i, `${v}명`)))}
        ${box('', '🔁', '평행세계 중독', '브랜치를 제일 많이 딴 짝 — "아니 이게 아니야"', branches.map(([p, v], i) => duo(p.char, p.persona, i, `${v}개`)))}
        ${box('', '🏃', '마라톤', '채팅 하나에 메시지를 제일 많이 쓴 짝', marathon.map((r, i) => duo(r.char, r.persona, i, `${n(r.len)}개`, fmtDate(r.first))))}
        ${box('', '🔥', '폭주의 날', '하루에 메시지를 제일 많이 보낸 날(브랜치 중복 제외)', rampage.map((x, i) => duo(x.p.char, x.p.persona, i, `${n(x.n)}개`, x.d)))}
        ${box('', '💘', '첫눈에 반함', '만난 첫 주에 채팅을 제일 많이 연 짝', firstWeek.map(([p, v], i) => duo(p.char, p.persona, i, `첫 주 ${v}개`)))}
        ${box('', '💍', '최장수 커플', '첫 만남부터 마지막까지 제일 오래 간 짝', longest.map(([p, v], i) => duo(p.char, p.persona, i, `${n(v)}일`)))}
        ${box('', '💔', '돌아온 연인', `${REUNION_MIN_DAYS}일 넘게 끊겼다가 다시 만난 짝`, reunion.map((x, i) => duo(x.p.char, x.p.persona, i, `${n(x.gap)}일 만에`, `${fmtDate(x.from)} → ${fmtDate(x.to)}`)))}
        ${box('', '👻', '잠수 탄 연인', `채팅 ${GHOST_MIN_CHATS}개 넘게 만나 놓고 ${GHOST_DAYS}일 넘게 연락 없는 짝`, ghosts.map(([p], i) => duo(p.char, p.persona, i, `${days(p.last, now)}일째`, `채팅 ${p.chats}개`)))}
        ${box('', '🌙', '원나잇', `채팅 하나로 끝난 짝 <b>${oneshots.length}</b> / ${P.length}쌍 · 최근 셋`, recentOne.map((p, i) => duo(p.char, p.persona, i, fmtDate(p.last))))}
    </div>`;
}

// ── 3. 연대기 ──
function renderChronicle() {
    const rows = filtered({ ignoreRange: true }).filter(r => !r.branch);
    if (!rows.length) return '<div class="webweb-empty">채팅 기록이 없어요.</div>';
    const months = new Map();
    for (const r of rows) {
        const m = fmtMonth(r.first || r.last);
        const e = months.get(m) || { chats: 0, pairs: new Map() };
        e.chats += 1;
        const k = pairKey(r.char, r.persona);
        e.pairs.set(k, (e.pairs.get(k) || 0) + 1);
        months.set(m, e);
    }
    // 첫 달부터 이번 달까지 빈 달도 채운다
    const keys = [...months.keys()].sort();
    const [y0, m0] = keys[0].split('-').map(Number);
    const nowD = new Date(), yN = nowD.getFullYear(), mN = nowD.getMonth() + 1;
    const all = [];
    let y = y0, m = m0;
    while (y < yN || (y === yN && m <= mN)) {
        all.push(`${y}-${pad(m)}`);
        m += 1; if (m > 12) { m = 1; y += 1; }
    }
    const max = Math.max(1, ...[...months.values()].map(e => e.chats));
    return `<div class="webweb-chron">${all.reverse().map(m => {
        const e = months.get(m);
        if (!e) return `<div class="webweb-chron-row quiet"><div class="mo">${m}</div><div class="who"><span class="nm">조용했던 달</span></div><div class="webweb-tr"></div><div class="webweb-n">0개</div></div>`;
        const [k, n] = [...e.pairs.entries()].sort((a, b) => b[1] - a[1])[0];
        const [char, persona] = splitKey(k);
        const pi = personaInfo(persona), ci = charInfo(char);
        return `<div class="webweb-chron-row" data-goto-tab="persona" data-goto-id="${esc(persona)}" data-card="${esc(k)}">
            <div class="mo">${m}</div>
            <div class="who"><span class="duo">${face(pi, 'sm')}${face(ci, 'sm')}</span><span class="nm">${esc(pi.name)} × ${esc(ci.name)} <span class="webweb-dim">${n}개</span></span></div>
            <div class="webweb-tr"><div class="webweb-fl" style="width:${Math.max(3, e.chats / max * 100)}%"></div></div>
            <div class="webweb-n">${e.chats}개</div></div>`;
    }).join('')}</div>
    <div class="webweb-note" style="text-align:center">이달의 짝 = 그달에 시작한 채팅이 제일 많은 짝 · 막대 = 그달 시작한 채팅 수 · 브랜치 제외</div>`;
}

// ── 4. 거미줄 (옵시디언식: 살아 있는 힘 시뮬레이션) ──
// 끌기·이웃 강조·확대/이동·처음 열 때 퍼지는 모션. SVG + requestAnimationFrame, 외부 라이브러리 없음.
// 화면이 다시 그려지면 옛 SVG가 문서에서 빠지므로 루프는 isConnected 검사로 스스로 멈춘다.
const W = 1000, H = 640;
const WEB_SIZES = [20, 40, 80];
function webTop() {
    const n = WEB_SIZES.includes(Number(settings().webPairs)) ? Number(settings().webPairs) : WEB_PAIRS;
    return pairs(filtered()).sort((a, b) => b.chats - a.chats).slice(0, n);
}
function renderWeb() {
    const top = webTop();
    const cur = Number(settings().webPairs) || WEB_PAIRS;
    const chips = WEB_SIZES.map(n => `<span class="webweb-chip webweb-websize ${cur === n ? 'on' : ''}" data-n="${n}">${n}쌍</span>`).join('');
    if (!top.length) return '<div class="webweb-empty">이 조건에 맞는 채팅 기록이 없어요.</div>';
    return `<div class="webweb-bar"><span class="webweb-note">보여줄 짝</span>${chips}<span class="webweb-note webweb-webhint">끌어서 옮기기 · 휠/핀치로 확대 · 빈 곳 끌어서 이동</span></div>
        <div class="webweb-web"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid meet"><g class="vp"><g class="edges"></g><g class="nodes"></g></g></svg></div>
        <div class="webweb-note" style="text-align:center">채팅 수 상위 ${top.length}쌍 · 선 굵기 = 채팅 수 · 보라 테두리 = 페르소나 · 살짝 누르면 관계 탭으로</div>`;
}

function layoutWeb($root) {
    const svg = $root.find('.webweb-web svg')[0];
    if (!svg) return;
    const top = webTop();
    const nodes = new Map();
    const add = (id, kind, raw) => { if (!nodes.has(id)) nodes.set(id, { id, kind, raw, w: 0, nb: new Set() }); return nodes.get(id); };
    const edges = top.map(p => {
        const a = add('p:' + p.persona, 'persona', p.persona), b = add('c:' + p.char, 'char', p.char);
        a.w += p.chats; b.w += p.chats; a.nb.add(b); b.nb.add(a);
        return { a, b, chats: p.chats };
    });
    const N = [...nodes.values()];
    const maxC = Math.max(...edges.map(e => e.chats));
    const radius = (n) => 13 + Math.min(17, Math.sqrt(n.w) * 1.25);
    let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    N.forEach(n => { n.r = radius(n); n.x = W / 2 + (rnd() - .5) * 40; n.y = H / 2 + (rnd() - .5) * 40; n.vx = 0; n.vy = 0; });

    // ── DOM ──
    const vp = svg.querySelector('.vp'), gE = svg.querySelector('.edges'), gN = svg.querySelector('.nodes');
    const uid = Math.random().toString(36).slice(2, 7);
    gE.innerHTML = edges.map(e => `<line class="webweb-edge" stroke-width="${(1 + 6 * e.chats / maxC).toFixed(1)}"><title>${esc(personaInfo(e.a.raw).name)} × ${esc(charInfo(e.b.raw).name)} · ${e.chats}개</title></line>`).join('');
    gN.innerHTML = N.map((n, i) => {
        const inf = n.kind === 'persona' ? personaInfo(n.raw) : charInfo(n.raw);
        const r = n.r.toFixed(1);
        const img = inf.img ? `<image href="${esc(inf.img)}" x="-${r}" y="-${r}" width="${r * 2}" height="${r * 2}" preserveAspectRatio="xMidYMid slice" clip-path="url(#ww-${uid}-${i})"/>` : '';
        return `<g class="webweb-node ${n.kind}" data-i="${i}">
            <clipPath id="ww-${uid}-${i}"><circle r="${r}"/></clipPath>
            <circle class="halo" r="${(n.r + 6).toFixed(1)}"/><circle class="bg" r="${r}"/>${img}<circle class="ring" r="${r}"/>
            <text y="${(n.r + 13).toFixed(1)}">${esc(String(inf.name).slice(0, 16))}</text>
            <title>${esc(inf.name)} · 채팅 ${n.w}개</title></g>`;
    }).join('');
    const lines = [...gE.children], groups = [...gN.children];
    edges.forEach((e, i) => { e.el = lines[i]; });
    N.forEach((n, i) => { n.el = groups[i]; n.i = i; });

    // ── 보기 변환(확대·이동) ──
    const view = { k: 1, x: 0, y: 0 };
    let userMoved = false, fitted = false;
    const applyView = () => vp.setAttribute('transform', `translate(${view.x.toFixed(1)},${view.y.toFixed(1)}) scale(${view.k.toFixed(3)})`);
    const toSvg = (cx, cy) => { const pt = svg.createSVGPoint(); pt.x = cx; pt.y = cy; return pt.matrixTransform(svg.getScreenCTM().inverse()); };
    const toWorld = (cx, cy) => { const p = toSvg(cx, cy); return { x: (p.x - view.x) / view.k, y: (p.y - view.y) / view.k }; };

    // ── 시뮬레이션 ──
    const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    let alpha = 1, raf = 0, drag = null;
    const draw = () => {
        for (const e of edges) { e.el.setAttribute('x1', e.a.x.toFixed(1)); e.el.setAttribute('y1', e.a.y.toFixed(1)); e.el.setAttribute('x2', e.b.x.toFixed(1)); e.el.setAttribute('y2', e.b.y.toFixed(1)); }
        for (const n of N) n.el.setAttribute('transform', `translate(${n.x.toFixed(1)},${n.y.toFixed(1)})`);
    };
    const step = () => {
        for (let i = 0; i < N.length; i++) for (let j = i + 1; j < N.length; j++) {
            const a = N[i], b = N[j];
            let dx = b.x - a.x, dy = b.y - a.y; let d2 = dx * dx + dy * dy;
            if (d2 < 1) { dx = rnd() - .5; dy = rnd() - .5; d2 = 1; }
            const d = Math.sqrt(d2);
            const f = (-4200 / d2) * alpha;               // 밀어내기
            const minD = a.r + b.r + 26;                   // 겹침 방지(이름표 자리까지)
            const push = d < minD ? (minD - d) * 0.25 : 0;
            const fx = dx / d * (f - push), fy = dy / d * (f - push);
            a.vx += fx; a.vy += fy; b.vx -= fx; b.vy -= fy;
        }
        for (const e of edges) {                           // 고무줄
            const dx = e.b.x - e.a.x, dy = e.b.y - e.a.y; const d = Math.sqrt(dx * dx + dy * dy) || 1;
            const want = e.a.r + e.b.r + 60 - 24 * (e.chats / maxC);
            const f = (d - want) / d * 0.08 * alpha;
            e.a.vx += dx * f; e.a.vy += dy * f; e.b.vx -= dx * f; e.b.vy -= dy * f;
        }
        for (const n of N) {
            // 가운데로 — 따로 떨어진 짝들이 화면 밖으로 밀려나지 않게 세로를 더 세게
            n.vx += (W / 2 - n.x) * 0.006 * alpha; n.vy += (H / 2 - n.y) * 0.011 * alpha;
            if (n === drag?.node) { n.vx = 0; n.vy = 0; continue; }
            n.vx *= 0.6; n.vy *= 0.6;
            const sp = Math.hypot(n.vx, n.vy);             // 처음 퍼질 때 튀지 않게 속도 상한
            if (sp > 18) { n.vx *= 18 / sp; n.vy *= 18 / sp; }
            n.x += n.vx; n.y += n.vy;
            n.x = Math.max(n.r + 4, Math.min(W - n.r - 4, n.x));
            n.y = Math.max(n.r + 4, Math.min(H - n.r - 18, n.y));
        }
    };
    // 자리 잡으면 화면에 꽉 차게 부드럽게 맞춘다(사용자가 확대·이동했으면 건드리지 않음)
    const fit = () => {
        let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
        for (const n of N) { x0 = Math.min(x0, n.x - n.r); y0 = Math.min(y0, n.y - n.r); x1 = Math.max(x1, n.x + n.r); y1 = Math.max(y1, n.y + n.r + 16); }
        const pad = 24;
        const k = Math.max(0.4, Math.min(2.2, Math.min((W - pad * 2) / (x1 - x0), (H - pad * 2) / (y1 - y0))));
        const tx = W / 2 - k * (x0 + x1) / 2, ty = H / 2 - k * (y0 + y1) / 2;
        const from = { ...view }, t0 = performance.now();
        const anim = (t) => {
            if (userMoved || !svg.isConnected) return;
            const u = Math.min(1, (t - t0) / 600), e = 1 - Math.pow(1 - u, 3);
            view.k = from.k + (k - from.k) * e; view.x = from.x + (tx - from.x) * e; view.y = from.y + (ty - from.y) * e;
            applyView();
            if (u < 1) requestAnimationFrame(anim);
        };
        requestAnimationFrame(anim);
    };
    const tick = () => {
        raf = 0;
        if (!svg.isConnected) return;
        step(); draw();
        if (!fitted && !userMoved && alpha < 0.12) { fitted = true; fit(); }
        alpha = drag ? Math.max(alpha, 0.3) : alpha * 0.985;
        if (alpha > 0.004 || drag) raf = requestAnimationFrame(tick);
    };
    const heat = (a = 0.5) => { alpha = Math.max(alpha, a); if (!raf) raf = requestAnimationFrame(tick); };
    if (reduce) { for (let i = 0; i < 300; i++) { step(); alpha *= 0.985; } draw(); fitted = true; fit(); } else { draw(); heat(1); }
    applyView();

    // ── 이웃 강조 ──
    const highlight = (n) => {
        svg.classList.toggle('hl', !!n);
        for (const m of N) m.el.classList.toggle('nb', !!n && (m === n || n.nb.has(m)));
        for (const e of edges) e.el.classList.toggle('nb', !!n && (e.a === n || e.b === n));
    };
    gN.addEventListener('pointerover', (ev) => { const g = ev.target.closest('.webweb-node'); if (g && !drag) highlight(N[g.dataset.i]); });
    gN.addEventListener('pointerout', (ev) => { const g = ev.target.closest('.webweb-node'); if (g && !drag && !g.contains(ev.relatedTarget)) highlight(null); });

    // ── 끌기·이동·확대 ──
    const pointers = new Map();
    let pan = null, pinch = null;
    svg.addEventListener('pointerdown', (ev) => {
        pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
        svg.setPointerCapture(ev.pointerId);
        if (pointers.size === 2) {                         // 핀치 시작
            const [p1, p2] = [...pointers.values()];
            userMoved = true;
            pinch = { d: Math.hypot(p1.x - p2.x, p1.y - p2.y), k: view.k, cx: (p1.x + p2.x) / 2, cy: (p1.y + p2.y) / 2, vx: view.x, vy: view.y };
            drag = null; pan = null; return;
        }
        const g = ev.target.closest('.webweb-node');
        if (g) {
            const node = N[g.dataset.i];
            const w = toWorld(ev.clientX, ev.clientY);
            drag = { node, dx: node.x - w.x, dy: node.y - w.y, sx: ev.clientX, sy: ev.clientY, moved: false };
            highlight(node); svg.classList.add('dragging'); heat(0.3);
        } else {
            pan = { sx: ev.clientX, sy: ev.clientY, vx: view.x, vy: view.y }; userMoved = true;
            svg.classList.add('panning');
        }
        ev.preventDefault();
    });
    svg.addEventListener('pointermove', (ev) => {
        if (pointers.has(ev.pointerId)) pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
        if (pinch && pointers.size >= 2) {
            const [p1, p2] = [...pointers.values()];
            const k = Math.max(0.4, Math.min(4, pinch.k * Math.hypot(p1.x - p2.x, p1.y - p2.y) / pinch.d));
            const c = toSvg(pinch.cx, pinch.cy);
            view.x = c.x - (c.x - pinch.vx) * (k / pinch.k); view.y = c.y - (c.y - pinch.vy) * (k / pinch.k); view.k = k;
            applyView(); return;
        }
        if (drag) {
            if (Math.hypot(ev.clientX - drag.sx, ev.clientY - drag.sy) > 4) drag.moved = true;
            const w = toWorld(ev.clientX, ev.clientY);
            drag.node.x = w.x + drag.dx; drag.node.y = w.y + drag.dy;
            heat(0.3);
        } else if (pan) {
            const a = toSvg(pan.sx, pan.sy), b = toSvg(ev.clientX, ev.clientY);
            view.x = pan.vx + (b.x - a.x); view.y = pan.vy + (b.y - a.y); applyView();
        }
    });
    const end = (ev) => {
        pointers.delete(ev.pointerId);
        if (pinch) { if (pointers.size < 2) pinch = null; return; }
        if (drag) {
            const { node, moved } = drag;
            drag = null; svg.classList.remove('dragging'); highlight(null); heat(0.2);
            if (!moved && ev.type === 'pointerup') goAtlas(node.kind, node.raw);
        }
        if (pan) { pan = null; svg.classList.remove('panning'); }
    };
    svg.addEventListener('pointerup', end);
    svg.addEventListener('pointercancel', end);
    svg.addEventListener('wheel', (ev) => {
        ev.preventDefault(); userMoved = true;
        const k = Math.max(0.4, Math.min(4, view.k * Math.exp(-ev.deltaY * 0.0015)));
        const c = toSvg(ev.clientX, ev.clientY);
        view.x = c.x - (c.x - view.x) * (k / view.k); view.y = c.y - (c.y - view.y) * (k / view.k); view.k = k;
        applyView();
    }, { passive: false });
    svg.addEventListener('dblclick', () => { userMoved = false; fit(); });
}

// ── 이벤트 ──
function goAtlas(tab, id, cardKey = null) {
    const s = settings();
    s.view = 'atlas'; s.tab = tab; saveSettingsDebounced();
    state.center[tab] = id;
    state.openCard = cardKey;
    render();
    state.$root.closest('.popup-content, .popup-body').scrollTop(0);
}

function bind($root) {
    // 사진 파일이 없으면 빈 원으로(설정엔 있는데 이미지가 없는 페르소나가 정상적으로 존재한다)
    $root[0].addEventListener('error', (e) => {
        const el = e.target;
        if (el?.tagName === 'IMG' && !el.dataset.webwebFailed) {
            el.dataset.webwebFailed = '1';
            const ph = document.createElement('div');
            ph.className = `webweb-ph ${el.className}`;
            ph.innerHTML = '<i class="fa-solid fa-user"></i>';
            el.replaceWith(ph);
        } else if (el?.tagName === 'image') {
            el.remove();
        }
    }, true);
    $root.on('click', '.webweb-view', function () {
        settings().view = String($(this).data('view')); saveSettingsDebounced(); render();
    });
    $root.on('click', '.webweb-tab', function () {
        settings().tab = String($(this).data('tab')); state.openCard = null; saveSettingsDebounced(); render();
    });
    $root.on('click', '.webweb-websize', function (e) {
        e.stopImmediatePropagation();
        settings().webPairs = Number(this.dataset.n); saveSettingsDebounced(); render();
    });
    $root.on('click', '.webweb-chip', function () {
        if (this.classList.contains('webweb-websize')) return;
        settings().range = String($(this).data('range')); saveSettingsDebounced(); render();
    });
    $root.on('change', '.webweb-showdel', function () {
        settings().showDeleted = this.checked; saveSettingsDebounced(); render();
    });
    $root.on('change', '.webweb-pick', function () {
        state.center[settings().tab] = String($(this).val()); state.openCard = null; render();
    });
    // 관계 탭: 줄을 누르면 그 자리에서 관계 카드 열고 닫기
    $root.on('click', '.webweb-row', function () {
        const k = pairKey(this.dataset.char, this.dataset.persona);
        state.openCard = state.openCard === k ? null : k;
        render();
    });
    $root.on('click', '.webweb-goto', function (e) {
        e.stopPropagation();
        goAtlas(String(this.dataset.tab), String(this.dataset.id));
    });
    // 명예의 전당·연대기·거미줄 → 관계 탭
    $root.on('click', '[data-goto-tab]', function () {
        goAtlas(this.dataset.gotoTab, this.dataset.gotoId, this.dataset.card || null);
    });
    $root.on('click', '.webweb-refresh', async function () {
        if (load.el) return;
        $root.find('.webweb-list, .webweb-awards, .webweb-chron, .webweb-web').css('opacity', 0.4);
        showLoader($root);
        try { state.rows = await fetchRows(true); state.cards.clear(); } catch (e) { toastr.error(errorText(e)); }
        hideLoader();
        render();
    });
}

function errorText(e) {
    return `채팅 기록을 읽지 못했어요: ${e?.message || e}`;
}

async function openAtlas() {
    const $root = $('<div class="webweb-root"></div>');
    state.$root = $root;
    state.openCard = null;
    state.rows = null;
    cmapCache = null;
    bind($root);
    const popup = callGenericPopup($root, POPUP_TYPE.TEXT, '', { wide: true, large: true, allowVerticalScrolling: true, leftAlign: true, okButton: '닫기' });
    showLoader($root);
    try {
        state.rows = await fetchRows(false);
        hideLoader();
        render();
    } catch (e) {
        hideLoader();
        console.error(LOG, e);
        $root.html(`<div class="webweb-empty">${esc(errorText(e))}</div>`);
    }
    await popup;
    hideLoader();
    state.$root = null;
}

function installWandItem() {
    try {
        const menu = document.querySelector('#extensionsMenu');
        if (!menu) return false;
        if (document.querySelector(`#${WAND_CONTAINER_ID}`)) return true;
        const container = document.createElement('div');
        container.id = WAND_CONTAINER_ID;
        container.className = 'extension_container';
        const item = document.createElement('div');
        item.className = 'list-group-item flex-container flexGap5 interactable';
        item.tabIndex = 0;
        const icon = document.createElement('i');
        icon.className = 'fa-solid fa-diagram-project extensionsMenuExtensionButton';
        const label = document.createElement('span');
        label.textContent = '관계 도감';
        item.append(icon, label);
        item.addEventListener('click', () => openAtlas());
        container.append(item);
        menu.append(container);
        return true;
    } catch (err) {
        console.error(LOG, '요술봉 메뉴 항목 설치 실패', err);
        return false;
    }
}

jQuery(() => {
    settings();
    if (!installWandItem()) setTimeout(installWandItem, 1500);
});
