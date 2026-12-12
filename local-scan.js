/**
 * webweb — 서버 플러그인 없이 브라우저에서 집계하기.
 *
 * 서버 플러그인(server-plugin/index.js)이 없을 때 쓰는 대체 경로. 결과 모양은 플러그인과 같다.
 * SillyTavern 기본 API만 쓴다:
 *   POST /api/characters/chats {avatar_url}                    → 캐릭터별 채팅 파일 목록(크기·메시지 수·마지막 메시지)
 *   POST /api/chats/get        {ch_name, file_name, avatar_url} → 채팅 내용(메시지 배열)
 * 한계: 지금 있는 캐릭터의 채팅만 찾을 수 있다(카드를 지운 캐릭터의 채팅 폴더는 못 본다).
 *
 * 캐시: 브라우저 IndexedDB(localforage)에 파일별 요약을 저장한다. 파일 목록의 크기·메시지 수·마지막 메시지가
 * 그대로면 다시 받지 않는다. SillyTavern 을 재시작해도 남는다.
 * 집계 규칙(브랜치 중복 제거, 벽시계 시각, 19금 지수)은 서버 플러그인과 똑같이 맞춘다 — 바꿀 땐 둘 다 바꿀 것.
 */

const CACHE_VER = 1;
const CONCURRENCY = 4;

const NSFW_RE = new RegExp([
    '\\bsex(?:ual|y)?\\b', '\\bfuck(?:s|ed|ing)?\\b', '\\bcocks?\\b', '\\bpuss(?:y|ies)\\b', '\\bcum(?:s|ming|med)?\\b',
    '\\bmoan(?:s|ed|ing)?\\b', '\\bnaked\\b', '\\bnipples?\\b', '\\bthrust(?:s|ed|ing)?\\b', '\\borgasm(?:s|ed)?\\b',
    '\\berection\\b', '\\bclit(?:oris)?\\b', '\\bmoist\\b', '\\barous(?:al|ed)\\b', '\\bclimax(?:ed|es)?\\b',
    '섹스', '신음', '젖꼭지', '유두', '자지', '보지', '삽입', '애무', '발기', '절정', '알몸', '야릇',
].join('|'), 'gi');
const nsfwHits = (t) => { if (!t) return 0; const m = String(t).match(NSFW_RE); return m ? m.length : 0; };

const MONTHS = { january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11 };

export function parseSendDate(v) {
    if (typeof v === 'number' && Number.isFinite(v)) return { t: v, wall: false };
    if (typeof v !== 'string' || !v) return { t: NaN, wall: false };
    const m = v.match(/^([A-Za-z]+)\s+(\d{1,2}),\s*(\d{4})\s+(\d{1,2}):(\d{2})\s*(am|pm)$/i);
    if (m) {
        const mon = MONTHS[m[1].toLowerCase()];
        if (mon === undefined) return { t: NaN, wall: false };
        let h = Number(m[4]) % 12;
        if (m[6].toLowerCase() === 'pm') h += 12;
        return { t: Date.UTC(Number(m[3]), mon, Number(m[2]), h, Number(m[5])), wall: true };
    }
    const t = Date.parse(v);
    return { t: Number.isFinite(t) ? t : NaN, wall: false };
}

export function normPersona(a) {
    if (typeof a !== 'string' || !a) return '';
    let s = a;
    const q = s.indexOf('?');
    if (q >= 0) {
        const params = new URLSearchParams(s.slice(q + 1));
        if (params.get('file')) s = params.get('file');
    }
    try { s = decodeURIComponent(s); } catch { /* 그대로 */ }
    return s.split(/[\\/]/).pop();
}

/** 같은 메시지 판정 키를 짧게(저장 공간 절약). 53비트 해시 — 서로 다른 메시지가 겹칠 확률은 무시할 만하다. */
function hashKey(str) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
        const c = str.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 2654435761);
        h2 = Math.imul(h2 ^ c, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

const BRANCH_RE = /^Branch #\d+/i;
const pad2 = (n) => String(n).padStart(2, '0');
const dayKey = (w) => { const d = new Date(w); return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`; };

/** 메시지 배열 → 저장용 요약. per: [[persona, [[k,t,w,h], …]], …], npc: [[k,h], …] */
function summarize(messages) {
    const per = new Map();
    const npc = [];
    for (const m of messages) {
        if (!m || typeof m !== 'object' || m.chat_metadata !== undefined && m.mes === undefined) continue;
        if (m.name === 'SillyTavern System') continue;
        if (m.is_user !== true) {
            if (typeof m.mes === 'string') npc.push([hashKey(`c\u0001${String(m.send_date ?? '')}\u0001${m.mes.slice(0, 120)}`), nsfwHits(m.mes)]);
            continue;
        }
        const p = normPersona(m.force_avatar);
        if (!p) continue;
        const { t, wall } = parseSendDate(m.send_date);
        const k = hashKey(`${String(m.send_date ?? '')}\u0001${String(m.mes ?? '').slice(0, 120)}`);
        if (!per.has(p)) per.set(p, []);
        per.get(p).push([k, Number.isFinite(t) ? t : null, wall ? 1 : 0, nsfwHits(m.mes)]);
    }
    return { per: [...per.entries()], npc };
}

/** 저장된 요약들 → 레코드(서버 플러그인 finalize 와 같은 규칙) */
function finalize(entries, tz) {
    const off = tz * 60000;
    const abs = (x) => (x[1] === null ? NaN : (x[2] ? x[1] + off : x[1]));
    const groups = new Map();
    for (const e of entries) {
        let main = null, mainN = -1;
        for (const [persona, list] of e.per) if (list.length > mainN) { main = persona; mainN = list.length; }
        for (const [persona, list] of e.per) {
            const ts = list.map(abs).filter(Number.isFinite);
            const fb = e.fallback;
            const first = ts.length ? Math.min(...ts) : fb, last = ts.length ? Math.max(...ts) : fb;
            const g = `${e.char}\u0000${persona}`;
            if (!groups.has(g)) groups.set(g, []);
            groups.get(g).push({ char: e.char, file: e.file, persona, list, npc: persona === main ? e.npc : [], first, last, branch: BRANCH_RE.test(e.file) });
        }
    }
    const rows = [];
    for (const items of groups.values()) {
        items.sort((a, b) => a.first - b.first || (a.branch - b.branch) || a.file.localeCompare(b.file));
        const seen = new Set();
        for (const it of items) {
            let msgs = 0, night = 0, nsfw = 0; const days = {};
            for (const [k, h] of it.npc) {
                if (seen.has(k)) continue;
                seen.add(k); nsfw += h;
            }
            for (const x of it.list) {
                if (seen.has(x[0])) continue;
                seen.add(x[0]); msgs += 1; nsfw += x[3];
                const t = abs(x);
                if (Number.isFinite(t)) {
                    const wall = t - off;
                    const hr = new Date(wall).getUTCHours();
                    if (hr >= 2 && hr < 6) night += 1;
                    const d = dayKey(wall); days[d] = (days[d] || 0) + 1;
                }
            }
            rows.push({ char: it.char, file: it.file, persona: it.persona, branch: it.branch, len: it.list.length, msgs, first: it.first, last: it.last, night, nsfw, days });
        }
    }
    return rows;
}

// 다중 사용자 모드: 같은 브라우저에서 계정을 바꿔도 캐시가 섞이지 않게 사용자별로 따로 둔다.
let store = null, storeUser = null;
function getStore() {
    if (store && storeUser === currentUser) return store;
    try {
        const lf = window.localforage || globalThis.SillyTavern?.libs?.localforage;
        store = lf ? lf.createInstance({ name: 'SillyTavern_webweb', storeName: `chats_${currentUser.replace(/[^\w-]/g, '_')}` }) : null;
        storeUser = currentUser;
    } catch { store = null; }
    return store;
}
let currentUser = 'default-user';
async function resolveUser() {
    try {
        // 옛 버전(다중 사용자 이전)에는 user.js 가 없을 수 있다
        const m = await import('../../../user.js');
        const h = m.getCurrentUserHandle?.() || m.currentUser?.handle;
        if (h) currentUser = String(h);
    } catch { /* 기본 사용자 */ }
}
async function sGet(k) { try { return await getStore()?.getItem(k); } catch { return null; } }
async function sSet(k, v) { try { await getStore()?.setItem(k, v); } catch { /* 저장 실패해도 이번 계산은 된다 */ } }
async function sDel(k) { try { await getStore()?.removeItem(k); } catch { /* 무시 */ } }

async function post(url, body, headers) {
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
}

/** 지금 있는 캐릭터마다 채팅 파일 목록 */
async function listChats(characters, headers, onProgress) {
    const out = [];
    const chars = characters.filter(c => c && typeof c.avatar === 'string' && c.avatar);
    let seen = 0;
    onProgress?.('list', 0, chars.length);
    await pool(chars, CONCURRENCY, async (c) => {
        let list;
        try { list = await post('/api/characters/chats', { avatar_url: c.avatar }, headers); } catch { list = null; }
        onProgress?.('list', ++seen, chars.length);
        if (!Array.isArray(list)) return;
        const char = c.avatar.replace(/\.png$/i, '');
        for (const f of list) {
            if (!f?.file_name || !String(f.file_name).endsWith('.jsonl')) continue;
            const lm = parseSendDate(f.last_mes);
            out.push({
                char, file: f.file_name, avatar: c.avatar, name: c.name,
                sig: `${f.file_size}|${f.chat_items}|${f.last_mes}|${String(f.mes ?? '').slice(0, 80)}`,
                fallback: Number.isFinite(lm.t) ? lm.t : Date.now(),
            });
        }
    });
    return out;
}

async function pool(items, n, fn) {
    let i = 0;
    const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
        while (i < items.length) { const it = items[i++]; await fn(it); }
    });
    await Promise.all(workers);
}

const keyOf = (char, file) => `v${CACHE_VER}:${char}/${file}`;

async function getChat(f, headers) {
    return post('/api/chats/get', { ch_name: f.name, file_name: f.file.replace(/\.jsonl$/, ''), avatar_url: f.avatar }, headers);
}

/** 마지막 계산 결과(관계 카드용) */
let last = { files: [], rows: [] };

/**
 * @param {{characters: any[], headers: object, refresh?: boolean, onProgress?: (phase:'list'|'read', done:number, total:number)=>void}} o
 * @returns {Promise<{rows: any[], files: number, read: number, failed: number, ms: number}>}
 */
let inflight = null;
export function scanLocal(o) {
    if (inflight) { inflight.onProgress = o.onProgress; return inflight.promise; }
    const box = { onProgress: o.onProgress };
    box.promise = scanLocalOnce({ ...o, onProgress: (...a) => box.onProgress?.(...a) }).finally(() => { inflight = null; });
    inflight = box;
    return box.promise;
}

async function scanLocalOnce({ characters, headers, refresh = false, onProgress }) {
    const started = Date.now();
    await resolveUser();
    const files = await listChats(characters, headers, onProgress);
    const index = (await sGet(`v${CACHE_VER}:index`)) || [];
    const entries = [];
    const todo = [];
    for (const f of files) {
        const c = refresh ? null : await sGet(keyOf(f.char, f.file));
        if (c && c.sig === f.sig) entries.push({ ...c, char: f.char, file: f.file, fallback: f.fallback });
        else todo.push(f);
    }
    let done = 0, failed = 0;
    onProgress?.('read', 0, todo.length);
    await pool(todo, CONCURRENCY, async (f) => {
        let sum = null;
        try {
            const msgs = await getChat(f, headers);
            if (Array.isArray(msgs)) sum = summarize(msgs);
        } catch (e) { console.warn('[webweb] read failed', f.char, f.file, e?.message); }
        if (sum) {
            await sSet(keyOf(f.char, f.file), { sig: f.sig, ...sum });
            entries.push({ ...sum, char: f.char, file: f.file, fallback: f.fallback });
        } else {
            failed += 1;                                  // 저장하지 않는다 → 다음에 열 때 다시 읽는다
            await sDel(keyOf(f.char, f.file));
        }
        done += 1;
        onProgress?.('read', done, todo.length);
    });
    // 없어진 파일의 캐시 정리
    const now = new Set(files.map(f => keyOf(f.char, f.file)));
    for (const k of index) if (!now.has(k)) await sDel(k);
    await sSet(`v${CACHE_VER}:index`, [...now]);

    const tz = new Date().getTimezoneOffset();
    const rows = finalize(entries, tz);
    last = { files, rows };
    return { rows, files: files.length, read: todo.length, failed, ms: Date.now() - started };
}

const clip = (t, n = 400) => {
    const s = String(t ?? '').replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n) + '…' : s;
};

/** 관계 카드(서버 플러그인 /pair 와 같은 모양) */
export async function cardLocal(char, persona, headers) {
    const hits = last.rows.filter(r => r.char === char && r.persona === persona);
    if (!hits.length) return { chats: 0 };
    hits.sort((a, b) => a.first - b.first);
    const first = hits.find(h => !h.branch) || hits[0];
    const longest = hits.reduce((a, b) => (b.len > a.len ? b : a));
    let charName = '', charLine = null, userLine = null;
    const f = last.files.find(x => x.char === char && x.file === first.file);
    if (f) {
        try {
            const msgs = await getChat(f, headers);
            for (const m of Array.isArray(msgs) ? msgs : []) {
                if (!m || typeof m.mes !== 'string' || m.is_system) continue;
                if (m.is_user) {
                    if (!userLine && normPersona(m.force_avatar) === persona) userLine = clip(m.mes);
                } else if (!charLine && m.name) {
                    charLine = clip(m.mes); charName = m.name;
                }
                if (charLine && userLine) break;
            }
        } catch (e) { console.warn('[webweb] card read failed', e?.message); }
    }
    return {
        chats: hits.filter(h => !h.branch).length,
        branches: hits.filter(h => h.branch).length,
        msgs: hits.reduce((a, b) => a + b.msgs, 0),
        first: first.first,
        last: Math.max(...hits.map(h => h.last)),
        firstFile: first.file,
        charName, charLine, userLine,
        longest: { file: longest.file, msgs: longest.len, first: longest.first, last: longest.last },
    };
}
