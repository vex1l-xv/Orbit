/* Orbit — AniList watch-time tracker. Vanilla JS, no build step. */
'use strict';

const API = 'https://graphql.anilist.co';
/* This app's public AniList client. Its Redirect URL must match the site address. Forks: change this. */
const CLIENT_ID = '61884';
const STALE_MS = 12 * 3600 * 1000;
const PAGE_SIZE = 40;
/* Keys are prefixed because every repo on <user>.github.io shares one origin. */
const K = { token: 'orbit.token', settings: 'orbit.settings', local: 'orbit.local', pending: 'orbit.loginAt' };

const STATUS = {
  CURRENT: 'Watching', REPEATING: 'Rewatching', COMPLETED: 'Completed',
  PLANNING: 'Plan to Watch', PAUSED: 'On Hold', DROPPED: 'Dropped'
};
const TABS = [['CURRENT', 'Watching'], ['COMPLETED', 'Completed'], ['PLANNING', 'Plan to Watch'], ['PAUSED', 'On Hold'], ['DROPPED', 'Dropped'], ['ALL', 'All']];

/* ---------- storage ---------- */
function load(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; }
  catch { return fallback; }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); }
  catch { toast('Phone storage is full; that change was not saved.'); }
}

const idb = {
  open() {
    return new Promise((res, rej) => {
      const r = indexedDB.open('orbit', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  },
  async run(mode, fn) {
    const db = await this.open();
    return new Promise((res, rej) => {
      const tx = db.transaction('kv', mode);
      const req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => { db.close(); res(req.result); };
      tx.onerror = tx.onabort = () => { db.close(); rej(tx.error); };
    });
  },
  get(k) { return this.run('readonly', s => s.get(k)); },
  set(k, v) { return this.run('readwrite', s => s.put(v, k)); },
  del(k) { return this.run('readwrite', s => s.delete(k)); }
};

/* ---------- state ---------- */
const settings = Object.assign({ username: '', grayCovers: false, repeats: false, autoStale: true }, load(K.settings, {}));
let local = normalizeLocal(load(K.local, {}));
let token = load(K.token, null);
/* data: { user:{id,name}, entries:{mediaId:entry}, media:{mediaId:media}, syncedAt } */
let data = null;
let franchises = [];
let franchiseOf = new Map();
let syncing = false;
const ui = { tab: 'overview', status: 'CURRENT', q: '', genre: '', decade: '', sort: 'recent', frSort: 'hours', limit: PAGE_SIZE, open: new Set() };

function normalizeLocal(x) {
  const obj = v => (v && typeof v === 'object' && !Array.isArray(v)) ? v : {};
  x = obj(x);
  return {
    notes: obj(x.notes),   // id -> {note, tags[]}
    links: Array.isArray(x.links) ? x.links.filter(p => Array.isArray(p) && p.length === 2).map(p => p.map(Number)) : [],
    solo: obj(x.solo),     // id -> true : ignore AniList links for this title
    names: obj(x.names)    // franchise key -> custom name
  };
}
const saveLocal = () => save(K.local, local);
const saveSettings = () => save(K.settings, settings);

/* ---------- AniList API ---------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
let lastRequest = 0;

async function gql(query, variables = {}, attempt = 0) {
  if (!navigator.onLine) throw new Error('You are offline. Showing cached data.');
  /* AniList is currently limited to about 30 requests per minute: space calls out. */
  const wait = lastRequest + 2100 - Date.now();
  lastRequest = Date.now() + Math.max(0, wait);
  if (wait > 0) await sleep(wait);

  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  let res;
  try { res = await fetch(API, { method: 'POST', headers, body: JSON.stringify({ query, variables }) }); }
  catch { throw new Error('Could not reach AniList. Check your connection, or wait a minute if you synced repeatedly.'); }

  if (res.status === 429 && attempt < 2) {
    const secs = Number(res.headers.get('Retry-After')) || 60;
    toast(`AniList rate limit. Retrying in ${secs}s…`, secs * 1000);
    await sleep(secs * 1000);
    return gql(query, variables, attempt + 1);
  }
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || json.errors) {
    const msg = json?.errors?.[0]?.message || `AniList error ${res.status}`;
    if (token && (res.status === 401 || /invalid token/i.test(msg))) {
      logout(true);
      throw new Error('Your login expired or the token is invalid. Please log in again.');
    }
    if (res.status === 404 || /user not found|private user/i.test(msg)) throw new Error('User not found, or the profile is private. Log in to read a private list.');
    throw new Error(msg);
  }
  return json.data;
}

const MEDIA_FIELDS = `
  id title { romaji english } format status episodes duration genres seasonYear
  startDate { year month day } nextAiringEpisode { episode }
  coverImage { medium }
  relations { edges { relationType(version: 2) node { id type } } }`;

const Q_VIEWER = `query { Viewer { id name } }`;
const Q_LIST = `query ($userId: Int, $userName: String, $chunk: Int) {
  MediaListCollection(userId: $userId, userName: $userName, type: ANIME, chunk: $chunk, perChunk: 500) {
    hasNextChunk user { id name }
    lists { entries {
      id mediaId status progress repeat updatedAt score(format: POINT_100) notes private
      media { ${MEDIA_FIELDS} }
    } }
  }
}`;
const Q_MEDIA = `query ($ids: [Int]) { Page(perPage: 50) { media(id_in: $ids, type: ANIME) { ${MEDIA_FIELDS} } } }`;
const M_SAVE = `mutation ($mediaId: Int, $status: MediaListStatus, $progress: Int, $scoreRaw: Int) {
  SaveMediaListEntry(mediaId: $mediaId, status: $status, progress: $progress, scoreRaw: $scoreRaw) {
    id mediaId status progress repeat updatedAt score(format: POINT_100)
  }
}`;

const LINK_TYPES = new Set(['PREQUEL', 'SEQUEL', 'SIDE_STORY', 'SPIN_OFF', 'ALTERNATIVE', 'PARENT', 'SUMMARY']);

function slimMedia(m) {
  const d = m.startDate || {};
  return {
    id: m.id,
    title: m.title.english || m.title.romaji || 'Untitled',
    romaji: m.title.romaji || '',
    format: m.format || '',
    airing: m.status || '',
    episodes: m.episodes || null,
    aired: m.nextAiringEpisode ? m.nextAiringEpisode.episode - 1 : null,
    duration: m.duration || null,
    genres: m.genres || [],
    year: d.year || m.seasonYear || null,
    sortDate: (d.year || 9999) * 10000 + (d.month || 12) * 100 + (d.day || 31),
    cover: m.coverImage?.medium || '',
    rel: (m.relations?.edges || [])
      .filter(e => e.node && e.node.type === 'ANIME' && LINK_TYPES.has(e.relationType))
      .map(e => [e.relationType, e.node.id])
  };
}

async function sync() {
  if (syncing) return;
  if (!token && !settings.username) { openSettings(); return; }
  syncing = true;
  document.getElementById('syncBtn').classList.add('spin');
  try {
    let vars;
    if (token) {
      const viewer = (await gql(Q_VIEWER)).Viewer;
      vars = { userId: viewer.id };
      settings.username = viewer.name; saveSettings();
    } else vars = { userName: settings.username };

    const entries = {}, media = {};
    let user = null, chunk = 1, more = true;
    while (more) {
      toast(`Loading your list (part ${chunk})…`);
      const c = (await gql(Q_LIST, { ...vars, chunk })).MediaListCollection;
      user = c.user;
      for (const list of c.lists) for (const e of list.entries) {
        if (!e.media) continue;
        media[e.mediaId] = slimMedia(e.media);
        const { media: _drop, ...entry } = e;
        entries[e.mediaId] = entry;   // custom lists repeat entries; keyed by id so counted once
      }
      more = c.hasNextChunk; chunk++;
    }

    /* Show the list right away, then fill gaps between related titles. */
    const previous = data?.media || {};
    for (const id in previous) if (!media[id]) media[id] = previous[id];
    data = { user, entries, media, syncedAt: Date.now() };
    await persist();
    rebuild();
    await crawlRelations();
    toast(`Synced ${Object.keys(entries).length} titles.`);
  } catch (err) {
    toast(err.message, 6000);
  } finally {
    syncing = false;
    document.getElementById('syncBtn').classList.remove('spin');
    render();
  }
}

/* Fetch related titles you have not listed, so chains such as A -> (unwatched B) -> C still connect. */
async function crawlRelations() {
  const snapshot = data;
  const tried = new Set();
  for (let round = 0; round < 12; round++) {
    const missing = new Set();
    for (const m of Object.values(snapshot.media))
      for (const [, id] of m.rel) if (!snapshot.media[id] && !tried.has(id)) missing.add(id);
    if (!missing.size || data !== snapshot) break;
    const ids = [...missing];
    for (let i = 0; i < ids.length; i += 50) {
      const batch = ids.slice(i, i + 50);
      batch.forEach(id => tried.add(id));
      toast(`Linking franchises… ${ids.length - i} related titles left`);
      const res = await gql(Q_MEDIA, { ids: batch });
      if (data !== snapshot) return;
      for (const m of res.Page.media) snapshot.media[m.id] = slimMedia(m);
      await persist(); rebuild(); render();
    }
  }
}

const persist = () => idb.set('data', data).catch(() => toast('Could not cache data on this device.'));

/* ---------- franchise engine ---------- */
function unionFind() {
  const p = new Map();
  const find = x => {
    if (!p.has(x)) p.set(x, x);
    while (p.get(x) !== x) { p.set(x, p.get(p.get(x))); x = p.get(x); }
    return x;
  };
  return { find, union(a, b) { a = find(a); b = find(b); if (a !== b) p.set(Math.max(a, b), Math.min(a, b)); } };
}

const stem = t => t.toLowerCase().replace(/[^\p{L}\p{N} ]+/gu, ' ').trim().split(/\s+/).filter(w => !['the', 'a', 'an'].includes(w))[0] || '';

function buildGroups(media, overrides) {
  const solo = id => overrides.solo[id];
  const usable = (a, b) => media[a] && media[b] && !solo(a) && !solo(b);

  /* Pass 1: main story chains. */
  const core = unionFind();
  const side = new Map();                 // id -> Set of ids joined by a "side" relation
  const addSide = (a, b) => (side.get(a) || side.set(a, new Set()).get(a)).add(b);
  for (const m of Object.values(media)) {
    core.find(m.id);
    for (const [type, to] of m.rel) {
      if (!usable(m.id, to)) continue;
      if (type === 'PREQUEL' || type === 'SEQUEL' || type === 'ALTERNATIVE') core.union(m.id, to);
      else { addSide(m.id, to); addSide(to, m.id); }
    }
  }

  /* Which chains contain a TV series, and under what first word? */
  const tvStems = new Map();
  for (const m of Object.values(media)) {
    if (m.format !== 'TV') continue;
    const r = core.find(m.id);
    (tvStems.get(r) || tvStems.set(r, new Set()).get(r)).add(stem(m.romaji || m.title));
  }

  /* Pass 2: side stories. A non-TV title touching two unrelated TV chains is a crossover:
     attach it to one of them so it does not glue both franchises together. */
  const all = unionFind();
  for (const id in media) all.union(+id, core.find(+id));
  const crossover = new Set();
  for (const [id, others] of side) {
    if (media[id].format === 'TV' || tvStems.has(core.find(id))) continue;
    const roots = [...new Set([...others].map(o => core.find(o)).filter(r => tvStems.has(r)))];
    const related = (a, b) => [...tvStems.get(a)].some(s => tvStems.get(b).has(s));
    if (roots.some(r => !related(roots[0], r))) {
      crossover.add(id);
      all.union(id, Math.min(...roots));
    }
  }
  for (const [id, others] of side)
    for (const o of others) if (!crossover.has(id) && !crossover.has(o)) all.union(id, o);

  /* Pass 3: your manual merges win. */
  for (const [a, b] of overrides.links) if (media[a] && media[b]) all.union(a, b);

  const groups = new Map();
  for (const id in media) {
    const r = all.find(+id);
    (groups.get(r) || groups.set(r, []).get(r)).push(+id);
  }
  return groups;
}

function franchiseName(members) {
  const sorted = members.map(id => data.media[id]).sort((a, b) =>
    (a.format === 'TV' ? 0 : 1) - (b.format === 'TV' ? 0 : 1) || a.sortDate - b.sortDate);
  return sorted[0].title
    .replace(/\s*[:\-–]?\s*\(?\b(season\s*\d+|\d+(st|nd|rd|th)\s+season|part\s*\d+|\(?(19|20)\d\d\)?)\)?\s*$/i, '')
    .trim() || sorted[0].title;
}

/* ---------- watch-time maths ---------- */
const totalEps = m => m.episodes || m.aired || null;
const epMinutes = m => m.duration || (m.format === 'MOVIE' ? 100 : m.format === 'MUSIC' ? 4 : 24);

function timeFor(id) {
  const m = data.media[id], e = data.entries[id];
  const progress = e?.progress || 0;
  const rewatched = settings.repeats ? (e?.repeat || 0) * (m.episodes || progress) : 0;
  const total = Math.max(totalEps(m) || 0, progress);
  return { watched: (progress + rewatched) * epMinutes(m), total: (total + rewatched) * epMinutes(m), episodes: progress + rewatched };
}

function rebuild() {
  franchises = []; franchiseOf = new Map();
  if (!data) return;
  for (const [key, ids] of buildGroups(data.media, local)) {
    const listed = ids.filter(id => data.entries[id]);
    if (!listed.length) continue;
    listed.sort((a, b) => data.media[a].sortDate - data.media[b].sortDate);
    let watched = 0, total = 0, updated = 0, done = 0;
    for (const id of listed) {
      const t = timeFor(id);
      watched += t.watched; total += t.total;
      updated = Math.max(updated, data.entries[id].updatedAt || 0);
      if (data.entries[id].status === 'COMPLETED') done++;
    }
    const f = { key, ids: listed, all: ids, name: local.names[key] || franchiseName(ids), watched, total, updated, done };
    franchises.push(f);
    ids.forEach(id => franchiseOf.set(id, f));
  }
}

/* ---------- formatting ---------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hrs = min => (min / 60).toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + 'h';
const int = n => Math.round(n).toLocaleString('en-US');
const pct = (a, b) => b ? Math.min(100, a / b * 100) : 0;
const thumb = url => /^https:\/\//.test(url) ? `<img class="thumb" src="${esc(url)}" alt="" loading="lazy">` : '<span class="thumb"></span>';
const ago = ts => {
  const m = Math.round((Date.now() - ts) / 60000);
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : `${Math.floor(m / 1440)} d ago`;
};
const dateShort = secs => secs ? new Date(secs * 1000).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' }) : '';

/* ---------- filtering ---------- */
function haystack(id) {
  const m = data.media[id], n = local.notes[id], f = franchiseOf.get(id);
  return [m.title, m.romaji, m.genres.join(' '), m.year, m.year ? Math.floor(m.year / 10) * 10 + 's' : '', f?.name, n?.tags?.join(' '), n?.note]
    .join(' ').toLowerCase();
}
function matches(id) {
  const m = data.media[id];
  if (ui.genre && !m.genres.includes(ui.genre)) return false;
  if (ui.decade && Math.floor((m.year || 0) / 10) * 10 !== +ui.decade) return false;
  if (ui.q) { const h = haystack(id); return ui.q.toLowerCase().split(/\s+/).every(w => h.includes(w)); }
  return true;
}

/* ---------- rendering ---------- */
function rowHTML(id, index, active) {
  const m = data.media[id], e = data.entries[id], t = timeFor(id), n = local.notes[id];
  const total = totalEps(m);
  const canAdd = token && (!total || e.progress < total);
  return `<li class="row${active ? ' active' : ''}">
    <span class="dot">${index}</span>
    <div class="card" data-action="detail" data-id="${id}">
      ${thumb(m.cover)}
      <div class="body">
        <button class="title" data-action="detail" data-id="${id}">${esc(m.title)}</button>
        <div class="sub"><span><b>${hrs(t.watched)}</b> / ${total ? hrs(t.total) : '?'}</span><span>EP ${e.progress}/${total || '?'}</span></div>
        <div class="sub"><span>${esc(STATUS[e.status])}${m.year ? ', ' + m.year : ''}</span><span>${dateShort(e.updatedAt)}</span></div>
        <div class="track-bar"><i style="width:${pct(e.progress, total || e.progress)}%"></i></div>
        ${n?.tags?.map(x => `<span class="tag">${esc(x)}</span>`).join('') || ''}
        ${n?.note ? `<p class="note">${esc(n.note)}</p>` : ''}
        ${canAdd ? `<button class="plus" data-action="plus" data-id="${id}">+1 EP</button>` : ''}
      </div>
    </div>
  </li>`;
}

function renderOverview() {
  const ids = Object.keys(data.entries).map(Number);
  const by = {}; let watched = 0, total = 0, episodes = 0; const decades = {};
  for (const id of ids) {
    const t = timeFor(id), m = data.media[id], s = data.entries[id].status;
    watched += t.watched; total += t.total; episodes += t.episodes;
    by[s] = (by[s] || 0) + t.watched;
    if (m.year && t.watched) { const d = Math.floor(m.year / 10) * 10; decades[d] = (decades[d] || 0) + t.watched; }
  }
  const parts = [['Completed', by.COMPLETED || 0, '#fff'], ['Watching', (by.CURRENT || 0) + (by.REPEATING || 0), '#b4b4b4'], ['On Hold', by.PAUSED || 0, '#707070'], ['Dropped', by.DROPPED || 0, '#3d3d3d']];

  /* One orbit per franchise, biggest outside. The longest arc is three quarters of a turn. */
  const top = franchises.filter(f => f.watched > 0).sort((a, b) => b.watched - a.watched).slice(0, 6);
  const tone = i => (1 - i * 0.13).toFixed(2);
  const rings = top.map((f, i) => {
    const r = 152 - i * 13, c = 2 * Math.PI * r, len = (c * 0.75 * f.watched / top[0].watched).toFixed(1);
    return `<circle class="track" cx="160" cy="160" r="${r}"/>
      <circle class="arc o${i}" cx="160" cy="160" r="${r}" opacity="${tone(i)}" stroke-dasharray="${len} ${c.toFixed(1)}"/>
      <circle class="hit" cx="160" cy="160" r="${r}" data-action="open-franchise" data-key="${f.key}" data-orbit="${i}"><title>${esc(f.name)}: ${hrs(f.watched)}</title></circle>`;
  }).join('');

  const recent = ids.filter(id => ['CURRENT', 'REPEATING'].includes(data.entries[id].status))
    .sort((a, b) => data.entries[b].updatedAt - data.entries[a].updatedAt).slice(0, 4);
  const keys = Object.keys(decades).map(Number).sort();
  const max = Math.max(1, ...Object.values(decades));
  const mins = Math.round(watched);

  return `<div class="ov">
  <section class="ov-hero">
    <div class="orbit">
      <svg viewBox="0 0 320 320" role="img" aria-label="Hours for your biggest franchises">${rings}</svg>
      <div class="orbit-num"><b class="figure">${int(Math.floor(watched / 60))}</b><span>hours ${mins % 60} min watched</span></div>
    </div>
    <p class="sum">That is <b>${(watched / 1440).toFixed(1)} days</b>, or ${int(mins)} minutes, across <b>${int(episodes)} episodes</b> and ${int(ids.length)} titles. You have seen ${pct(watched, total).toFixed(0)}% of the ${hrs(total)} on your list.</p>
  </section>
  <section class="ov-top">
    <div class="section"><h2>Biggest franchises</h2><button class="link" data-action="go" data-to="franchises">All ${franchises.length}</button></div>
    ${top.length ? `<ol class="key">${top.map((f, i) => `<li><button data-action="open-franchise" data-key="${f.key}" data-orbit="${i}">
        <span class="ring-mark" style="opacity:${tone(i)}"></span>${thumb(data.media[f.ids[0]].cover)}
        <span class="body"><h3>${esc(f.name)}</h3><span class="sub">${f.ids.length} title${f.ids.length > 1 ? 's' : ''}</span></span>
        <span class="figure">${hrs(f.watched)}</span></button></li>`).join('')}</ol>` : '<p class="empty">Watch an episode to draw your first orbit.</p>'}
  </section>
  <section class="ov-now">
    <div class="section"><h2>Watching now</h2><button class="link" data-action="go" data-to="watching">Library</button></div>
    ${recent.length ? `<ul class="timeline">${recent.map((id, i) => rowHTML(id, i + 1, i === 0)).join('')}</ul>` : '<p class="empty">Nothing in progress. Start something on AniList, then sync.</p>'}
  </section>
  <section class="ov-split">
    <div class="section"><h2>Where the hours went</h2></div>
    <div class="split">${parts.filter(p => p[1]).map(p => `<i style="flex:${p[1]};background:${p[2]}"></i>`).join('')}</div>
    <ul class="split-key">${parts.map(p => `<li><i style="background:${p[2]}"></i>${p[0]}<b>${hrs(p[1])}</b></li>`).join('')}</ul>
  </section>
  <section class="ov-decades">
    <div class="section"><h2>By release decade</h2></div>
    <div class="decades">${keys.map(d => `<button data-action="decade" data-decade="${d}" aria-label="${d}s, ${hrs(decades[d])}">
        <span>${int(decades[d] / 60)}h</span><i style="height:${(decades[d] / max * 72).toFixed(1)}%"></i><span>${d}s</span></button>`).join('')}</div>
  </section>
  </div>`;
}

function franchiseHTML(f, i) {
  const open = ui.open.has(f.key);
  return `<details class="fr" data-key="${f.key}" ${open ? 'open' : ''}>
    <summary>
      ${thumb(data.media[f.ids[0]].cover)}
      <div class="body"><h3>${esc(f.name)}</h3>
        <div class="sub"><span>${f.ids.length} title${f.ids.length > 1 ? 's' : ''} · ${f.done} done</span><span>${pct(f.watched, f.total).toFixed(0)}%</span></div>
        <div class="track-bar"><i style="width:${pct(f.watched, f.total)}%"></i></div>
      </div>
      <div class="fr-hours">${hrs(f.watched)}<div class="sub" style="justify-content:flex-end">/ ${hrs(f.total)}</div></div>
    </summary>
    <div class="fr-inner">${open ? franchiseInner(f) : ''}</div>
  </details>`;
}
const franchiseInner = f => `<ul class="timeline">${f.ids.map((id, i) => rowHTML(id, i + 1, ['CURRENT', 'REPEATING'].includes(data.entries[id].status))).join('')}</ul>
  <div class="btns"><button class="pill" data-action="rename" data-key="${f.key}">Rename</button>
  <button class="pill" data-action="detail" data-id="${f.ids[0]}" data-open="franchise">Merge / regroup</button></div>`;

const moreButton = n => n > ui.limit ? `<button class="pill more" data-action="more">Show more (${n - ui.limit})</button>` : '';

function renderFranchises() {
  let list = franchises.filter(f => f.ids.some(matches));
  const by = { hours: (a, b) => b.watched - a.watched, recent: (a, b) => b.updated - a.updated, title: (a, b) => a.name.localeCompare(b.name), count: (a, b) => b.ids.length - a.ids.length };
  list.sort(by[ui.frSort]);
  return list.length ? `<div class="franchises">${list.slice(0, ui.limit).map(franchiseHTML).join('')}</div>` + moreButton(list.length) : '<p class="empty">No franchise matches.</p>';
}

function renderLibrary() {
  const inTab = id => ui.status === 'ALL' || data.entries[id].status === ui.status || (ui.status === 'CURRENT' && data.entries[id].status === 'REPEATING');
  const list = Object.keys(data.entries).map(Number).filter(id => inTab(id) && matches(id));
  const by = {
    recent: (a, b) => data.entries[b].updatedAt - data.entries[a].updatedAt,
    hours: (a, b) => timeFor(b).watched - timeFor(a).watched,
    title: (a, b) => data.media[a].title.localeCompare(data.media[b].title),
    year: (a, b) => data.media[b].sortDate - data.media[a].sortDate
  };
  list.sort(by[ui.sort]);
  if (!list.length) return '<p class="empty">Nothing here yet.</p>';
  return `<p class="count">${list.length} titles, ${hrs(list.reduce((s, id) => s + timeFor(id).watched, 0))} watched</p>
    <ul class="timeline library">${list.slice(0, ui.limit).map((id, i) => rowHTML(id, i + 1, i === 0 && ui.sort === 'recent')).join('')}</ul>${moreButton(list.length)}`;
}

function renderFilters() {
  const media = data ? Object.keys(data.entries).map(id => data.media[id]) : [];
  const genres = [...new Set(media.flatMap(m => m.genres))].sort();
  const decades = [...new Set(media.filter(m => m.year).map(m => Math.floor(m.year / 10) * 10))].sort();
  const opts = (list, val) => list.map(([v, l]) => `<option value="${esc(v)}"${String(v) === String(val) ? ' selected' : ''}>${esc(l)}</option>`).join('');
  $('#fGenre').innerHTML = opts([['', 'All genres'], ...genres.map(g => [g, g])], ui.genre);
  $('#fDecade').innerHTML = opts([['', 'All years'], ...decades.map(d => [d, d + 's'])], ui.decade);
  const isFr = ui.tab === 'franchises';
  $('#fSort').innerHTML = isFr
    ? opts([['hours', 'Most hours'], ['recent', 'Recent'], ['count', 'Most titles'], ['title', 'A–Z']], ui.frSort)
    : opts([['recent', 'Recent'], ['hours', 'Most hours'], ['year', 'Newest'], ['title', 'A–Z']], ui.sort);
  $('#statusTabs').hidden = isFr;
  $('#statusTabs').innerHTML = TABS.map(([v, l]) => `<button data-action="status" data-status="${v}" aria-selected="${ui.status === v}">${l}</button>`).join('');
  dressSelects();
}

function render() {
  const has = !!data;
  const arriving = has ? $('#app').hidden : $('#onboard').hidden;
  $('#onboard').hidden = has;
  $('#app').hidden = !has;
  document.body.classList.toggle('gray', settings.grayCovers);
  if (arriving) enter($(has ? '#app' : '#onboard'), 0, 20);
  if (!has) return;
  $('#pageTitle').textContent = { overview: 'Overview', franchises: 'Franchises', watching: 'Watching' }[ui.tab];
  $('#syncMeta').textContent = `${data.user.name}${token ? '' : ' (read only)'}, synced ${ago(data.syncedAt)}`;
  document.querySelectorAll('[data-tab]').forEach(b => b.setAttribute('aria-selected', b.dataset.tab === ui.tab));
  $('#filters').hidden = ui.tab === 'overview';
  if (ui.tab !== 'overview') renderFilters();
  renderView();
}
function renderView() {
  $('#view').innerHTML = ui.tab === 'overview' ? renderOverview() : ui.tab === 'franchises' ? renderFranchises() : renderLibrary();
}

/* ---------- motion ---------- */
const EASE = 'cubic-bezier(.2,.8,.2,1)';
function enter(el, x = 0, y = 14) {
  el?.animate([{ opacity: 0, transform: `translate(${x}px,${y}px)` }, { opacity: 1, transform: 'none' }], { duration: 340, easing: EASE });
}
function closeSheet(d) {
  if (!d.open || d.classList.contains('closing')) return;
  d.classList.add('closing');
  setTimeout(() => { d.classList.remove('closing'); d.close(); }, 200);
}
/* Coming back from AniList with the Back button must not show a faded-out page. */
window.addEventListener('pageshow', () => document.body.getAnimations().forEach(x => x.cancel()));

/* ---------- custom dropdowns ---------- */
/* The real <select> stays hidden and holds the value; a button opens our own list instead of Android's. */
const picker = document.createElement('dialog');
picker.className = 'sheet picker';
document.body.appendChild(picker);
let pickerSelect = null;

function dressSelects() {
  document.querySelectorAll('select').forEach(sel => {
    let btn = sel.previousElementSibling;
    if (!btn?.classList.contains('dd')) {
      btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'dd'; btn.dataset.action = 'pick';
      btn.setAttribute('aria-haspopup', 'listbox');
      sel.before(btn); sel.hidden = true;
    }
    const current = sel.options[sel.selectedIndex]?.text || '';
    btn.textContent = current;
    btn.setAttribute('aria-label', `${sel.getAttribute('aria-label') || pickerTitle(sel)}: ${current}`);
    btn.disabled = sel.disabled;
  });
}
const pickerTitle = sel => ({ fGenre: 'Genre', fDecade: 'Release decade', fSort: 'Sort by', mergeInto: 'Merge into' })[sel.id] || 'Status';

function openPicker(btn) {
  pickerSelect = btn.nextElementSibling;
  const options = [...pickerSelect.options].filter(o => !(pickerSelect.id === 'mergeInto' && !o.value));
  picker.innerHTML = `<div class="sheet-head"><h2>${pickerTitle(pickerSelect)}</h2>
      <button type="button" class="icon-btn inv" data-action="close" aria-label="Close">✕</button></div>
    ${options.length > 12 ? '<input class="line" type="search" id="pickerSearch" placeholder="Type to filter" aria-label="Filter options">' : ''}
    <div role="listbox">${options.map(o => `<button type="button" role="option" class="opt" data-action="choose" data-value="${esc(o.value)}" aria-selected="${o.selected}">${esc(o.text)}</button>`).join('')}</div>`;
  picker.showModal();
  picker.scrollTop = 0;
  picker.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
}

function choose(el) {
  const sel = pickerSelect;
  closeSheet(picker);
  sel.value = el.dataset.value;
  dressSelects();
  sel.dispatchEvent(new Event('change', { bubbles: true }));
}

picker.addEventListener('input', ev => {
  if (ev.target.id !== 'pickerSearch') return;
  const q = ev.target.value.toLowerCase();
  picker.querySelectorAll('.opt').forEach(o => { o.hidden = !o.textContent.toLowerCase().includes(q); });
});

/* ---------- anime page ---------- */
let detailId = null, detailTab = 'about';
const DETAIL_TABS = [['about', 'About'], ['mine', 'My list'], ['franchise', 'Franchise']];
const INFO_TTL = 7 * 24 * 3600 * 1000;
const Q_INFO = `query ($id: Int) { Media(id: $id, type: ANIME) {
  description(asHtml: false) coverImage { extraLarge large } season seasonYear source averageScore
  studios(isMain: true) { nodes { name } } tags { name rank isMediaSpoiler isGeneralSpoiler }
  nextAiringEpisode { episode airingAt } trailer { id site }
} }`;
const infoCache = new Map();   // id -> fetched details, or {error}

const words = s => String(s || '').toLowerCase().replace(/_/g, ' ').replace(/^\w/, c => c.toUpperCase());
const formatName = f => ({ TV: 'TV', TV_SHORT: 'TV short', OVA: 'OVA', ONA: 'ONA' })[f] || words(f);
/* AniList descriptions carry stray HTML. Keep the line breaks, drop every tag. */
function plainText(html) {
  const doc = new DOMParser().parseFromString(String(html || '').replace(/\n/g, '').replace(/<br\s*\/?>/gi, '\n'), 'text/html');
  return doc.body.textContent.replace(/\n{3,}/g, '\n\n').trim();
}

async function loadInfo(id) {
  let info = null;
  try { info = await idb.get('info:' + id); } catch { /* cache is optional */ }
  if (info) { infoCache.set(id, info); paintAbout(id); }
  if (info && Date.now() - info.at < INFO_TTL) return;
  try {
    const media = (await gql(Q_INFO, { id })).Media;
    info = { ...media, at: Date.now() };
    infoCache.set(id, info);
    idb.set('info:' + id, info).catch(() => {});
  } catch (err) {
    if (info) return;
    infoCache.set(id, { error: err.message });
  }
  paintAbout(id);
}

function paintAbout(id) {
  if (detailId !== id || !$('#paneAbout')) return;
  $('#paneAbout').innerHTML = aboutHTML(id);
  const cover = infoCache.get(id)?.coverImage;
  const url = cover?.extraLarge || cover?.large;
  if (/^https:\/\//.test(url)) $('#poster').src = url;
}

function aboutHTML(id) {
  const m = data.media[id], info = infoCache.get(id) || {};
  const text = plainText(info.description);
  const studio = info.studios?.nodes?.map(s => s.name).join(', ');
  const facts = [
    ['Format', formatName(m.format)],
    ['Episodes', totalEps(m) || 'Unknown'],
    ['Episode length', `${epMinutes(m)} min${m.duration ? '' : ' (estimate)'}`],
    ['Airing', words(m.airing)],
    ['Season', info.season ? `${words(info.season)} ${info.seasonYear || ''}` : m.year],
    ['Studio', studio],
    ['Source', words(info.source)],
    ['AniList average', info.averageScore ? info.averageScore + '%' : '']
  ].filter(f => f[1]);
  const tags = (info.tags || []).filter(t => t.rank >= 40);
  const spoils = t => t.isMediaSpoiler || t.isGeneralSpoiler;
  const chip = t => `<li${spoils(t) ? ' class="spoiler" hidden' : ''}>${esc(t.name)}<span>${t.rank}%</span></li>`;
  const next = info.nextAiringEpisode;
  const trailer = info.trailer?.site === 'youtube' && /^[\w-]+$/.test(info.trailer.id) ? `https://youtu.be/${info.trailer.id}` : '';
  const story = text ? `<p class="story${text.length > 420 ? ' clamp' : ''}">${esc(text)}</p>
      ${text.length > 420 ? '<button class="link" data-action="more-story">Read more</button>' : ''}`
    : `<p class="muted">${info.error ? esc('Could not load the description. ' + info.error) : info.at ? 'AniList has no description for this title.' : 'Loading the description…'}</p>
      ${info.error ? `<button class="pill" data-action="retry-info">Try again</button>` : ''}`;

  return `<div class="about-grid">
    <section>
      <h3 class="group">Story</h3>${story}
      ${next ? `<p class="next">Episode ${next.episode} airs ${new Date(next.airingAt * 1000).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}</p>` : ''}
      ${m.genres.length ? `<h3 class="group">Genres</h3><ul class="genres">${m.genres.map(g => `<li>${esc(g)}</li>`).join('')}</ul>` : ''}
      ${tags.length ? `<h3 class="group">Tags</h3><ul class="genres tags">${tags.map(chip).join('')}</ul>
        ${tags.some(spoils) ? `<button class="link" data-action="spoilers">Show ${tags.filter(spoils).length} spoiler tags</button>` : ''}` : ''}
    </section>
    <section>
      <h3 class="group">Details</h3>
      <dl class="facts">${facts.map(([k, v]) => `<div><dt>${k}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
      <div class="btns">${trailer ? `<a class="pill solid" href="${trailer}" target="_blank" rel="noopener">Watch trailer</a>` : ''}
        <a class="pill" href="https://anilist.co/anime/${id}" target="_blank" rel="noopener">Open on AniList</a></div>
    </section>
  </div>`;
}

function mineHTML(id) {
  const m = data.media[id], e = data.entries[id], t = timeFor(id), n = local.notes[id] || {};
  const dis = token ? '' : 'disabled', total = totalEps(m);
  return `<div class="about-grid">
    <section>
      <div class="time">
        <p><b class="figure">${hrs(t.watched)}</b> ${total ? 'of ' + hrs(t.total) + ' watched' : 'watched so far'}</p>
        <div class="track-bar"><i style="width:${pct(e.progress, total || e.progress)}%"></i></div>
      </div>
      <h3 class="group">AniList entry</h3>
      ${token ? '' : '<p class="muted">Log in to change your status, episodes or score.</p><button class="login-box" data-action="login"><span><b>Log in with AniList</b></span><i aria-hidden="true">↗</i></button>'}
      <form id="editForm">
        <label class="muted small">Status<select name="status" ${dis}>${Object.entries(STATUS).map(([v, l]) => `<option value="${v}"${v === e.status ? ' selected' : ''}>${l}</option>`).join('')}</select></label>
        <label class="muted small" for="progress">Episodes watched</label>
        <div class="stepper">
          <button type="button" data-action="step" data-by="-1" aria-label="One episode less" ${dis}>−</button>
          <input id="progress" name="progress" type="number" inputmode="numeric" min="0" max="${total || 10000}" value="${e.progress}" ${dis}>
          <button type="button" data-action="step" data-by="1" aria-label="One episode more" ${dis}>+</button>
        </div>
        <label class="muted small">Score out of 10<input class="line" name="score" type="number" inputmode="decimal" min="0" max="10" step="0.1" value="${e.score ? e.score / 10 : ''}" ${dis}></label>
        ${token ? '<button class="step" type="submit"><span>Save to AniList</span><span aria-hidden="true">↗</span></button>' : ''}
      </form>
    </section>
    <section>
      ${e.notes ? `<h3 class="group">AniList notes</h3><p class="note">${esc(e.notes)}</p>` : ''}
      <h3 class="group">Private notes (this device only)</h3>
      <form id="noteForm">
        <textarea name="note" placeholder="Jot something down">${esc(n.note || '')}</textarea>
        <input class="line" name="tags" placeholder="Your own tags, comma separated" value="${esc((n.tags || []).join(', '))}">
        <button class="pill solid" type="submit" style="margin-top:14px">Save note</button>
      </form>
    </section>
  </div>`;
}

function franchisePaneHTML(id) {
  const f = franchiseOf.get(id);
  const others = franchises.filter(x => x !== f).sort((a, b) => a.name.localeCompare(b.name));
  return `<h3 class="group">${esc(f.name)}: ${hrs(f.watched)} of ${hrs(f.total)}</h3>
    <ul class="related">${f.ids.map(x => {
      const m = data.media[x];
      return `<li><button data-action="detail" data-id="${x}" data-tab-keep="1"${x === id ? ' aria-current="true"' : ''}>
        ${thumb(m.cover)}<span class="body"><h3>${esc(m.title)}</h3><span class="sub">${esc(formatName(m.format))}${m.year ? ', ' + m.year : ''}, ${esc(STATUS[data.entries[x].status])}</span></span>
        <span class="num">${hrs(timeFor(x).watched)}</span></button></li>`;
    }).join('')}</ul>
    <h3 class="group">Fix the grouping</h3>
    <label class="muted small">Merge this franchise into
      <select id="mergeInto"><option value="">Choose…</option>${others.map(x => `<option value="${x.key}">${esc(x.name)}</option>`).join('')}</select>
    </label>
    <div class="btns">
      <button class="pill" data-action="split">Split this title out</button>
      <button class="pill" data-action="regroup-reset">Reset to automatic</button>
    </div>`;
}

function openDetail(id, tab) {
  const d = $('#detail'), samePage = d.open && detailId === id;
  detailId = id;
  if (tab) detailTab = tab;
  const m = data.media[id];
  $('#detailBody').innerHTML = `
    <header class="page-head">
      <button class="icon-btn" data-action="close" aria-label="Back">
        <svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7"/></svg></button>
      <div class="hero-card">
        ${/^https:\/\//.test(m.cover) ? `<img id="poster" class="poster" src="${esc(m.cover)}" alt="">` : '<img id="poster" class="poster" alt="">'}
        <div>
          <h2>${esc(m.title)}</h2>
          ${m.romaji && m.romaji !== m.title ? `<p class="romaji">${esc(m.romaji)}</p>` : ''}
          <p class="romaji">${esc(formatName(m.format))}${m.year ? ', ' + m.year : ''}, ${totalEps(m) || '?'} episodes</p>
        </div>
      </div>
    </header>
    <div class="page-join"><div class="page-main">
      <nav class="seg dark" role="tablist">${DETAIL_TABS.map(([k, l]) => `<button role="tab" data-action="pane" data-pane="${k}" aria-selected="${k === detailTab}">${l}</button>`).join('')}</nav>
      <div id="paneAbout" data-pane-body="about"${detailTab === 'about' ? '' : ' hidden'}>${aboutHTML(id)}</div>
      <div data-pane-body="mine"${detailTab === 'mine' ? '' : ' hidden'}>${mineHTML(id)}</div>
      <div data-pane-body="franchise"${detailTab === 'franchise' ? '' : ' hidden'}>${franchisePaneHTML(id)}</div>
    </div></div>`;
  dressSelects();
  if (!d.open) d.showModal();
  if (!samePage) d.scrollTop = 0;
  paintAbout(id);
  loadInfo(id);
}

/* Redraw after a save, unless you are in the middle of typing. */
function refreshDetail() {
  const d = $('#detail');
  if (d.open && data.entries[detailId] && !d.contains(document.activeElement?.closest('input,textarea'))) openDetail(detailId);
}

function showPane(name) {
  detailTab = name;
  document.querySelectorAll('[data-pane]').forEach(b => b.setAttribute('aria-selected', b.dataset.pane === name));
  document.querySelectorAll('[data-pane-body]').forEach(p => { p.hidden = p.dataset.paneBody !== name; });
  enter(document.querySelector(`[data-pane-body="${name}"]`));
}

function regroup(message) {
  saveLocal(); rebuild(); render();
  openDetail(detailId);
  toast(message);
}

/* ---------- writing back to AniList ---------- */
const queues = new Map();   // one save chain per title, so fast taps arrive in order

function updateEntry(id, changes) {
  if (!token) return toast('Log in to update AniList.');
  if (!navigator.onLine) return toast('You are offline; AniList updates need a connection.');
  const e = data.entries[id];
  const before = { ...e };
  Object.assign(e, changes.local, { updatedAt: Math.floor(Date.now() / 1000) });
  rebuild(); render(); refreshDetail();

  let q = queues.get(id);
  if (!q) queues.set(id, q = { chain: Promise.resolve(), pending: null, confirmed: before });
  if (q.pending) { Object.assign(q.pending, changes.remote); return; }
  q.pending = { mediaId: id, ...changes.remote };
  q.chain = q.chain.then(async () => {
    await sleep(600);
    const vars = q.pending; q.pending = null;
    try {
      const saved = (await gql(M_SAVE, vars)).SaveMediaListEntry;
      q.confirmed = { ...data.entries[id], ...saved };
      if (!q.pending) data.entries[id] = q.confirmed;
      toast('Saved to AniList.');
    } catch (err) {
      if (!q.pending) data.entries[id] = q.confirmed;
      toast('Not saved: ' + err.message, 6000);
    }
    if (!q.pending) queues.delete(id);   // next edit starts from the latest synced entry
    await persist(); rebuild(); render(); refreshDetail();
  });
}

function plusOne(id) {
  const e = data.entries[id], total = data.media[id].episodes;
  const progress = e.progress + 1;
  const change = { progress };
  if (total && progress >= total) {
    change.status = 'COMPLETED';
  } else if (['PLANNING', 'PAUSED', 'DROPPED'].includes(e.status)) change.status = 'CURRENT';
  updateEntry(id, { local: change, remote: change });
}

/* ---------- auth ---------- */
function login() {
  if (!navigator.onLine) return toast('You are offline. Connect to log in.');
  save(K.pending, Date.now());
  document.body.animate([{ opacity: 1 }, { opacity: 0, transform: 'scale(.97)' }], { duration: 240, easing: 'ease-in', fill: 'forwards' });
  setTimeout(() => { location.href = `https://anilist.co/api/v2/oauth/authorize?client_id=${CLIENT_ID}&response_type=token`; }, 240);
}

/* Returns true if a fresh token arrived in the URL fragment. */
function consumeRedirect() {
  if (!/access_token=|error=/.test(location.hash)) return false;
  const params = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname + location.search);
  const started = load(K.pending, 0);
  localStorage.removeItem(K.pending);
  const t = params.get('access_token');
  /* Only accept a token if this app started a login recently. */
  if (!t || Date.now() - started > 15 * 60000) { toast('Login was not completed. Try again from Settings.', 6000); return false; }
  token = t; save(K.token, token);
  return true;
}

function logout(silent) {
  token = null; localStorage.removeItem(K.token);
  /* Private entries must not stay visible after logging out. */
  if (data) {
    for (const id in data.entries) if (data.entries[id].private) delete data.entries[id];
    persist(); rebuild();
  }
  render(); updateSettingsUI();
  if (!silent) toast('Logged out. Cached public data is still here.');
}

async function disconnect() {
  if (!confirm('Remove the cached list and login from this phone? Your notes are kept.')) return;
  token = null; localStorage.removeItem(K.token);
  settings.username = ''; saveSettings();
  data = null;
  await idb.del('data').catch(() => {});
  rebuild(); closeSheet($('#settings')); render();
}

/* ---------- backup ---------- */
function exportJSON() {
  const blob = new Blob([JSON.stringify({ app: 'orbit', version: 1, exportedAt: new Date().toISOString(), settings, local, data }, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `orbit-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

async function importJSON(file) {
  try {
    const j = JSON.parse(await file.text());
    if (j.app !== 'orbit') throw new Error('This is not an Orbit backup.');
    local = normalizeLocal(j.local); saveLocal();
    for (const k of ['username', 'grayCovers', 'repeats', 'autoStale'])
      if (typeof j.settings?.[k] === typeof settings[k]) settings[k] = j.settings[k];
    saveSettings();
    if (j.data?.entries && j.data?.media && j.data?.user) { data = sanitize(j.data); await persist(); }
    rebuild(); render(); updateSettingsUI();
    toast('Backup restored.');
  } catch (err) { toast('Import failed: ' + err.message, 6000); }
}

/* Coerce imported numbers and arrays so a hand-edited file cannot inject markup or break rendering. */
function sanitize(d) {
  const out = { user: { id: +d.user.id, name: String(d.user.name) }, entries: {}, media: {}, syncedAt: +d.syncedAt || 0 };
  for (const m of Object.values(d.media)) {
    const id = +m.id; if (!id) continue;
    out.media[id] = {
      id, title: String(m.title), romaji: String(m.romaji || ''), format: String(m.format || ''), airing: String(m.airing || ''),
      episodes: +m.episodes || null, aired: +m.aired || null, duration: +m.duration || null, year: +m.year || null, sortDate: +m.sortDate || 0,
      cover: String(m.cover || ''), genres: Array.isArray(m.genres) ? m.genres.map(String) : [],
      rel: Array.isArray(m.rel) ? m.rel.map(r => [String(r[0]), +r[1]]) : []
    };
  }
  for (const e of Object.values(d.entries)) {
    const id = +e.mediaId; if (!out.media[id] || !STATUS[e.status]) continue;
    out.entries[id] = { id: +e.id, mediaId: id, status: e.status, progress: +e.progress || 0, repeat: +e.repeat || 0, updatedAt: +e.updatedAt || 0, score: +e.score || 0, notes: String(e.notes || ''), private: !!e.private };
  }
  return out;
}

/* ---------- UI plumbing ---------- */
const $ = s => document.querySelector(s);
let toastTimer;
function toast(msg, ms = 2600) {
  const el = $('#toast');
  /* Modal dialogs sit on the top layer, so the toast must live inside an open one. */
  (document.querySelector('dialog[open]') || document.body).appendChild(el);
  el.textContent = msg; el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

function updateSettingsUI() {
  $('#sUser').value = settings.username;
  $('#sLogin').hidden = !!token;
  $('#authState').textContent = token ? `Logged in as ${settings.username || 'AniList user'}.` : 'Not logged in.';
  $('#oGray').checked = settings.grayCovers;
  $('#oRepeat').checked = settings.repeats;
  $('#oStale').checked = settings.autoStale;
}
function openSettings() { updateSettingsUI(); if (!$('#settings').open) $('#settings').showModal(); }

/* Back gesture: Overview is the root, any other tab sits one step above it. */
function goTab(tab) {
  if (tab === ui.tab) return showTab(tab);
  if (tab === 'overview' && history.state?.tab) return history.back();   // popstate draws it
  if (tab !== 'overview') history[history.state?.tab ? 'replaceState' : 'pushState']({ tab }, '');
  showTab(tab);
}
window.addEventListener('popstate', () => {
  const open = [...document.querySelectorAll('dialog[open]')].pop();
  if (open) {   // browsers that do not close dialogs on Back by themselves
    closeSheet(open);
    if (ui.tab !== 'overview') history.pushState({ tab: ui.tab }, '');
    return;
  }
  const tab = history.state?.tab || 'overview';
  if (data && tab !== ui.tab) showTab(tab);
});
/* Android Back (and Esc) on a sheet: slide it away instead of vanishing. */
document.addEventListener('cancel', ev => {
  if (!ev.target.matches?.('dialog.sheet') || !ev.cancelable) return;
  ev.preventDefault();
  closeSheet(ev.target);
}, true);

function showTab(tab) {
  const order = ['overview', 'franchises', 'watching'];
  const direction = Math.sign(order.indexOf(tab) - order.indexOf(ui.tab));
  ui.tab = tab; ui.limit = PAGE_SIZE; render(); window.scrollTo(0, 0);
  enter($('#filters'), direction * 28, direction ? 0 : 14);
  enter($('#view'), direction * 28, direction ? 0 : 14);
}

const actions = {
  pick: openPicker,
  choose,
  settings: openSettings,
  sync,
  close: el => closeSheet(el.closest('dialog')),
  login,
  logout: () => logout(false),
  disconnect,
  export: exportJSON,
  import: () => $('#importFile').click(),
  'paste-token': () => {
    const t = $('#sToken').value.trim();
    if (!t) return;
    token = t; save(K.token, t); $('#sToken').value = '';
    updateSettingsUI(); closeSheet($('#settings')); sync();
  },
  go: el => goTab(el.dataset.to),
  decade: el => { ui.decade = el.dataset.decade; ui.status = 'ALL'; goTab('watching'); },
  status: el => { ui.status = el.dataset.status; ui.limit = PAGE_SIZE; renderFilters(); renderView(); enter($('#view')); },
  more: () => { ui.limit += PAGE_SIZE; renderView(); },
  detail: el => openDetail(+el.dataset.id, el.dataset.tabKeep ? 'about' : el.dataset.open || 'about'),
  pane: el => showPane(el.dataset.pane),
  'more-story': el => { el.previousElementSibling.classList.remove('clamp'); el.remove(); },
  spoilers: el => { document.querySelectorAll('.tags .spoiler').forEach(x => { x.hidden = false; }); el.remove(); },
  'retry-info': () => { infoCache.delete(detailId); paintAbout(detailId); loadInfo(detailId); },
  step: el => {
    const input = $('#progress');
    input.value = Math.min(+input.max, Math.max(0, (+input.value || 0) + +el.dataset.by));
  },
  plus: el => plusOne(+el.dataset.id),
  'open-franchise': el => {
    const key = +el.dataset.key;
    Object.assign(ui, { q: '', genre: '', decade: '', frSort: 'hours' });
    $('#q').value = ''; ui.open.add(key);
    goTab('franchises');
    document.querySelector(`details[data-key="${key}"]`)?.scrollIntoView();
  },
  rename: el => {
    const key = +el.dataset.key, f = franchises.find(x => x.key === key);
    const name = prompt('Franchise name (leave empty for automatic)', f.name);
    if (name === null) return;
    if (name.trim()) local.names[key] = name.trim(); else delete local.names[key];
    saveLocal(); rebuild(); renderView();
  },
  split: () => {
    local.solo[detailId] = true;
    local.links = local.links.filter(p => !p.includes(detailId));
    regroup('Title split into its own group.');
  },
  'regroup-reset': () => {
    const f = franchiseOf.get(detailId), ids = new Set(f.all);
    ids.forEach(id => delete local.solo[id]);
    local.links = local.links.filter(([a, b]) => !ids.has(a) && !ids.has(b));
    delete local.names[f.key];
    regroup('Grouping reset to automatic.');
  }
};

document.addEventListener('click', ev => {
  const summary = ev.target.closest('details.fr > summary');
  if (summary) summary.parentElement.dataset.tapped = '1';
  const tab = ev.target.closest('[data-tab]');
  if (tab) return goTab(tab.dataset.tab);
  const el = ev.target.closest('[data-action]');
  if (el && actions[el.dataset.action]) { ev.preventDefault(); actions[el.dataset.action](el); return; }
  if (ev.target.matches('dialog.sheet')) {   // tap on the backdrop
    const r = ev.target.getBoundingClientRect();
    if (ev.clientY < r.top || ev.clientY > r.bottom || ev.clientX < r.left || ev.clientX > r.right) closeSheet(ev.target);
  }
});

/* Build franchise rows only when expanded. */
document.addEventListener('toggle', ev => {
  const d = ev.target;
  if (!d.matches?.('details.fr')) return;
  const key = +d.dataset.key;
  if (d.open) {
    ui.open.add(key);
    const f = franchises.find(x => x.key === key);
    if (f) d.querySelector('.fr-inner').innerHTML = franchiseInner(f);
    if (d.dataset.tapped) { delete d.dataset.tapped; enter(d.querySelector('.fr-inner'), 0, -10); }
  } else ui.open.delete(key);
}, true);

document.addEventListener('submit', ev => {
  ev.preventDefault();
  const form = ev.target, fd = new FormData(form);
  if (form.id === 'onboardForm' || form.id === 'userForm') {
    const name = (form.id === 'userForm' ? $('#sUser').value : fd.get('username')).trim();
    if (!name) return;
    if (token) return toast('You are logged in. Log out to view a different username.');
    if (name !== settings.username) data = null;
    settings.username = name; saveSettings();
    closeSheet($('#settings'));
    render(); sync();
  } else if (form.id === 'editForm') {
    const progress = Math.max(0, Math.round(+fd.get('progress') || 0));
    const score = Math.round(Math.min(10, Math.max(0, +fd.get('score') || 0)) * 10);
    const status = fd.get('status');
    document.activeElement?.blur();
    updateEntry(detailId, { local: { progress, score, status }, remote: { progress, scoreRaw: score, status } });
  } else if (form.id === 'noteForm') {
    const note = fd.get('note').trim();
    const tags = fd.get('tags').split(',').map(s => s.trim()).filter(Boolean);
    if (note || tags.length) local.notes[detailId] = { note, tags }; else delete local.notes[detailId];
    saveLocal(); renderView(); toast('Note saved on this device.');
  }
});

document.addEventListener('change', ev => {
  const t = ev.target;
  if (t.id === 'fGenre') ui.genre = t.value;
  else if (t.id === 'fDecade') ui.decade = t.value;
  else if (t.id === 'fSort') ui[ui.tab === 'franchises' ? 'frSort' : 'sort'] = t.value;
  else if (t.id === 'mergeInto' && t.value) {
    local.links.push([detailId, +t.value]);
    delete local.solo[detailId]; delete local.solo[+t.value];
    return regroup('Franchises merged.');
  } else if (t.id === 'importFile') { if (t.files[0]) importJSON(t.files[0]); t.value = ''; return; }
  else if (['oGray', 'oRepeat', 'oStale'].includes(t.id)) {
    settings[{ oGray: 'grayCovers', oRepeat: 'repeats', oStale: 'autoStale' }[t.id]] = t.checked;
    saveSettings(); rebuild(); render(); return;
  } else return;
  ui.limit = PAGE_SIZE; renderView();
});

let searchTimer;
$('#q').addEventListener('input', ev => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { ui.q = ev.target.value.trim(); ui.limit = PAGE_SIZE; renderView(); }, 180);
});

/* ---------- boot ---------- */
(async function init() {
  const freshLogin = consumeRedirect();
  ui.tab = history.state?.tab || 'overview';   // keep your place after a reload
  try { data = (await idb.get('data')) || null; } catch { data = null; }
  rebuild(); render();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
  navigator.storage?.persist?.();
  const stale = data && settings.autoStale && Date.now() - data.syncedAt > STALE_MS;
  if (freshLogin || (navigator.onLine && (stale || (!data && (token || settings.username))))) sync();
})();
