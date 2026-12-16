/* How two people are related. Loaded before app.js; app.js calls Kin.relate(state, fromId, toId).
   The answer reads "<to> is <from>'s <term>", plus the step-by-step chain and the people on the way. */
window.Kin = (() => {
  const g3 = (p, m, f, n) => (p && p.gender === 'male' ? m : p && p.gender === 'female' ? f : n);
  const ORD = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
  const TIMES = ['', 'once', 'twice', 'three times', 'four times', 'five times', 'six times'];
  const greats = n => (n <= 0 ? '' : n === 1 ? 'great-' : n === 2 ? 'great-great-' : `${n}× great-`);

  function graph(state) {
    const up = {}, down = {}, sp = {};
    for (const id in state.people) { up[id] = []; down[id] = []; sp[id] = []; }
    for (const r of state.rels) {
      if (!up[r.a] || !up[r.b]) continue;
      if (r.type === 'parent') { up[r.b].push(r.a); down[r.a].push(r.b); }
      else { sp[r.a].push(r.b); sp[r.b].push(r.a); }
    }
    return { up, down, sp };
  }

  // Cheapest path: blood steps cost 10, marriage steps 11, so blood ties win a tie.
  function path(G, from, to) {
    const dist = { [from]: 0 }, prev = {}, done = new Set(), queue = [from];
    while (queue.length) {
      queue.sort((a, b) => dist[a] - dist[b]);
      const x = queue.shift();
      if (done.has(x)) continue;
      done.add(x);
      if (x === to) break;
      const steps = [...G.up[x].map(n => [n, 'up', 10]), ...G.down[x].map(n => [n, 'down', 10]), ...G.sp[x].map(n => [n, 'sp', 11])];
      for (const [n, kind, w] of steps) {
        if (done.has(n)) continue;
        const d = dist[x] + w;
        if (dist[n] === undefined || d < dist[n]) { dist[n] = d; prev[n] = [x, kind]; queue.push(n); }
      }
    }
    if (dist[to] === undefined) return null;
    const out = [];
    for (let x = to; x !== from; x = prev[x][0]) out.unshift({ id: x, kind: prev[x][1], from: prev[x][0] });
    return out;
  }

  // Blood relation from counts: u steps up from "from", then d steps down to "to".
  function bloodTerm(u, d, P, half) {
    if (u === 0) return d === 1 ? g3(P, 'son', 'daughter', 'child') : greats(d - 2) + g3(P, 'grandson', 'granddaughter', 'grandchild');
    if (d === 0) return u === 1 ? g3(P, 'father', 'mother', 'parent') : greats(u - 2) + g3(P, 'grandfather', 'grandmother', 'grandparent');
    if (u === 1 && d === 1) return (half ? 'half-' : '') + g3(P, 'brother', 'sister', 'sibling');
    if (d === 1) return greats(u - 2) + g3(P, 'uncle', 'aunt', 'aunt or uncle');
    if (u === 1) return greats(d - 2) + g3(P, 'nephew', 'niece', 'niece or nephew');
    const deg = Math.min(u, d) - 1, rem = Math.abs(u - d);
    return `${ORD[deg] || deg + 'th'} cousin${rem ? ' ' + (TIMES[rem] || rem + ' times') + ' removed' : ''}`;
  }

  // Step-by-step words: "father's sister's son"
  function chain(steps, people) {
    const words = [];
    for (let i = 0; i < steps.length; i++) {
      const s = steps[i], P = people[s.id], nx = steps[i + 1];
      if (s.kind === 'up' && nx && nx.kind === 'down') {   // up then down to someone else = a sibling
        const Q = people[nx.id];
        words.push(g3(Q, 'brother', 'sister', 'sibling')); i++; continue;
      }
      words.push(s.kind === 'up' ? g3(P, 'father', 'mother', 'parent') : s.kind === 'down' ? g3(P, 'son', 'daughter', 'child') : g3(P, 'husband', 'wife', 'spouse'));
    }
    return words.join("'s ");
  }

  function relate(state, from, to) {
    const people = state.people, A = people[to];
    if (from === to) return { term: 'the same person', chain: '', ids: [from] };
    const G = graph(state), steps = path(G, from, to);
    if (!steps) return null;
    const kinds = steps.map(s => s.kind), ids = [from, ...steps.map(s => s.id)];
    const ch = chain(steps, people);
    const u = kinds.findIndex(k => k !== 'up') === -1 ? kinds.length : kinds.findIndex(k => k !== 'up');
    const rest = kinds.slice(u);
    let term = null;
    const pureBlood = !kinds.includes('sp') && rest.every(k => k === 'down');
    if (pureBlood) {
      const d = rest.length;
      let half = false;
      if (u === 1 && d === 1) {   // siblings: half if they share only one parent
        const pa = G.up[from], pb = G.up[to];
        half = pa.length === 2 && pb.length === 2 ? pa.filter(x => pb.includes(x)).length === 1 : false;
      }
      term = bloodTerm(u, d, A, half);
    } else if (kinds.length === 1) term = g3(A, 'husband', 'wife', 'spouse');
    else {
      const s = kinds.join(',');
      const isStep = (parentOf, childId) => !G.up[childId].includes(parentOf);
      if (s === 'sp,up') term = g3(A, 'father', 'mother', 'parent') + '-in-law';
      else if (s === 'sp,up,down' || s === 'up,down,sp') term = g3(A, 'brother', 'sister', 'sibling') + '-in-law';
      else if (s === 'down,sp') term = g3(A, 'son', 'daughter', 'child') + '-in-law';
      else if (s === 'up,sp' && isStep(to, from)) term = 'step' + g3(A, 'father', 'mother', 'parent');
      else if (s === 'sp,down' && isStep(from, to)) term = 'step' + g3(A, 'son', 'daughter', 'child');
      else if (s === 'up,up,down,sp') term = g3(A, 'uncle', 'aunt', 'aunt or uncle') + ' by marriage';
      else if (s === 'sp,up,up') term = g3(A, 'grandfather', 'grandmother', 'grandparent') + '-in-law';
      else if (s === 'down,down,sp') term = g3(A, 'grandson', 'granddaughter', 'grandchild') + '-in-law';
      else if (s === 'up,sp,down' && !G.up[to].some(x => G.up[from].includes(x))) term = 'step' + g3(A, 'brother', 'sister', 'sibling');
      else {
        const blood = ks => !ks.includes('sp') && ks.every((k, i) => i < ks.filter(x => x === 'up').length ? k === 'up' : k === 'down');
        const bt = (ks, P) => bloodTerm(ks.filter(k => k === 'up').length, ks.filter(k => k === 'down').length, P, false);
        if (kinds[kinds.length - 1] === 'sp' && blood(kinds.slice(0, -1)))   // a blood relative's spouse: "first cousin's wife"
          term = bt(kinds.slice(0, -1), people[steps[steps.length - 2].id]) + "'s " + g3(A, 'husband', 'wife', 'spouse');
        else if (kinds[0] === 'sp' && blood(kinds.slice(1)))   // the spouse's blood relative: "wife's first cousin"
          term = g3(people[steps[0].id], 'husband', 'wife', 'spouse') + "'s " + bt(kinds.slice(1), A);
      }
    }
    return { term, chain: ch, ids };
  }

  return { relate };
})();
