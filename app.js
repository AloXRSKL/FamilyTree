{
/* Family tree. Two modes:
   - local: no Supabase settings in config.js, so the tree saves to this browser (used for the preview);
   - shared: Supabase settings present, so members sign in by email and every change syncs live.
   Data shape (one row per person and per tie, the same as the database tables):
     people: { id: { id, name, gender: "male" | "female" | "", born, died, place, notes, photo, x, y } }
     rels:   [ { id, type: "parent" | "spouse", a, b } ]   parent: a is a parent of b */

const W = 196, H = 68, ROW = 168, GAP = 64, GRID = 14;
const KEY = 'family-tree-v1';
// The card colour comes from gender: blue for male, pink for female, orange when not given.
const GENDERS = { male: 'oklch(78% 0.12 235)', female: 'oklch(80% 0.13 350)', '': 'oklch(82% 0.14 70)' };
const col = p => GENDERS[p.gender] || GENDERS[''];

const $ = s => document.querySelector(s);
const board = $('#board'), world = $('#world'), cardsEl = $('#cards'), pathsEl = $('#paths'), gradsEl = $('#grads');
const panel = $('#panel');

let state = { people: {}, rels: [] };
let view = { x: 0, y: 0, k: 1 };
let sel = null, unionPts = [];
const picked = new Set();   // cards picked for moving together
let selectMode = false;
const undoStack = [];
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Math.random().toString(36).slice(2) + Date.now().toString(36));
const cfg = window.FT_CONFIG || {};
const remote = !!(cfg.supabaseUrl && cfg.supabaseKey);
let sb = null;

/* ---------- storage and undo ---------- */
function save() {
  if (remote) { clearTimeout(syncTimer); setStatus('Saving…'); syncTimer = setTimeout(sync, 350); return; }
  try { localStorage.setItem(KEY, JSON.stringify(state)); } catch (e) { toast('Could not save in this browser (storage full or blocked)'); }
}
function load() {
  try { const s = JSON.parse(localStorage.getItem(KEY)); if (s && s.people && Array.isArray(s.rels)) return s; } catch (e) {}
  return null;
}
function snapshot() {
  undoStack.push(JSON.stringify(state));
  if (undoStack.length > 60) undoStack.shift();
  $('#undo').disabled = false;
}
function undo() {
  const s = undoStack.pop();
  if (!s) return;
  state = JSON.parse(s);
  if (sel && !state.people[sel]) closePanel();
  save(); render(); if (sel) fillPanel();
  $('#undo').disabled = !undoStack.length;
}
function change(fn) { snapshot(); fn(); save(); render(); if (sel) fillPanel(); }

/* ---------- shared mode: sync with Supabase ----------
   `synced` holds each row as the server last saw it. sync() sends only rows that differ, so undo, import
   and every edit go through the same path. Changes from other people arrive by realtime and update both. */
let synced = { people: {}, rels: {} }, syncTimer = null, syncing = false, syncAgain = false;
let PKEYS = ['id', 'name', 'gender', 'born', 'died', 'place', 'notes', 'photo', 'x', 'y'];
const rowP = p => Object.fromEntries(PKEYS.map(k => [k, p[k] ?? (k === 'x' || k === 'y' ? 0 : '')]));
const rowR = r => ({ id: r.id, type: r.type, a: r.a, b: r.b });
const must = async q => { const { error } = await q; if (error) throw error; };
function setStatus(t) { const el = $('#status'); if (el) { el.textContent = t; el.hidden = !remote; } }

async function sync() {
  if (syncing) { syncAgain = true; return; }
  syncing = true;
  try {
    const upP = [], delP = [], upR = [], delR = [];
    for (const p of Object.values(state.people)) { const r = rowP(p); if (synced.people[r.id] !== JSON.stringify(r)) upP.push(r); }
    for (const id in synced.people) if (!state.people[id]) delP.push(id);
    const live = new Set(state.rels.map(r => r.id));
    for (const x of state.rels) { const r = rowR(x); if (synced.rels[r.id] !== JSON.stringify(r)) upR.push(r); }
    for (const id in synced.rels) if (!live.has(id)) delR.push(id);
    if (upP.length) { await must(sb.from('people').upsert(upP)); upP.forEach(r => { synced.people[r.id] = JSON.stringify(r); }); }
    if (delR.length) { await must(sb.from('rels').delete().in('id', delR)); delR.forEach(id => { delete synced.rels[id]; }); }
    if (upR.length) { await must(sb.from('rels').upsert(upR)); upR.forEach(r => { synced.rels[r.id] = JSON.stringify(r); }); }
    if (delP.length) { await must(sb.from('people').delete().in('id', delP)); delP.forEach(id => { delete synced.people[id]; }); }
    setStatus('All changes saved');
    refreshHistorySoon();
  } catch (e) {
    setStatus('Not saved');
    toast('Could not save: ' + (e.message || 'connection problem') + '. Reloading the latest tree.');
    try { await loadRemote(); render(); if (sel) fillPanel(); } catch (e2) {}
  } finally {
    syncing = false;
    if (syncAgain) { syncAgain = false; sync(); }
  }
}
let s3 = false, members = [], myEmail = '', hist = [], histFor = null, histTimer = null;
async function loadRemote() {
  if (!s3) {   // step 3 features switch on once its database update has been run
    const h = await sb.from('history').select('id').limit(1);
    if (!h.error) { s3 = true; PKEYS = [...PKEYS, 'email']; document.body.classList.add('s3'); }
  }
  if (s3) await loadMembers();
  const [p, r] = await Promise.all([sb.from('people').select('*').limit(10000), sb.from('rels').select('*').limit(50000)]);
  if (p.error) throw p.error;
  if (r.error) throw r.error;
  state = { people: {}, rels: [] }; synced = { people: {}, rels: {} };
  for (const row of p.data) { const v = rowP(row); state.people[v.id] = v; synced.people[v.id] = JSON.stringify(v); }
  for (const row of r.data) { const v = rowR(row); state.rels.push(v); synced.rels[v.id] = JSON.stringify(v); }
  undoStack.length = 0; $('#undo').disabled = true;
}
function applyRemote(table, ev) {
  const isP = table === 'people', store = synced[table];
  if (ev.eventType === 'DELETE') {
    const id = ev.old && ev.old.id;
    if (!id || !(id in store)) return;
    delete store[id];
    if (isP) { delete state.people[id]; state.rels = state.rels.filter(r => r.a !== id && r.b !== id); if (sel === id) closePanel(); }
    else state.rels = state.rels.filter(r => r.id !== id);
  } else {
    const v = isP ? rowP(ev.new) : rowR(ev.new), j = JSON.stringify(v);
    if (store[v.id] === j) return;   // our own change coming back
    const mine = isP ? state.people[v.id] : state.rels.find(r => r.id === v.id);
    const pending = mine && store[v.id] !== undefined && JSON.stringify(isP ? rowP(mine) : rowR(mine)) !== store[v.id];
    store[v.id] = j;
    if (!pending) {   // if this browser has unsaved edits to the same row, they win and are sent next
      if (isP) state.people[v.id] = v;
      else if (mine) Object.assign(mine, v); else state.rels.push(v);
    }
  }
  undoStack.length = 0; $('#undo').disabled = true;   // undo can't safely rewind other people's edits
  render(); if (sel) fillPanel();
  refreshHistorySoon();
}

/* ---------- sign-in (shared mode) ---------- */
function gate(which, email) {
  const g = $('#gate');
  g.hidden = !which;
  g.querySelectorAll('[data-gate]').forEach(el => { el.hidden = el.dataset.gate !== which; });
  if (email) g.querySelectorAll('.who').forEach(el => { el.textContent = email; });
}
let entered = false;
async function enter(session) {
  if (entered) return;
  entered = true;
  gate('loading');
  const { data: ok, error } = await sb.rpc('is_member');
  if (error) { entered = false; $('#gateErr').textContent = 'Database check failed: ' + error.message; return gate('notmember', session.user.email); }
  if (!ok) { entered = false; return gate('notmember', session.user.email); }
  myEmail = session.user.email.toLowerCase();
  try { await loadRemote(); } catch (e) { entered = false; return gate('error'); }
  $('#me').textContent = 'Signed in as ' + session.user.email;
  myEmail = session.user.email.toLowerCase();
  sb.channel('tree')
    .on('postgres_changes', { event: '*', schema: 'public', table: 'people' }, ev => applyRemote('people', ev))
    .on('postgres_changes', { event: '*', schema: 'public', table: 'rels' }, ev => applyRemote('rels', ev))
    .on('postgres_changes', { event: '*', schema: 'public', table: 'members' }, () => { if (s3) loadMembers().then(() => { render(); if (sel) fillPanel(); }); })
    .subscribe(st => { if (st === 'SUBSCRIBED') setStatus('Live'); if (st === 'CHANNEL_ERROR' || st === 'TIMED_OUT') setStatus('Offline: reload to catch up'); });
  gate(null); render(); fit(); setStatus('All changes saved');
}
async function startRemote() {
  document.body.classList.add('shared');
  if (!window.supabase) return gate('error');
  sb = window.supabase.createClient(cfg.supabaseUrl, cfg.supabaseKey);
  $('#signinForm').addEventListener('submit', async e => {
    e.preventDefault();
    const email = $('#signinEmail').value.trim().toLowerCase();
    if (!email) return;
    const btn = e.target.querySelector('button'); btn.disabled = true;
    const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: location.origin + location.pathname } });
    btn.disabled = false;
    if (error) { $('#signinErr').textContent = error.message; return; }
    gate('sent', email);
  });
  document.querySelectorAll('[data-signout]').forEach(b => b.addEventListener('click', async () => { await sb.auth.signOut(); location.reload(); }));
  sb.auth.onAuthStateChange((ev, session) => { if (session && (ev === 'SIGNED_IN' || ev === 'INITIAL_SESSION')) setTimeout(() => enter(session)); });
  const { data } = await sb.auth.getSession();
  if (data.session) enter(data.session); else gate('signin');
}

/* ---------- relationships ---------- */
const parentsOf = id => state.rels.filter(r => r.type === 'parent' && r.b === id).map(r => r.a);
const childrenOf = id => state.rels.filter(r => r.type === 'parent' && r.a === id).map(r => r.b);
const spousesOf = id => state.rels.filter(r => r.type === 'spouse' && (r.a === id || r.b === id)).map(r => r.a === id ? r.b : r.a);
function siblingsOf(id) {
  const ps = parentsOf(id), out = new Set();
  ps.forEach(p => childrenOf(p).forEach(c => c !== id && out.add(c)));
  return [...out];
}
const related = (a, b) => state.rels.some(r => (r.a === a && r.b === b) || (r.a === b && r.b === a));
function isAncestor(a, b) {   // is a an ancestor of b? Stops parent links that would loop.
  const seen = new Set(), stack = [b];
  while (stack.length) { const x = stack.pop(); for (const p of parentsOf(x)) { if (p === a) return true; if (!seen.has(p)) { seen.add(p); stack.push(p); } } }
  return false;
}
function link(type, a, b) {
  if (a === b || related(a, b)) return false;
  if (type === 'parent' && (parentsOf(b).length >= 2 || isAncestor(b, a))) return false;
  state.rels.push({ id: uid(), type, a, b });
  return true;
}

/* ---------- people ---------- */
function overlaps(x, y, skip) {
  return Object.values(state.people).some(p => p.id !== skip && Math.abs(p.x - x) < W + 24 && Math.abs(p.y - y) < H + 24);
}
function freeSpot(x, y, dir = 0) {   // dir 1 or -1 searches one way; 0 tries both sides, nearest first
  const step = (W + GAP) / 2;
  for (let i = 0; i < 400; i++) {
    const k = Math.ceil(i / 2), side = dir || (i % 2 ? 1 : -1);
    const cx = x + (dir ? i : k) * side * step;
    if (!overlaps(cx, y)) return { x: snap(cx), y: snap(y) };
  }
  return { x: snap(x), y: snap(y) };
}
const snap = v => Math.round(v / GRID) * GRID;
function makePerson(x, y, near = []) {
  const p = { id: uid(), name: '', born: '', died: '', place: '', notes: '', photo: '', gender: '', x, y };
  state.people[p.id] = p;
  return p;
}
function addRelative(id, kind, couple) {
  const me = state.people[id];
  let made;
  change(() => {
    if (kind === 'parent') {
      const ps = parentsOf(id);
      if (ps.length >= 2) return;
      const pos = ps.length ? freeSpot(state.people[ps[0]].x + W + GAP, state.people[ps[0]].y, 1) : freeSpot(me.x, me.y - ROW);
      made = makePerson(pos.x, pos.y, [id, ...ps]);
      link('parent', made.id, id);
      if (ps.length === 1) link('spouse', ps[0], made.id);
    } else if (kind === 'spouse') {
      const right = spousesOf(id).some(o => state.people[o].x > me.x);   // a second spouse goes on the other side
      const pos = right ? freeSpot(me.x - W - GAP, me.y, -1) : freeSpot(me.x + W + GAP, me.y, 1);
      made = makePerson(pos.x, pos.y, [id]);
      link('spouse', id, made.id);
    } else if (kind === 'child') {
      const sp = couple && couple.find(x => x !== id) || (couple ? null : spousesOf(id)[0]);
      const kids = childrenOf(id).filter(k => !sp || parentsOf(k).includes(sp)).map(k => state.people[k]);
      const cx = sp ? (me.x + state.people[sp].x) / 2 : me.x;
      const startX = kids.length ? Math.max(...kids.map(k => k.x)) + W + GAP : cx;
      const pos = freeSpot(startX, me.y + ROW, kids.length ? 1 : 0);
      made = makePerson(pos.x, pos.y, [id, sp]);
      link('parent', id, made.id);
      if (sp) link('parent', sp, made.id);
    } else if (kind === 'sibling') {
      const ps = parentsOf(id);
      if (!ps.length) return;
      const pos = freeSpot(me.x + W + GAP, me.y, 1);
      made = makePerson(pos.x, pos.y, [id, ...ps]);
      ps.forEach(p => link('parent', p, made.id));
    } else {
      const c = toWorld(innerWidth / 2, innerHeight / 2);
      const pos = freeSpot(c.x - W / 2, c.y - H / 2);
      made = makePerson(pos.x, pos.y);
    }
  });
  if (made) { select(made.id); ensureVisible(made.id); setTimeout(() => $('#fName').focus(), 30); }
}
function removePerson(id) {
  const name = state.people[id].name || 'Unnamed person';
  change(() => {
    delete state.people[id];
    state.rels = state.rels.filter(r => r.a !== id && r.b !== id);
  });
  closePanel();
  toast(`Removed ${name}`, true);
}

/* ---------- drawing ---------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function initials(name) {
  const w = name.trim().split(/\s+/).filter(Boolean);
  return w.length ? (w[0][0] + (w.length > 1 ? w[w.length - 1][0] : '')).toUpperCase() : '?';
}
const picHTML = p => p.photo ? `<img src="${esc(p.photo)}" alt="">` : esc(initials(p.name));
function years(p) {
  const y = d => d ? d.slice(0, 4) : '';
  if (p.born && p.died) return `${y(p.born)} – ${y(p.died)}`;
  if (p.died) return `d. ${y(p.died)}`;
  if (p.born) return `b. ${y(p.born)}${p.place ? ' · ' + p.place : ''}`;
  return p.place || '';
}

const cardEls = new Map();
function render() {
  const ids = new Set(Object.keys(state.people));
  $('#empty').hidden = ids.size > 0 || !$('#gate').hidden;
  for (const [id, el] of cardEls) if (!ids.has(id)) { el.remove(); cardEls.delete(id); }
  for (const p of Object.values(state.people)) {
    let el = cardEls.get(p.id);
    if (!el) {
      el = document.createElement('div');
      el.className = 'card'; el.dataset.id = p.id; el.tabIndex = 0;
      el.innerHTML = `<span class="you" hidden>You</span><span class="pic"></span><span class="tx"><span class="nm"></span><span class="yr"></span></span>
        <button class="q up" type="button" data-q="parent" title="Add a parent" aria-label="Add a parent">+</button>
        <button class="q right" type="button" data-q="spouse" title="Add a spouse or partner" aria-label="Add a spouse">+</button>
        <button class="q down" type="button" data-q="child" title="Add a child" aria-label="Add a child">+</button>`;
      cardsEl.append(el); cardEls.set(p.id, el);
    }
    el.style.setProperty('--c', col(p));
    el.style.translate = `${p.x}px ${p.y}px`;
    el.querySelector('.pic').innerHTML = picHTML(p);
    const nm = el.querySelector('.nm');
    nm.textContent = p.name || 'Unnamed'; nm.classList.toggle('empty', !p.name);
    el.querySelector('.yr').textContent = years(p);
    el.querySelector('.you').hidden = !(s3 && myMember()?.person_id === p.id);
    el.querySelector('.q.up').classList.toggle('full', parentsOf(p.id).length >= 2);
    el.classList.toggle('sel', p.id === sel);
    el.classList.toggle('picked', picked.has(p.id));
    el.setAttribute('aria-label', p.name || 'Unnamed person');
  }
  drawLines();
}

function elbowV(x1, y1, x2, y2, my) {   // down from (x1,y1), across at my, down to (x2,y2), rounded corners
  const dx = x2 - x1, r = Math.min(14, Math.abs(dx) / 2, Math.abs(my - y1), Math.abs(y2 - my));
  if (Math.abs(dx) < 1) return `M${x1} ${y1}V${y2}`;
  const s = Math.sign(dx);
  return `M${x1} ${y1}V${my - r}Q${x1} ${my} ${x1 + s * r} ${my}H${x2 - s * r}Q${x2} ${my} ${x2} ${my + r}V${y2}`;
}
function poly(pts, R = 14) {   // straight runs between points, with rounded corners
  pts = pts.filter((p, i) => !i || Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) > 0.5);
  let d = `M${pts[0][0]} ${pts[0][1]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [px, py] = pts[i - 1], [x, y] = pts[i], [nx, ny] = pts[i + 1];
    const r = Math.min(R, Math.hypot(x - px, y - py) / 2, Math.hypot(nx - x, ny - y) / 2);
    const ux = Math.sign(x - px), uy = Math.sign(y - py), vx = Math.sign(nx - x), vy = Math.sign(ny - y);
    d += `L${x - ux * r} ${y - uy * r}Q${x} ${y} ${x + vx * r} ${y + vy * r}`;
  }
  const last = pts[pts.length - 1];
  return d + `L${last[0]} ${last[1]}`;
}
function elbowH(x1, y1, x2, y2) {   // across from (x1,y1) to (x2,y2), stepping at the middle
  const mx = (x1 + x2) / 2, dy = y2 - y1, r = Math.min(14, Math.abs(dy) / 2, Math.abs(mx - x1));
  if (Math.abs(dy) < 1) return { d: `M${x1} ${y1}H${x2}`, mx, my: y1 };
  const s = Math.sign(dy), sx = Math.sign(x2 - x1);
  return { d: `M${x1} ${y1}H${mx - sx * r}Q${mx} ${y1} ${mx} ${y1 + s * r}V${y2 - s * r}Q${mx} ${y2} ${mx + sx * r} ${y2}H${x2}`, mx, my: (y1 + y2) / 2 };
}
function drawLines() {
  let grads = '', paths = '', dots = '', n = 0;
  const P = state.people;
  const grad = (c1, c2, x1, y1, x2, y2) => {
    const id = 'g' + n++;
    grads += `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="${x1}" y1="${y1}" x2="${x2 + (x1 === x2 && y1 === y2 ? 1 : 0)}" y2="${y2}"><stop offset="0" stop-color="${c1}"/><stop offset="1" stop-color="${c2}"/></linearGradient>`;
    return `url(#${id})`;
  };
  const couples = new Map();   // "a|b" -> junction point under the spouse line
  const grabs = new Set();
  for (const r of state.rels) {
    if (r.type !== 'spouse') continue;
    const [A, B] = [P[r.a], P[r.b]].sort((u, v) => u.x - v.x);
    if (!A || !B) continue;
    const x1 = A.x + W, y1 = A.y + H / 2, x2 = B.x, y2 = B.y + H / 2;
    let e;
    if (x2 - x1 > 8) e = elbowH(x1, y1, x2, y2);
    else {   // one above the other: go round the side
      const lx = Math.min(A.x, B.x) - 28;
      e = { d: poly([[A.x, A.y + H / 2], [lx, A.y + H / 2], [lx, B.y + H / 2], [B.x, B.y + H / 2]]), mx: lx, my: (A.y + B.y + H) / 2 };
    }
    paths += `<path d="${e.d}" stroke="${grad(col(A), col(B), x1, y1, x2, y2)}" stroke-width="4"/>`;
    couples.set([A.id, B.id].sort().join('|'), { x: e.mx, y: e.my, key: A.id + '|' + B.id, bottom: Math.max(A.y, B.y) + H });
  }
  for (const id in P) {
    const c = P[id], ps = parentsOf(id).filter(p => P[p]);
    if (!ps.length) continue;
    const key = ps.length === 2 ? [...ps].sort().join('|') : null;
    const from = key && couples.get(key)
      ? [{ ...couples.get(key), color: col(P[ps[0]]) }]
      : ps.map(p => ({ x: P[p].x + W / 2, y: P[p].y + H, color: col(P[p]) }));
    for (const f of from) {
      const tx = c.x + W / 2, ty = c.y;
      let my, d;
      if (ty - f.y >= 44) { my = ty - 34 > f.y + 10 ? ty - 34 : (f.y + ty) / 2; d = elbowV(f.x, f.y, tx, ty, my); }
      else {   // child level with or above the parents: drop a little, go beside the child's card, come in from above
        const y1 = Math.max(f.y, f.bottom || f.y) + 22; my = ty - 22;
        const lx = tx >= f.x ? c.x - 26 : c.x + W + 26;
        d = poly([[f.x, f.y], [f.x, y1], [lx, y1], [lx, my], [tx, my], [tx, ty]]);
      }
      paths += `<path d="${d}" stroke="${grad(f.color, col(c), f.x, f.y, tx, ty)}"/>`;
      grabs.add(`<path class="grab" data-child="${esc(id)}" d="M${tx} ${my}V${ty - 4}"><title>Drag onto another couple's dot to change parents</title></path>`);
    }
  }
  for (const [, j] of couples) dots += `<g class="union" data-u="${esc(j.key)}"><circle class="hit" cx="${j.x}" cy="${j.y}" r="18"/><circle class="dot" cx="${j.x}" cy="${j.y}" r="6"/><title>Tap to add a child of this couple, or drag onto someone to make them this couple's child</title></g>`;
  dots += [...grabs].join('');
  gradsEl.innerHTML = grads;
  pathsEl.innerHTML = paths + dots;
  unionPts = [...couples.values()];
}

/* ---------- pan and zoom ---------- */
function applyView() {
  world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
  const g = 28 * view.k;
  board.style.backgroundSize = `${g}px ${g}px, auto`;
  board.style.backgroundPosition = `${view.x}px ${view.y}px, 0 0`;
}
const toWorld = (sx, sy) => ({ x: (sx - view.x) / view.k, y: (sy - view.y) / view.k });
function zoomAt(sx, sy, f) {
  const k = Math.min(2.5, Math.max(0.15, view.k * f));
  const w = toWorld(sx, sy);
  view.k = k; view.x = sx - w.x * k; view.y = sy - w.y * k;
  applyView();
}
function fit() {
  const ps = Object.values(state.people);
  if (!ps.length) { view = { x: innerWidth / 2 - W / 2, y: innerHeight / 2 - H / 2, k: 1 }; return applyView(); }
  const x0 = Math.min(...ps.map(p => p.x)) - 60, x1 = Math.max(...ps.map(p => p.x)) + W + 60;
  const y0 = Math.min(...ps.map(p => p.y)) - 60, y1 = Math.max(...ps.map(p => p.y)) + H + 60;
  const top = 70, bot = innerWidth <= 640 ? 20 : 70, right = !panel.hidden && innerWidth > 640 ? 390 : 0;
  const aw = innerWidth - right, ah = innerHeight - top - bot;
  const k = Math.min(1.2, Math.max(0.15, Math.min(aw / (x1 - x0), ah / (y1 - y0))));
  view = { k, x: (aw - (x1 - x0) * k) / 2 - x0 * k, y: top + (ah - (y1 - y0) * k) / 2 - y0 * k };
  applyView();
}
function ensureVisible(id) {
  const p = state.people[id]; if (!p) return;
  const sx = p.x * view.k + view.x, sy = p.y * view.k + view.y;
  const right = !panel.hidden && innerWidth > 640 ? 390 : 0;
  const bottom = !panel.hidden && innerWidth <= 640 ? innerHeight * .72 : 70;
  const maxX = innerWidth - right - W * view.k - 50, maxY = innerHeight - bottom - H * view.k - 50;
  let dx = 0, dy = 0;
  if (sx < 50) dx = 50 - sx; else if (sx > maxX) dx = maxX - sx;
  if (sy < 80) dy = 80 - sy; else if (sy > maxY) dy = maxY - sy;
  if (dx || dy) { view.x += dx; view.y += dy; applyView(); }
}

board.addEventListener('wheel', e => {
  e.preventDefault();
  if (e.ctrlKey || e.deltaMode || Math.abs(e.deltaY) > 40 && !e.deltaX) zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.002)));
  else { view.x -= e.deltaX; view.y -= e.deltaY; applyView(); }
}, { passive: false });

/* One set of pointer handlers: a drag on a card moves it, a tap opens it, a drag on the board pans, two fingers pinch. */
const pointers = new Map();
let gesture = null;
board.addEventListener('pointerdown', e => {
  if (e.target.closest('.q')) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  board.setPointerCapture(e.pointerId);
  if (pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    gesture = { type: 'pinch', d: Math.hypot(a.x - b.x, a.y - b.y), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
    cardEls.forEach(el => el.classList.remove('drag'));
    return;
  }
  const editing = !document.body.classList.contains('viewing');
  const u = editing && e.target.closest('.union'), g = editing && e.target.closest('.grab');
  const card = e.target.closest('.card');
  if (u) gesture = { type: 'union', key: u.dataset.u, sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y, moved: false };
  else if (g) gesture = { type: 'reparent', child: g.dataset.child, sx: e.clientX, sy: e.clientY, moved: false };
  else if (card) {
    const p = state.people[card.dataset.id];
    const group = picked.has(p.id) && picked.size > 1 ? [...picked] : [p.id];
    gesture = { type: 'card', id: p.id, sx: e.clientX, sy: e.clientY, moved: false,
      toggle: editing && (e.shiftKey || e.ctrlKey || e.metaKey || selectMode),
      group: group.filter(id => state.people[id]).map(id => ({ id, ox: state.people[id].x, oy: state.people[id].y })) };
  } else if (editing && (e.shiftKey || selectMode)) {
    gesture = { type: 'box', sx: e.clientX, sy: e.clientY, add: e.shiftKey || e.ctrlKey || e.metaKey, moved: false };
  } else {
    gesture = { type: 'pan', sx: e.clientX, sy: e.clientY, vx: view.x, vy: view.y, moved: false };
  }
});
board.addEventListener('pointermove', e => {
  if (!pointers.has(e.pointerId) || !gesture) return;
  pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
  if (gesture.type === 'pinch' && pointers.size === 2) {
    const [a, b] = [...pointers.values()];
    const d = Math.hypot(a.x - b.x, a.y - b.y), cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
    view.x += cx - gesture.cx; view.y += cy - gesture.cy;
    zoomAt(cx, cy, d / gesture.d);
    Object.assign(gesture, { d, cx, cy });
    return;
  }
  const dx = e.clientX - gesture.sx, dy = e.clientY - gesture.sy;
  if (!gesture.moved && Math.hypot(dx, dy) < 5) return;
  if (gesture.type === 'union' || gesture.type === 'unionDrag') {   // drag from a couple's dot onto someone: they become the couple's child
    gesture.type = 'unionDrag'; gesture.moved = true;
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest('.card');
    const parents = gesture.key.split('|');
    gesture.target = el && !parents.includes(el.dataset.id) ? el.dataset.id : null;
    drawUnionPreview(gesture, e.clientX, e.clientY);
    return;
  }
  if (gesture.type === 'reparent') { gesture.moved = true; gesture.target = dropTarget(e.clientX, e.clientY, gesture.child); drawPreview(gesture, e.clientX, e.clientY); return; }
  if (gesture.type === 'box') {
    gesture.moved = true;
    const m = $('#marquee'), x = Math.min(e.clientX, gesture.sx), y = Math.min(e.clientY, gesture.sy);
    Object.assign(m.style, { left: x + 'px', top: y + 'px', width: Math.abs(dx) + 'px', height: Math.abs(dy) + 'px' });
    m.hidden = false;
    return;
  }
  if (gesture.type === 'pan') {
    gesture.moved = true; board.classList.add('panning');
    view.x = gesture.vx + dx; view.y = gesture.vy + dy; applyView();
  } else if (gesture.type === 'card') {
    if (document.body.classList.contains('viewing')) {   // in View mode a card drag pans instead
      gesture = { type: 'pan', sx: gesture.sx, sy: gesture.sy, vx: view.x, vy: view.y, moved: true };
      return;
    }
    if (!gesture.moved) { snapshot(); gesture.moved = true; gesture.group.forEach(g => cardEls.get(g.id)?.classList.add('drag')); }
    for (const g of gesture.group) {
      const p = state.people[g.id]; if (!p) continue;
      p.x = g.ox + dx / view.k; p.y = g.oy + dy / view.k;
      cardEls.get(p.id).style.translate = `${p.x}px ${p.y}px`;
    }
    drawLines();
  }
});
function endPointer(e) {
  if (!pointers.has(e.pointerId)) return;
  pointers.delete(e.pointerId);
  if (!gesture) return;
  if (gesture.type === 'pinch') { if (!pointers.size) gesture = null; return; }
  board.classList.remove('panning');
  if (gesture.type === 'union') { if (e.type === 'pointerup') openUnionMenu(gesture.key, e.clientX, e.clientY); gesture = null; return; }
  if (gesture.type === 'unionDrag') { drawPreview(null); if (gesture.target) reparent(gesture.target, { parents: gesture.key.split('|') }); gesture = null; return; }
  if (gesture.type === 'reparent') { drawPreview(null); if (gesture.moved && gesture.target) reparent(gesture.child, gesture.target); gesture = null; return; }
  if (gesture.type === 'box') {
    $('#marquee').hidden = true;
    if (!gesture.add) picked.clear();
    if (gesture.moved) {
      const a = toWorld(Math.min(e.clientX, gesture.sx), Math.min(e.clientY, gesture.sy));
      const b = toWorld(Math.max(e.clientX, gesture.sx), Math.max(e.clientY, gesture.sy));
      Object.values(state.people).forEach(p => { if (p.x < b.x && p.x + W > a.x && p.y < b.y && p.y + H > a.y) picked.add(p.id); });
    }
    updatePicked(); gesture = null; return;
  }
  if (gesture.type === 'card') {
    const p = state.people[gesture.id];
    if (gesture.moved) {
      gesture.group.forEach(g => { const q = state.people[g.id]; if (q) { q.x = snap(q.x); q.y = snap(q.y); } cardEls.get(g.id)?.classList.remove('drag'); });
      save(); render();
    } else if (e.type === 'pointerup') {
      if (gesture.toggle) { picked.has(p.id) ? picked.delete(p.id) : picked.add(p.id); updatePicked(); }
      else select(p.id);
    }
  } else if (gesture.type === 'pan' && !gesture.moved && e.type === 'pointerup') { closePanel(); if (picked.size) { picked.clear(); updatePicked(); } }
  gesture = null;
}
board.addEventListener('pointerup', endPointer);
board.addEventListener('pointercancel', endPointer);
cardsEl.addEventListener('click', e => {
  const q = e.target.closest('.q');
  if (q) { e.stopPropagation(); addRelative(q.closest('.card').dataset.id, q.dataset.q); }
});
cardsEl.addEventListener('keydown', e => {
  const card = e.target.closest('.card');
  if (card && e.target === card && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); select(card.dataset.id); }
});

/* ---------- how two people are related ---------- */
const nameOf = id => state.people[id]?.name || 'Unnamed';
function relSentence(a, b) {   // "<b> is <a>'s <term>"
  const r = window.Kin && Kin.relate(state, a, b);
  if (!r) return { html: `${esc(nameOf(b))} and ${esc(nameOf(a))} aren't connected on the tree yet.`, ids: [] };
  const term = r.term || r.chain;
  const extra = r.term && r.chain && r.chain !== r.term ? `<small>${esc(nameOf(a))}'s ${esc(r.chain)}</small>` : '';
  return { html: `<b>${esc(nameOf(b))}</b> is ${esc(nameOf(a))}'s <b>${esc(term)}</b>${extra}`, ids: r.ids };
}
function showPath(ids) { cardEls.forEach((el, id) => el.classList.toggle('onpath', ids.includes(id))); }

/* ---------- picking several cards ---------- */
function updatePicked() {
  for (const id of [...picked]) if (!state.people[id]) picked.delete(id);
  cardEls.forEach((el, id) => el.classList.toggle('picked', picked.has(id)));
  const bar = $('#pickbar');
  bar.hidden = !picked.size && !selectMode;
  const two = picked.size === 2 ? [...picked] : null;
  if (two) {
    const r1 = relSentence(two[0], two[1]), r2 = relSentence(two[1], two[0]);
    bar.querySelector('.n').innerHTML = `<span class="rel1">${r1.html}</span><span class="rel1">${r2.html}</span>`;
    showPath(r1.ids);
  } else {
    bar.querySelector('.n').textContent = picked.size
      ? `${picked.size} picked · drag any of them to move them together`
      : 'Tap cards or draw a box around them to pick them';
    showPath([]);
  }
  bar.classList.toggle('two', !!two);
  $('#pickClear').hidden = !picked.size;
}
function descendants(id) {   // everyone below this person, with their partners
  const out = new Set([id]), stack = [id];
  while (stack.length) {
    const x = stack.pop();
    for (const c of childrenOf(x)) if (!out.has(c)) { out.add(c); stack.push(c); }
    for (const s of spousesOf(x)) out.add(s);
  }
  return out;
}
function setSelectMode(on) {
  selectMode = on;
  $('#selMode').classList.toggle('on', on);
  $('#selMode').setAttribute('aria-pressed', on);
  board.classList.toggle('selecting', on);
  if (on) closePanel();
  updatePicked();
}
$('#selMode').addEventListener('click', () => setSelectMode(!selectMode));
$('#pickClear').addEventListener('click', () => { picked.clear(); updatePicked(); });
$('#pickDone').addEventListener('click', () => { picked.clear(); setSelectMode(false); });

/* ---------- moving a child to another couple ---------- */
function dropTarget(sx, sy, child) {   // a couple's dot near the pointer, or a person card under it
  const w = toWorld(sx, sy), reach = 30 / view.k;
  let best = null, bd = reach;
  for (const u of unionPts) { const d = Math.hypot(u.x - w.x, u.y - w.y); if (d < bd) { bd = d; best = u; } }
  if (best) return { parents: best.key.split('|'), x: best.x, y: best.y };
  const el = document.elementFromPoint(sx, sy)?.closest('.card');
  if (el && el.dataset.id !== child) { const p = state.people[el.dataset.id]; return { parents: [p.id], x: p.x + W / 2, y: p.y + H }; }
  return null;
}
function drawUnionPreview(g, sx, sy) {
  drawPreview(null);
  const u = unionPts.find(x => x.key === g.key); if (!u) return;
  const t = g.target && state.people[g.target], w = toWorld(sx, sy);
  $('#preview').setAttribute('d', `M${u.x} ${u.y}L${t ? t.x + W / 2 : w.x} ${t ? t.y : w.y}`);
  if (t) cardEls.get(t.id)?.classList.add('drop');
}
function openUnionMenu(key, sx, sy) {
  const [a, b] = key.split('|'), m = $('#umenu');
  m.dataset.key = key;
  m.querySelector('.who').textContent = `${state.people[a].name || 'Unnamed'} and ${state.people[b].name || 'Unnamed'}`;
  const kids = new Set(childrenOf(a).filter(k => parentsOf(k).includes(b)));
  const options = Object.values(state.people)
    .filter(p => p.id !== a && p.id !== b && !kids.has(p.id) && !isAncestor(p.id, a) && !isAncestor(p.id, b))
    .sort((x, y) => (x.name || '').localeCompare(y.name || ''));
  $('#uWho').innerHTML = options.length ? options.map(p => `<option value="${esc(p.id)}">${esc(p.name || 'Unnamed')}${parentsOf(p.id).length ? ' (has parents)' : ''}</option>`).join('') : '<option value="">Nobody else to connect</option>';
  m.hidden = false;
  const r = m.getBoundingClientRect();
  m.style.left = Math.max(8, Math.min(sx + 12, innerWidth - r.width - 8)) + 'px';
  m.style.top = Math.max(8, Math.min(sy + 12, innerHeight - r.height - 8)) + 'px';
}
const closeUnionMenu = () => { $('#umenu').hidden = true; };
$('#umenu').addEventListener('click', e => {
  const key = $('#umenu').dataset.key, [a, b] = key.split('|');
  if (e.target.id === 'uNew') { closeUnionMenu(); addRelative(a, 'child', [a, b]); }
  if (e.target.id === 'uGo' && $('#uWho').value) { closeUnionMenu(); reparent($('#uWho').value, { parents: [a, b] }); }
  if (e.target.id === 'uClose') closeUnionMenu();
});
document.addEventListener('pointerdown', e => { if (!$('#umenu').hidden && !e.target.closest('#umenu')) closeUnionMenu(); }, true);
function drawPreview(g, sx, sy) {
  const pv = $('#preview');
  document.querySelectorAll('.drop').forEach(el => el.classList.remove('drop'));
  if (!g) { pv.setAttribute('d', ''); return; }
  const c = state.people[g.child], w = toWorld(sx, sy);
  const from = g.target ? { x: g.target.x, y: g.target.y } : w;
  pv.setAttribute('d', `M${from.x} ${from.y}L${c.x + W / 2} ${c.y}`);
  if (g.target) {
    const key = g.target.parents.join('|');
    if (g.target.parents.length === 2) document.querySelector(`.union[data-u="${CSS.escape(key)}"]`)?.classList.add('drop');
    else cardEls.get(g.target.parents[0])?.classList.add('drop');
  }
}
function reparent(child, target) {
  const now = parentsOf(child).sort().join('|');
  if (now === [...target.parents].sort().join('|')) return;
  if (target.parents.some(p => p === child || isAncestor(child, p))) return toast('Someone cannot be their own ancestor');
  change(() => {
    state.rels = state.rels.filter(r => !(r.type === 'parent' && r.b === child));
    target.parents.forEach(p => link('parent', p, child));
  });
  const names = target.parents.map(p => state.people[p].name || 'Unnamed').join(' and ');
  toast(`${state.people[child].name || 'Unnamed'} is now the child of ${names}`, true);
}

/* ---------- step 3: members, invites, claims ---------- */
const myMember = () => members.find(m => m.email === myEmail);
const okEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
async function loadMembers() {
  const { data, error } = await sb.from('members').select('*').order('added_at');
  if (!error) members = data;
  if (!$('#side').hidden && !$('[data-side=members]').hidden) renderMembers();
}
function fillStep3(p) {
  const email = (p.email || '').trim().toLowerCase();
  const m = email && members.find(x => x.email === email);
  $('#inviteCard').hidden = !!m;
  $('#inviteCard').disabled = !okEmail(email);
  $('#inviteState').textContent = m ? 'On the family list: they can sign in with this email.' : '';
  const mine = myMember(), owner = members.find(x => x.person_id === p.id);
  if (mine && mine.person_id === p.id) { $('#claimBtn').hidden = false; $('#claimBtn').textContent = 'This is not me'; $('#claimState').textContent = 'This is your card.'; }
  else if (owner) { $('#claimBtn').hidden = true; $('#claimState').textContent = `Linked to ${owner.email}`; }
  else { $('#claimBtn').hidden = false; $('#claimBtn').textContent = 'This is me'; $('#claimState').textContent = ''; }
}
async function invite(email, personId) {
  email = email.trim().toLowerCase();
  if (!okEmail(email)) return toast("That email doesn't look right");
  if (members.some(m => m.email === email)) return toast('Already on the family list');
  const row = { email, added_by: myEmail };
  if (personId && !members.some(m => m.person_id === personId)) row.person_id = personId;
  const { error } = await sb.from('members').insert(row);
  if (error) return toast('Could not invite: ' + error.message);
  await loadMembers(); render(); if (sel) fillPanel();
  toast(`Added ${email}. Send them the site link so they can sign in.`);
}
$('#fEmail').addEventListener('input', () => setTimeout(() => { if (s3 && state.people[sel]) fillStep3(state.people[sel]); }));
$('#inviteCard').addEventListener('click', () => { const p = state.people[sel]; if (p) invite(p.email || '', p.id); });
$('#claimBtn').addEventListener('click', async () => {
  const mine = myMember(); if (!mine || !sel) return;
  const id = mine.person_id === sel ? null : sel;
  const { error } = await sb.from('members').update({ person_id: id }).eq('email', myEmail);
  if (error) return toast('Could not save: ' + error.message);
  if (id && !state.people[id].email) change(() => { state.people[id].email = myEmail; });
  await loadMembers(); render(); fillPanel();
});
function openSide(which) {
  const side = $('#side');
  side.hidden = false;
  side.querySelectorAll('[data-side]').forEach(el => { el.hidden = el.dataset.side !== which; });
  if (innerWidth <= 640) closePanel();
  if (which === 'members') renderMembers(); else loadHistory();
}
$('#side .close').addEventListener('click', () => { $('#side').hidden = true; histFor = null; });
function renderMembers() {
  const url = location.origin + location.pathname;
  $('#siteLink').textContent = url; $('#siteLink').href = url;
  $('#memberList').innerHTML = members.map(m => {
    const card = m.person_id && state.people[m.person_id];
    const sub = [card ? 'Card: ' + (card.name || 'Unnamed') : 'Not linked to a card yet', m.added_by && m.added_by !== 'setup' ? 'invited by ' + m.added_by : ''].filter(Boolean).join(' · ');
    return `<li><b>${esc(m.email)}${m.email === myEmail ? ' (you)' : ''}</b><span class="sub">${esc(sub)}</span>${m.email === myEmail ? '' : `<button type="button" data-unmember="${esc(m.email)}">Remove</button>`}</li>`;
  }).join('');
}
$('#inviteForm').addEventListener('submit', async e => { e.preventDefault(); await invite($('#inviteEmail').value); $('#inviteEmail').value = ''; renderMembers(); });
$('#copyLink').addEventListener('click', async () => { try { await navigator.clipboard.writeText($('#siteLink').href); toast('Link copied'); } catch (e) { toast('Copying was blocked: select the link instead'); } });
$('#memberList').addEventListener('click', async e => {
  const b = e.target.closest('[data-unmember]'); if (!b) return;
  if (b.dataset.sure !== '1') { b.dataset.sure = '1'; b.textContent = 'Sure?'; return; }
  const { error } = await sb.from('members').delete().eq('email', b.dataset.unmember);
  if (error) return toast('Could not remove: ' + error.message);
  await loadMembers(); renderMembers();
});

/* ---------- step 3: history ---------- */
const LABEL = { name: 'name', gender: 'gender', born: 'born', died: 'died', place: 'lives in', notes: 'notes', photo: 'photo', email: 'email' };
async function loadHistory() {
  const { data, error } = await sb.from('history').select('*').order('id', { ascending: false }).limit(400);
  if (error) { $('#historyList').innerHTML = `<li>${esc('Could not load: ' + error.message)}</li>`; return; }
  hist = data; renderHistory();
}
function refreshHistorySoon() {
  if (!s3 || $('#side').hidden || $('[data-side=history]').hidden) return;
  clearTimeout(histTimer); histTimer = setTimeout(loadHistory, 900);
}
function histName(id) {
  if (state.people[id]) return state.people[id].name || 'Unnamed';
  const h = hist.find(x => x.tbl === 'people' && x.row_id === id && (x.old_row || x.new_row));
  return h ? ((h.old_row || h.new_row).name || 'Unnamed') + ' (removed)' : 'someone';
}
function describe(h) {
  const row = h.new_row || h.old_row || {};
  const B = t => `<b>${esc(t)}</b>`;
  let text = '', chg = '', btn = '';
  if (h.tbl === 'people') {
    const nm = row.name || 'Unnamed';
    if (h.action === 'insert') text = 'added ' + B(nm);
    else if (h.action === 'delete') { text = 'removed ' + B(nm); if (!state.people[h.row_id]) btn = 'Restore'; }
    else {
      const keys = Object.keys(LABEL).filter(k => (h.old_row[k] ?? '') !== (h.new_row[k] ?? ''));
      if (!keys.length) return '';
      text = 'changed ' + B(h.old_row.name !== h.new_row.name ? h.new_row.name || 'Unnamed' : nm);
      chg = keys.map(k => k === 'photo' ? 'new photo' : `${LABEL[k]}: ${h.old_row[k] || '(empty)'} → ${h.new_row[k] || '(empty)'}`).join('\n');
      if (state.people[h.row_id]) btn = 'Undo';
    }
  } else {
    const a = histName(row.a), b = histName(row.b);
    const what = row.type === 'spouse' ? `${B(a)} and ${B(b)} as partners` : `${B(a)} as a parent of ${B(b)}`;
    if (h.action === 'delete') { text = 'unlinked ' + what; if (state.people[row.a] && state.people[row.b] && !related(row.a, row.b)) btn = 'Restore'; }
    else text = 'linked ' + what;
  }
  const when = new Date(h.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  return `<li><span>${esc((h.by_email || 'someone').split('@')[0])} ${text}${chg ? `<span class="chg">${esc(chg).replace(/\n/g, '<br>')}</span>` : ''}</span><span class="sub">${esc(when)}</span>${btn ? `<button type="button" data-h="${h.id}">${btn}</button>` : ''}</li>`;
}
function renderHistory() {
  const id = histFor;
  $('#historyFor').innerHTML = id ? `Showing changes to ${esc(histName(id))}. <button type="button" class="mini" id="histAll">Show all</button>` : 'Latest changes first. Moving cards around is not recorded.';
  const list = hist.filter(h => !id || h.row_id === id || (h.tbl === 'rels' && [(h.new_row || h.old_row).a, (h.new_row || h.old_row).b].includes(id)));
  $('#historyList').innerHTML = list.map(describe).join('') || '<li>No changes yet.</li>';
}
$('#historyFor').addEventListener('click', e => { if (e.target.id === 'histAll') { histFor = null; renderHistory(); } });
$('#historyList').addEventListener('click', e => {
  const b = e.target.closest('[data-h]'); if (!b) return;
  const h = hist.find(x => String(x.id) === b.dataset.h); if (!h) return;
  if (h.tbl === 'people' && h.action === 'delete') change(() => {
    state.people[h.row_id] = rowP(h.old_row);
    // its links were removed in the same save, a moment before
    hist.filter(x => x.tbl === 'rels' && x.action === 'delete' && [x.old_row.a, x.old_row.b].includes(h.row_id)
      && Math.abs(new Date(x.at) - new Date(h.at)) < 15000).forEach(x => {
      const r = x.old_row;
      if (state.people[r.a] && state.people[r.b] && !related(r.a, r.b)) state.rels.push(rowR(r));
    });
  });
  else if (h.tbl === 'people') change(() => {
    const p = state.people[h.row_id];
    Object.keys(LABEL).forEach(k => { if (k !== 'photo' && (h.old_row[k] ?? '') !== (h.new_row[k] ?? '')) p[k] = h.old_row[k] ?? ''; });
  });
  else change(() => { link(h.old_row.type, h.old_row.a, h.old_row.b); });
  toast('Restored', true);
});

/* ---------- the person panel ---------- */
function select(id) {
  sel = id;
  panel.hidden = false;
  fillPanel(); render(); ensureVisible(id);
}
function closePanel() {
  sel = null; panel.hidden = true;
  if ($('#relWho')) { $('#relWho').value = ''; if (!picked.size) showPath([]); }
  cardEls.forEach(el => el.classList.remove('sel'));
}
function chip(id, removable) {
  const p = state.people[id];
  return `<span class="chip" style="--c:${col(p)}"><button class="go" type="button" data-go="${esc(id)}"><span class="pic">${picHTML(p)}</span>${esc(p.name || 'Unnamed')}</button>${removable ? `<button class="x" type="button" data-unlink="${esc(id)}" title="Remove this link" aria-label="Remove link to ${esc(p.name || 'this person')}">×</button>` : ''}</span>`;
}
function fillPanel() {
  const p = state.people[sel]; if (!p) return closePanel();
  panel.style.setProperty('--c', col(p));
  panel.querySelector('.photo .pic').innerHTML = picHTML(p);
  const set = (q, v) => { const el = $(q); if (document.activeElement !== el) el.value = v || ''; };
  if (s3) fillStep3(p);
  set('#fEmail', p.email);
  set('#fName', p.name); set('#fBorn', p.born); set('#fDied', p.died); set('#fPlace', p.place); set('#fNotes', p.notes);
  panel.querySelectorAll('.gender button').forEach(b => b.setAttribute('aria-checked', b.dataset.gender === (p.gender || '')));
  const groups = [['Parents', parentsOf(sel), true], ['Spouse or partner', spousesOf(sel), true], ['Children', childrenOf(sel), true], ['Siblings', siblingsOf(sel), false]];
  panel.querySelector('.rels').innerHTML = groups.filter(g => g[1].length)
    .map(([t, ids, rm]) => `<div class="rel"><h3>${t}</h3><div class="chips">${ids.map(i => chip(i, rm)).join('')}</div></div>`).join('');
  panel.querySelector('[data-add="parent"]').disabled = parentsOf(sel).length >= 2;
  panel.querySelector('[data-add="sibling"]').disabled = !parentsOf(sel).length;
  panel.querySelector('[data-add="sibling"]').title = parentsOf(sel).length ? '' : 'Add a parent first';
  const everyone = Object.values(state.people).filter(o => o.id !== sel).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  const relWas = $('#relWho').value;
  $('#relWho').innerHTML = '<option value="">Choose someone…</option>' + everyone.map(o => `<option value="${esc(o.id)}">${esc(o.name || 'Unnamed')}</option>`).join('');
  $('#relWho').value = everyone.some(o => o.id === relWas) ? relWas : '';
  showRelation();
  const others = Object.values(state.people).filter(o => o.id !== sel && !related(o.id, sel)).sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  $('#linkWho').innerHTML = others.length ? others.map(o => `<option value="${esc(o.id)}">${esc(o.name || 'Unnamed')}</option>`).join('') : '<option value="">Nobody else to connect</option>';
}
let typing = null;   // one undo step per editing burst, not per keystroke
function bindField(q, key) {
  $(q).addEventListener('input', e => {
    const p = state.people[sel]; if (!p) return;
    if (typing !== sel + key) { snapshot(); typing = sel + key; }
    p[key] = e.target.value; save(); render();
  });
  $(q).addEventListener('blur', () => { typing = null; });
}
bindField('#fEmail', 'email'); bindField('#fName', 'name'); bindField('#fBorn', 'born'); bindField('#fDied', 'died'); bindField('#fPlace', 'place'); bindField('#fNotes', 'notes');
$('#fName').addEventListener('keydown', e => { if (e.key === 'Enter') e.target.blur(); });

panel.addEventListener('click', e => {
  const t = e.target.closest('button'); if (!t) return;
  if (t.classList.contains('close')) closePanel();
  else if (t.dataset.go) { select(t.dataset.go); }
  else if (t.dataset.unlink) change(() => { state.rels = state.rels.filter(r => !((r.a === sel && r.b === t.dataset.unlink) || (r.b === sel && r.a === t.dataset.unlink))); });
  else if (t.dataset.gender !== undefined) change(() => { state.people[sel].gender = t.dataset.gender; });
  else if (t.dataset.add) addRelative(sel, t.dataset.add);
  else if (t.classList.contains('remove')) removePerson(sel);
  else if (t.classList.contains('pickBranch')) {
    const ids = descendants(sel); picked.clear(); ids.forEach(i => picked.add(i));
    closePanel(); updatePicked();
  }
  else if (t.classList.contains('seeHistory')) { histFor = sel; openSide('history'); }
});
function showRelation() {
  const who = $('#relWho').value;
  if (!who || !sel) { $('#relOut').innerHTML = ''; if (!picked.size) showPath([]); return; }
  const a = relSentence(who, sel), b = relSentence(sel, who);
  $('#relOut').innerHTML = `<span>${a.html}</span><span>${b.html}</span>`;
  showPath(a.ids);
}
$('#relWho').addEventListener('change', showRelation);
$('#linkGo').addEventListener('click', () => {
  const who = $('#linkWho').value, type = $('#linkType').value;
  if (!who) return;
  let ok = false;
  snapshot();
  if (type === 'parent') ok = link('parent', who, sel);
  else if (type === 'child') ok = link('parent', sel, who);
  else ok = link('spouse', sel, who);
  if (!ok) { undoStack.pop(); $('#undo').disabled = !undoStack.length; return toast(type === 'parent' ? 'Someone can have at most two parents, and nobody can be their own ancestor' : 'That link would not make sense in a family tree'); }
  save(); render(); fillPanel();
});
$('#photoInput').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f || !sel) return;
  try {
    const url = await shrink(f);
    change(() => { state.people[sel].photo = url; });
  } catch (err) { toast('That image could not be read'); }
});
function shrink(file) {   // centre-crop to a 240px square JPEG, small enough to keep many in storage
  return new Promise((res, rej) => {
    const img = new Image(), u = URL.createObjectURL(file);
    img.onload = () => {
      const s = Math.min(img.width, img.height), c = document.createElement('canvas');
      c.width = c.height = 240;
      c.getContext('2d').drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, 240, 240);
      URL.revokeObjectURL(u); res(c.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = rej; img.src = u;
  });
}

/* ---------- tidy up: rows by generation, children centred under their parents ---------- */
function tidy() {
  const P = state.people, ids = Object.keys(P);
  if (!ids.length) return;
  const gen = Object.fromEntries(ids.map(i => [i, 0]));
  for (let pass = 0; pass < ids.length + 2; pass++) {
    let moved = false;
    for (const r of state.rels) {
      if (!P[r.a] || !P[r.b]) continue;
      if (r.type === 'parent' && gen[r.b] < gen[r.a] + 1) { gen[r.b] = gen[r.a] + 1; moved = true; }
      if (r.type === 'spouse' && gen[r.a] !== gen[r.b]) { const m = Math.max(gen[r.a], gen[r.b]); gen[r.a] = gen[r.b] = m; moved = true; }
    }
    if (!moved) break;
  }
  const maxG = Math.max(...Object.values(gen));
  const placed = {}, placedY = {};
  const top = Math.min(...ids.map(i => P[i].y));
  const left = Math.min(...ids.map(i => P[i].x));
  for (let g = 0; g <= maxG; g++) {
    const row = ids.filter(i => gen[i] === g);
    const seen = new Set(), units = [];   // couples (and their other spouses) stay side by side
    for (const i of row.sort((a, b) => P[a].x - P[b].x)) {
      if (seen.has(i)) continue;
      const unit = [], stack = [i];
      while (stack.length) { const x = stack.pop(); if (seen.has(x) || gen[x] !== g) continue; seen.add(x); unit.push(x); stack.push(...spousesOf(x)); }
      unit.sort((a, b) => P[a].x - P[b].x);
      const pxs = unit.flatMap(parentsOf).filter(p => placed[p] !== undefined).map(p => placed[p] + W / 2);
      const width = unit.length * W + (unit.length - 1) * GAP;
      const want = pxs.length ? pxs.reduce((s, v) => s + v, 0) / pxs.length - width / 2 : null;
      units.push({ unit, want, width, cur: P[unit[0]].x });
    }
    units.sort((a, b) => (a.want ?? a.cur) - (b.want ?? b.cur));
    let x = -Infinity;
    for (const u of units) {
      const start = Math.max(u.want ?? (x === -Infinity ? left : x), x === -Infinity ? -Infinity : x);
      u.unit.forEach((id, k) => { placed[id] = start + k * (W + GAP); });
      x = start + u.width + GAP * 1.5;
    }
    row.forEach(i => { placedY[i] = top + g * ROW; });
  }
  change(() => { ids.forEach(i => { P[i].x = snap(placed[i]); P[i].y = snap(placedY[i]); }); });
  fit();
}

/* ---------- example family (made up) ---------- */
function example() {
  const s = { people: {}, rels: [] };
  const add = (id, name, born, place, gender, x, y, extra = {}) => { s.people[id] = { id, name, born, died: '', place, notes: '', photo: '', gender, x, y, ...extra }; };
  add('g1', 'Robert Lim', '1941-03-12', '', 'male', 0, 0, { died: '2015-08-02', notes: 'Ran a hardware shop for forty years.' });
  add('g2', 'Mary Lim', '1944-11-30', 'Ipoh', 'female', 260, 0);
  add('c1', 'Daniel Lim', '1968-06-21', 'Singapore', 'male', -130, 168);
  add('c1s', 'Grace Tan', '1970-02-14', 'Singapore', 'female', 130, 168);
  add('c2', 'Sarah Lim', '1972-09-05', 'Melbourne', 'female', 390, 168);
  add('k1', 'Ethan Lim', '1998-04-10', 'Singapore', '', -130, 336);
  add('k2', 'Chloe Lim', '2001-12-01', 'London', 'female', 130, 336);
  const r = (type, a, b) => s.rels.push({ id: uid(), type, a, b });
  r('spouse', 'g1', 'g2'); r('spouse', 'c1', 'c1s');
  ['c1', 'c2'].forEach(c => { r('parent', 'g1', c); r('parent', 'g2', c); });
  ['k1', 'k2'].forEach(c => { r('parent', 'c1', c); r('parent', 'c1s', c); });
  return s;
}

/* ---------- toolbar ---------- */
let toastTimer;
function toast(msg, withUndo) {
  const t = $('#toast');
  t.querySelector('span').textContent = msg;
  t.querySelector('button').hidden = !withUndo;
  t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { t.hidden = true; }, 5000);
}
$('#toast button').addEventListener('click', () => { undo(); $('#toast').hidden = true; });
$('#undo').addEventListener('click', undo);
$('#tidy').addEventListener('click', tidy);
$('#fit').addEventListener('click', fit);
$('#zoomIn').addEventListener('click', () => zoomAt(innerWidth / 2, innerHeight / 2, 1.25));
$('#zoomOut').addEventListener('click', () => zoomAt(innerWidth / 2, innerHeight / 2, 0.8));
$('#viewOnly').addEventListener('change', e => { document.body.classList.toggle('viewing', e.target.checked); });
$('#menu').addEventListener('click', async e => {
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (act === 'add') addRelative(null, 'new');
  if (act === 'example') { change(() => { state = example(); }); closePanel(); fit(); toast('Loaded the example family', true); }
  if (act === 'new') {
    change(() => { state = { people: {}, rels: [] }; makePerson(0, 0); });
    fit(); select(Object.keys(state.people)[0]); setTimeout(() => $('#fName').focus(), 30);
    toast('Started an empty tree', true);
  }
  if (act === 'members') openSide('members');
  if (act === 'history') { histFor = null; openSide('history'); }
  if (act === 'signout') { await sb.auth.signOut(); location.reload(); }
  if (act === 'export') {
    try { await navigator.clipboard.writeText(JSON.stringify(state, null, 2)); toast('Copied the tree as JSON'); }
    catch (err) { toast('Copying was blocked by this browser'); }
  }
});
$('#importFile').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  $('#menu').hidePopover?.();
  if (!f) return;
  try {
    const s = JSON.parse(await f.text());
    if (!s.people || !Array.isArray(s.rels)) throw 0;
    if (remote) change(() => {   // shared tree: add to it, never replace what others have entered
      Object.assign(state.people, s.people);
      const have = new Set(state.rels.map(r => r.type + r.a + r.b));
      s.rels.forEach(r => { if (!have.has(r.type + r.a + r.b)) state.rels.push(r); });
    });
    else change(() => { state = s; });
    closePanel(); fit(); toast('Imported the tree', true);
  } catch (err) { toast('That file is not a family tree export'); }
});
document.addEventListener('keydown', e => {
  const typingInField = e.target.matches('input, textarea, select');
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z' && !typingInField) { e.preventDefault(); undo(); }
  if (e.key === 'Escape') { closePanel(); closeUnionMenu(); if (picked.size || selectMode) { picked.clear(); setSelectMode(false); } }
});
addEventListener('resize', applyView);

/* ---------- start ---------- */
$('#empty').addEventListener('click', () => addRelative(null, 'new'));
if (remote) { render(); startRemote(); }
else {
state = load() || example();
{ // trees saved before genders existed: give the example family theirs, everyone else stays "not specified"
  const ex = example().people;
  for (const id in state.people) {
    const p = state.people[id];
    if (p.gender === undefined) p.gender = ex[id] && ex[id].name === p.name ? ex[id].gender : '';
    delete p.color;
  }
}
$('#undo').disabled = true;
render();
fit();
}
}
