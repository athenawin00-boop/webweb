/**
 * webweb — 관계 도감 서버 플러그인.
 *
 * 채팅 폴더(chats/<캐릭터>/*.jsonl)를 훑어 "어느 캐릭터 채팅에서 어느 페르소나를 썼나"를 뽑는다.
 * 페르소나는 유저 메시지의 force_avatar에 기록돼 있다. 형식 두 가지를 파일명으로 정규화한다:
 *   'User Avatars/<파일>'  /  '/thumbnail?type=persona&file=<파일>'
 *
 * 응답 = 채팅 파일 단위 레코드 목록. 집계(합계·기간 필터)는 클라이언트가 한다.
 *   { char, file, persona, msgs, first, last }   first/last = 그 페르소나의 첫/마지막 유저 메시지 시각(ms)
 * 날짜는 메시지 send_date 기준(파일 수정일은 백업·복사 때 한꺼번에 바뀔 수 있어 쓰지 않는다).
 * send_date 파싱 실패 시에만 파일 수정일로 대체한다.
 *
 * 캐시: 파일 경로 → (mtimeMs, size, 결과). 바뀐 파일만 다시 읽는다. 메모리 전용(ST 재시작 시 재스캔).
 *
 * 마운트: GET /api/plugins/webweb/pairs   (?refresh=1 이면 캐시 무시, ?tz=<브라우저 getTimezoneOffset 분>)
 *         GET /api/plugins/webweb/pair?char=<폴더>&persona=<파일>  관계 카드 — 첫 대사·제일 긴 채팅.
 *             경로를 입력으로 받지 않는다: 캐시에 올라온 파일 중 (char, persona)가 맞는 것만 읽는다.
 * 활성화: config.yaml enableServerPlugins: true + ST 재시작.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const info = {
    id: 'webweb',
    name: 'webweb (relationship atlas)',
    description: 'Scans chat files and reports which persona was used with which character.',
};

/** @type {Map<string, {mtimeMs:number,size:number,rows:Array}>} */
const cache = new Map();
let scanning = null;
let lastRows = [];

/**
 * 19금 지수용 단어 목록 — 단어 수 세기라 엉성하다(문맥 모름). 의도적으로 뺀 것:
 *   'dick'(딕 그레이슨 이름), '사정'(사정이 있다), 'hard'/'wet'/'lick'(일상 문맥 과다).
 */
const NSFW_RE = new RegExp([
    '\\bsex(?:ual|y)?\\b', '\\bfuck(?:s|ed|ing)?\\b', '\\bcocks?\\b', '\\bpuss(?:y|ies)\\b', '\\bcum(?:s|ming|med)?\\b',
    '\\bmoan(?:s|ed|ing)?\\b', '\\bnaked\\b', '\\bnipples?\\b', '\\bthrust(?:s|ed|ing)?\\b', '\\borgasm(?:s|ed)?\\b',
    '\\berection\\b', '\\bclit(?:oris)?\\b', '\\bmoist\\b', '\\barous(?:al|ed)\\b', '\\bclimax(?:ed|es)?\\b',
    '섹스', '신음', '젖꼭지', '유두', '자지', '보지', '삽입', '애무', '발기', '절정', '알몸', '야릇',
].join('|'), 'gi');
const nsfwHits = (t) => { if (!t) return 0; const m = String(t).match(NSFW_RE); return m ? m.length : 0; };

const MONTHS = { january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11 };

/**
 * send_date → { t, wall }. 지원: 숫자(ms) / ISO / 'January 24, 2026 4:26pm'. 실패 시 t=NaN.
 * 'January 24, 2026 4:26pm' 형식은 시간대 표시가 없는 '브라우저 벽시계' 값이다. 서버 시간대로 읽으면
 * 클라우드(보통 UTC)에서 9시간씩 틀어지므로 벽시계 그대로(Date.UTC) 담고 wall=true 로 표시한다.
 * 실제 시각으로의 변환은 finalize() 가 브라우저 시간대(tz)로 한다.
 */
function parseSendDate(v) {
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

/** force_avatar → 페르소나 아바타 파일명 */
function normPersona(a) {
    if (typeof a !== 'string' || !a) return '';
    let s = a;
    const q = s.indexOf('?');
    if (q >= 0) {
        const params = new URLSearchParams(s.slice(q + 1));
        if (params.get('file')) s = params.get('file');
    }
    try { s = decodeURIComponent(s); } catch { /* 그대로 */ }
    return path.basename(s);
}

const BRANCH_RE = /^Branch #\d+/i;
const pad2 = (n) => String(n).padStart(2, '0');
/** 벽시계 ms(UTC 필드로 읽음) → 'YYYY-MM-DD' */
const dayKey = (w) => { const d = new Date(w); return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`; };

/**
 * 한 파일을 읽어 페르소나별 메시지 목록을 만든다. 집계는 finalize()가 한다(브랜치 중복 제거에 파일 간 정보가 필요).
 * @returns {{per: Map<string, {k:string, t:number, h:number}[]>, npc: {k:string, h:number}[]}}
 */
async function scanFile(filePath) {
    const per = new Map();
    const npc = [];
    // readline은 쓰지 않는다: U+2028이 든 메시지에서 줄을 쪼개 JSON 파싱이 깨진다.
    const text = await fs.promises.readFile(filePath, 'utf8');
    for (const line of text.split('\n')) {
        // 유저 메시지만 파싱(전체 파싱 회피)
        if (!line || line[0] !== '{') continue;
        const isUser = line.includes('"is_user":true');
        if (isUser && !line.includes('force_avatar')) continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        // is_system 으로 거르지 않는다: /hide 로 숨긴 메시지도 is_system=true 다.
        // ST 자체 안내 메시지만 뺀다.
        if (!m || m.name === 'SillyTavern System') continue;
        if (m.is_user !== true) {                         // 캐릭터 대사: 19금 지수에만 쓴다
            if (typeof m.mes === 'string') npc.push({ k: `c\u0001${String(m.send_date ?? '')}\u0001${m.mes.slice(0, 120)}`, h: nsfwHits(m.mes) });
            continue;
        }
        if (!m.force_avatar) continue;
        const p = normPersona(m.force_avatar);
        if (!p) continue;
        const { t, wall } = parseSendDate(m.send_date);
        // 같은 메시지 판정 키: 보낸 시각 원문 + 본문 앞부분. 브랜치는 이 둘이 원본과 똑같이 복사된다.
        const k = `${String(m.send_date ?? '')}\u0001${String(m.mes ?? '').slice(0, 120)}`;
        if (!per.has(p)) per.set(p, []);
        per.get(p).push({ k, t: Number.isFinite(t) ? t : NaN, w: wall, h: nsfwHits(m.mes) });
    }
    return { per, npc };
}

/**
 * 캐시 전체로 레코드를 만든다. 브랜치 중복 제거:
 *   (캐릭터, 페르소나) 짝마다 파일을 '첫 메시지 시각 → 원본 먼저 → 파일명' 순으로 훑으며,
 *   메시지를 처음 담은 파일만 그 메시지를 '소유'한다. msgs/night/days 는 소유분만 센다(합계 = 중복 없는 수).
 *   len 은 그 파일에 실제로 들어 있는 메시지 수(복사분 포함 — 마라톤용).
 * row = { char, file, persona, branch, len, msgs, first, last, night, days:{'YYYY-MM-DD':n} }
 */
function finalize(tz) {
    // tz = 브라우저 Date#getTimezoneOffset()(분, 한국 -540). 실제 시각 = 벽시계 + tz분, 벽시계 = 실제 - tz분.
    const off = tz * 60000;
    const abs = (x) => (x.w ? x.t + off : x.t);
    const groups = new Map();
    for (const [fp, c] of cache) {
        const char = path.basename(path.dirname(fp)), file = path.basename(fp);
        // 캐릭터 대사는 그 파일에서 메시지를 제일 많이 쓴 페르소나 몫으로 친다
        let main = null, mainN = -1;
        for (const [persona, list] of c.per) if (list.length > mainN) { main = persona; mainN = list.length; }
        for (const [persona, list] of c.per) {
            const ts = list.map(abs).filter(Number.isFinite);
            const fb = Math.round(c.mtimeMs);
            const first = ts.length ? Math.min(...ts) : fb, last = ts.length ? Math.max(...ts) : fb;
            const g = `${char}\u0000${persona}`;
            if (!groups.has(g)) groups.set(g, []);
            groups.get(g).push({ char, file, persona, list, npc: persona === main ? c.npc : [], first, last, branch: BRANCH_RE.test(file) });
        }
    }
    const rows = [];
    for (const items of groups.values()) {
        items.sort((a, b) => a.first - b.first || (a.branch - b.branch) || a.file.localeCompare(b.file));
        const seen = new Set();
        for (const it of items) {
            let msgs = 0, night = 0, nsfw = 0; const days = {};
            for (const { k, h } of it.npc) {
                if (seen.has(k)) continue;
                seen.add(k); nsfw += h;
            }
            for (const x of it.list) {
                if (seen.has(x.k)) continue;
                seen.add(x.k); msgs += 1; nsfw += x.h;
                const t = abs(x);
                if (Number.isFinite(t)) {
                    const wall = t - off;                    // 그 사람 브라우저 기준 벽시계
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

async function scanAll(chatsDir, force, tz) {
    const started = Date.now();
    const seen = new Set();
    let read = 0;
    const dirs = await fs.promises.readdir(chatsDir, { withFileTypes: true });
    for (const d of dirs) {
        if (!d.isDirectory()) continue;
        const charDir = path.join(chatsDir, d.name);
        let files;
        try { files = await fs.promises.readdir(charDir); } catch { continue; }
        for (const f of files) {
            if (!f.endsWith('.jsonl')) continue;
            const fp = path.join(charDir, f);
            let st;
            try { st = await fs.promises.stat(fp); } catch { continue; }
            seen.add(fp);
            const c = cache.get(fp);
            if (!force && c && c.mtimeMs === st.mtimeMs && c.size === st.size) continue;
            let r = { per: new Map(), npc: [] };
            try { r = await scanFile(fp); } catch (e) { console.warn('[webweb] read failed', fp, e.message); }
            cache.set(fp, { mtimeMs: st.mtimeMs, size: st.size, per: r.per, npc: r.npc });
            read += 1;
        }
    }
    for (const k of cache.keys()) if (!seen.has(k)) cache.delete(k);
    const rows = finalize(tz);
    lastRows = rows;
    return { rows, files: seen.size, read, ms: Date.now() - started };
}

const clip = (t, n = 400) => {
    const s = String(t ?? '').replace(/\s+/g, ' ').trim();
    return s.length > n ? s.slice(0, n) + '…' : s;
};

/** 한 채팅에서 첫 캐릭터 대사와 그 페르소나의 첫 내 대사 */
async function firstLines(fp, persona) {
    const text = await fs.promises.readFile(fp, 'utf8');
    let charLine = null, userLine = null, charName = '';
    for (const line of text.split('\n')) {
        if (!line || line[0] !== '{') continue;
        let m;
        try { m = JSON.parse(line); } catch { continue; }
        if (!m || typeof m.mes !== 'string' || m.is_system) continue;
        if (m.is_user) {
            if (!userLine && normPersona(m.force_avatar) === persona) userLine = clip(m.mes);
        } else if (!charLine && m.name) {
            charLine = clip(m.mes); charName = m.name;
        }
        if (charLine && userLine) break;
    }
    return { charName, charLine, userLine };
}

/** @param {import('express').Router} router */
async function init(router) {
    router.get('/pairs', async (req, res) => {
        const chatsDir = req.user?.directories?.chats;
        if (!chatsDir) return res.status(500).json({ error: 'chats directory not found for this user' });
        try {
            // 동시 요청은 한 번의 스캔을 공유
            // 시간대: 브라우저가 보낸 tz(분). 없으면 서버 시간대.
            const q = Number(req.query.tz);
            const tz = Number.isFinite(q) && Math.abs(q) <= 840 ? q : new Date().getTimezoneOffset();
            if (scanning) await scanning.catch(() => {});
            scanning = scanAll(chatsDir, req.query.refresh === '1', tz).finally(() => { scanning = null; });
            const r = await scanning;
            res.json(r);
        } catch (e) {
            console.error('[webweb] scan failed', e);
            res.status(500).json({ error: String(e?.message || e) });
        }
    });
    router.get('/pair', async (req, res) => {
        const chatsDir = req.user?.directories?.chats;
        const char = String(req.query.char ?? '');
        const persona = String(req.query.persona ?? '');
        if (!chatsDir || !char || !persona) return res.status(400).json({ error: 'char and persona are required' });
        try {
            if (scanning) await scanning;
            const charDir = path.join(chatsDir, char);
            const hits = lastRows.filter(r => r.char === char && r.persona === persona)
                .map(r => ({ ...r, fp: path.join(charDir, r.file) }))
                .filter(r => cache.has(r.fp));
            if (!hits.length) return res.json({ chats: 0 });
            hits.sort((a, b) => a.first - b.first);
            const first = hits.find(h => !h.branch) || hits[0];
            const longest = hits.reduce((a, b) => (b.len > a.len ? b : a));
            const lines = await firstLines(first.fp, persona);
            res.json({
                chats: hits.filter(h => !h.branch).length,
                branches: hits.filter(h => h.branch).length,
                msgs: hits.reduce((a, b) => a + b.msgs, 0),
                first: first.first,
                last: Math.max(...hits.map(h => h.last)),
                firstFile: first.file,
                ...lines,
                longest: { file: longest.file, msgs: longest.len, first: longest.first, last: longest.last },
            });
        } catch (e) {
            console.error('[webweb] pair failed', e);
            res.status(500).json({ error: String(e?.message || e) });
        }
    });
    console.log('[webweb] plugin loaded: GET /api/plugins/webweb/pairs, /pair');
}

module.exports = { init, info, parseSendDate, normPersona };
